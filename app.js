// Stack — static single-page app. No build step.
// Data lives in Supabase (auth + Postgres). Each user only sees their own
// rows: Row Level Security is on for every table (supabase/schema.sql).
// No sample data anywhere: a fresh user sees empty states until they add
// their own spending, income, or daily gains.

let supabase = null;
let session = null;
let cfg = null;

const state = { expenses: [], incomes: [], gains: [], goals: [], reports: [], settings: null, holdings: [] };
let benchCache = {};
try { benchCache = JSON.parse(localStorage.getItem('stack_benchmarks') || '{}'); } catch (e) { benchCache = {}; }
// Live holding prices, keyed by ticker. Fetched on demand from the
// /api/holdings Cloudflare Function (Yahoo server-side); asOf is the date
// of the latest close in the quotes, so prices are not re-fetched all day.
let holdingsQuotes = {};
let holdingsQuotesAsOf = null;
let holdingsQuotesLoading = false;

const $ = (id) => document.getElementById(id);
const money = (n) => '$' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (n) => (n >= 0 ? '+' : '−') + money(Math.abs(n)).slice(1);
const todayISO = () => new Date().toISOString().slice(0, 10);
const monthKey = (d) => (d || '').slice(0, 7);
const monthLabel = (k) => { const [y, m] = k.split('-'); return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }); };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function showError(msg) { const el = $('global-error'); el.hidden = !msg; el.textContent = msg || ''; }
function showNotice(msg) { const el = $('global-notice'); el.hidden = !msg; el.textContent = msg || ''; }

// ---------- Config ----------
function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem('stack_supabase_config') || 'null');
    if (saved && saved.url && saved.key) return { url: saved.url, key: saved.key };
  } catch (e) {}
  const w = (window.STACK_CONFIG || {});
  if (w.SUPABASE_URL && w.SUPABASE_URL !== 'YOUR_SUPABASE_URL' && w.SUPABASE_ANON_KEY && w.SUPABASE_ANON_KEY !== 'YOUR_SUPABASE_ANON_KEY') {
    return { url: w.SUPABASE_URL, key: w.SUPABASE_ANON_KEY };
  }
  return null;
}

async function initSupabase() {
  cfg = loadConfig();
  if (!cfg) { renderAuth(); renderAll(); return; }
  try {
    const mod = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    supabase = mod.createClient(cfg.url, cfg.key);
    const { data } = await supabase.auth.getSession();
    session = data && data.session ? data.session : null;
    supabase.auth.onAuthStateChange((_ev, s) => { session = s; renderAuth(); loadAll(); });
    $('setup-status').textContent = 'Connected to ' + cfg.url;
  } catch (e) {
    showError('Could not load Supabase (check your connection and the Supabase URL/key in Setup). The page still loads, but sign-in and saving are unavailable until it connects. Error: ' + (e && e.message ? e.message : e));
  }
  renderAuth();
  await loadAll();
}

// ---------- Auth ----------
function renderAuth() {
  const bar = $('authbar');
  if (!supabase) { bar.innerHTML = '<span>Not connected — open the Setup tab and add your Supabase URL and anon key.</span>'; return; }
  if (session && session.user) {
    bar.innerHTML = '<span>Signed in as ' + esc(session.user.email || '') + '</span> <button id="logout-btn" class="secondary" style="padding:6px 10px">Log out</button>';
    $('logout-btn').onclick = async () => { await supabase.auth.signOut(); session = null; holdingsQuotes = {}; holdingsQuotesAsOf = null; Object.assign(state, { expenses: [], incomes: [], gains: [], goals: [], reports: [], settings: null, holdings: [] }); $('report-view-card').hidden = true; $('report-view').innerHTML = ''; $('report-view-title').textContent = ''; renderAuth(); renderAll(); };
  } else {
    bar.innerHTML = '<input id="auth-email" type="email" placeholder="Email" style="max-width:200px;padding:6px 8px">' +
      '<input id="auth-password" type="password" placeholder="Password" style="max-width:160px;padding:6px 8px">' +
      '<button id="login-btn" style="padding:6px 10px">Log in</button>' +
      '<button id="signup-btn" class="secondary" style="padding:6px 10px">Sign up</button>' +
      '<span>Each person makes their own account — you only ever see your own data.</span>';
    $('login-btn').onclick = doAuth.bind(null, 'login');
    $('signup-btn').onclick = doAuth.bind(null, 'signup');
  }
}
async function doAuth(mode) {
  showError('');
  const email = ($('auth-email').value || '').trim();
  const password = $('auth-password').value || '';
  if (!email || !password) { showError('Enter an email and password first.'); return; }
  let data, error;
  try {
    // Call the auth methods directly on supabase.auth — do not pull them
    // into a separate variable first, or they lose their context and fail
    // silently with no error shown.
    if (mode === 'signup') ({ data, error } = await supabase.auth.signUp({ email, password }));
    else ({ data, error } = await supabase.auth.signInWithPassword({ email, password }));
  } catch (e) { showError(e && e.message ? e.message : String(e)); return; }
  if (error) { showError(error.message); return; }
  if (mode === 'signup' && data && data.user && !data.session) {
    showNotice('Account created — check your email to confirm it, then log in. (If email confirmation is off in Supabase Auth settings, you can log in right away.)');
  }
  session = data.session || session;
  renderAuth(); await loadAll();
}

// ---------- Data ----------
async function loadAll() {
  if (!supabase || !session) { renderAll(); return; }
  const uid = session.user.id;
  const [ex, inc, gn, gl, rp, st, hd] = await Promise.all([
    supabase.from('expenses').select('*').eq('user_id', uid).order('date', { ascending: false }),
    supabase.from('incomes').select('*').eq('user_id', uid).order('date', { ascending: false }),
    supabase.from('daily_gains').select('*').eq('user_id', uid).order('date', { ascending: false }),
    supabase.from('goals').select('*').eq('user_id', uid).order('created_at', { ascending: true }),
    supabase.from('reports').select('*').eq('user_id', uid).order('generated_at', { ascending: false }),
    supabase.from('settings').select('*').eq('user_id', uid).maybeSingle(),
    supabase.from('holdings').select('*').eq('user_id', uid).order('ticker', { ascending: true }),
  ]);
  const firstErr = [ex, inc, gn, gl, rp, st, hd].find((r) => r.error);
  if (firstErr) { showError('Could not load your data: ' + firstErr.error.message + ' — did you run supabase/schema.sql in your Supabase project? (Re-run the whole file after the holdings update.)'); }
  state.expenses = ex.data || []; state.incomes = inc.data || []; state.gains = gn.data || [];
  state.goals = gl.data || []; state.reports = rp.data || []; state.settings = st.data || null;
  state.holdings = hd.data || [];
  renderAll();
}
function needLogin() { if (!supabase) { showError('Connect Supabase first — see the Setup tab.'); return true; } if (!session) { showError('Log in (or sign up) first — your data is yours only.'); return true; } return false; }
async function insertRow(table, row) {
  if (needLogin()) return null;
  const { data, error } = await supabase.from(table).insert({ ...row, user_id: session.user.id }).select().single();
  if (error) { showError(error.message); return null; }
  return data;
}
async function deleteRow(table, id) {
  if (needLogin()) return;
  const { error } = await supabase.from(table).delete().eq('id', id).eq('user_id', session.user.id);
  if (error) showError(error.message); else await loadAll();
}

