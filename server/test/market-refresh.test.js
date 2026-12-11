// Run: cd server && npm test
// The after-close rebuild also refreshes what the dashboard compares against.
const test = require('node:test');
const assert = require('node:assert');
const { marketSymbols, refreshMarketSymbols } = require('../utils/market-data');

test('the market symbols cover the S&P 500, the dial and the sector benchmarks', () => {
  const symbols = marketSymbols();
  for (const s of ['SPY', 'TLT', '^VIX', 'HYG', 'XLK', 'XLU', 'SMH']) assert.ok(symbols.includes(s), s);
  assert.strictEqual(new Set(symbols).size, symbols.length);
});

test('every symbol is refreshed and one failure does not stop the rest', async () => {
  const asked = [];
  const refresh = async (symbol) => {
    asked.push(symbol);
    if (symbol === 'TLT') return { ok: false, added: 0, error: 'no data returned' };
    if (symbol === 'HYG') throw new Error('timeout');
    return { ok: true, added: symbol === 'SPY' ? 3 : 0 };
  };
  const symbols = ['SPY', 'TLT', 'HYG', 'XLK'];
  const r = await refreshMarketSymbols({ refresh, symbols, delayMs: 0 });
  assert.deepStrictEqual(asked.sort(), [...symbols].sort());
  assert.strictEqual(r.symbols, 4);
  assert.strictEqual(r.added, 3);
  assert.deepStrictEqual(r.failed.map(f => [f.symbol, f.error]).sort(),
                         [['HYG', 'timeout'], ['TLT', 'no data returned']]);
});
