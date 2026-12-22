// Run: cd server && npm test
// Which watchlist names the holdings card calls a notable uptrend, on made-up prices.
const test = require('node:test');
const assert = require('node:assert');
const { watchlistTrends } = require('../services/watchlist-trends');

// 400 weekday closes ending 2026-12-09: `base` drift with noise, then `tail` drift for the last 60
function series(base, tail, { end = '2026-12-09', n = 400, noise = 0.01 } = {}) {
  const dates = [];
  for (let d = new Date(`${end}T00:00:00Z`); dates.length < n; d = new Date(d.getTime() - 86400000)) {
    if (d.getUTCDay() % 6 !== 0) dates.unshift(d.toISOString().slice(0, 10));
  }
  let p = 100;
  const out = dates.map((date, i) => ({ date, close: (p *= 1 + (i >= n - 60 ? tail : base) + (i % 2 ? noise : -noise)) }));
  for (const period of [50, 200]) {
    const k = 2 / (period + 1);
    let e = null, sum = 0;
    out.forEach((b, i) => {
      if (i < period) { sum += b.close; if (i === period - 1) e = sum / period; } else e = b.close * k + e * (1 - k);
      b[`ema${period}`] = i >= period - 1 ? e : null;
    });
  }
  return out;
}

const prices = {
  SPY: series(0.0003, 0.0003), RISE: series(0, 0.008), FAST: series(0, 0.012), SOLD: series(0, 0.007),
  HELD: series(0, 0.01), FLAT: series(0, 0), FALL: series(0, -0.008),
  // A strong bounce that is still under its 200-day average
  DEEP: series(-0.006, 0.006), OLDP: series(0, 0.01, { end: '2026-11-20' }), FRSH: series(0, 0.01, { n: 12 }),
};
const run = (watchlist, held = ['HELD']) => watchlistTrends({
  watchlist, held, trades: [], rsiOf: () => 61, seriesFor: async (s) => prices[s] || [],
});

test('confirmed uptrends not held, furthest ahead of the market first', async () => {
  const r = await run({ active: ['HELD'], inactive: ['SOLD', 'FALL'], custom: ['RISE', 'FAST', 'FLAT', 'DEEP', 'HELD'],
                        reasons: { RISE: { reason: 'insider' } } });
  assert.deepStrictEqual(r.uptrends.map(u => u.symbol), ['FAST', 'RISE', 'SOLD']);
  assert.deepStrictEqual(r.uptrends.map(u => u.list), ['added', 'added', 'sold']);
  assert.strictEqual(r.uptrends[1].reason, 'insider');
  assert.strictEqual(r.checked, 6);                     // HELD is a holding, not an idea
  for (const u of r.uptrends) assert.ok(u.aboveEma50Pct > 0 && u.aboveEma200Pct > 0 && u.vsBenchmark3mPct > 0);
});

test('old or missing prices are reported, never judged', async () => {
  const r = await run({ inactive: [], custom: ['OLDP', 'FRSH', 'NOPE'] });
  assert.deepStrictEqual(r, { checked: 3, uptrends: [], early: [], stale: ['FRSH', 'NOPE', 'OLDP'] });
});

test('without the S&P 500 prices, old ones are still not judged', async () => {
  const r = await watchlistTrends({ watchlist: { custom: ['RISE'] }, held: [], trades: [], rsiOf: () => 50,
    seriesFor: async (s) => (s === 'RISE' ? series(0, 0.008, { end: '2020-01-10' }) : []) });
  assert.deepStrictEqual([r.uptrends, r.stale], [[], ['RISE']]);
});

test('an empty watchlist is not an error', async () => {
  assert.deepStrictEqual(await run({}), { checked: 0, uptrends: [], early: [], stale: [] });
});