// ---------- Calculations ----------
function inMonth(rows, k) { return rows.filter((r) => monthKey(r.date) === k); }
function inYear(rows, y) { return rows.filter((r) => (r.date || '').slice(0, 4) === String(y)); }
function sum(rows) { return rows.reduce((a, r) => a + (Number(r.amount) || 0), 0); }
function expenseTotals(rows) {
  const inv = rows.filter((r) => r.kind === 'investment');
  const ex = rows.filter((r) => r.kind !== 'investment');
  return { total: sum(rows), ex: sum(ex), invested: sum(inv), gas: sum(ex.filter((r) => (r.category || '').toLowerCase() === 'gas')) };
}
// Monthly income: undated income (date_known=false) dated in this month
// must NOT produce a monthly figure — show a dash instead.
function monthlyIncome(k) {
  const rows = inMonth(state.incomes, k);
  const undated = rows.filter((r) => r.date_known === false);
  if (undated.length) return { value: null, undated: true, total: sum(rows) };
  return { value: sum(rows), undated: false, total: sum(rows) };
}
function keptForMonth(k) {
  const inc = monthlyIncome(k);
  const ex = expenseTotals(inMonth(state.expenses, k));
  if (inc.value === null) return { kept: null, income: null, spent: ex.ex, invested: ex.invested, undated: true };
  return { kept: inc.value - ex.ex, income: inc.value, spent: ex.ex, invested: ex.invested, undated: false };
}
function ytdTotals() {
  const y = new Date().getFullYear();
  const ex = expenseTotals(inYear(state.expenses, y));
  const inc = sum(inYear(state.incomes, y)); // YTD includes undated income, as recorded
  const gains = sum(inYear(state.gains, y));
  return { income: inc, spent: ex.ex, invested: ex.invested, gas: ex.gas, kept: inc - ex.ex, gains };
}
function allTimeTotals() {
  const ex = expenseTotals(state.expenses);
  const inc = sum(state.incomes);
  return { income: inc, spent: ex.ex, invested: ex.invested, kept: inc - ex.ex };
}
function monthKeys() {
  const keys = new Set();
  [...state.expenses, ...state.incomes, ...state.gains].forEach((r) => { if (r.date) keys.add(monthKey(r.date)); });
  return [...keys].sort().reverse();
}

