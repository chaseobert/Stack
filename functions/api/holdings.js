// Cloudflare Pages Function: GET /api/holdings?symbols=VOO,MSFT,...
//
// Purpose: give Stack's Holdings section live prices. The app cannot call
// Yahoo straight from the browser (CORS blocks it, and the v7 quote endpoint
// needs a Yahoo session cookie anyway), so this function runs on Cloudflare's
// servers (same project, same free plan — Pages Functions are included free),
// fetches the Yahoo chart endpoint server-side, and returns per symbol:
//   { price, prevClose, change, changePct }
// price is the most recent close, prevClose the close before it, so the app
// can work out today's $ and % move per holding and the day's total.
// Unknown or delisted tickers come back as null — never an invented price.
// The app validates a ticker against this route before saving it.
//
// How to wire it in:
//   1. Put this file in the repo at functions/api/holdings.js (exact path —
//      Cloudflare Pages turns it into the /api/holdings route automatically).
//      Nothing else to deploy: no new service, no env vars, no paid plan.
//      Do NOT touch config.js.
//   2. The app calls '/api/holdings?symbols=...' first and falls back to a
//      direct-browser Yahoo chart call if the function ever fails.
//   3. Deploy via GitHub as usual and hard-refresh.
//
// Prices are ~15-minute delayed Yahoo Finance data, price only — no
// dividends, no cash. The app labels that in the UI, and the manual daily
// gains entry stays the record; holdings only ever write a day's total to
// daily_gains when the user taps "Save as today's gain".

export async function onRequest(context) {
  const url = new URL(context.request.url);
  const raw = (url.searchParams.get('symbols') || '').trim();
  const symbols = [...new Set(raw.split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z0-9.\-^]{1,12}$/.test(s)))].slice(0, 50);
  if (!symbols.length) {
    return json({ error: 'symbols query param required, e.g. ?symbols=VOO,MSFT' }, 400);
  }
  const period1 = Math.floor(Date.now() / 1000) - 10 * 86400; // 10 days back — enough for the last two closes
  const period2 = Math.floor(Date.now() / 1000);

  const quotes = {};
  let asOf = null;
  let fetchFailed = 0;
  for (const sym of symbols) {
    try {
      const res = await fetch(
        'https://query1.finance.yahoo.com/v8/finance/chart/' +
          encodeURIComponent(sym) +
          '?period1=' + period1 + '&period2=' + period2 + '&interval=1d',
        { headers: { 'User-Agent': 'Stack-holdings/1.0' } }
      );
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const result = data && data.chart && data.chart.result && data.chart.result[0];
      // Unknown/delisted ticker: Yahoo answers 200 with result null and a
      // "Not Found" error body — that is a genuinely bad ticker, not an
      // outage, so it comes back null without counting as a fetch failure.
      if (!result) { quotes[sym] = null; continue; }
      const times = (result && result.timestamp) || [];
      const closes = (result && result.indicators && result.indicators.quote &&
        result.indicators.quote[0] && result.indicators.quote[0].close) || [];
      const points = times
        .map((t, i) => ({ t, c: closes[i] }))
        .filter((p) => typeof p.c === 'number');
      if (points.length < 2) throw new Error('not enough closes');
      const last = points[points.length - 1];
      const prev = points[points.length - 2];
      quotes[sym] = {
        price: last.c,
        prevClose: prev.c,
        change: +(last.c - prev.c).toFixed(4),
        changePct: +((last.c / prev.c - 1) * 100).toFixed(2),
      };
      const d = new Date(last.t * 1000);
      const iso = d.toISOString().slice(0, 10);
      if (!asOf || iso > asOf) asOf = iso;
    } catch (e) {
         quotes[sym] = null; // Yahoo failed for this symbol — never invent a price
      fetchFailed++;
    }
  }

  // unreachable=true only when every symbol's fetch failed: Yahoo itself
  // was unreachable, as opposed to one bad ticker. The app uses this to
  // save a holding unchecked rather than wrongly rejecting a good ticker.
  return json({ asOf, quotes, unreachable: fetchFailed === symbols.length });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}
