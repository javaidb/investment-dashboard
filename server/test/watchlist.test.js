// Run: cd server && npm test
// /api/watchlist against a throwaway cache file: adding custom symbols from other programs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { WatchlistCache } = require('../watchlist-cache');
const { makeRouter } = require('../routes/watchlist');

function tempFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchlist-'));
  const file = path.join(dir, 'watchlist-cache.json');
  if (contents) fs.writeFileSync(file, JSON.stringify(contents));
  return file;
}

async function serve(cache) {
  const app = express();
  app.use(express.json());
  app.use('/api/watchlist', makeRouter(cache));
  const server = app.listen(0);
  await new Promise(r => server.once('listening', r));
  return { server, url: `http://127.0.0.1:${server.address().port}/api/watchlist` };
}

const post = (url, body) => fetch(`${url}/custom`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('adds only symbols not tracked anywhere, with their reason', async () => {
  const file = tempFile({ active: ['NVDA'], inactive: ['RIVN'], custom: ['MELI'] });   // an old file: no reasons
  const cache = new WatchlistCache(file);
  const { server, url } = await serve(cache);
  try {
    const res = await post(url, { symbols: [
      { symbol: 'cohr', reason: 'insider', note: 'CEO bought $1.2M', source: 'edgar-watcher' },
      { symbol: 'NVDA', reason: 'insider' },      // held
      { symbol: 'RIVN', reason: 'insider' },      // sold: stays inactive
      { symbol: 'MELI', reason: 'insider' },      // already custom, added by hand: no reason given to it
      { symbol: 'COHR', reason: 'insider' },      // twice in one call
      { symbol: 'bad symbol!' },
    ] });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(),
      { added: ['COHR'], existing: ['NVDA', 'RIVN', 'MELI', 'COHR'], invalid: ['bad symbol!'] });

    const wl = await (await fetch(url)).json();
    assert.deepStrictEqual(wl.active, ['NVDA']);
    assert.deepStrictEqual(wl.inactive, ['RIVN']);
    assert.deepStrictEqual(wl.custom, ['COHR', 'MELI']);
    assert.strictEqual(wl.reasons.COHR.reason, 'insider');
    assert.strictEqual(wl.reasons.COHR.note, 'CEO bought $1.2M');
    assert.strictEqual(wl.reasons.COHR.source, 'edgar-watcher');
    assert.ok(wl.reasons.COHR.addedAt);
    assert.strictEqual(wl.reasons.MELI, undefined);

    // Saved: a fresh cache from the same file has the symbol and its reason
    const again = new WatchlistCache(file).getWatchlist();
    assert.deepStrictEqual(again.custom, ['COHR', 'MELI']);
    assert.strictEqual(again.reasons.COHR.reason, 'insider');

    // Removing a custom symbol drops its reason
    cache.removeCustomSymbol('COHR');
    assert.strictEqual(cache.getWatchlist().reasons.COHR, undefined);
  } finally {
    server.close();
  }
});

test('one symbol, bad requests', async () => {
  const cache = new WatchlistCache(tempFile());
  const { server, url } = await serve(cache);
  try {
    const one = await (await post(url, { symbol: 'STWD', reason: 'insider' })).json();
    assert.deepStrictEqual(one.added, ['STWD']);
    assert.strictEqual((await post(url, {})).status, 400);
    const many = Array.from({ length: 51 }, (_, i) => ({ symbol: `T${i}` }));
    assert.strictEqual((await post(url, { symbols: many })).status, 400);
  } finally {
    server.close();
  }
});

test('a symbol held later stays where the holdings put it', () => {
  const cache = new WatchlistCache(tempFile());
  cache.addCustomIfNew([{ symbol: 'COHR', reason: 'insider' }]);
  cache.updateFromHoldings([{ symbol: 'NVDA', quantity: 5 }]);
  const wl = cache.getWatchlist();
  assert.deepStrictEqual(wl.custom, ['COHR']);
  assert.strictEqual(wl.reasons.COHR.reason, 'insider');
});