// ---------- Rendering ----------
function renderAll() {
  renderOverview(); renderSpending(); renderPortfolio(); renderIncome(); renderGoals(); renderReportsList();
}
// % gain for a month, from the saved month-start value. Null when no
// month-start value is saved for that month, so callers show nothing
// instead of inventing a number.
function monthStartPct(k) {
  if (!state.settings || !state.settings.month_start_date) return null;
  if (monthKey(state.settings.month_start_date) !== k) return null;
  const ms = Number(state.settings.month_start_value || 0);
  if (!ms) return null;
  return sum(inMonth(state.gains, k)) / ms * 100;
}
function renderOverview() {
  const monthInput = $('overview-month');
  if (!monthInput.value) monthInput.value = new Date().toISOString().slice(0, 7);
  const k = monthInput.value;
  $('overview-period').textContent = monthLabel(k);
  const m = keptForMonth(k);
  $('ov-kept').textContent = m.kept === null ? '— / income dates not tracked' : money(m.kept);
  $('ov-income').textContent = m.income === null ? '— / income dates not tracked' : money(m.income);
  $('ov-spent').textContent = money(m.spent);
  $('ov-invested').textContent = money(m.invested);
  $('ov-gas').textContent = money(expenseTotals(inMonth(state.expenses, k)).gas);
  const gk = sum(inMonth(state.gains, k));
  const gp = monthStartPct(k);
  $('ov-portfolio').textContent = (gk >= 0 ? '+' : '−') + money(Math.abs(gk)).slice(1) + (gp === null ? '' : ' (' + gp.toFixed(2) + '%)');
  const y = ytdTotals();
  $('ytd-income').textContent = money(y.income); $('ytd-spent').textContent = money(y.spent);
  $('ytd-invested').textContent = money(y.invested); $('ytd-kept').textContent = money(y.kept);
  $('ytd-portfolio').textContent = signed(y.gains); $('ytd-gas').textContent = money(y.gas);
  const a = allTimeTotals();
  $('alltime-pl').textContent = signed(a.kept); $('alltime-invested').textContent = money(a.invested);
  const keys = monthKeys();
  if (!keys.length) { $('month-table').innerHTML = '<p class="empty">No months yet — add spending, income, or daily gains and months will appear here.</p>'; return; }
  let html = '<table><thead><tr><th>Month</th><th class="num">Total</th><th class="num">Ex-investments</th><th class="num">Invested</th><th class="num">Gas</th><th class="num">Income</th><th class="num">Kept</th></tr></thead><tbody>';
  for (const key of keys) {
    const t = expenseTotals(inMonth(state.expenses, key));
    const mm = keptForMonth(key);
    html += '<tr><td>' + monthLabel(key) + '</td><td class="num">' + money(t.total) + '</td><td class="num">' + money(t.ex) + '</td><td class="num">' + money(t.invested) + '</td><td class="num">' + money(t.gas) + '</td><td class="num">' + (mm.income === null ? '—' : money(mm.income)) + '</td><td class="num">' + (mm.kept === null ? '—' : money(mm.kept)) + '</td></tr>';
  }
  $('month-table').innerHTML = html + '</tbody></table><p class="muted">A “—” for Income/Kept means that month has income whose earning date was not tracked, so no monthly figure is invented.</p>';
}
function periodRows(rows, period) {
  const now = new Date(); const y = now.getFullYear();
  if (period === 'ytd') return inYear(rows, y);
  // "Month" means this calendar month (1st to today), not a rolling 31 days —
  // otherwise a whole imported month stamped on its last day would leak in.
  if (period === 'month') return rows.filter((r) => monthKey(r.date) === now.toISOString().slice(0, 7));
  const days = { week: 7, quarter: 92, '6mo': 183, year: 365 }[period] || 31;
  const cut = new Date(now.getTime() - days * 86400000).toISOString().slice(0, 10);
  return rows.filter((r) => r.date >= cut);
}
function renderSpending() {
  const period = $('spend-period').value || 'month';
  const rows = periodRows(state.expenses, period);
  const t = expenseTotals(rows);
  $('sp-total').textContent = money(t.total); $('sp-ex').textContent = money(t.ex);
  $('sp-inv').textContent = money(t.invested); $('sp-gas').textContent = money(t.gas);
  const byCat = {};
  rows.filter((r) => r.kind !== 'investment').forEach((r) => { byCat[r.category || 'Other'] = (byCat[r.category || 'Other'] || 0) + Number(r.amount || 0); });
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  $('sp-categories').innerHTML = cats.length ? '<ul class="clean">' + cats.map(([c, v]) => '<li><span>' + esc(c) + '</span><span>' + money(v) + '</span></li>').join('') + '</ul>' : '<p class="empty">No spending yet.</p>';
  const list = [...state.expenses].sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 50);
  $('expense-list').innerHTML = list.length ? '<ul class="clean">' + list.map((r) => '<li><span>' + esc(r.date) + ' — ' + esc(r.label) + ' (' + esc(r.category || '') + (r.kind === 'investment' ? ', investment' : '') + ')</span><span>' + money(r.amount) + ' <button class="danger" data-del-exp="' + r.id + '" style="padding:2px 8px">Delete</button></span></li>').join('') + '</ul>' : '<p class="empty">No expenses yet — add your first one above.</p>';
  document.querySelectorAll('[data-del-exp]').forEach((b) => { b.onclick = () => { if (confirm('Delete this expense?')) deleteRow('expenses', b.getAttribute('data-del-exp')); }; });
}
function renderPortfolio() {
  const msEl = $('ms-saved');
  if (msEl) msEl.textContent = state.settings && state.settings.month_start_date ? 'Saved month-start: ' + monthLabel(monthKey(state.settings.month_start_date)) + ' — ' + money(Number(state.settings.month_start_value || 0)) : 'No month-start value saved yet.';
  const keys = monthKeys();
  $('gain-months').innerHTML = keys.length ? '<ul class="clean">' + keys.map((k) => {
    const rows = inMonth(state.gains, k); const total = sum(rows);
    const gp = monthStartPct(k);
    const pct = gp === null ? '' : ' (' + gp.toFixed(2) + '% of month-start value)';
    return '<li><span>' + monthLabel(k) + ' — ' + rows.length + ' day' + (rows.length === 1 ? '' : 's') + '</span><span class="' + (total >= 0 ? 'pos' : 'neg') + '">' + signed(total) + pct + '</span></li>';
  }).join('') + '</ul>' : '<p class="empty">No daily gains logged yet.</p>';
  const list = [...state.gains].sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 60);
  $('gain-list').innerHTML = list.length ? '<ul class="clean">' + list.map((r) => '<li><span>' + esc(r.date) + ' ' + (r.is_estimate ? '(estimate) ' : '') + esc(r.note || '') + '</span><span class="' + (Number(r.amount) >= 0 ? 'pos' : 'neg') + '">' + signed(Number(r.amount)) + ' <button class="danger" data-del-gain="' + r.id + '" style="padding:2px 8px">Delete</button></span></li>').join('') + '</ul>' : '<p class="empty">No daily gains yet.</p>';
  document.querySelectorAll('[data-del-gain]').forEach((b) => { b.onclick = () => { if (confirm('Delete this day?')) deleteRow('daily_gains', b.getAttribute('data-del-gain')); }; });
  const k = ($('overview-month').value || new Date().toISOString().slice(0, 7));
  const cached = benchCache[k];
  $('benchmarks').innerHTML = cached ? '<ul class="clean">' + Object.entries(cached.values).map(([s, v]) => '<li><span>' + esc(s) + '</span><span>' + (v === null ? 'unavailable' : v.toFixed(2) + '%') + '</span></li>').join('') + '</ul><p class="muted">Fetched ' + esc(cached.fetchedAt || '') + ' (this month, cached in this browser).</p>' : '<p class="empty">No benchmarks fetched yet for this month.</p>';
  renderHoldings();
  if (state.holdings.length && !holdingsQuotesLoading) {
    const missing = state.holdings.some((h) => !holdingsQuotes[(h.ticker || '').toUpperCase()]);
    if (missing) {
      holdingsQuotesLoading = true;
      fetchHoldingsQuotes().then(() => { holdingsQuotesLoading = false; renderHoldings(); });
    }
  }
}
function renderIncome() {
  const y = ytdTotals(); const a = allTimeTotals();
  $('inc-ytd').textContent = money(y.income); $('inc-spent-ytd').textContent = money(y.spent);
  $('inc-kept-ytd').textContent = money(y.kept); $('inc-pl').textContent = signed(a.kept);
  const bySrc = {};
  state.incomes.forEach((r) => { bySrc[r.source || 'Not tracked'] = (bySrc[r.source || 'Not tracked'] || 0) + Number(r.amount || 0); });
  const srcs = Object.entries(bySrc).sort((a, b) => b[1] - a[1]);
  $('inc-sources').innerHTML = srcs.length ? '<ul class="clean">' + srcs.map(([s, v]) => '<li><span>' + esc(s) + '</span><span>' + money(v) + '</span></li>').join('') + '</ul>' : '<p class="empty">No income yet.</p>';
  const list = [...state.incomes].sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 60);
  $('income-list').innerHTML = list.length ? '<ul class="clean">' + list.map((r) => '<li><span>' + esc(r.date) + (r.date_known === false ? ' (date not tracked)' : '') + ' — ' + esc(r.source || '') + '</span><span>' + money(r.amount) + ' <button class="danger" data-del-inc="' + r.id + '" style="padding:2px 8px">Delete</button></span></li>').join('') + '</ul>' : '<p class="empty">No income yet — add your first inflow above.</p>';
  document.querySelectorAll('[data-del-inc]').forEach((b) => { b.onclick = () => { if (confirm('Delete this income?')) deleteRow('incomes', b.getAttribute('data-del-inc')); }; });
}
// % complete for a goal. spend_cap reads the other way round: pct is
// "% of cap used", and over 100% means over the cap.
function goalProgress(g) {
  const target = Number(g.target_amount) || 0;
  if (!target) return { pct: null, current: 0, label: 'No target set yet.' };
  if (g.type === 'spend_cap') {
    const spent = expenseTotals(inMonth(state.expenses, new Date().toISOString().slice(0, 7))).ex;
    return { pct: spent / target * 100, current: spent, label: 'Spent ' + money(spent) + ' of your ' + money(target) + ' cap this month' };
  }
  if (g.type === 'save_for') {
    const kept = ytdTotals().kept;
    return { pct: kept / target * 100, current: kept, label: 'Kept ' + money(kept) + ' of ' + money(target) + ' so far this year' };
  }
  const inv = allTimeTotals().invested;
  return { pct: inv / target * 100, current: inv, label: 'Invested ' + money(inv) + ' of ' + money(target) + ' all time' + (g.target_date ? ' by ' + esc(g.target_date) : '') };
}
function goalCardHTML(g, preview) {
  const p = goalProgress(g);
  const pct = p.pct;
  const barPct = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const over = g.type === 'spend_cap' && pct !== null && pct > 100;
  const pctText = pct === null ? '—' : pct.toFixed(0) + '%';
  const pctLabel = g.type === 'spend_cap' ? pctText + ' of cap used' : pctText + ' complete';
  return '<div class="goal-card">' +
    '<div class="goal-head"><strong>' + esc(g.title || 'Untitled goal') + '</strong><span class="goal-pct' + (over ? ' neg' : '') + '">' + esc(pctLabel) + '</span></div>' +
    '<div class="progress"><div class="progress-fill' + (over ? ' over' : '') + '" style="width:' + barPct + '%"></div></div>' +
    '<p class="muted">' + esc(p.label) + (over ? ' — over your cap by ' + money(p.current - Number(g.target_amount)) + '.' : '') + '</p>' +
    (preview ? '' : '<p><button class="danger" data-del-goal="' + g.id + '" style="padding:2px 8px">Delete</button></p>') +
    '</div>';
}
function renderGoals() {
  $('goal-list').innerHTML = state.goals.length ? state.goals.map((g) => goalCardHTML(g, false)).join('') : '<p class="empty">No goals yet — add your first one above.</p>';
  document.querySelectorAll('[data-del-goal]').forEach((b) => { b.onclick = () => { if (confirm('Delete this goal?')) deleteRow('goals', b.getAttribute('data-del-goal')); }; });
}
function goalType() {
  const r = document.querySelector('input[name="goal-type"]:checked');
  return r ? r.value : 'spend_cap';
}
// The date field only applies to invest-by goals — hide it otherwise.
function syncGoalForm() {
  $('goal-date-wrap').hidden = goalType() !== 'invest_by';
}
// Live preview of the goal card (with its % complete) as the form is filled in.
function updateGoalPreview() {
  const el = $('goal-preview');
  if (!el) return;
  const amount = Number($('goal-amount').value) || 0;
  if (!amount) { el.innerHTML = '<p class="muted">Fill in an amount to see how this goal would track.</p>'; return; }
  el.innerHTML = '<p class="muted">Preview — this is how it will track:</p>' + goalCardHTML({ type: goalType(), title: ($('goal-title').value || '').trim(), target_amount: amount, target_date: $('goal-date').value || null }, true);
}
// The Coach suggests numbers only — never a canned goal title. Tapping one
// fills the form (type, amount, date) and leaves the name blank for the
// user to write in their own words; nothing is created until they add it.
function coachSuggestions() {
  const y = ytdTotals();
  const months = monthKeys().filter((k) => k.startsWith(String(new Date().getFullYear())));
  const avgs = months.map((k) => expenseTotals(inMonth(state.expenses, k)).ex);
  const avg = avgs.length ? avgs.reduce((a, b) => a + b, 0) / avgs.length : 0;
  const recent = avgs.slice(0, 3);
  const recentAvg = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length : 0;
  const out = [];
  if (avg > 0) out.push({ type: 'spend_cap', amount: Math.max(0, Math.floor(recentAvg / 50) * 50), date: null, label: 'Monthly spending cap of ' + money(Math.max(0, Math.floor(recentAvg / 50) * 50)), why: 'Your average ex-investment spending is ' + money(avg) + '/month' + (recent.length ? ', and ' + money(recentAvg) + '/month over the last ' + recent.length + ' month(s)' : '') + '. This cap is the recent average rounded down to the nearest $50.' });
  if (y.kept > 0) out.push({ type: 'save_for', amount: Math.max(0, Math.floor(y.kept / 100) * 100), date: null, label: 'Keep ' + money(Math.max(0, Math.floor(y.kept / 100) * 100)) + ' this year', why: 'You kept ' + money(y.kept) + ' so far this year (income − spending ex-investments). Keeping that much again is the same pace you already kept.' });
  if (y.invested > 0 || allTimeTotals().invested > 0) out.push({ type: 'invest_by', amount: Math.max(0, Math.floor((allTimeTotals().invested + y.invested) / 100) * 100), date: null, label: 'Reach ' + money(Math.max(0, Math.floor((allTimeTotals().invested + y.invested) / 100) * 100)) + ' invested', why: 'You have invested ' + money(allTimeTotals().invested) + ' all time and ' + money(y.invested) + ' this year. This target is roughly where you land if you keep this year\'s pace.' });
  return out;
}
function renderCoach() {
  const s = coachSuggestions();
  $('coach').innerHTML = s.length ? '<ul class="clean">' + s.map((x, i) => '<li><span><strong>' + esc(x.label) + '</strong><br><span class="muted">' + esc(x.why) + '</span></span><span><button data-coach-add="' + i + '">Use this</button></span></li>').join('') + '</ul>' : '<p class="empty">Add some spending and income first — the coach needs your numbers before it can suggest anything.</p>';
  document.querySelectorAll('[data-coach-add]').forEach((b) => { b.onclick = () => {
    const x = coachSuggestions()[Number(b.getAttribute('data-coach-add'))];
    if (!x) return;
    const radio = document.querySelector('input[name="goal-type"][value="' + x.type + '"]');
    if (radio) radio.checked = true;
    $('goal-amount').value = x.amount;
    $('goal-date').value = x.date || '';
    $('goal-title').value = '';
    syncGoalForm(); updateGoalPreview();
    showNotice('Filled in the numbers below — name the goal in your own words, then add it.');
    $('goal-title').focus();
    document.querySelector('#tab-goals .card').scrollIntoView({ behavior: 'smooth' });
  }; });
}
function renderReportsList() {
  if (!session) { $('report-view-card').hidden = true; $('report-view').innerHTML = ''; $('report-view-title').textContent = ''; }
  $('report-list').innerHTML = state.reports.length ? '<ul class="clean">' + state.reports.map((r) => '<li><span>' + esc(r.period_label || r.period) + ' — ' + esc((r.generated_at || '').slice(0, 10)) + '</span><span><button class="secondary" data-open-report="' + r.id + '" style="padding:2px 8px">Open</button> <button class="danger" data-del-report="' + r.id + '" style="padding:2px 8px">Delete</button></span></li>').join('') + '</ul>' : '<p class="empty">No reports saved yet.</p>';
  document.querySelectorAll('[data-open-report]').forEach((b) => { b.onclick = () => { const r = state.reports.find((x) => x.id === b.getAttribute('data-open-report')); if (r) showReport(r.period_label || r.period, r.summary || {}); }; });
  document.querySelectorAll('[data-del-report]').forEach((b) => { b.onclick = () => { if (confirm('Delete this report?')) deleteRow('reports', b.getAttribute('data-del-report')); }; });
}
// ---------- Reports — written like Chase's 12-month review ----------
// buildReportDetail turns a period's rows into the full written analysis:
// monthly averages, month-by-month breakdown, the four "Patterns,
// explanations & ways to save" sections, six practical recommendations,
// and a bottom line. Every sentence carries real numbers from the rows
// passed in; a section with nothing material to say says so in one short
// sentence instead of inventing content. Pure function of its arguments
// (plus the money/monthLabel helpers), so it can be tested against real
// figures. incomeValue is null when the period's income dates were not
// tracked, in which case kept is null too and no monthly income figure
// is invented.
function buildReportDetail(expRows, incRows, gainRows, incomeValue, incomeKnown) {
  const listJoin = (parts) => parts.length <= 1 ? parts.join('') : parts.length === 2 ? parts[0] + ' and ' + parts[1] : parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
  const t = expenseTotals(expRows);
  const gains = sum(gainRows);
  const kept = incomeKnown ? incomeValue - t.ex : null;
  const mkeys = [...new Set([...expRows, ...incRows, ...gainRows].map((r) => monthKey(r.date)).filter(Boolean))].sort();
  const months = mkeys.map((k) => {
    const m = expenseTotals(inMonth(expRows, k));
    return { key: k, label: monthLabel(k), total: m.total, invested: m.invested, ex: m.ex, gas: m.gas };
  });
  const n = months.length || 1;
  const avg = { total: t.total / n, invested: t.invested / n, ex: t.ex / n, gas: t.gas / n };
  const invPct = t.total > 0 ? t.invested / t.total * 100 : 0;
  if (!expRows.length && !incRows.length && !gainRows.length) {
    return { averages: avg, months, note: '', totals: { total: 0, ex: 0, invested: 0, gas: 0, income: incomeValue, kept, gains },
      sections: [{ heading: 'Nothing to analyse yet', body: 'No spending, income, or gains in this period yet — add some entries first.' }],
      recommendations: ['Add some entries first — there is nothing to analyse yet.'],
      bottomLine: 'Nothing recorded in this period yet.' };
  }
  // Biggest category (non-investment rows) and largest single expense.
  const catTotals = {};
  expRows.filter((r) => r.kind !== 'investment').forEach((r) => { const c = r.category || 'Other'; catTotals[c] = (catTotals[c] || 0) + Number(r.amount || 0); });
  const cats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
  const topCat = cats.length ? cats[0] : null;
  const largest = expRows.filter((r) => r.kind !== 'investment').sort((a, b) => Number(b.amount) - Number(a.amount))[0];
  // 1. Total shaped by investing and one-time costs.
  let sec1 = 'You recorded ' + money(t.total) + ' in this period. ' + money(t.invested) + ' of that was investments — ' + invPct.toFixed(1) + '% of everything recorded — leaving ' + money(t.ex) + ' of non-investment outflow, about ' + money(avg.ex) + ' a month.';
  if (topCat) {
    sec1 += topCat[0] === 'Other'
      ? ' The biggest category was Other — ' + money(topCat[1]) + ', ' + (topCat[1] / t.ex * 100).toFixed(1) + '% of non-investment spending — which mostly means spending that was never given a category.'
      : ' The biggest category was ' + topCat[0] + ' — ' + money(topCat[1]) + ', ' + (topCat[1] / t.ex * 100).toFixed(1) + '% of non-investment spending.';
  }
  if (largest) sec1 += ' The single largest non-investment expense was ' + money(Number(largest.amount)) + ' for ' + largest.label + ' in ' + monthLabel(monthKey(largest.date)) + '.';
  // 2. Biggest months, each with its real largest items named.
  const biggest = [...months].sort((a, b) => b.total - a.total).slice(0, 3).map((m) => {
    const items = inMonth(expRows, m.key)
      .filter((r) => r.kind !== 'investment')
      .sort((a, b) => Number(b.amount) - Number(a.amount))
      .filter((r) => Number(r.amount) >= 50)
      .slice(0, 4);
    // If one item dwarfs the rest, it is the story of the month — name only it.
    let named = items;
    if (items.length > 1 && Number(items[0].amount) > 3 * Number(items[1].amount)) named = items.slice(0, 1);
    const namedSum = named.reduce((a, r) => a + Number(r.amount), 0);
    return { label: m.label, total: m.total, invested: m.invested, ex: m.ex,
      items: named.map((r) => ({ label: r.label, amount: Number(r.amount) })),
      afterItems: m.ex - namedSum };
  });
  let sec2;
  if (months.length < 2) {
    sec2 = 'Only ' + (months.length === 1 ? 'one month' : 'no months') + ' of data in this period, so there is no month-to-month comparison to make.';
  } else {
    sec2 = biggest.map((m) => {
      let s = m.label + ' — ' + money(m.total) + ': ';
      if (m.items.length) {
        s += 'unusually high because it included ' + listJoin(m.items.map((it) => money(it.amount) + ' for ' + it.label)) + (m.invested > 0 ? ' and ' + money(m.invested) + ' in investments' : '') + '. After investments, ' + m.label + ' was ' + money(m.ex) + '; after ' + (m.items.length === 1 ? 'that item' : 'those items') + ' too, it was ' + money(m.afterItems) + '.';
      } else if (m.invested > 0) {
        s += 'almost all of it was investments (' + money(m.invested) + ' of the ' + money(m.total) + '), with only ' + money(m.ex) + ' of ordinary spending — no single large purchase in the month.';
      } else {
        s += 'ordinary spending of ' + money(m.ex) + ', with no single large purchase standing out.';
      }
      return s;
    }).join(' ');
  }
  // 3. Gas.
  const gasHigh = [...months].sort((a, b) => b.gas - a.gas).slice(0, 2);
  let sec3;
  if (t.gas <= 0) {
    sec3 = 'No gas spending in this period.';
  } else {
    sec3 = 'You spent ' + money(t.gas) + ' on gas in this period, about ' + money(avg.gas) + ' a month.';
    if (months.length >= 2) sec3 += ' The highest months were ' + listJoin(gasHigh.map((m) => m.label + ' (' + money(m.gas) + ')')) + '.';
    if (months.length >= 4) {
      const half = Math.floor(months.length / 2);
      const firstAvg = months.slice(0, half).reduce((a, m) => a + m.gas, 0) / half;
      const secondAvg = months.slice(half).reduce((a, m) => a + m.gas, 0) / (months.length - half);
      if (secondAvg > firstAvg * 1.1) sec3 += ' Gas has been rising: the last ' + (months.length - half) + ' months averaged ' + money(secondAvg) + ' a month, against ' + money(firstAvg) + ' in the first ' + half + '.';
      else if (secondAvg < firstAvg * 0.9) sec3 += ' Gas has been falling: the last ' + (months.length - half) + ' months averaged ' + money(secondAvg) + ' a month, against ' + money(firstAvg) + ' in the first ' + half + '.';
      else sec3 += ' Gas has been roughly steady: the last ' + (months.length - half) + ' months averaged ' + money(secondAvg) + ' a month, against ' + money(firstAvg) + ' in the first ' + half + '.';
    }
  }
  // 4. Lowest months — the reference points for normal spending.
  const bigLabels = new Set(biggest.map((m) => m.label));
  const lowest = [...months].sort((a, b) => a.total - b.total).filter((m) => !bigLabels.has(m.label)).slice(0, 2);
  const sec4 = lowest.length
    ? 'Your lower months show what normal spending can look like. ' + listJoin(lowest.map((m) => m.label + ' was ' + money(m.total) + ' (' + money(m.ex) + ' after investments)')) + ' — ' + (lowest.length === 1 ? 'well' : 'both well') + ' under the ' + money(avg.total) + ' monthly average.'
    : 'Every month in this period was also one of the biggest, so there is no low month to use as a reference point.';
  // Recommendations — six, each grounded in this period's numbers.
  const recs = [];
  const lo = Math.floor(avg.ex / 50) * 50, hi = lo + 50;
  recs.push('Aim to keep ordinary (non-investment) spending between ' + money(lo) + ' and ' + money(hi) + ' a month. Your average over this period was ' + money(avg.ex) + ' a month.');
  const everyday = new Set(['Gas', 'Food & drink', 'Bills & insurance', 'Other']);
  const irregular = cats.filter(([c, v]) => !everyday.has(c) && v >= 200).slice(0, 3);
  if (irregular.length) {
    recs.push('Give irregular expenses their own sinking funds: you spent ' + listJoin(irregular.map(([c, v]) => money(v) + ' on ' + c)) + ' in this period. Setting aside a little each month for each would stop them landing all at once.');
  } else {
    recs.push('No single irregular category stood out in this period — no big one-off cost landed all at once.');
  }
  if (avg.gas >= 50) {
    recs.push('Track gas per fill-up: you averaged ' + money(avg.gas) + ' a month on gas, highest in ' + gasHigh[0].label + ' (' + money(gasHigh[0].gas) + '). A per-fill-up log makes it obvious when it creeps up.');
  } else if (t.gas > 0) {
    recs.push('Gas was only ' + money(t.gas) + ' in this period, about ' + money(avg.gas) + ' a month — not a big lever right now.');
  } else {
    recs.push('No gas spending in this period, so there is nothing to track there.');
  }
  const discCats = ['Cards & hobbies', 'Golf', 'Tickets & events'];
  const discTotal = discCats.reduce((a, c) => a + (catTotals[c] || 0), 0);
  const discAvg = discTotal / n;
  if (discAvg >= 20) {
    const cap = Math.max(10, Math.round(discAvg / 2 / 10) * 10);
    recs.push('Put a cap on fun spending: cards, golf, and tickets came to ' + money(discTotal) + ' in this period, about ' + money(discAvg) + ' a month. A ' + money(cap) + ' a month cap would keep it in check.');
  } else {
    recs.push('Fun spending (cards, golf, tickets) was only ' + money(discTotal) + ' in this period — no cap needed right now.');
  }
  recs.push('Keep investments out of your spending target: ' + money(t.invested) + ' of the ' + money(t.total) + ' recorded (' + invPct.toFixed(1) + '%) went to investments. A big investing month is not overspending.');
  const big = expRows.filter((r) => r.kind !== 'investment' && Number(r.amount) > 100);
  const bigSum = big.reduce((a, r) => a + Number(r.amount), 0);
  if (big.length) {
    recs.push('Plan before large purchases: you had ' + big.length + ' purchases over $100 in this period, totalling ' + money(bigSum) + '. A 48-hour pause before anything over $100 would have covered them all.');
  } else {
    recs.push('You had no purchases over $100 in this period.');
  }
  // Bottom line.
  const opp = [];
  if (t.gas > 0) opp.push({ name: 'gas', amount: t.gas });
  if (topCat && topCat[0] !== 'Other') opp.push({ name: topCat[0].toLowerCase(), amount: topCat[1] });
  if (discTotal > 0) opp.push({ name: 'fun spending (cards, golf, tickets)', amount: discTotal });
  opp.sort((a, b) => b.amount - a.amount);
  const oppText = opp.length >= 2
    ? ' The clearest opportunities are ' + opp[0].name + ' (' + money(opp[0].amount) + ') and ' + opp[1].name + ' (' + money(opp[1].amount) + ') — the two biggest places ordinary money went.'
    : opp.length === 1
      ? ' The clearest opportunity is ' + opp[0].name + ' (' + money(opp[0].amount) + ').'
      : '';
  const bottomLine = 'Bottom line: you recorded ' + money(t.total) + ' in this period, and ' + money(t.invested) + ' of it went to investments (' + invPct.toFixed(1) + '%), leaving ' + money(t.ex) + ' of ordinary spending — about ' + money(avg.ex) + ' a month.' + oppText;
  // Calculation note, calling out unusual single items by name and amount.
  const unusual = expRows.filter((r) => r.kind !== 'investment' && Number(r.amount) >= 500).sort((a, b) => Number(b.amount) - Number(a.amount));
  let note = 'How this is counted: "Total recorded" includes investment transfers. "Ex-investment" is total recorded minus investments. Gas is counted inside ex-investment spending.';
  if (unusual.length) note += ' ' + unusual.map((r) => monthLabel(monthKey(r.date)) + ' includes ' + money(Number(r.amount)) + ' for ' + r.label + '.').join(' ');
  return { averages: avg, months, note, totals: { total: t.total, ex: t.ex, invested: t.invested, gas: t.gas, income: incomeValue, kept, gains },
    sections: [
      { heading: 'Your total is heavily influenced by investing and one-time costs', body: sec1 },
      { heading: 'The biggest months have identifiable explanations', body: sec2 },
      { heading: 'Gas is a meaningful recurring category', body: sec3 },
      { heading: 'Your lower months show what normal spending can look like', body: sec4 },
    ],
    recommendations: recs, bottomLine };
}
function showReport(title, s) {
  $('report-view-card').hidden = false;
  $('report-view-title').textContent = title;
  let html = '<div class="grid">' +
    '<div class="stat"><div class="label">Total spent</div><div class="value">' + money(s.total || 0) + '</div></div>' +
    '<div class="stat"><div class="label">Ex-investments</div><div class="value">' + money(s.ex || 0) + '</div></div>' +
    '<div class="stat"><div class="label">Invested</div><div class="value">' + money(s.invested || 0) + '</div></div>' +
    '<div class="stat"><div class="label">Income</div><div class="value">' + (s.income === null || s.income === undefined ? '— / dates not tracked' : money(s.income)) + '</div></div>' +
    '<div class="stat"><div class="label">Kept</div><div class="value">' + (s.kept === null || s.kept === undefined ? '— / dates not tracked' : money(s.kept)) + '</div></div>' +
    '<div class="stat"><div class="label">Portfolio gain/loss</div><div class="value">' + signed(s.gains || 0) + '</div></div></div>';
  const d = s.detail;
  if (d) {
    html += '<h3>Monthly averages</h3><table><thead><tr><th>Average monthly total</th><th>Average monthly investments</th><th>Average monthly spending ex-investments</th><th>Average monthly gas</th></tr></thead><tbody><tr><td class="num">' + money(d.averages.total) + '</td><td class="num">' + money(d.averages.invested) + '</td><td class="num">' + money(d.averages.ex) + '</td><td class="num">' + money(d.averages.gas) + '</td></tr></tbody></table>';
    html += '<h3>Month-by-month breakdown</h3><table><thead><tr><th>Month</th><th class="num">Total recorded</th><th class="num">Investments</th><th class="num">Ex-investment</th><th class="num">Gas</th></tr></thead><tbody>' +
      d.months.map((m) => '<tr><td>' + esc(m.label) + '</td><td class="num">' + money(m.total) + '</td><td class="num">' + money(m.invested) + '</td><td class="num">' + money(m.ex) + '</td><td class="num">' + money(m.gas) + '</td></tr>').join('') +
      '<tr><td><strong>' + (d.months.length > 1 ? d.months.length + '-month total' : 'Total') + '</strong></td><td class="num"><strong>' + money(d.totals.total) + '</strong></td><td class="num"><strong>' + money(d.totals.invested) + '</strong></td><td class="num"><strong>' + money(d.totals.ex) + '</strong></td><td class="num"><strong>' + money(d.totals.gas) + '</strong></td></tr>' +
      '</tbody></table>';
    if (d.note) html += '<p class="muted">' + esc(d.note) + '</p>';
    html += '<h3>Patterns, explanations &amp; ways to save</h3><p class="muted">What the numbers suggest</p>';
    d.sections.forEach((sec, i) => { html += '<h4>' + (i + 1) + '. ' + esc(sec.heading) + '</h4><p>' + esc(sec.body) + '</p>'; });
    html += '<h3>Practical recommendations</h3><ul>' + d.recommendations.map((r) => '<li>' + esc(r) + '</li>').join('') + '</ul>';
    html += '<p>' + esc(d.bottomLine) + '</p>';
  } else {
    // Reports saved before this rewrite only stored a short patterns string.
    html += '<h3>Patterns</h3><p>' + esc(s.patterns || 'No patterns yet — add more entries and the next report will have more to say.') + '</p>';
  }
  $('report-view').innerHTML = html;
  $('report-view-card').scrollIntoView({ behavior: 'smooth' });
}

