const express = require('express');
const portfolioValueCache = require('../portfolio-value-cache');

/**
 * GET /api/holdings: what the portfolio holds now, for other programs on the Pi
 * (edgar-watcher's watchlist, dashpi-ops' cards) instead of reading the cache file.
 *
 * The latest day of the portfolio value history ("combined" by default; ?portfolio=
 * picks another), positions with shares > 0, largest first:
 *   { schema: 1, portfolio, asOf: "YYYY-MM-DD", updatedAt,
 *     holdings: [{ symbol, shares, marketValue, closePrice, costBasis }] }
 * marketValue is in CAD and 0 when there is no price. 404 when there is no history yet.
 */
function latestHoldings(entry) {
  const records = (entry && entry.dailyRecords) || [];
  if (!records.length) return null;
  // The newest day, without reordering the cache's own array
  const latest = records.reduce((a, b) => (String(b.date) > String(a.date) ? b : a));
  const holdings = Object.entries(latest.holdings || {})
    .filter(([, h]) => (h.shares || 0) > 1e-9)
    .map(([symbol, h]) => ({
      symbol,
      shares: h.shares,
      marketValue: h.marketValue || 0,
      closePrice: h.closePrice == null ? null : h.closePrice,
      costBasis: h.costBasis == null ? null : h.costBasis,
    }))
    .sort((a, b) => b.marketValue - a.marketValue || a.symbol.localeCompare(b.symbol));
  return { asOf: latest.date, holdings };
}

function makeRouter(cache = portfolioValueCache) {
  const router = express.Router();
  router.get('/', (req, res) => {
    const portfolio = String(req.query.portfolio || 'combined');
    const entry = cache.cache.get(portfolio);
    const latest = latestHoldings(entry);
    if (!latest) {
      return res.status(404).json({ schema: 1, portfolio, error: 'no portfolio history yet' });
    }
    res.json({ schema: 1, portfolio, asOf: latest.asOf, updatedAt: entry.lastModified || null,
               holdings: latest.holdings });
  });
  return router;
}

module.exports = makeRouter();
module.exports.makeRouter = makeRouter;
module.exports.latestHoldings = latestHoldings;
