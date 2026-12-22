// Run: cd server && npm test
// Which watchlist names the holdings card shows, and the risk numbers beside them, on made-up prices.
const test = require('node:test');
const assert = require('node:assert');
const { watchlistPicks } = require('../services/watchlist-picks');
const { riskRange, touchChancePct, equalRiskSizePct } = require('../services/risk-range');

// Weekday closes ending 2026-12-09. legs: [[sessions, daily drift], ...], with alternating noise
function series(legs, { end = '2026-12-09', noise = 0.01 } = {}) {
  const drifts = legs.flatMap(([n, d]) => Array(n).fill(d));
  const dates = [];
  for (let d = new Date(`${end}T00:00:00Z`); dates.length < drifts.length; d = new Date(d.getTime() - 86400000)) {
    if (d.getUTCDay() % 6 !== 0) dates.unshift(d.toISOString().slice(0, 10));
  }
  let p = 100;
  const out = dates.map((date, i) => ({ date, close: (p *= 1 + drifts[i] + (i % 2 ? noise : -noise)) }));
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
  SPY: series([[1200, 0.0003]]),
  ROLL: series([[1100, 0.0002], [100, 0.003]]),                    // steady climb, near its 200-week average
  JUMP: series([[1100, 0.0002], [100, 0.003]], { noise: 0.03 }),   // the same, three times as jumpy
  HIGH: series([[1000, 0.0002], [200, 0.006]]),                    // far above it
  YOUN: series([[300, 0.0002], [100, 0.003]]),                     // no 200-week average yet
  BACK: series([[1000, 0.0005], [110, -0.005], [40, 0.004]]),      // fell over 40%, turned 40 sessions ago
  DROP: series([[1000, 0.0005], [150, -0.004]]),                   // still falling
  FLAT: series([[1200, 0]]), HELD: series([[1100, 0.0002], [100, 0.003]]),
  OLDP: series([[1100, 0.0002], [100, 0.003]], { end: '2026-11-20' }), FRSH: series([[12, 0.01]]),
};
const run = (watchlist, more = {}) => watchlistPicks({
  watchlist, held: ['HELD'], trades: [], seriesFor: async (s) => prices[s] || [], ...more,
});
const names = (list) => list.map(p => p.symbol);

test('on a roll near its 200-week average, or fallen and improving; the rest named or left out', async () => {
  const r = await run({ active: ['HELD'], inactive: ['BACK', 'DROP', 'HIGH'], custom: ['JUMP', 'ROLL', 'YOUN', 'FLAT', 'HELD'],
                        reasons: { ROLL: { reason: 'insider' } } });
  assert.deepStrictEqual(names(r.roll), ['ROLL', 'JUMP']);          // mildest bad case first
  assert.deepStrictEqual(names(r.recovering), ['BACK']);
  assert.deepStrictEqual(names(r.stretched), ['HIGH']);
  assert.ok(r.stretched[0].above200wSmaPct > 60);
  assert.deepStrictEqual(r.young, ['YOUN']);
  assert.strictEqual(r.checked, 7);                                 // HELD is a holding, not an idea
  assert.deepStrictEqual([r.roll[0].list, r.roll[0].reason, r.recovering[0].list], ['added', 'insider', 'sold']);
  assert.ok(r.recovering[0].fromHigh52wPct <= -20 && r.recovering[0].signs >= 2);
});

test('the same bad case costs the same: the jumpier name gets the smaller position', async () => {
  const { roll: [calm, jumpy] } = await run({ custom: ['ROLL', 'JUMP'] }, { riskPct: 1 });
  assert.ok(jumpy.sizePct < calm.sizePct);
  assert.ok(Math.abs((jumpy.sizePct * jumpy.range.badPct) / 100 + 1) < 1e-9);   // 1% of everything held
  assert.strictEqual(equalRiskSizePct(-2, 1), 10);                              // never over 10%
});

test('your target first, then the analysts\'; the old high only for one that has fallen', async () => {
  const last = (s) => prices[s][prices[s].length - 1].close;
  const pick = async (targets) => {
    const r = await run({ custom: ['ROLL', 'BACK'] }, { targetsFor: async () => targets });
    return [r.roll[0].target, r.recovering[0].target];
  };
  let [roll, back] = await pick({});
  assert.strictEqual(roll, null);
  assert.strictEqual(back.basis, 'high');
  [roll, back] = await pick({ ROLL: { yours: last('ROLL') * 1.3, analyst: last('ROLL') * 1.1 }, BACK: { analyst: last('BACK') * 1.1 } });
  assert.strictEqual(roll.basis, 'yours');
  assert.strictEqual(Math.round(roll.gainPct), 30);
  assert.strictEqual(back.basis, 'analysts');                       // nearer than the old high
  assert.ok(back.chancePct > roll.chancePct && back.ratio > 0);
  [roll] = await pick({ ROLL: { analyst: last('ROLL') * 0.9 } });   // already past it
  assert.strictEqual(roll, null);
});

test('range, bad case and chance come from volatility', () => {
  const r = riskRange(prices.FLAT);                                 // 1% a day: about 7.7% over 60 sessions
  assert.ok(Math.abs(r.lowPct + 8) < 0.5 && Math.abs(r.highPct - 10.5) < 0.5 && Math.abs(r.badPct + 12.5) < 0.5, JSON.stringify(r));
  assert.strictEqual(riskRange(prices.FLAT.slice(-100)), null);
  const p = prices.FLAT[prices.FLAT.length - 1].close;
  const chances = [1.01, 1.05, 1.1, 1.2, 2].map(k => touchChancePct(prices.FLAT, p * k));
  assert.deepStrictEqual([...chances].sort((a, b) => b - a), chances);
  assert.strictEqual(chances[4], 0);
  assert.strictEqual(touchChancePct(prices.FLAT, p * 0.9), null);
});

test('old or missing prices are reported, never judged, with or without the S&P 500', async () => {
  const r = await run({ inactive: [], custom: ['OLDP', 'FRSH', 'NOPE'] });
  assert.deepStrictEqual(r, { checked: 3, riskPct: 0.5, roll: [], recovering: [], stretched: [], young: [], stale: ['FRSH', 'NOPE', 'OLDP'] });
  const old = series([[1100, 0.0002], [100, 0.003]], { end: '2020-01-10' });
  assert.deepStrictEqual((await run({ custom: ['ROLL'] }, { seriesFor: async (s) => (s === 'ROLL' ? old : []) })).stale, ['ROLL']);
  assert.strictEqual((await run({})).checked, 0);
});