// ---------- Benchmarks ----------
// Tries the Cloudflare Function (/api/benchmarks) first — it fetches Yahoo
// server-side, so the browser CORS block doesn't apply, and it uses the true
// month-start base (last close before the 1st). Falls back to the old direct
// Yahoo call from the browser if the function is ever unavailable.
async function fetchBenchmarks() {
  const k = ($('overview-month').value || new Date().toISOString().slice(0, 7));
  const btn = $('fetch-benchmarks'); btn.disabled = true; btn.textContent = 'Fetching…';
  const symbols = { VOO: 'VOO', Dow: 'DIA', Nasdaq: '^IXIC', QQQ: 'QQQ' };
  const values = {}; let anyOk = false; const failures = [];
  let viaServer = false; let asOf = null;
  try {
    const res = await fetch('/api/benchmarks?month=' + encodeURIComponent(k));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json || !json.values) throw new Error('bad response');
    viaServer = true; asOf = json.asOf || null;
    for (const label of Object.keys(symbols)) {
      const v = json.values[label];
      if (typeof v === 'number') { values[label] = v; anyOk = true; }
      else { values[label] = null; failures.push(label); }
    }
  } catch (e) {
    for (const [label, sym] of Object.entries(symbols)) {
      try {
        const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?range=1mo&interval=1d');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await res.json();
        const closes = (json.chart && json.chart.result && json.chart.result[0] && json.chart.result[0].indicators && json.chart.result[0].indicators.quote && json.chart.result[0].indicators.quote[0].close || []).filter((v) => typeof v === 'number');
        if (closes.length < 2) throw new Error('not enough data');
        values[label] = (closes[closes.length - 1] / closes[0] - 1) * 100; anyOk = true;
      } catch (e2) { values[label] = null; failures.push(label); }
    }
  }
  btn.disabled = false; btn.textContent = 'Fetch benchmarks for this month';
  if (!anyOk) {
    $('benchmark-note').textContent = 'Benchmark fetch failed in this browser (Yahoo Finance blocked the request — this is a provider/CORS limitation, not a Stack error). No benchmark numbers are shown, and none were invented. Try again later, or check VOO / DIA / ^IXIC / QQQ returns for the month yourself.';
    return;
  }
  benchCache[k] = { values, fetchedAt: new Date().toISOString().slice(0, 10) };
  try { localStorage.setItem('stack_benchmarks', JSON.stringify(benchCache)); } catch (e) {}
  if (failures.length) $('benchmark-note').textContent = 'Fetched ' + (Object.keys(values).length - failures.length) + ' of 4 benchmarks. Unavailable: ' + failures.join(', ') + ' (provider blocked that request — nothing was invented for it).';
  else if (viaServer && asOf) $('benchmark-note').textContent = 'Benchmarks through ' + asOf + ' (fetched via Stack server).';
  else $('benchmark-note').textContent = '';
  renderPortfolio();
}

