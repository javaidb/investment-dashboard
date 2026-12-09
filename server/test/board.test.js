// Run: cd server && npm test
// The server-side board against a stand-in API, and the alert wording.
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { computeBoard, loadEngine } = require('../services/headless-board');
const alerts = require('../services/board-alerts');

// A small portfolio: one position past its exit condition, one under its band,
// one in the review queue — with earnings next to the add.
const positions = [
  { symbol: 'ABC', shares: 100, averageCost: 10, totalCost: 1000, currentPrice: 13, marketValue: 1300, unrealizedPnL: 300, unrealizedPnLPercent: 30, type: 's', sector: 'Healthcare' },
  { symbol: 'AAPL', shares: 2, averageCost: 150, totalCost: 300, currentPrice: 160, marketValue: 320, unrealizedPnL: 20, unrealizedPnLPercent: 6.7, type: 's', sector: 'Tech' },
  { symbol: 'VFV.TO', shares: 50, averageCost: 100, totalCost: 5000, currentPrice: 110, marketValue: 5500, unrealizedPnL: 500, unrealizedPnLPercent: 10, type: 's', sector: 'Broad Market' },
];
const MARKET = { label: 'Bullish', drawdownPct: 2.1, inCorrection: false, bySector: {}, dial: { riskOff: false } };
const ema = {
  ABC: { aboveEma50Pct: 4, aboveEma200Pct: 9, close: 13 },
  AAPL: { aboveEma50Pct: -1, aboveEma200Pct: 3, close: 160 },
  'VFV.TO': { aboveEma50Pct: 1, aboveEma200Pct: 6, close: 110 },
};

function standIn() {
  const app = express();
  app.use(express.json());
  const seen = { log: null };
  app.get('/api/settings', (q, r) => r.json({}));
  app.get('/api/portfolio/insights', (q, r) => r.json({ positions }));
  app.get('/api/portfolio/cache/data', (q, r) => r.json({ cache: { ABC: { subsector: ['Biotech'] }, AAPL: { subsector: 'Hardware' } } }));
  app.post('/api/rebalancing-recommendations/all-active', (q, r) => r.json({
    recommendations: q.body.holdings.map((h) => ({ symbol: h.symbol, indicators: { rsi: 55, momentum5: 1, momentum20: 3, distanceFromMA50: '2%', macdBullish: true } })),
  }));
  app.get('/api/pnl/recent-trims/:id', (q, r) => r.json({ bySymbol: {}, buysBySymbol: {} }));
  app.get('/api/market/regime', (q, r) => r.json({ success: true, market: MARKET }));
  app.post('/api/pnl/ema-batch', (q, r) => r.json({ bySymbol: Object.fromEntries(q.body.symbols.map((s) => [s, ema[s]])) }));
  app.post('/api/analyst/insider/batch', (q, r) => r.json({ insiders: {} }));
  app.post('/api/quality/batch', (q, r) => r.json({ results: {} }));
  app.get('/api/fibonacci/batch', (q, r) => r.json([]));
  app.post('/api/pnl/correlation', (q, r) => r.json({ pairs: {} }));
  app.get('/api/earnings/upcoming', (q, r) => r.json({ earnings: [{ symbol: 'AAPL', daysUntil: 3 }, { symbol: 'AAPL', daysUntil: 40 }] }));
  app.post('/api/pnl/board-log', (q, r) => { seen.log = q.body; r.json({ success: true }); });
  return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve({ s, seen, base: `http://127.0.0.1:${s.address().port}` })); });
}

test('the server board matches the engine run directly, and logs like the page', async () => {
  const { s, seen, base } = await standIn();
  try {
    const snap = await computeBoard({ base, log: true });
    assert.ok(snap, 'board computed');

    // The same inputs straight into the engine
    const E = loadEngine();
    const policy = E.trim.loadTrimPolicy();
    const resolved = {};
    for (const sym of Object.keys(E.portfolio.POSITION_SEEDS)) {
      if (!E.portfolio.isFrameworkExcluded(sym)) { const fw = E.framework.resolveFramework(sym, {}); if (fw) resolved[sym] = fw; }
    }
    const direct = E.trim.computePositionActions({
      positions, resolved, sectorOverrides: {}, recentTrims: {}, recentBuys: {}, policy, market: MARKET,
      indicators: Object.fromEntries(Object.keys(ema).map((sym) => [sym, snapIndicatorsFor(sym)])), cash: null,
    });
    const asking = direct.actions.filter((a) => a.direction !== 'hold' || (a.pending && a.near));
    assert.deepStrictEqual(snap.rows.map((r) => `${r.symbol}:${r.direction}:${r.state}`).sort(),
      asking.map((a) => `${a.symbol}:${a.direction === 'hold' ? a.pending : a.direction}:${a.direction === 'hold' ? 'close' : 'ask'}`).sort());

    // Logged in the page's format
    assert.ok(seen.log, 'board-log posted');
    assert.deepStrictEqual(Object.keys(seen.log).sort(), ['riskOff', 'rows', 'rules']);
    for (const r of seen.log.rows) assert.deepStrictEqual(Object.keys(r).sort(), ['amountCAD', 'direction', 'priceCAD', 'state', 'symbol', 'tag']);

    // Earnings carried through to the rows
    const aapl = snap.rows.find((r) => r.symbol === 'AAPL');
    if (aapl) assert.strictEqual(aapl.earningsInDays, 3);
    console.log('board rows:', snap.rows.map((r) => `${r.direction} ${r.symbol} (${r.state}) ${r.shares}sh C$${r.amountCAD} ${r.tag}`).join(' | '));
  } finally { s.close(); }

  function snapIndicatorsFor(sym) {
    return {
      rsi: sym === 'VFV.TO' ? undefined : 55, momentum5: sym === 'VFV.TO' ? undefined : 1, momentum20: sym === 'VFV.TO' ? undefined : 3,
      distanceFromMA20: undefined, distanceFromMA50: sym === 'VFV.TO' ? undefined : '2%', bollingerB: undefined, atrPercent: undefined,
      macdBullish: sym === 'VFV.TO' ? undefined : true, sellScore: undefined, buyScore: undefined,
      aboveEma50Pct: ema[sym].aboveEma50Pct, aboveEma200Pct: ema[sym].aboveEma200Pct,
      reversion: null, basing: null, correction: null, extension: null, riskRecord: null, closeCAD: ema[sym].close,
      targetCAD: null, targetSource: undefined, earningsInDays: sym === 'AAPL' ? 3 : null,
      fundamentals: loadEngine().fundamentals.readFundamentals(undefined), insider: null, fib: null, volatilityPct: null, peers: [],
    };
  }
});

