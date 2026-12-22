// Run: cd server && npm test
// A real change of direction against a blip, on made-up prices.
const test = require('node:test');
const assert = require('node:assert');
const { trendShift, shiftHistory } = require('../services/trend-shift');
const { benchmarkFor } = require('../services/holdings-technicals');

// Weekday closes from a list of daily moves, with a 50-day EMA like the board's
function prices(moves) {
  const out = [];
  let d = Date.parse('2024-01-01T00:00:00Z'), p = 100, e = null;
  for (const m of moves) {
    while (new Date(d).getUTCDay() % 6 === 0) d += 86400000;
    p *= 1 + m;
    out.push({ date: new Date(d).toISOString().slice(0, 10), close: p });
    d += 86400000;
    const n = out.length;
    if (n === 50) e = out.reduce((s, x) => s + x.close, 0) / 50;
    else if (n > 50) e += (p - e) * 2 / 51;
    out[n - 1].ema50 = e;
  }
  return out;
}
const wobble = (n, drift = 0) => Array.from({ length: n }, (_, i) => (i % 2 ? 0.01 : -0.0099) + drift);
const flat = prices(wobble(400));

test('a steady fall its sector does not share is a real change, dated from when it was confirmed', () => {
  const s = trendShift(prices([...wobble(340), ...wobble(60, -0.005)]), flat);
  assert.strictEqual(s.verdict, 'real');
  assert.strictEqual(s.direction, 'down');
  assert.deepStrictEqual(Object.values(s.checks).map(c => c.dir), [-1, -1, -1, -1]);
  assert.ok(s.sessions > 10 && s.sessions < 60);   // not on day one
  assert.ok(s.movePct < 0);
});

test('a crash in the last two sessions is not real yet, however large', () => {
  const s = trendShift(prices([...wobble(398), -0.12, -0.05]), flat);
  assert.strictEqual(s.verdict, 'unconfirmed');
  assert.strictEqual(s.checks.held.dir, 0);
});

test('a smaller jump the other checks do not back is a blip', () => {
  const s = trendShift(prices([...wobble(398), -0.03, -0.03]), flat);
  assert.strictEqual(s.verdict, 'blip');
  assert.strictEqual(s.direction, 'down');
});

test('a drop that recovers never becomes a real change', () => {
  const h = shiftHistory(prices([...wobble(360), -0.08, 0.03, 0.03, 0.025, ...wobble(36)]), flat);
  assert.ok(h.slice(355).every(r => r.verdict !== 'real'));
});

test('sideways is none; a move the sector shares is not specific', () => {
  assert.strictEqual(trendShift(flat, flat).verdict, 'none');
  const fall = prices([...wobble(340), ...wobble(60, -0.005)]);
  assert.strictEqual(trendShift(fall, fall).checks.specific, null);
  assert.strictEqual(trendShift(fall, null).of, 3);
});

test('the past is read without the future, and too little history is null', () => {
  const s = prices([...wobble(340), ...wobble(60, -0.005)]);
  const cut = 370;
  assert.deepStrictEqual(shiftHistory(s, flat)[cut], shiftHistory(s.slice(0, cut + 1), flat)[cut]);
  assert.strictEqual(trendShift(prices(wobble(100)), flat), null);
  assert.strictEqual(trendShift([], flat), null);
});

test('what each holding is compared with', () => {
  assert.strictEqual(benchmarkFor('NOVA', 'Tech', false).symbol, 'XLK');
  assert.strictEqual(benchmarkFor('NOVA', null, false).symbol, 'SPY');
  assert.strictEqual(benchmarkFor('XLK', 'Tech', false).symbol, 'SPY');
  assert.strictEqual(benchmarkFor('FUND', 'Broad Market', false), null);
  assert.deepStrictEqual(benchmarkFor('ETH', null, true), { symbol: 'BTC', type: 'c' });
  assert.strictEqual(benchmarkFor('BTC', 'Cryptocurrency', true).symbol, 'SPY');
});