// ---------- Holdings ----------
// Prices come from the /api/holdings Cloudflare Function (Yahoo server-side).
// Falls back to a direct-browser Yahoo chart call if the function is ever
// unavailable. A ticker that does not resolve comes back null — never an
// invented price — and the app says so instead of saving it.
let holdingsQuotesUnreachable = false;
async function fetchHoldingsQuotes(symbols) {
  const syms = [...new Set((symbols || state.holdings.map((h) => (h.ticker || '').toUpperCase())).filter(Boolean))];
  if (!syms.length) return {};
  let out = null;
  holdingsQuotesUnreachable = false;
  try {
    const res = await fetch('/api/holdings?symbols=' + encodeURIComponent(syms.join(',')));
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json || !json.quotes) throw new Error('bad response');
    out = json.quotes;
    if (json.asOf) holdingsQuotesAsOf = json.asOf;
    holdingsQuotesUnreachable = !!json.unreachable;
  } catch (e) {
    out = {};
    let failed = 0;
    for (const sym of syms) {
      try {
        const period1 = Math.floor(Date.now() / 1000) - 10 * 86400;
        const period2 = Math.floor(Date.now() / 1000);
        const res = await fetch('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?period1=' + period1 + '&period2=' + period2 + '&interval=1d');
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await res.json();
        const result = json.chart && json.chart.result && json.chart.result[0];
        const times = (result && result.timestamp) || [];
        const closes = (result && result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
        const points = times.map((t, i) => ({ t, c: closes[i] })).filter((p) => typeof p.c === 'number');
        if (points.length < 2) { out[sym] = null; continue; }
        const last = points[points.length - 1], prev = points[points.length - 2];
        out[sym] = { price: last.c, prevClose: prev.c, change: last.c - prev.c, changePct: (last.c / prev.c - 1) * 100 };
      } catch (e2) { out[sym] = null; failed++; }
    }
    holdingsQuotesAsOf = todayISO();
    holdingsQuotesUnreachable = failed === syms.length;
  }
  holdingsQuotes = { ...holdingsQuotes, ...out };
  return holdingsQuotes;
}
function holdingsDayChange() {
  let value = 0, change = 0, ok = false;
  for (const h of state.holdings) {
    const q = holdingsQuotes[(h.ticker || '').toUpperCase()];
    if (!q) continue;
    const shares = Number(h.shares) || 0;
    value += shares * q.price;
    change += shares * q.change;
    ok = true;
  }
  if (!ok) return null;
  const prevValue = value - change;
  return { value, change, changePct: prevValue !== 0 ? change / prevValue * 100 : null };
}
function renderHoldings() {
  const el = $('holdings-list');
  if (!el) return;
  if (!state.holdings.length) {
    el.innerHTML = '<p class="empty">No holdings yet — add your first stock above.</p>';
    $('holdings-total').innerHTML = '';
    return;
  }
  let html = '<table><thead><tr><th>Ticker</th><th class="num">Shares</th><th class="num">Price</th><th class="num">Value</th><th class="num">Today</th><th></th></tr></thead><tbody>';
  for (const h of state.holdings) {
    const q = holdingsQuotes[(h.ticker || '').toUpperCase()];
    const shares = Number(h.shares) || 0;
    const value = q ? shares * q.price : null;
    const chg = q ? shares * q.change : null;
    html += '<tr><td><strong>' + esc(h.ticker) + '</strong></td><td class="num">' + shares + '</td>' +
      '<td class="num">' + (q ? money(q.price) : '—') + '</td>' +
      '<td class="num">' + (value === null ? '—' : money(value)) + '</td>' +
      '<td class="num ' + (chg === null ? '' : chg >= 0 ? 'pos' : 'neg') + '">' + (chg === null ? 'price unavailable' : signed(chg) + ' (' + (q.changePct >= 0 ? '+' : '') + q.changePct.toFixed(2) + '%)') + '</td>' +
      '<td><button class="danger" data-del-holding="' + h.id + '" style="padding:2px 8px">Remove</button></td></tr>';
  }
  el.innerHTML = html + '</tbody></table>';
  const d = holdingsDayChange();
  $('holdings-total').innerHTML = d === null
    ? '<p class="muted">Prices not loaded yet — tap Refresh prices. A ticker that cannot be found on Yahoo shows as unavailable, never as a made-up price.</p>'
    : '<p><strong>Holdings total: ' + money(d.value) + '</strong> — today ' + signed(d.change) + (d.changePct === null ? '' : ' (' + (d.changePct >= 0 ? '+' : '') + d.changePct.toFixed(2) + '%)') + (holdingsQuotesAsOf ? ' · prices through ' + esc(holdingsQuotesAsOf) : '') + '</p>';
  document.querySelectorAll('[data-del-holding]').forEach((b) => { b.onclick = () => { if (confirm('Remove this holding?')) deleteRow('holdings', b.getAttribute('data-del-holding')); }; });
}
async function saveHoldingsAsGain() {
  if (needLogin()) return;
  const d = holdingsDayChange();
  if (d === null) { showError('No prices loaded yet — tap Refresh prices first.'); return; }
  const { error } = await supabase.from('daily_gains').upsert(
    { user_id: session.user.id, date: todayISO(), amount: +d.change.toFixed(2), note: 'From holdings', is_estimate: false },
    { onConflict: 'user_id,date' });
  if (error) showError(error.message);
  else { showNotice("Saved today's gain from holdings: " + signed(d.change) + '. Re-saving updates the same day, never duplicates it.'); await loadAll(); }
}