const row = (o) => ({ state: 'ask', shares: 0, amountCAD: 0, priceCAD: null, label: '', tag: '', earningsInDays: null, suppressed: false, ...o });

test('an alert says how much, at what price and why, and warns on earnings before an add', () => {
  const add = alerts.describe(row({ symbol: 'AAPL', direction: 'add', shares: 3, amountCAD: 480, priceCAD: 160, tag: 'SUBSCALE', label: 'Under its floor', earningsInDays: 3 }), { earningsDays: 5 });
  assert.match(add, /^ADD AAPL · ~3 sh \(C\$480\) · @ C\$160\.00 · SUBSCALE/);
  assert.match(add, /Under its floor/);
  assert.match(add, /⚠️ Earnings in 3 days: buying now is a bet on the report/);
  const far = alerts.describe(row({ symbol: 'AAPL', direction: 'add', earningsInDays: 9 }), { earningsDays: 5 });
  assert.doesNotMatch(far, /Earnings/);
  const trim = alerts.describe(row({ symbol: 'X', direction: 'trim', shares: 12.4, amountCAD: 1840, earningsInDays: 0 }), { earningsDays: 5 });
  assert.match(trim, /TRIM X · ~12 sh \(C\$1,840\)/);
  assert.match(trim, /Earnings today/);
  assert.doesNotMatch(trim, /bet on the report/);
});

test('evening: only what changed, sells loudest', () => {
  const snap = { asOf: new Date().toISOString(), rows: [
    row({ symbol: 'A', direction: 'sell', shares: 10, amountCAD: 900 }),
    row({ symbol: 'B', direction: 'add', shares: 1, amountCAD: 100 }),
    row({ symbol: 'C', direction: 'trim', state: 'close' }),
  ] };
  const m = alerts.eveningMessage(snap, new Set(['B:add', 'D:trim']));
  assert.strictEqual(m.title, 'Board: 1 new, 1 cleared');
  assert.match(m.body, /SELL A/);
  assert.match(m.body, /No longer asking: D \(trim\)/);
  assert.match(m.body, /1 more still asking/);
  assert.strictEqual(m.priority, 4);
  assert.strictEqual(alerts.eveningMessage(snap, new Set(['A:sell', 'B:add'])), null, 'nothing changed, nothing sent');
});

test('intraday: one alert per new trigger, never twice', () => {
  const snap = { rows: [row({ symbol: 'A', direction: 'trim', shares: 5, amountCAD: 500 }), row({ symbol: 'B', direction: 'add' })] };
  const first = alerts.intradayMessages(snap, new Set(['B:add']));
  assert.deepStrictEqual(first.map((m) => m.title), ['TRIM now: A']);
  assert.deepStrictEqual(alerts.intradayMessages(snap, new Set(['B:add', 'A:trim'])), []);
});

test('digest: asks then near ones; a quiet morning still says so', () => {
  const snap = { asOf: new Date().toISOString(), rows: [
    row({ symbol: 'N', direction: 'add', state: 'close', label: 'nearing EMA200 (-1.2%)', earningsInDays: 2 }),
    row({ symbol: 'T', direction: 'trim', shares: 4, amountCAD: 400 }),
  ] };
  const m = alerts.digestMessage(snap, { earningsDays: 5 });
  assert.strictEqual(m.title, 'Board: 1 to act on, 1 close');
  assert.ok(m.body.indexOf('TRIM T') < m.body.indexOf('ADD N'));
  assert.match(m.body, /nearing EMA200/);
  assert.match(m.body, /⚠️ Earnings in 2 days/);
  const quiet = alerts.digestMessage({ asOf: new Date().toISOString(), rows: [] });
  assert.strictEqual(quiet.priority, 1);
});
