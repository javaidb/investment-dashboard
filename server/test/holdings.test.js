// Run: cd server && npm test
// GET /api/holdings against a made-up portfolio history, and the atomic cache write.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { makeRouter } = require('../routes/holdings');

const history = {
  lastModified: '2026-12-10T21:30:00',
  dailyRecords: [
    { date: '2026-12-10', holdings: {
      NVDA: { shares: 10, marketValue: 2500, closePrice: 250, costBasis: 1200 },
      'XEQT.TO': { shares: 20, marketValue: 700, closePrice: 35, costBasis: 600 },
      RIVN: { shares: 1e-10, marketValue: 0, closePrice: 15, costBasis: 0 },     // dust after a sale
      NEWCO: { shares: 5, marketValue: 0, closePrice: null, costBasis: 50 },      // no price yet
    } },
    { date: '2026-12-09', holdings: { OLD: { shares: 3, marketValue: 30 } } },   // out of order on purpose
  ],
};

async function serve(cache) {
  const app = express();
  app.use('/api/holdings', makeRouter(cache));
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  return { server, url: `http://127.0.0.1:${server.address().port}/api/holdings` };
}

test('latest day, shares > 0, largest first', async () => {
  const { server, url } = await serve({ cache: new Map([['combined', history]]) });
  try {
    const body = await (await fetch(url)).json();
    assert.strictEqual(body.asOf, '2026-12-10');
    assert.strictEqual(body.updatedAt, '2026-12-10T21:30:00');
    assert.deepStrictEqual(body.holdings.map(h => h.symbol), ['NVDA', 'XEQT.TO', 'NEWCO']);
    assert.deepStrictEqual(body.holdings[0], { symbol: 'NVDA', shares: 10, marketValue: 2500, closePrice: 250, costBasis: 1200 });
    assert.strictEqual(body.holdings[2].closePrice, null);
    // The cache's own array is not reordered
    assert.strictEqual(history.dailyRecords[0].date, '2026-12-10');
  } finally { server.close(); }
});

test('404 before there is any history', async () => {
  const { server, url } = await serve({ cache: new Map() });
  try {
    const res = await fetch(`${url}?portfolio=combined`);
    assert.strictEqual(res.status, 404);
    assert.strictEqual((await res.json()).error, 'no portfolio history yet');
  } finally { server.close(); }
});

test('the cache file is written whole (temp file + rename)', () => {
  const cache = require('../portfolio-value-cache');
  const saved = { file: cache.cacheFile, map: cache.cache };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvc-'));
  try {
    cache.cacheFile = path.join(dir, 'portfolio-value-cache.json');
    cache.cache = new Map([['combined', history]]);
    cache.saveCache();
    assert.deepStrictEqual(fs.readdirSync(dir), ['portfolio-value-cache.json']);
    assert.strictEqual(JSON.parse(fs.readFileSync(cache.cacheFile, 'utf8')).combined.dailyRecords.length, 2);
  } finally {
    cache.cacheFile = saved.file;
    cache.cache = saved.map;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
