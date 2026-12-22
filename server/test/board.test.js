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

function standIn(settings = {}, hot = null) {
  const app = express();
  app.use(express.json());
  const seen = { log: null };
  app.get('/api/settings', (q, r) => r.json(settings));
  app.get('/api/portfolio/insights', (q, r) => r.json({ positions }));
  app.get('/api/portfolio/cache/data', (q, r) => r.json({ cache: { ABC: { subsector: ['Biotech'] }, AAPL: { subsector: 'Hardware' } } }));
  app.post('/api/rebalancing-recommendations/all-active', (q, r) => r.json({
    recommendations: q.body.holdings.map((h) => ({ symbol: h.symbol, indicators: { rsi: 55, momentum5: 1, momentum20: 3, distanceFromMA50: '2%', macdBullish: true, ...(h.symbol === hot ? { rsi: 86, momentum5: 12, momentum20: 45, distanceFromMA20: '25%', distanceFromMA50: '45%', bollingerB: 1.2 } : {}) } })),
  }));
  app.get('/api/pnl/recent-trims/:id', (q, r) => r.json({ bySymbol: {}, buysBySymbol: {} }));
  app.get('/api/market/regime', (q, r) => r.json({ success: true, market: MARKET }));
  app.post('/api/pnl/ema-batch', (q, r) => r.json({ bySymbol: Object.fromEntries(q.body.symbols.map((s) => [s, s === hot ? { ...ema[s], aboveEma50Pct: 45, aboveEma200Pct: 90 } : ema[s]])) }));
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

test('a suggestion whose record is against it is not asked for, as on the page, but is still logged', async () => {
  const run = async (settings) => {
    const { s, seen, base } = await standIn(settings, 'AAPL');
    try { return { snap: await computeBoard({ base, log: true }), log: seen.log.rows }; } finally { s.close(); }
  };
  const { replay } = loadEngine();
  const plain = await run({});
  assert.deepStrictEqual(plain.snap.withheld, [], 'no audit run yet: nothing held back');
  // A record that lost to the typical asset at both horizons and in both halves
  const bad = { count: 400, rightPct: 30, meanPct: -5, edgePct: -6, weeks: 100, halves: [-6, -6], rebuyEdgePct: -6, rebuyHalves: [-6, -6], filledPct: 50 };
  const byKind = plain.snap.rows.map((r) => ({ direction: r.direction, state: r.state, kind: replay.kindOfTag(r.tag), at: { 20: { all: bad }, 60: { all: bad } } }));
  const judged = await run({ 'board-backtests-v2:master-portfolio': { universe: { result: { byKind }, policyKey: 'old', ranAt: '2026-01-01' } } });
  assert.ok(judged.snap.withheld.length > 0, 'something was held back');
  for (const w of judged.snap.withheld) {
    assert.strictEqual(w.standing, 'against');
    assert.ok(!judged.snap.rows.some((r) => r.symbol === w.symbol), `${w.symbol} is off the board`);
    assert.strictEqual(judged.log.find((r) => r.symbol === w.symbol).withheld, true);
  }
  assert.strictEqual(judged.log.length, plain.log.length, 'every row is still logged for grading');
});

const row = (o) => ({ state: 'ask', shares: 0, amountCAD: 0, priceCAD: null, label: '', tag: '', earningsInDays: null, suppressed: false, ...o });

test('one line per trade, the trade first; earnings flagged, and spelled out before an add', () => {
  assert.strictEqual(
    alerts.tradeLine(row({ symbol: 'CVX', direction: 'trim', shares: 3, amountCAD: 925, priceCAD: 302.64 })),
    '🟠 TRIM CVX · 3 sh ≈ C$925 @ 302.64');
  assert.strictEqual(
    alerts.tradeLine(row({ symbol: 'AAPL', direction: 'add', shares: 3, amountCAD: 480, priceCAD: 160, earningsInDays: 3 }), { earningsDays: 5 }),
    '🟢 ADD AAPL · 3 sh ≈ C$480 @ 160.00 ⚠️ER 3d');
  const one = alerts.describe(row({ symbol: 'AAPL', direction: 'add', shares: 3, amountCAD: 480, priceCAD: 160, tag: 'SUBSCALE', label: 'Under its floor', earningsInDays: 3 }), { earningsDays: 5 });
  assert.deepStrictEqual(one.split('\n'), [
    '🟢 ADD AAPL · 3 sh ≈ C$480 @ 160.00',
    'SUBSCALE — Under its floor',
    '⚠️ Earnings in 3 days: buying now is a bet on the report',
  ]);
  assert.doesNotMatch(alerts.describe(row({ symbol: 'A', direction: 'add', earningsInDays: 9 }), { earningsDays: 5 }), /Earnings/);
  assert.match(alerts.describe(row({ symbol: 'X', direction: 'trim', shares: 12.4, amountCAD: 1840, earningsInDays: 0 })), /Earnings today$/);
});

test('evening: only what changed, sells loudest, with the whole board on the card', () => {
  const snap = { asOf: new Date().toISOString(), rows: [
    row({ symbol: 'A', direction: 'sell', shares: 10, amountCAD: 900 }),
    row({ symbol: 'B', direction: 'add', shares: 1, amountCAD: 100 }),
    row({ symbol: 'C', direction: 'trim', state: 'close' }),
  ] };
  const m = alerts.eveningMessage(snap, new Set(['B:add', 'D:trim']));
  assert.strictEqual(m.title, '🔴 Board: 1 new · 1 cleared');
  assert.match(m.body, /^NEW\n🔴 SELL A · 10 sh ≈ C\$900/);
  assert.match(m.body, /NO LONGER ASKING\nD \(trim\)/);
  assert.match(m.body, /1 more still asking/);
  assert.strictEqual(m.priority, 4);
  assert.deepStrictEqual(m.card.act.map((r) => r.symbol), ['A', 'B']);
  assert.deepStrictEqual(m.card.watch.map((r) => r.symbol), ['C']);
  assert.ok(m.card.newKeys.has('A:sell') && !m.card.newKeys.has('B:add'));
  assert.strictEqual(alerts.eveningMessage(snap, new Set(['A:sell', 'B:add'])), null, 'nothing changed, nothing sent');
});

test('intraday: one alert per new trigger, never twice', () => {
  const snap = { rows: [row({ symbol: 'A', direction: 'trim', shares: 5, amountCAD: 500 }), row({ symbol: 'B', direction: 'add' })] };
  const first = alerts.intradayMessages(snap, new Set(['B:add']));
  assert.deepStrictEqual(first.map((m) => m.title), ['🟠 TRIM now: A']);
  assert.deepStrictEqual(alerts.intradayMessages(snap, new Set(['B:add', 'A:trim'])), []);
});

test('digest: what to do first, then what is close; a quiet morning still says so', () => {
  const snap = { asOf: new Date().toISOString(), rows: [
    row({ symbol: 'N', direction: 'add', state: 'close', tag: 'RECLAIMING', label: 'nearing EMA200 (-1.2%)', earningsInDays: 2 }),
    row({ symbol: 'T', direction: 'trim', shares: 4, amountCAD: 400 }),
  ] };
  const m = alerts.digestMessage(snap, { earningsDays: 5 });
  assert.strictEqual(m.title, '🟠 1 to act on · 1 close');
  assert.deepStrictEqual(m.body.split('\n'), ['ACT NOW', '🟠 TRIM T · 4 sh ≈ C$400', '', 'WATCH', '🟢 N → add · RECLAIMING ⚠️ER 2d']);
  assert.strictEqual(m.card.watch[0].label, 'nearing EMA200 (-1.2%)', 'the reason travels on the card');
  const quiet = alerts.digestMessage({ asOf: new Date().toISOString(), rows: [] });
  assert.strictEqual(quiet.priority, 1);
});

test('the card renders, for a full board and an empty one', () => {
  const { renderPng } = require('../services/board-card');
  const isPng = (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const m = alerts.digestMessage({ asOf: new Date().toISOString(), rows: [
    row({ symbol: 'T', direction: 'trim', shares: 4, amountCAD: 400, priceCAD: 10, currentPct: 7, unrealizedPnLPct: 30, label: 'x'.repeat(300) }),
    row({ symbol: 'N', direction: 'add', state: 'close', earningsInDays: 0 }),
  ] });
  assert.ok(isPng(renderPng(m.card)));
  assert.ok(isPng(renderPng(alerts.digestMessage({ asOf: new Date().toISOString(), rows: [] }).card)));
});

test('sending: the picture with the text when it can, the text alone when it cannot', async () => {
  const got = [];
  const app = express();
  let failPut = false;
  app.put('/t', express.raw({ type: '*/*', limit: '5mb' }), (q, r) => {
    if (failPut) return r.status(413).end();
    got.push({ how: 'put', q: q.query, auth: q.headers.authorization, png: q.body.subarray(1, 4).toString() }); r.json({});
  });
  app.post('/t', (q, r) => { got.push({ how: 'post', q: q.query }); r.json({}); });
  const s = await new Promise((res) => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const saved = { ...process.env };
  Object.assign(process.env, { NTFY_URL: `http://127.0.0.1:${s.address().port}/t`, NTFY_TOKEN: 'tk_x', BOARD_LINK: 'http://dashpi.local/allocation' });
  try {
    const m = alerts.digestMessage({ asOf: new Date().toISOString(), rows: [row({ symbol: 'T', direction: 'trim', shares: 4, amountCAD: 400 })] });
    await alerts.send(m);
    assert.strictEqual(got[0].how, 'put');
    assert.strictEqual(got[0].png, 'PNG');
    assert.strictEqual(got[0].q.title, '🟠 1 to act on · 0 close');
    assert.strictEqual(got[0].q.filename, 'board.png');
    assert.strictEqual(got[0].q['sequence-id'], 'board-digest');
    assert.strictEqual(got[0].q.click, 'http://dashpi.local/allocation');
    assert.match(got[0].q.message, /TRIM T/);
    assert.strictEqual(got[0].auth, 'Bearer tk_x');
    failPut = true;
    await alerts.send(m);
    assert.strictEqual(got[1].how, 'post');
    assert.strictEqual(got[1].q['sequence-id'], 'board-digest', 'the text alone replaces the old alert too');
    const [i] = alerts.intradayMessages({ asOf: new Date().toISOString(), rows: [row({ symbol: 'BRK.B', direction: 'add', shares: 1, amountCAD: 400 })] }, new Set());
    await alerts.send(i);
    assert.strictEqual(got[2].q['sequence-id'], 'board-intraday-BRK-B-add', 'only characters ntfy accepts');
    assert.match(got[1].q.message, /TRIM T/);
  } finally {
    s.close();
    for (const k of ['NTFY_URL', 'NTFY_TOKEN', 'BOARD_LINK']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});
