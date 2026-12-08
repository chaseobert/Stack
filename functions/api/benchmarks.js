// Cloudflare Pages Function: GET /api/benchmarks?month=YYYY-MM
//
// Purpose: fix Stack's "You vs benchmarks" fetch. The app currently calls
// Yahoo Finance straight from the browser, and Yahoo blocks that request
// (CORS), so the button fails. This function runs on Cloudflare's servers
// (same project, same free plan — Pages Functions are included free), fetches
// Yahoo server-side where there is no browser block, and returns the four
// month-to-date %s as JSON.
//
// How to wire it in (only if Chase says yes to option 4):
//   1. Put this file in the repo at functions/api/benchmarks.js (exact path —
//      Cloudflare Pages turns it into the /api/benchmarks route automatically).
//      Nothing else to deploy: no new service, no env vars, no paid plan.
//      Do NOT touch config.js.
//   2. In app.js, change fetchBenchmarks() to try '/api/benchmarks?month=' + k
//      first and use its values when it answers; keep the current direct-Yahoo
//      loop as the fallback if the function ever fails. Same labels as today:
//      VOO, Dow (DIA), Nasdaq (^IXIC), QQQ. Same localStorage cache.
//   3. Deploy via GitHub as usual and hard-refresh.
//
// Month-to-date math (matches what the app shows for Chase's own %):
//   base = last close BEFORE the 1st of the month (Oct 30 close for November),
//   last = most recent close; return = (last / base - 1) * 100.
//   Note: the current browser code uses range=1mo and takes the FIRST close in
//   that window (~Oct 20) as its base, so its % is a ~1-month return, not a
//   true month-to-date return. This function uses the true month start.
//   Price returns only, no dividends — same basis as the app's current calc.

const SYMBOLS = { VOO: 'VOO', Dow: 'DIA', Nasdaq: '^IXIC', QQQ: 'QQQ' };

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const month = url.searchParams.get('month') || new Date().toISOString().slice(0, 7);
  const [y, m] = month.split('-').map(Number);
  if (!y || !m || m < 1 || m > 12) {
    return json({ error: 'month must be YYYY-MM' }, 400);
  }
  const monthStart = Date.UTC(y, m - 1, 1) / 1000;
  const period1 = monthStart - 10 * 86400; // 10 days back, to catch the last close of the prior month
  const period2 = Math.floor(Date.now() / 1000);

  const values = {};
  const failures = [];
  let asOf = null;

  for (const [label, sym] of Object.entries(SYMBOLS)) {
    try {
      const res = await fetch(
        'https://query1.finance.yahoo.com/v8/finance/chart/' +
          encodeURIComponent(sym) +
          '?period1=' + period1 + '&period2=' + period2 + '&interval=1d',
        { headers: { 'User-Agent': 'Stack-benchmarks/1.0' } }
      );
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const result = data && data.chart && data.chart.result && data.chart.result[0];
      const times = (result && result.timestamp) || [];
      const closes = (result && result.indicators && result.indicators.quote &&
        result.indicators.quote[0] && result.indicators.quote[0].close) || [];
      const points = times
        .map((t, i) => ({ t, c: closes[i] }))
        .filter((p) => typeof p.c === 'number');
      if (points.length < 2) throw new Error('not enough data');
      const before = points.filter((p) => p.t < monthStart);
      const base = before.length ? before[before.length - 1] : points[0];
      const last = points[points.length - 1];
      if (base.t === last.t) throw new Error('no prior-month close');
      values[label] = +(((last.c / base.c - 1) * 100).toFixed(2));
      const d = new Date(last.t * 1000);
      const iso = d.toISOString().slice(0, 10);
      if (!asOf || iso > asOf) asOf = iso;
    } catch (e) {
      values[label] = null;
      failures.push(label);
    }
  }

  return json({ month, asOf, values, failures });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