// ---------- CSV import ----------
function parseCSV(text) {
  const rows = []; let row = []; let field = ''; let quoted = false;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; }
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') pushField();
    else if (c === '\n') pushRow();
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) pushRow();
  return rows.filter((r) => r.some((v) => String(v).trim() !== ''));
}
function csvBool(v, def) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'true' || s === 'yes' || s === '1') return true;
  if (s === 'false' || s === 'no' || s === '0' || s === '') return def;
  return def;
}
async function runImport() {
  if (needLogin()) return;
  const file = $('import-file').files && $('import-file').files[0];
  if (!file) { showError('Choose a CSV file first.'); return; }
  const type = $('import-type').value;
  const table = type === 'expenses' ? 'expenses' : type === 'incomes' ? 'incomes' : 'daily_gains';
  $('import-result').textContent = 'Reading ' + file.name + '…';
  let text;
  try { text = await file.text(); } catch (e) { showError('Could not read that file: ' + (e && e.message ? e.message : e)); return; }
  const parsed = parseCSV(text);
  if (parsed.length < 2) { showError('That file has no data rows — it needs a header row plus at least one data row.'); return; }
  const headers = parsed[0].map((h) => String(h).trim().toLowerCase());
  const idx = (name) => headers.indexOf(name);
  const rows = [];
  const skipped = [];
  for (let i = 1; i < parsed.length; i++) {
    const r = parsed[i];
    const get = (name) => { const j = idx(name); return j >= 0 ? String(r[j] == null ? '' : r[j]).trim() : ''; };
    const date = get('date');
    const amount = Number(get('amount'));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isFinite(amount)) { skipped.push(i + 1); continue; }
    if (type === 'expenses') {
      const kind = get('kind') === 'investment' ? 'investment' : 'expense';
      rows.push({ user_id: session.user.id, date, label: get('label'), amount, category: get('category') || 'Other', kind });
    } else if (type === 'incomes') {
      rows.push({ user_id: session.user.id, date, amount, source: get('source') || 'Not tracked', note: get('note'), date_known: csvBool(get('date_known'), true) });
    } else {
      rows.push({ user_id: session.user.id, date, amount, note: get('note'), is_estimate: csvBool(get('is_estimate'), false) });
    }
  }
  if (!rows.length) { showError('No usable rows in that file — check the header names and that dates look like YYYY-MM-DD and amounts are numbers.'); return; }
  let imported = 0; let failed = 0; let firstError = '';
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    try {
      let res;
      if (type === 'daily_gains') res = await supabase.from(table).upsert(batch, { onConflict: 'user_id,date' });
      else res = await supabase.from(table).insert(batch);
      if (res.error) { failed += batch.length; if (!firstError) firstError = res.error.message; }
      else imported += batch.length;
    } catch (e) { failed += batch.length; if (!firstError) firstError = e && e.message ? e.message : String(e); }
  }
  const msg = 'Imported ' + imported + ' of ' + rows.length + ' rows from ' + file.name + '.' +
    (skipped.length ? ' Skipped ' + skipped.length + ' row(s) with a bad date or amount (file line ' + skipped.slice(0, 5).join(', ') + ').' : '') +
    (failed ? ' Failed: ' + failed + '. ' + firstError : '') +
    (type !== 'daily_gains' ? ' Do not import the same file again — expenses and income would duplicate.' : ' Re-importing daily gains updates the same date instead of duplicating it.');
  $('import-result').textContent = msg;
  if (failed) showError(msg); else showNotice(msg);
  await loadAll();
}

