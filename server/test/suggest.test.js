// Run: cd server && npm test
// What the holdings card suggests for each holding.
const test = require('node:test');
const assert = require('node:assert');
const { suggest, readBoard, reasonOf } = require('../services/suggest');

const shift = (verdict, direction, specific = 0) => ({ verdict, direction, against: 'XLK', checks: { specific: { dir: specific, points: 12 * specific } } });
const h = (o = {}) => ({ symbol: 'NOVA', weightPct: 5, shares: 200, sector: 'Tech', shift: shift('none', null), ...o });
const row = (o = {}) => ({ symbol: 'NOVA', direction: 'add', state: 'ask', tag: 'TURNING UP', shares: 20, earningsInDays: null, suppressed: false, ...o });

test('the board decides trades, whatever the verdict says', () => {
  const add = suggest(h({ shift: shift('real', 'down', -1) }), row());
  assert.deepStrictEqual(add, { action: 'add', sizePct: 10, why: 'turning up off a low', note: 'real fall: check the news first' });
  const sell = suggest(h({ shift: shift('real', 'up', 1) }), row({ direction: 'sell', shares: 250, tag: 'RISK 4/7' }));
  assert.strictEqual(sell.action, 'sell');
  assert.strictEqual(sell.sizePct, 100);              // never more than is held
  assert.strictEqual(sell.why, '4/7 risk factors agree');
});

test('a verdict alone never suggests a trade', () => {
  for (const v of ['real', 'unconfirmed', 'blip', 'none']) for (const d of ['up', 'down']) for (const sp of [-1, 0, 1]) {
    assert.ok(['review', 'wait', 'hold'].includes(suggest(h({ shift: shift(v, d, sp) }), null).action));
  }
  assert.strictEqual(suggest(h({ shift: shift('real', 'down', -1) }), null).action, 'review');
  assert.match(suggest(h({ sector: 'Cryptocurrency', shift: shift('real', 'down', -1) }), null).note, /reason to hold/);
  assert.strictEqual(suggest(h({ shift: shift('real', 'down', 0) }), null).why, 'falling, but so is its sector');
  assert.strictEqual(suggest(h({ shift: null }), null).action, 'hold');
});

test('earnings come before the other cautions; a big position is flagged, a fund is not', () => {
  assert.strictEqual(suggest(h({ weightPct: 20 }), row({ earningsInDays: 1 })).note, 'earnings tomorrow');
  assert.strictEqual(suggest(h({ weightPct: 20 }), row()).note, 'already 20% of holdings');
  assert.strictEqual(suggest(h({ weightPct: 20 }), null).action, 'review');
  assert.strictEqual(suggest(h({ weightPct: 40, sector: 'Broad Market' }), null).action, 'hold');
});

test('close to a trigger is get ready; a row in its cooldown is left alone', () => {
  assert.strictEqual(suggest(h(), row({ state: 'close' })).action, 'ready');
  assert.strictEqual(suggest(h(), row({ suppressed: true })).action, 'hold');
});

test('an add the board is holding back is never shown as an add', () => {
  const s = suggest(h(), row({ shares: 0, tag: 'POOR ODDS' }));
  assert.strictEqual(s.action, 'wait');
  assert.strictEqual(s.why, 'add held back: too little upside for the risk');
});

test('a trade held back by its track record is a wait, not a trade', () => {
  const held = { symbol: 'NOVA', direction: 'trim', tag: 'RAN HOT', standing: 'against' };
  assert.deepStrictEqual(suggest(h(), null, held), { action: 'wait', sizePct: null, why: 'trim held back: poor track record', note: 'signal: ran up fast' });
  assert.strictEqual(suggest(h(), null, { ...held, standing: 'unproven' }).why, 'trim held back: not proven yet');
});

test('an old or missing board suggests no trades', () => {
  const now = Date.parse('2026-12-14T19:00:00Z');
  const snap = { asOf: '2026-12-11T23:20:00Z', rows: [row()] };
  assert.strictEqual(readBoard(snap, now).rows.NOVA.direction, 'add');            // Friday's board on Monday
  assert.deepStrictEqual(readBoard({ ...snap, asOf: '2026-12-04T23:20:00Z' }, now), { asOf: '2026-12-04T23:20:00Z', stale: true, rows: {}, held: {} });
  assert.strictEqual(readBoard(null, now).stale, true);
});

test('board chips in words, unknown ones as they are', () => {
  assert.strictEqual(reasonOf('TRANCHE 2/3'), 'staged buy 2 of 3 in a correction');
  assert.strictEqual(reasonOf('LOCK +100%'), '+100% gain: your profit step');
  assert.strictEqual(reasonOf('NEW THING'), 'new thing');
});
