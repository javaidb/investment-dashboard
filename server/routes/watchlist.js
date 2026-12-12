const express = require('express');
const watchlistCache = require('../watchlist-cache');

const MAX_PER_CALL = 50;

/**
 * /api/watchlist: every tracked symbol, for the dashboard and for other programs on the Pi.
 *
 * GET  /api/watchlist          { active, inactive, custom, reasons, totalSymbols }
 *                              reasons: why another program added a custom symbol,
 *                              { SYMBOL: { reason, note, source, addedAt } }
 * POST /api/watchlist/reload   re-read the cache file
 * POST /api/watchlist/custom   add symbols to the custom list if they aren't tracked yet
 *   body: { symbols: [{ symbol: "COHR", reason: "insider", note: "...", source: "edgar-watcher" }] }
 *         or one: { symbol, reason, note, source }
 *   -> { added: [...], existing: [...], invalid: [...] }   (at most 50 symbols a call)
 *   A symbol already active, sold (inactive) or custom is left as it is.
 */
function makeRouter(cache = watchlistCache) {
  const router = express.Router();

  router.get('/', (req, res) => {
    res.json(cache.getWatchlist());
  });

  router.post('/reload', (req, res) => {
    const stats = cache.reloadCache();
    res.json({ success: true, stats });
  });

  router.post('/custom', (req, res) => {
    const body = req.body || {};
    const entries = Array.isArray(body.symbols) ? body.symbols : (body.symbol ? [body] : null);
    if (!entries || !entries.length) {
      return res.status(400).json({ error: 'symbols is required, e.g. {"symbols": [{"symbol": "COHR", "reason": "insider"}]}' });
    }
    if (entries.length > MAX_PER_CALL) {
      return res.status(400).json({ error: `at most ${MAX_PER_CALL} symbols a call` });
    }
    const normalized = entries.map(e => (typeof e === 'string' ? { symbol: e } : (e || {})));
    try {
      res.json(cache.addCustomIfNew(normalized));
    } catch (error) {
      console.error('Watchlist custom add error:', error);
      res.status(500).json({ error: 'Failed to add symbols' });
    }
  });

  return router;
}

module.exports = makeRouter();
module.exports.makeRouter = makeRouter;
