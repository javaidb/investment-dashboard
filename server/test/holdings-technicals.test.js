// Run: cd server && npm test
// GET /api/holdings/technicals against made-up prices and trades.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { makeRouter } = require('../routes/holdings');
const { move, weeklyCloses, tradeFacts, computeTechnicals } = require('../services/holdings-technicals');
const { technicalSnapshot } = require('../routes/pnl');

// Weekday closes ending 2026-12-09, growing `daily` per bar, with simple EMAs like the board's
function series(n, start, daily, end = '2026-12-09') {
  const out = [];
  let d = new Date(`${end}T00:00:00Z`), p = start * (1 + daily) ** (n - 1);
  while (out.length < n) {
    if (d.getUTCDay() % 6 !== 0) { out.unshift({ date: d.toISOString().slice(0, 10), close: p }); p /= 1 + daily; }
    d = new Date(d.getTime() - 86400000);
  }
  for (const period of [50, 200]) {
    const k = 2 / (period + 1);
    let e = null;
    out.forEach((b, i) => {
      if (i === period - 1) e = out.slice(0, period).reduce((s, x) => s + x.close, 0) / period;
      else if (i >= period) e = b.close * k + e * (1 - k);
      b[`ema${period}`] = i >= period - 1 ? e : null;
    });
  }
  return out;
}

test('moves are calendar-day based, YTD from last year\'s final close', () => {
  const s = [{ date: '2025-12-31', close: 100 }, { date: '2026-12-01', close: 150 },
             { date: '2026-12-08', close: 190 }, { date: '2026-12-09', close: 200 }];
  assert.strictEqual(Math.round(move(s, 1)), 5);            // previous close
  assert.strictEqual(Math.round(move(s, 7)), 33);           // the close on or before 12-02: 150
  assert.strictEqual(move(s, null), 100);                   // since 2025-12-31
  assert.strictEqual(move(s, 400), null);                   // nothing that far back
  assert.deepStrictEqual(weeklyCloses(s), [100, 150, 200]); // one close per week (Mon-Sun)
});

test('brokers come from the upload folder; a moved position falls back to its last buy', () => {
  const facts = tradeFacts([
    { symbol: 'XEQT.TO', action: 'buy', quantity: 5, folder: 'questrade', date: '2025-01-02' },
    { symbol: 'XEQT.TO', action: 'buy', quantity: 5, folder: 'wealthsimple', date: '2025-01-03' },
    { symbol: 'BOLT', action: 'buy', quantity: 3, folder: 'wealthsimple', date: '2024-03-01' },
    { symbol: 'BOLT', action: 'sell', quantity: 3, folder: 'wealthsimple', date: '2024-09-01' },
    { symbol: 'BOLT', action: 'buy', quantity: 2, folder: 'questrade', date: '2024-10-01' },
    { symbol: 'BOLT', action: 'sell', quantity: 2, folder: 'questrade', date: '2024-11-01' },
    { symbol: 'BTC', action: 'buy', quantity: 0.1, folder: 'kraken', type: 'c', date: '2025-01-02' },
  ]);
  assert.deepStrictEqual(facts['XEQT.TO'].brokers, ['questrade', 'wealthsimple']);
  assert.deepStrictEqual(facts.BOLT.brokers, ['questrade']);
  assert.deepStrictEqual(facts.BTC, { brokers: [], crypto: true });
});

test('each holding against its averages and the S&P 500', async () => {
  const prices = { SPY: series(400, 400, 0.0003), NOVA: series(400, 50, 0.002), SINK: series(400, 80, -0.002),
                   FRSH: series(20, 10, 0.01), BTC: series(400, 30000, 0.001) };
  const asked = [];
  const result = await computeTechnicals({
    holdings: [
      { symbol: 'NOVA', shares: 10, marketValue: 3000, costBasis: 2000 },
      { symbol: 'SINK', shares: 10, marketValue: 1000, costBasis: 2000 },
      { symbol: 'FRSH', shares: 10, marketValue: 500, costBasis: 500 },
      { symbol: 'BTC', shares: 0.01, marketValue: 500, costBasis: null },
      { symbol: 'NOPRICE', shares: 5, marketValue: 0, costBasis: 50 },
    ],
    trades: [{ symbol: 'BTC', action: 'buy', quantity: 0.01, type: 'c' },
             { symbol: 'NOVA', action: 'buy', quantity: 10, folder: 'questrade' }],
    seriesFor: async (sym, type) => { asked.push(`${sym}:${type}`); return prices[sym] || []; },
    rsiOf: closes => technicalSnapshot(closes).rsi,
  });
  assert.ok(asked.includes('BTC:c') && asked.includes('NOVA:s'));
  assert.deepStrictEqual(result.holdings.map(h => h.symbol), ['NOVA', 'SINK', 'BTC']);
  assert.deepStrictEqual(result.missing, ['FRSH']);                    // under 30 days of prices
  const [nova, sink] = result.holdings;
  assert.strictEqual(nova.weightPct, 60);                              // of 5,000 with a market value
  assert.strictEqual(nova.pnlPct, 50);
  assert.deepStrictEqual(nova.brokers, ['questrade']);
  assert.ok(nova.aboveEma50Pct > 0 && nova.aboveEma200Pct > 0 && nova.rsi14 === 100);
  assert.ok(sink.aboveEma50Pct < 0 && sink.above200wSmaPct === null);  // 80 weeks: no 200-week average
  assert.ok(Math.abs(nova.fromHigh52wPct) < 1e-9);                     // at its high
  assert.ok(nova.vsBenchmark3mPct > 0 && sink.vsBenchmark3mPct < 0);
  assert.strictEqual(sink.shift.direction, 'down');
  assert.strictEqual(sink.shift.against, 'SPY');                       // no sector given
  assert.strictEqual(result.benchmark.symbol, 'SPY');
  assert.ok(result.benchmark.moves.ytd > 0);
});

test('the route', async () => {
  const cache = { cache: new Map([['combined', { lastModified: 't', dailyRecords: [
    { date: '2026-12-09', holdings: { NOVA: { shares: 10, marketValue: 3000, costBasis: 2000 } } }] }]]) };
  let broken = false;
  const app = express();
  app.use('/api/holdings', makeRouter(cache, {
    trades: () => [],
    watchlist: () => { if (broken) throw new Error('unreadable'); return { inactive: ['NOVA', 'OLDX'], custom: [] }; },
    targets: () => ({}),
    series: () => ({ seriesFor: async () => series(300, 50, 0.001), rsiOf: () => 55 }),
  }));
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  try {
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/holdings/technicals`)).json();
    assert.strictEqual(body.asOf, '2026-12-09');
    assert.strictEqual(body.holdings[0].symbol, 'NOVA');
    assert.strictEqual(body.holdings[0].rsi14, 55);
    assert.strictEqual(body.watchlistPicks.checked, 1);        // NOVA is held, so only OLDX
    assert.ok(body.holdings[0].range.badPct < body.holdings[0].range.lowPct);
    broken = true;                                        // a bad watchlist never costs you the holdings
    const again = await (await fetch(`http://127.0.0.1:${server.address().port}/api/holdings/technicals`)).json();
    assert.strictEqual(again.watchlistPicks, null);
    assert.strictEqual(again.holdings.length, 1);
    const none = await fetch(`http://127.0.0.1:${server.address().port}/api/holdings/technicals?portfolio=nope`);
    assert.strictEqual(none.status, 404);
  } finally { server.close(); }
});
