const express = require('express');
const fs = require('fs');
const path = require('path');
const portfolioValueCache = require('../portfolio-value-cache');
const holdingsCache = require('../cache');
const { computeTechnicals } = require('../services/holdings-technicals');

const PORTFOLIO_FILE = path.join(__dirname, '../data/cache', 'portfolios.json');

/**
 * GET /api/holdings: what the portfolio holds now, for other programs on the Pi
 * (edgar-watcher's watchlist, dashpi-ops' cards) instead of reading the cache file.
 *
 * The latest day of the portfolio value history ("combined" by default; ?portfolio=
 * picks another), positions with shares > 0, largest first:
 *   { schema: 1, portfolio, asOf: "YYYY-MM-DD", updatedAt,
 *     holdings: [{ symbol, shares, marketValue, closePrice, costBasis }] }
 * marketValue is in CAD and 0 when there is no price. 404 when there is no history yet.
 *
 * GET /api/holdings/technicals: where each holding stands (services/holdings-technicals.js),
 * from the Add/Trim board's own price series. Positions with a market value, largest first:
 *   { schema: 1, portfolio, asOf, updatedAt, benchmark: { symbol: "SPY", moves },
 *     holdings: [{ symbol, type, brokers, weightPct, pnlPct, closeDate, moves: { d1, w1, m1,
 *       m3, ytd }, aboveEma50Pct, aboveEma200Pct, above50wSmaPct, above200wSmaPct, rsi14,
 *       fromHigh52wPct, vsBenchmark3mPct, shift }],
 *     missing: [symbols with under 30 days of prices] }
 * shift: is the move a real change or a blip (services/trend-shift.js has the rules):
 *   { verdict: real|unconfirmed|blip|none, direction: up|down|null, agree, of, since, sessions,
 *     movePct, against: sector fund, checks: { size, held, trend, specific } }, each check with
 *   dir +1 / -1 / 0; null with too little history.
 * Percentages; null where there is too little history. Prices in CAD, as on the board.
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

function readTrades() {
  try {
    return JSON.parse(fs.readFileSync(PORTFOLIO_FILE, 'utf8')).masterPortfolio.trades || [];
  } catch (error) {
    return [];
  }
}

function boardSeries() {
  // Loaded on first use: the board's code lives in the P&L routes
  const pnl = require('./pnl');
  return {
    seriesFor: async (symbol, type) => (await pnl.buildPriceSeries(symbol, type)).series,
    rsiOf: (closes) => pnl.technicalSnapshot(closes).rsi ?? null,
    sectorOf: (symbol) => holdingsCache.get(symbol)?.sector || null,
  };
}

function makeRouter(cache = portfolioValueCache, { trades = readTrades, series = boardSeries } = {}) {
  const router = express.Router();

  router.get('/technicals', async (req, res) => {
    try {
      const portfolio = String(req.query.portfolio || 'combined');
      const entry = cache.cache.get(portfolio);
      const latest = latestHoldings(entry);
      if (!latest) {
        return res.status(404).json({ schema: 1, portfolio, error: 'no portfolio history yet' });
      }
      const result = await computeTechnicals({ holdings: latest.holdings, trades: trades(), ...series() });
      res.json({ schema: 1, portfolio, asOf: latest.asOf, updatedAt: entry.lastModified || null, ...result });
    } catch (error) {
      console.error('Holdings technicals error:', error);
      res.status(500).json({ schema: 1, error: error.message });
    }
  });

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
module.exports.readTrades = readTrades;