// ---------- Forms ----------
function bindForms() {
  $('expense-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const row = await insertRow('expenses', { date: $('exp-date').value, label: $('exp-label').value.trim(), amount: Number($('exp-amount').value), kind: $('exp-kind').value, category: $('exp-category').value });
    if (row) { e.target.reset(); $('exp-date').value = todayISO(); await loadAll(); }
  });
  $('income-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const known = $('inc-date-known').checked;
    const row = await insertRow('incomes', { date: $('inc-date').value || todayISO(), amount: Number($('inc-amount').value), source: $('inc-source').value, note: '', date_known: known });
    if (row) { e.target.reset(); $('inc-date').value = todayISO(); $('inc-date-known').checked = true; await loadAll(); }
  });
  $('gain-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const row = await insertRow('daily_gains', { date: $('gain-date').value, amount: Number($('gain-amount').value), note: $('gain-note').value.trim(), is_estimate: $('gain-estimate').value === 'yes' });
    if (row) { e.target.reset(); $('gain-date').value = todayISO(); await loadAll(); }
  });
  $('holding-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (needLogin()) return;
    const ticker = ($('holding-ticker').value || '').trim().toUpperCase();
    const shares = Number($('holding-shares').value);
    if (!/^[A-Z0-9.\-^]{1,12}$/.test(ticker)) { showError('That ticker does not look right — use the stock symbol, e.g. VOO.'); return; }
    if (!isFinite(shares) || shares <= 0) { showError('Shares must be a number above 0 — fractions like 0.56 are fine.'); return; }
    // Check the ticker resolves on Yahoo before saving it.
    const quotes = await fetchHoldingsQuotes([ticker]);
    if (!quotes[ticker]) {
      if (holdingsQuotesUnreachable) {
        // Yahoo itself could not be reached — save it unchecked rather than
        // wrongly rejecting a good ticker; the price is checked on refresh.
        showNotice('Could not reach Yahoo Finance to verify ' + ticker + ' right now, so it was saved unchecked — the price will be checked on the next refresh. If the ticker is wrong it will show as unavailable.');
      } else {
        showError(ticker + ' did not resolve on Yahoo Finance — check the symbol and try again. Nothing was saved.');
        return;
      }
    }
    const { error } = await supabase.from('holdings').upsert({ user_id: session.user.id, ticker, shares }, { onConflict: 'user_id,ticker' });
    if (error) showError(error.message);
    else { showNotice(ticker + ' saved — ' + shares + ' shares.'); e.target.reset(); await loadAll(); }
  });
  $('holdings-refresh').onclick = async () => { await fetchHoldingsQuotes(); renderHoldings(); };
  $('holdings-save-gain').onclick = saveHoldingsAsGain;
  $('goal-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const row = await insertRow('goals', { type: goalType(), title: $('goal-title').value.trim(), target_amount: Number($('goal-amount').value), target_date: goalType() === 'invest_by' ? ($('goal-date').value || null) : null });
    if (row) { e.target.reset(); syncGoalForm(); await loadAll(); }
  });
  document.querySelectorAll('input[name="goal-type"]').forEach((r) => { r.addEventListener('change', () => { syncGoalForm(); updateGoalPreview(); }); });
  ['goal-title', 'goal-amount', 'goal-date'].forEach((id) => { $(id).addEventListener('input', updateGoalPreview); });
  $('monthstart-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (needLogin()) return;
    const val = { user_id: session.user.id, month_start_date: $('ms-date').value + '-01', month_start_value: Number($('ms-value').value) };
    const { error } = await supabase.from('settings').upsert(val, { onConflict: 'user_id' });
    if (error) showError(error.message); else { showNotice('Month-start value saved.'); await loadAll(); }
  });
  $('report-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const period = $('report-period').value;
    const month = $('report-month').value || new Date().toISOString().slice(0, 7);
    let rows, label;
    if (period === 'monthly') { rows = { ex: inMonth(state.expenses, month), inc: inMonth(state.incomes, month), gn: inMonth(state.gains, month) }; label = 'Monthly report — ' + monthLabel(month); }
    else { const days = { weekly: 7, '3mo': 92, '6mo': 183, '12mo': 365 }[period]; const cut = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10); rows = { ex: state.expenses.filter((r) => r.date >= cut), inc: state.incomes.filter((r) => r.date >= cut), gn: state.gains.filter((r) => r.date >= cut) }; label = ({ weekly: 'Weekly', '3mo': '3-month', '6mo': '6-month', '12mo': '12-month' })[period] + ' report — to ' + todayISO(); }
    const t = expenseTotals(rows.ex);
    const incM = period === 'monthly' ? monthlyIncome(month) : { value: sum(rows.inc), undated: rows.inc.some((r) => r.date_known === false) };
    const detail = buildReportDetail(rows.ex, rows.inc, rows.gn, incM.undated ? null : incM.value, !incM.undated);
    const summary = { total: t.total, ex: t.ex, invested: t.invested, gas: t.gas, income: incM.undated ? null : incM.value, kept: incM.undated ? null : incM.value - t.ex, gains: sum(rows.gn), patterns: detail.bottomLine, detail };
    showReport(label, summary);
    if (!needLogin()) { await insertRow('reports', { period, period_label: label, summary }); await loadAll(); }
  });
  $('setup-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = $('setup-url').value.trim(); const key = $('setup-key').value.trim();
    if (!url || !key) { showError('Enter both the Supabase URL and the anon key.'); return; }
    localStorage.setItem('stack_supabase_config', JSON.stringify({ url, key }));
    showNotice('Saved in this browser only. Reload the page to connect with the new values.');
  });
  $('setup-clear').onclick = () => { localStorage.removeItem('stack_supabase_config'); showNotice('Saved connection cleared. Reload the page.'); };
  $('import-btn').onclick = runImport;
  $('fetch-benchmarks').onclick = fetchBenchmarks;
  $('coach-refresh').onclick = renderCoach;
  $('spend-period').onchange = renderSpending;
  $('overview-month').onchange = () => { renderOverview(); renderPortfolio(); };
  $('overview-prev').onclick = () => { shiftMonth(-1); };
  $('overview-next').onclick = () => { shiftMonth(1); };
  document.querySelectorAll('#tabs button').forEach((b) => { b.onclick = () => { document.querySelectorAll('#tabs button').forEach((x) => x.classList.remove('active')); b.classList.add('active'); document.querySelectorAll('section.tab').forEach((s) => s.classList.remove('active')); $('tab-' + b.dataset.tab).classList.add('active'); if (b.dataset.tab === 'goals') renderCoach(); }; });
}
function shiftMonth(d) {
  const cur = $('overview-month').value || new Date().toISOString().slice(0, 7);
  const [y, m] = cur.split('-').map(Number);
  const dt = new Date(y, m - 1 + d, 1);
  $('overview-month').value = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
  renderOverview(); renderPortfolio();
}

// ---------- Boot ----------
$('exp-date').value = todayISO(); $('gain-date').value = todayISO(); $('inc-date').value = todayISO();
$('overview-month').value = new Date().toISOString().slice(0, 7);
// Pre-fill the month-start month with the current month: typing it by hand
// once produced year 2001 (month "November-01"), which silently matched
// no month with data and hid the %.
$('ms-date').value = new Date().toISOString().slice(0, 7);
$('report-month').value = new Date().toISOString().slice(0, 7);
bindForms();
syncGoalForm();
updateGoalPreview();
renderCoach();
initSupabase();
