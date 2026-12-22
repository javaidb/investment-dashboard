const express = require('express');
const router = express.Router();
const pnlCache = require('../pnl-cache');
const pnlCalculator = require('../pnl-calculator');
const fs = require('fs');
const path = require('path');
const historicalDataCache = require('../historical-cache');
const { isCanadianFundCode, fetchCanadianFundHistory } = require('../services/recurring-investments');
const { correctionStats, correctionStatsAsOf } = require('../utils/correction-waves');
const { riskRecord } = require('../utils/risk-backtest');
const { SECTOR_ETF_MAP, getSeries: getBenchSeries, backfillSymbol, runBatched, indexState, stateLabel, marketDial, ensureDialHistory } = require('../utils/market-data');

// File-based storage for portfolio data (same as portfolio.js)
const PORTFOLIO_FILE = path.join(__dirname, '../data/cache', 'portfolios.json');

// Master portfolio ID - single source of truth for all portfolio data
const MASTER_PORTFOLIO_ID = 'master-portfolio';

// Load portfolios from file (master portfolio structure)
function loadPortfolios() {
  try {
    if (fs.existsSync(PORTFOLIO_FILE)) {
      const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
      const portfolioData = JSON.parse(data);
      const portfolios = new Map();

      // Check if this is the NEW master portfolio format
      if (portfolioData.masterPortfolio && portfolioData.masterPortfolio.id === MASTER_PORTFOLIO_ID) {
        console.log('✅ PnL: Loading master portfolio format');
        portfolios.set(MASTER_PORTFOLIO_ID, portfolioData.masterPortfolio);
        console.log(`📊 PnL: Master portfolio loaded: ${portfolioData.masterPortfolio.holdings?.length || 0} holdings, ${portfolioData.masterPortfolio.trades?.length || 0} trades`);
        return portfolios;
      }

      // Fallback: Handle old format if needed (for backwards compatibility)
      const isOldFormat = Object.keys(portfolioData).some(key => {
        const item = portfolioData[key];
        return item && item.id && item.trades && item.holdings;
      });

      if (isOldFormat) {
        console.log('⚠️ PnL: Loading old portfolio format (consider migrating to master portfolio)');
        return new Map(Object.entries(portfolioData));
      }

      console.warn('⚠️ PnL: Unrecognized portfolio format');
    }

    return new Map();
  } catch (error) {
    console.error('Error loading portfolios:', error);
    return new Map();
  }
}

// Get PnL cache statistics
router.get('/stats', (req, res) => {
  try {
    const stats = pnlCache.getStats();
    res.json({
      success: true,
      ...stats
    });
  } catch (error) {
    console.error('PnL stats error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get PnL cache statistics',
      message: error.message
    });
  }
});

// Get PnL history for a specific symbol
router.get('/symbol/:symbol', (req, res) => {
  try {
    const { symbol } = req.params;
    const { startDate, endDate } = req.query;

    const pnlData = pnlCache.get(symbol, startDate, endDate);

    if (!pnlData) {
      return res.status(404).json({
        success: false,
        error: 'No PnL data found for this symbol',
        symbol
      });
    }

    res.json({
      success: true,
      ...pnlData
    });
  } catch (error) {
    console.error('PnL retrieval error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to retrieve PnL data',
      message: error.message
    });
  }
});

// Get a symbol's trades annotated with the realized P&L booked by each sell
// and the running realized total across sells (all amounts in CAD)
router.get('/symbol/:symbol/trades', async (req, res) => {
  try {
    const { symbol } = req.params;
    const portfolioId = req.query.portfolioId || MASTER_PORTFOLIO_ID;

    const portfolio = loadPortfolios().get(portfolioId);

    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    const symbolTrades = portfolio.trades?.filter(t => t.symbol === symbol) || [];

    if (symbolTrades.length === 0) {
      return res.json({
        success: true,
        symbol,
        portfolioId,
        trades: [],
        totalRealizedPnL: 0
      });
    }

    const assetInfo = {
      symbol,
      type: symbolTrades[0].type,
      currency: symbolTrades[0].currency || 'CAD'
    };

    const trades = await pnlCalculator.calculateTradeRealizedPnL(symbol, symbolTrades, assetInfo);
    const sells = trades.filter(t => t.realizedPnL !== null);

    res.json({
      success: true,
      symbol,
      portfolioId,
      trades,
      totalRealizedPnL: sells.length > 0 ? sells[sells.length - 1].cumulativeRealizedPnL : 0
    });

  } catch (error) {
    console.error('Trade realized PnL error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to calculate realized PnL for trades',
      message: error.message
    });
  }
});

/**
 * Sells booked in the last `days`, per symbol — the "have I already trimmed
 * this?" overlay for the trim recommendations card.
 *
 * A trim recommendation derived purely from allocation drift re-fires every
 * day until the drift is gone, so the same row nags forever and stops being
 * read. This endpoint is what lets the client suppress a position it was told
 * about and acted on three weeks ago.
 *
 * It also carries `epoch`, which is not windowed: the largest gain you have
 * actually realized on this position since you last held none of it. That is
 * what marks a profit-taking rung as already taken. Deriving it from booked
 * sells rather than storing "rungs taken" per symbol means it needs no state
 * to keep in sync and works retroactively over sells that predate the feature.
 *
 * Realized P&L and CAD conversion come from calculateTradeRealizedPnL rather
 * than a local walk, so these numbers cannot drift from the ones the P&L pages
 * show for the same sells. That needs the symbol's *full* trade history (epoch
 * average cost is retroactive), so the window filter is applied to the result,
 * never to the input.
 */
router.get('/recent-trims/:portfolioId', async (req, res) => {
  try {
    const { portfolioId } = req.params;
    const requestedDays = parseInt(req.query.days, 10);
    const days = Math.min(1825, Math.max(1, Number.isFinite(requestedDays) ? requestedDays : 180));

    const portfolio = loadPortfolios().get(portfolioId);

    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    const dayOf = (date) => new Date(date).toISOString().split('T')[0];
    const todayStr = dayOf(new Date());
    const cutoffStr = dayOf(new Date(Date.now() - days * 864e5));
    // Buys may be asked for over a longer window than sells: a staged add has to
    // see every buy since the correction began, and that can be well over a year.
    const requestedBuyDays = parseInt(req.query.buyDays, 10);
    const buyDays = Math.min(1825, Math.max(1, Number.isFinite(requestedBuyDays) ? requestedBuyDays : days));
    const buyCutoffStr = dayOf(new Date(Date.now() - buyDays * 864e5));
    const daysAgoOf = (dateStr) =>
      Math.floor((Date.parse(`${todayStr}T00:00:00Z`) - Date.parse(`${dateStr}T00:00:00Z`)) / 864e5);

    const allTrades = portfolio.trades || [];

    // Every symbol with any sell, not just recent ones: the window governs the
    // `events` overlay, but the ladder needs the whole current epoch.
    const symbolsWithSells = new Set(
      allTrades.filter(t => t.action === 'sell').map(t => t.symbol)
    );

    const bySymbol = {};
    const failed = [];

    for (const symbol of symbolsWithSells) {
      try {
        const symbolTrades = allTrades.filter(t => t.symbol === symbol);
        if (symbolTrades.length === 0) continue;

        const assetInfo = {
          symbol,
          type: symbolTrades[0].type,
          currency: symbolTrades[0].currency || 'CAD'
        };

        const priced = await pnlCalculator.calculateTradeRealizedPnL(symbol, symbolTrades, assetInfo);

        const events = priced
          .filter(t => t.action === 'sell' && dayOf(t.date) >= cutoffStr)
          .map(t => {
            const date = dayOf(t.date);
            const shares = t.quantity;
            const sharesAfter = t.sharesAfter ?? 0;
            const sharesBefore = sharesAfter + shares;
            return {
              date,
              daysAgo: daysAgoOf(date),
              shares,
              sharesAfter,
              proceedsCAD: t.totalCAD,
              priceCAD: shares > 0 ? t.totalCAD / shares : 0,
              // Share of the position sold, not share of the portfolio — this is
              // what makes "trimmed 12%" comparable across positions of any size.
              pctOfPosition: sharesBefore > 0 ? (shares / sharesBefore) * 100 : 0,
              realizedPnL: t.realizedPnL,
              realizedPnLPercent: t.realizedPnLPercent,
              // A sell that took the position to zero is an exit, not a trim.
              // Reported, not dropped: the client still wants to know it happened.
              closedOut: sharesAfter < 1e-9,
              accountType: t.accountType || null
            };
          })
          .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // newest first

        // The current epoch: everything after the last time the position went
        // to zero. Selling out and rebuying is a new position with a new cost
        // basis, so profit rungs taken against the old one no longer apply.
        let epochStart = 0;
        for (let i = 0; i < priced.length; i++) {
          if ((priced[i].sharesAfter ?? 0) < 1e-9) epochStart = i + 1;
        }
        const epochTrades = priced.slice(epochStart);
        const epochSells = epochTrades.filter(t => t.action === 'sell');
        const realizedGains = epochSells
          .map(t => t.realizedPnLPercent)
          .filter(v => typeof v === 'number' && Number.isFinite(v));

        const epoch = {
          startDate: epochTrades.length > 0 ? dayOf(epochTrades[0].date) : null,
          sellCount: epochSells.length,
          // The high-water mark of profit you have actually booked on this
          // position. null when the epoch has no sells — no rung taken yet.
          maxRealizedGainPct: realizedGains.length > 0 ? Math.max(...realizedGains) : null
        };

        const last = events[0] ?? null;
        bySymbol[symbol] = {
          lastTrimDate: last ? last.date : null,
          daysAgo: last ? last.daysAgo : null,
          trimCount: events.length,
          lastTrimShares: last ? last.shares : 0,
          lastTrimProceedsCAD: last ? last.proceedsCAD : 0,
          lastTrimPctOfPosition: last ? last.pctOfPosition : 0,
          closedOut: last ? last.closedOut : false,
          totalSharesSold: events.reduce((s, e) => s + e.shares, 0),
          totalProceedsCAD: events.reduce((s, e) => s + e.proceedsCAD, 0),
          realizedPnLCAD: events.reduce((s, e) => s + (e.realizedPnL || 0), 0),
          epoch,
          events
        };
      } catch (error) {
        console.error(`Recent trims failed for ${symbol}:`, error.message);
        failed.push({ symbol, error: error.message });
      }
    }

    /**
     * Buys in the same window, so the board can mute an add you already made.
     *
     * The mirror of the sell cooldown above, and computed far more cheaply: a
     * buy realizes nothing, so there is no cost-basis walk to do — only the date
     * and the CAD amount matter. Kept in this endpoint rather than a new one
     * because it is the same file, the same window and the same request the
     * board already makes.
     */
    const buysBySymbol = {};
    const recentBuys = allTrades.filter(t => t.action === 'buy' && dayOf(t.date) >= buyCutoffStr);

    if (recentBuys.length > 0) {
      const { getDailyRates } = require('../utils/currency');
      const earliest = recentBuys.reduce(
        (min, t) => (new Date(t.date) < min ? new Date(t.date) : min), new Date(recentBuys[0].date));
      const needsFx = recentBuys.some(t => t.currency === 'USD');
      const fx = needsFx ? await getDailyRates(earliest) : null;

      for (const t of recentBuys) {
        const date = dayOf(t.date);
        const amountCAD = t.currency === 'USD' && fx
          ? (t.total || 0) * fx.get(date)
          : (t.total || 0);

        const entry = buysBySymbol[t.symbol] || (buysBySymbol[t.symbol] = {
          lastBuyDate: null, daysAgo: null, buyCount: 0,
          lastBuyShares: 0, lastBuyAmountCAD: 0,
          totalSharesBought: 0, totalAmountCAD: 0,
          // Each buy, so a staged add can tell which tranches are already in
          events: []
        });
        entry.events.push({ date, shares: t.quantity || 0, amountCAD });

        entry.buyCount += 1;
        entry.totalSharesBought += t.quantity || 0;
        entry.totalAmountCAD += amountCAD;
        // Newest wins; ties keep the first seen, which is arbitrary but stable
        if (entry.lastBuyDate == null || date > entry.lastBuyDate) {
          entry.lastBuyDate = date;
          entry.daysAgo = daysAgoOf(date);
          entry.lastBuyShares = t.quantity || 0;
          entry.lastBuyAmountCAD = amountCAD;
        }
      }
    }

    res.json({
      success: true,
      portfolioId,
      days,
      asOf: todayStr,
      since: cutoffStr,
      symbolCount: Object.keys(bySymbol).length,
      bySymbol,
      buysBySymbol,
      failed
    });

  } catch (error) {
    console.error('Recent trims error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to load recent trims',
      message: error.message
    });
  }
});

/**
 * Close price with its 50- and 200-day EMAs, in CAD.
 *
 * The daily P&L records already carry a CAD close, but only from the first
 * purchase onward — far too short a run-up to seed a 200-day average. This
 * reads the permanent historical cache instead, which predates ownership, and
 * converts per-date so the series obeys the same CAD rule as everything else.
 *
 * EMAs are seeded with the simple average of the first `period` closes and
 * emitted only from that point on: a value at bar 3 of a 200-day average is
 * arithmetic, not information.
 */
function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

async function buildPriceSeries(symbol, assetType) {
  const cached = historicalDataCache.get(symbol, 'max');
  const points = (cached?.data || [])
    .filter(p => p && p.date && typeof p.close === 'number' && p.close > 0)
    .map(p => ({ date: new Date(p.date).toISOString().split('T')[0], close: p.close }));

  if (points.length === 0) return { series: [], converts: false };

  // Deduplicate: the cache has been appended to over time and mixes date formats
  const byDate = new Map(points.map(p => [p.date, p]));
  const ordered = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));

  const { needsUsdToCadConversion, getDailyRates } = require('../utils/currency');
  const converts = needsUsdToCadConversion(symbol, assetType);
  const fx = converts ? await getDailyRates(new Date(ordered[0].date)) : null;

  const closes = ordered.map(p => (converts ? p.close * fx.get(p.date) : p.close));
  const ema50 = emaSeries(closes, 50);
  const ema200 = emaSeries(closes, 200);

  return {
    converts,
    series: ordered.map((p, i) => ({
      date: p.date, close: closes[i], ema50: ema50[i], ema200: ema200[i],
    })),
  };
}

router.get('/price-series/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { series, converts } = await buildPriceSeries(symbol, req.query.type === 'c' ? 'c' : 's');
    res.json({
      success: true, symbol, currencyConverted: converts, totalPoints: series.length, series,
      // Same series, same call as ema-batch — so the swings drawn on the chart
      // are the ones the board's tranche count was read from
      correction: correctionStats(series),
    });
  } catch (error) {
    console.error('Price series error:', error);
    res.status(500).json({ success: false, error: 'Failed to build price series', message: error.message });
  }
});

const REVERSION_WINDOW_DAYS = 3 * 365;
/**
 * "Now", for a statistic: the date of the series' last bar, not the clock.
 * Identical for a live series, and it is what lets the same function be asked
 * about a series cut off at some past date without it peeking past the cut.
 */
const asOfMs = (series) => Date.parse(series[series.length - 1]?.date) || Date.now();
const FORWARD_DAYS = 60;

/**
 * How this symbol has behaved the last few times it slipped under its 200 EMA.
 *
 * Measured, never assumed. "It always bounces back" is the most seductive thing
 * a chart can look like and it is often just false: ENB spends 43% of all days
 * under its 200, and buying every cross below it over the full history returned
 * -1.9% at 60 days against a +1.2% baseline. Over the last three years the same
 * setup returned +3.9% with a 62% hit rate. Both are true, which is exactly why
 * the caller gets numbers to threshold rather than a verdict.
 *
 * Windowed to three years, and only when three years of EMA-200-valid history
 * actually exist. A shorter sample would happily "confirm" a pattern out of four
 * crossings. Since the EMA itself needs 200 bars to exist, that means roughly
 * four years of prices before a symbol is eligible at all.
 *
 * @param {{date: string, close: number, ema200: number|null}[]} series
 */
function reversionStats(series) {
  const usable = series.filter(p => p.ema200 != null && p.close != null);
  if (usable.length < 2) return null;

  const spanDays =
    (Date.parse(usable[usable.length - 1].date) - Date.parse(usable[0].date)) / 864e5;
  if (spanDays < REVERSION_WINDOW_DAYS) {
    return { eligible: false, reason: 'insufficient-history', spanDays: Math.round(spanDays) };
  }

  // Events are found inside the window, but forward returns may run past its
  // start, so the walk uses the full array and filters by date.
  const cutoff = new Date(asOfMs(series) - REVERSION_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);

  const events = [];
  let currentBelowFrom = null;

  for (let i = 1; i < usable.length; i++) {
    const prev = usable[i - 1];
    const cur = usable[i];
    const wasBelow = prev.close < prev.ema200;
    const isBelow = cur.close < cur.ema200;

    if (!wasBelow && isBelow) {
      currentBelowFrom = i;
      if (cur.date >= cutoff) {
        // Trading days until it closed back above; null if still under
        let reclaimDays = null;
        for (let j = i + 1; j < usable.length; j++) {
          if (usable[j].close >= usable[j].ema200) { reclaimDays = j - i; break; }
        }
        const fwd = i + FORWARD_DAYS < usable.length
          ? ((usable[i + FORWARD_DAYS].close - cur.close) / cur.close) * 100
          : null;
        events.push({
          date: cur.date,
          depthPct: ((cur.close - cur.ema200) / cur.ema200) * 100,
          reclaimDays,
          forward60Pct: fwd,
        });
      }
    }
    if (wasBelow && !isBelow) currentBelowFrom = null;
  }

  const quantile = (arr, q) => {
    if (arr.length === 0) return null;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * q))];
  };

  const reclaims = events.map(e => e.reclaimDays).filter(d => d != null);
  const forwards = events.map(e => e.forward60Pct).filter(v => v != null);
  const last = usable[usable.length - 1];
  const below = last.close < last.ema200;

  return {
    eligible: true,
    windowDays: REVERSION_WINDOW_DAYS,
    spanDays: Math.round(spanDays),
    events: events.length,
    // Unreclaimed dips are the ones that hurt, so they are counted separately
    // rather than quietly dropped from the reclaim distribution.
    unreclaimed: events.length - reclaims.length,
    medianReclaimDays: quantile(reclaims, 0.5),
    p90ReclaimDays: quantile(reclaims, 0.9),
    forward60WinPct: forwards.length
      ? (forwards.filter(v => v > 0).length / forwards.length) * 100 : null,
    forward60MeanPct: forwards.length
      ? forwards.reduce((s, v) => s + v, 0) / forwards.length : null,
    forward60Count: forwards.length,
    // Where it stands right now
    below,
    belowByPct: below ? ((last.ema200 - last.close) / last.ema200) * 100 : 0,
    daysBelow: below && currentBelowFrom != null ? usable.length - 1 - currentBelowFrom : 0,
  };
}

// What "basing" means, in numbers. Server-side because the backtest below has
// to measure the same shape that fires live — if the client could redefine it,
// the win rate would describe a different rule than the one being applied.
const BASE_CV_WINDOW = 60;      // recent volatility
const BASE_CV_BASELINE = 180;   // what it is compressing relative to
const BASE_CV_RATIO = 0.6;      // recent must be ≤60% of baseline
const BASE_FLAT_PCT = 2;        // |EMA50 slope| over 60d, in percent

/**
 * Extended under the 200, but the range has tightened and the trend has levelled.
 *
 * A different shape from `reversionStats`, and deliberately so: that one is a
 * fresh, shallow dip on something still in an uptrend, and its gates explicitly
 * throw out anything deep or long. This is the opposite case — months under the
 * 200 EMA, well below it, no longer falling. GRAB sat 10.4% under its 200 for
 * 151 days with volatility down from 14.5% to 5.1%, which no existing trigger
 * described.
 *
 * "Levelled" is the load-bearing condition. Compression alone also describes a
 * decline pausing before it continues, so the 50 EMA has to have stopped
 * falling before any of it counts.
 */
function basingStats(series) {
  const usable = series.filter(p => p.ema200 != null && p.ema50 != null && p.close != null);
  if (usable.length < BASE_CV_BASELINE + BASE_CV_WINDOW) {
    return { eligible: false, reason: 'insufficient-history' };
  }
  const spanDays =
    (Date.parse(usable[usable.length - 1].date) - Date.parse(usable[0].date)) / 864e5;
  if (spanDays < REVERSION_WINDOW_DAYS) {
    return { eligible: false, reason: 'insufficient-history', spanDays: Math.round(spanDays) };
  }

  const closes = usable.map(p => p.close);
  const cv = (end, n) => {
    if (end + 1 < n) return null;
    const w = closes.slice(end + 1 - n, end + 1);
    const mean = w.reduce((s, v) => s + v, 0) / w.length;
    if (!(mean > 0)) return null;
    const sd = Math.sqrt(w.reduce((s, v) => s + (v - mean) ** 2, 0) / w.length);
    return (sd / mean) * 100;
  };

  const qualifies = (i) => {
    if (i < BASE_CV_BASELINE) return false;
    if (closes[i] >= usable[i].ema200) return false;         // must be under the 200
    const recent = cv(i, BASE_CV_WINDOW);
    const baseline = cv(i, BASE_CV_BASELINE);
    if (recent == null || baseline == null || baseline === 0) return false;
    if (recent / baseline > BASE_CV_RATIO) return false;      // not compressing
    const past = usable[i - BASE_CV_WINDOW]?.ema50;
    if (past == null || past === 0) return false;
    const slope = ((usable[i].ema50 - past) / past) * 100;
    return Math.abs(slope) <= BASE_FLAT_PCT;                  // and no longer falling
  };

  const cutoff = new Date(asOfMs(series) - REVERSION_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  const episodes = [];
  let inRun = false;
  for (let i = 0; i < usable.length; i++) {
    const q = qualifies(i);
    // Only the first day of a run is an event; every day of a three-month base
    // would otherwise be counted as its own confirmation of the pattern.
    if (q && !inRun && usable[i].date >= cutoff) {
      const fwd = i + FORWARD_DAYS < usable.length
        ? ((closes[i + FORWARD_DAYS] - closes[i]) / closes[i]) * 100
        : null;
      episodes.push({ date: usable[i].date, forward60Pct: fwd });
    }
    inRun = q;
  }

  const forwards = episodes.map(e => e.forward60Pct).filter(v => v != null);
  const i = usable.length - 1;
  const recentCv = cv(i, BASE_CV_WINDOW);
  const baselineCv = cv(i, BASE_CV_BASELINE);
  const past50 = usable[i - BASE_CV_WINDOW]?.ema50;

  return {
    eligible: true,
    episodes: episodes.length,
    forward60WinPct: forwards.length
      ? (forwards.filter(v => v > 0).length / forwards.length) * 100 : null,
    forward60MeanPct: forwards.length
      ? forwards.reduce((s, v) => s + v, 0) / forwards.length : null,
    forward60Count: forwards.length,
    // Current reading, so the row can explain itself without a second request
    basingNow: qualifies(i),
    belowEma200Pct: closes[i] < usable[i].ema200
      ? ((usable[i].ema200 - closes[i]) / usable[i].ema200) * 100 : 0,
    cvRecent: recentCv,
    cvBaseline: baselineCv,
    cvRatio: recentCv != null && baselineCv ? recentCv / baselineCv : null,
    ema50SlopePct: past50 ? ((usable[i].ema50 - past50) / past50) * 100 : null,
  };
}

/**
 * How stretched above its 200 EMA this symbol is, against its own habit.
 *
 * "Above trend" on its own describes every healthy uptrend — a fixed threshold
 * calls a steady compounder extended every day of its life and a volatile name
 * never. Ranked against the symbol's own last three years instead, +21% over
 * the 200 means something: it is either where this name usually lives, or
 * somewhere it has rarely been.
 */
function extensionStats(series) {
  const cutoff = new Date(asOfMs(series) - REVERSION_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  const dist = series
    .filter(p => p.ema200 != null && p.close != null && p.date >= cutoff)
    .map(p => ((p.close - p.ema200) / p.ema200) * 100);
  // A year of readings at the least — fewer is a mood, not a habit
  if (dist.length < 250) return { eligible: false, reason: 'insufficient-history', days: dist.length };
  const current = dist[dist.length - 1];
  const sorted = [...dist].sort((a, b) => a - b);
  const q = (f) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))];
  return {
    eligible: true,
    days: dist.length,
    current,
    // Share of days it sat closer to (or further under) its 200 than today
    percentile: (dist.filter(d => d < current).length / dist.length) * 100,
    median: q(0.5),
    p80: q(0.8),
    p90: q(0.9),
  };
}

/**
 * How much this symbol moves on an ordinary day, over the last three months.
 *
 * For sizing: 10% of a position is a very different amount of risk on a name
 * that moves 4% a day than on one that moves 1%.
 */
function volatilityOf(series) {
  const closes = series.slice(-61).map(p => p.close).filter(c => c > 0);
  if (closes.length < 30) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length);
  return { dailyPct: sd * 100, annualPct: sd * Math.sqrt(252) * 100, days: rets.length };
}

/**
 * The momentum/oscillator set, derived from the same closes as the EMAs above.
 *
 * Holdings already get these from the rebalancing-recommendations route, which
 * only ever runs over what you own. Entry candidates have no position and so no
 * row there, and without momentum three of the four entry triggers cannot fire
 * at all — `reclaim` needs rising confirmation, `reversal` needs both horizons,
 * `dip` needs RSI. Computed here so the entry column sees the same shapes the
 * add column does.
 */
function technicalSnapshot(closes) {
  if (!Array.isArray(closes) || closes.length < 2) return {};
  const last = closes[closes.length - 1];
  const back = (n) => (closes.length > n ? closes[closes.length - 1 - n] : null);
  const pctFrom = (v) => (v == null || v === 0 ? null : ((last - v) / v) * 100);

  const sma = (p) => (closes.length < p
    ? null
    : closes.slice(-p).reduce((s, v) => s + v, 0) / p);

  // Wilder-style seed over the trailing window, matching the screener's RSI
  let rsi = null;
  if (closes.length >= 15) {
    let gain = 0, loss = 0;
    for (let i = closes.length - 14; i < closes.length; i++) {
      const d = closes[i] - closes[i - 1];
      if (d > 0) gain += d; else loss -= d;
    }
    const ag = gain / 14, al = loss / 14;
    rsi = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }

  let macdBullish = null;
  if (closes.length >= 35) {
    const ema = (vals, p) => {
      const k = 2 / (p + 1);
      const out = new Array(vals.length).fill(null);
      let e = vals.slice(0, p).reduce((s, v) => s + v, 0) / p;
      out[p - 1] = e;
      for (let i = p; i < vals.length; i++) { e = vals[i] * k + e * (1 - k); out[i] = e; }
      return out;
    };
    const e12 = ema(closes, 12), e26 = ema(closes, 26);
    const line = [];
    for (let i = 25; i < closes.length; i++) line.push(e12[i] - e26[i]);
    if (line.length >= 9) {
      const sig = ema(line, 9);
      macdBullish = line[line.length - 1] > sig[sig.length - 1];
    }
  }

  let bollingerB = null;
  const s20 = sma(20);
  if (s20 != null) {
    const win = closes.slice(-20);
    const sd = Math.sqrt(win.reduce((s, v) => s + (v - s20) ** 2, 0) / win.length);
    if (sd > 0) bollingerB = (last - (s20 - 2 * sd)) / (4 * sd);
  }

  return {
    rsi,
    momentum5: pctFrom(back(5)),
    momentum20: pctFrom(back(20)),
    distanceFromMA20: pctFrom(s20),
    distanceFromMA50: pctFrom(sma(50)),
    macdBullish,
    bollingerB,
  };
}

/**
 * Latest close against its own 50/200 EMAs, for many symbols at once.
 *
 * The board needs this for every holding, not just the charted one, and it has
 * to be the *same* numbers the chart draws — a trim that fires on "above both
 * EMAs" must agree with the EMA lines the user is looking at when they ask why.
 */
router.post('/ema-batch', async (req, res) => {
  try {
    const symbols = Array.isArray(req.body?.symbols) ? req.body.symbols.slice(0, 700) : [];
    const types = req.body?.types || {};
    const bySymbol = {};

    // Only the board's holdings ask for this: it replays each symbol's whole
    // history, and it needs the board's own thresholds to replay the same rule.
    const risk = req.body?.risk && typeof req.body.risk === 'object' ? req.body.risk : null;
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    const riskParams = risk ? {
      belowEma200Pct: num(risk.belowEma200Pct, 10),
      momentum20Pct: num(risk.momentum20Pct, -15),
      corrMinEpisodes: num(risk.corrMinEpisodes, 3),
      dipMinEvents: num(risk.dipMinEvents, 5),
    } : null;
    // The record is only as long as the shorter of the two histories, so the
    // benchmarks are stretched back to match the stocks before anything is
    // replayed. One attempt per fund per process; a failure just leaves the
    // early years unadjusted, as they were.
    if (risk) {
      const funds = [...new Set(['SPY', ...symbols.map(s => SECTOR_ETF_MAP[risk.sectors?.[s]]).filter(Boolean)])];
      await runBatched(funds, async (etf) => {
        const r = await backfillSymbol(etf);
        if (r.added > 0) console.log(`📜 Backfilled ${r.added} older bars for ${etf}`);
        else if (r.ok === false) console.warn(`Backfill failed for ${etf}: ${r.error}`);
      }, { concurrency: 4, delayMs: 250 });
    }

    const benchCache = {};
    const bench = (etf) => {
      if (!etf) return null;
      if (!(etf in benchCache)) {
        benchCache[etf] = getBenchSeries(etf).map(p => ({ date: p.d, close: p.c })).filter(p => p.close > 0);
      }
      return benchCache[etf];
    };

    for (const symbol of symbols) {
      try {
        const { series } = await buildPriceSeries(symbol, types[symbol] === 'c' ? 'c' : 's');
        if (series.length === 0) continue;
        const last = series[series.length - 1];
        if (last.close == null) continue;
        bySymbol[symbol] = {
          date: last.date,
          close: last.close,
          ema50: last.ema50,
          ema200: last.ema200,
          // Percent above each trend line; null when the EMA has too little history
          aboveEma50Pct: last.ema50 ? ((last.close - last.ema50) / last.ema50) * 100 : null,
          aboveEma200Pct: last.ema200 ? ((last.close - last.ema200) / last.ema200) * 100 : null,
          // Free to compute here: buildPriceSeries already produced the full
          // EMA-200 array this walks, so it costs one pass over data in hand
          reversion: reversionStats(series),
          basing: basingStats(series),
          // Where it is in a correction, and how this symbol's past ones unfolded
          // The finished corrections are for the chart only — see /price-series
          correction: (({ past, ...rest }) => rest)(correctionStats(series)),
          extension: extensionStats(series),
          volatility: volatilityOf(series),
          riskRecord: riskParams
            ? riskRecord(series, [bench('SPY'), bench(SECTOR_ETF_MAP[risk.sectors?.[symbol]])].filter(Boolean), riskParams)
            : undefined,
          ...technicalSnapshot(series.map(p => p.close)),
        };
      } catch (e) {
        console.warn(`EMA batch failed for ${symbol}: ${e.message}`);
      }
    }

    res.json({ success: true, count: Object.keys(bySymbol).length, bySymbol });
  } catch (error) {
    console.error('EMA batch error:', error);
    res.status(500).json({ success: false, error: 'Failed to build EMA batch', message: error.message });
  }
});

/**
 * Which holdings move together.
 *
 * Position and sector caps both miss this: four names in three sectors that
 * rise and fall on the same days are one bet, and nothing on the board says so.
 * Correlation of daily returns over the last `days` sessions, on the dates each
 * pair has in common. Only pairs at 0.5 or above are returned — the client
 * applies its own, higher, threshold.
 */
router.post('/correlation', async (req, res) => {
  try {
    const symbols = Array.isArray(req.body?.symbols) ? req.body.symbols.slice(0, 80) : [];
    const types = req.body?.types || {};
    const days = Math.min(500, Math.max(40, parseInt(req.body?.days, 10) || 120));

    const returns = {};
    for (const symbol of symbols) {
      try {
        const { series } = await buildPriceSeries(symbol, types[symbol] === 'c' ? 'c' : 's');
        const tail = series.slice(-(days + 1));
        const m = new Map();
        for (let i = 1; i < tail.length; i++) {
          if (tail[i - 1].close > 0 && tail[i].close > 0) m.set(tail[i].date, Math.log(tail[i].close / tail[i - 1].close));
        }
        if (m.size >= 30) returns[symbol] = m;
      } catch (e) { /* skip */ }
    }

    const names = Object.keys(returns);
    const pairs = {};
    for (const s of names) pairs[s] = [];
    for (let a = 0; a < names.length; a++) {
      for (let b = a + 1; b < names.length; b++) {
        const A = returns[names[a]], B = returns[names[b]];
        const xs = [], ys = [];
        for (const [d, v] of A) { const w = B.get(d); if (w != null) { xs.push(v); ys.push(w); } }
        if (xs.length < 30) continue;
        const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
        const my = ys.reduce((s, v) => s + v, 0) / ys.length;
        let sxy = 0, sxx = 0, syy = 0;
        for (let i = 0; i < xs.length; i++) {
          sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2;
        }
        const r = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
        if (r >= 0.5) {
          pairs[names[a]].push({ symbol: names[b], r: Math.round(r * 100) / 100 });
          pairs[names[b]].push({ symbol: names[a], r: Math.round(r * 100) / 100 });
        }
      }
    }
    for (const s of names) pairs[s].sort((x, y) => y.r - x.r);
    res.json({ success: true, days, pairs });
  } catch (error) {
    console.error('Correlation error:', error);
    res.status(500).json({ success: false, error: 'Failed to compute correlation', message: error.message });
  }
});

/**
 * What the board proposed, day by day — the raw material for asking whether
 * following it helped.
 *
 * The board is derived fresh on every render and remembers nothing, so there
 * was no way to look back at what it said three weeks ago. One snapshot per
 * day, the latest write for a day winning. Kept beside the portfolio data
 * rather than in a price cache: it cannot be rebuilt if it is lost.
 */
const BOARD_LOG_FILE = path.join(__dirname, '../data/cache/board-log.json');
function loadBoardLog() {
  try { return JSON.parse(fs.readFileSync(BOARD_LOG_FILE, 'utf8')); }
  catch { return { days: {} }; }
}

router.post('/board-log', (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 200) : [];
    const clean = rows
      .filter(r => r && typeof r.symbol === 'string' && ['sell', 'trim', 'add'].includes(r.direction))
      .map(r => ({
        symbol: r.symbol,
        direction: r.direction,
        // 'ask' is a proposal with an amount; 'close' is a row waiting on a trigger
        state: r.state === 'close' ? 'close' : 'ask',
        tag: String(r.tag || '').slice(0, 40),
        amountCAD: Number.isFinite(Number(r.amountCAD)) ? Math.round(Number(r.amountCAD)) : 0,
        priceCAD: Number.isFinite(Number(r.priceCAD)) ? Number(r.priceCAD) : null,
        // Held back by its track record: graded like any other, but nobody was told to do it
        ...(r.withheld === true ? { withheld: true } : {}),
      }));
    const log = loadBoardLog();
    // The local calendar day: an evening session must not be filed under tomorrow
    const today = new Date().toLocaleDateString('en-CA');
    log.days[today] = clean;
    // Which rule set produced today's board, so a record that spans a rule
    // change can say so. Beside the days, not inside them: older entries have none.
    // What the market dial said, so the live record can be split by it later
    if (typeof req.body?.riskOff === 'boolean') {
      log.regime = log.regime || {};
      log.regime[today] = req.body.riskOff;
    }
    if (typeof req.body?.rules === 'string' && req.body.rules) {
      log.rules = log.rules || {};
      log.rules[today] = req.body.rules.slice(0, 40);
    }
    fs.mkdirSync(path.dirname(BOARD_LOG_FILE), { recursive: true });
    fs.writeFileSync(BOARD_LOG_FILE, JSON.stringify(log));
    res.json({ success: true, date: today, rows: clean.length, daysLogged: Object.keys(log.days).length });
  } catch (error) {
    console.error('Board log error:', error);
    res.status(500).json({ success: false, error: 'Failed to write board log', message: error.message });
  }
});

// ── shared by the two replays below ───────────────────────────────────────────

/** Last index at or before a date, in a sorted array of objects keyed by `key`. */
function atOrBefore(arr, key, date) {
  let lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid][key] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * The lowest close in the `h` sessions after bar `idx`, as a percent of that
 * bar's close (zero or negative). Null until all `h` sessions have happened —
 * the same rule the forward move follows, so the two always describe the same
 * window.
 *
 * This is what a trim is for and what the end-of-window move cannot see: a
 * name that fell 12% and came back was a chance to buy the slice back lower,
 * and reads as "the trim was wrong" if only the last day is looked at.
 */
function lowWithin(series, idx, h) {
  if (idx < 0 || idx + h >= series.length) return null;
  const base = series[idx].close;
  if (!(base > 0)) return null;
  let lo = base;
  for (let j = idx + 1; j <= idx + h; j++) if (series[j].close < lo) lo = series[j].close;
  return (lo / base - 1) * 100;
}

/**
 * Every indicator the board reads, from a series cut off at the day in
 * question — so nothing in it can have seen that day's future. `corrSnap` is
 * the correction reading for the cut's last bar, from `correctionStatsAsOf`
 * (absent when the symbol had too little history that day).
 */
function indicatorsAsOf(cut, corrSnap, flow) {
  const bar = cut[cut.length - 1];
  const vol = volatilityOf(cut);
  return {
    aboveEma50Pct: bar.ema50 ? ((bar.close - bar.ema50) / bar.ema50) * 100 : null,
    aboveEma200Pct: bar.ema200 ? ((bar.close - bar.ema200) / bar.ema200) * 100 : null,
    ...technicalSnapshot(cut.slice(-260).map(p => p.close)),
    reversion: reversionStats(cut),
    basing: null,
    extension: extensionStats(cut),
    correction: corrSnap
      ? { eligible: true, thresholdPct: corrSnap.thresholdPct, minDepthPct: corrSnap.minDepthPct,
          history: { ...corrSnap.history, byLow: corrSnap.history.byLow.slice(0, 1) },
          now: { ...corrSnap.now, swings: undefined } }
      : { eligible: false },
    volatilityPct: vol ? vol.dailyPct : null,
    closeCAD: bar.close,
    cmf: flow ? (flow.get(bar.date) ?? null) : null,
  };
}

/**
 * Chaikin money flow for every day of a symbol's history, keyed by date.
 *
 * The same twenty-bar reading the live indicators carry (`calculateCMF`), so
 * a replay can ask what it was on any past day. Built from the raw bars: the
 * price series the replays walk keeps only closes. Null where there is no
 * volume to weigh — a mutual fund, or a day the feed left blank.
 */
function moneyFlowByDate(symbol, period = 20) {
  const out = new Map();
  const raw = historicalDataCache.get(symbol, 'max')?.data || [];
  const byDay = new Map();
  for (const p of raw) {
    if (!p || !p.date || p.close == null) continue;
    byDay.set(new Date(p.date).toISOString().split('T')[0], p);
  }
  const bars = [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const mfv = [], vol = [];
  for (const [, p] of bars) {
    const ok = p.high != null && p.low != null && p.volume != null;
    const range = ok ? p.high - p.low : 0;
    mfv.push(ok ? (range === 0 ? 0 : (2 * p.close - p.high - p.low) / range) * p.volume : 0);
    vol.push(ok ? p.volume : 0);
  }
  let sumM = 0, sumV = 0;
  for (let i = 0; i < bars.length; i++) {
    sumM += mfv[i]; sumV += vol[i];
    if (i >= period) { sumM -= mfv[i - period]; sumV -= vol[i - period]; }
    if (i >= period - 1 && sumV > 0) out.set(bars[i][0], sumM / sumV);
  }
  return out;
}

/** Benchmark closes up to a date, each fund's series loaded once. */
function makeBenchUpTo() {
  const prices = {};
  return (etf, date) => {
    if (!(etf in prices)) prices[etf] = getBenchSeries(etf);
    const arr = prices[etf];
    const i = atOrBefore(arr, 'd', date);
    return i < 0 ? [] : arr.slice(Math.max(0, i - 400), i + 1).map(p => p.c);
  };
}

/** The market and each sector fund as they stood on a date. */
function marketAsOf(date, etfs, benchUpTo) {
  const spyState = indexState(benchUpTo('SPY', date));
  if (!spyState) return null;
  const bySector = {};
  for (const [sector, etf] of Object.entries(SECTOR_ETF_MAP)) {
    if (!etfs.includes(etf)) continue;
    const st = indexState(benchUpTo(etf, date));
    if (st) bySector[sector] = {
      etf, label: stateLabel(st.score), drawdownPct: st.drawdownPct,
      return20dPct: st.return20dPct, vs200Pct: st.vs200Pct, inCorrection: st.inCorrection,
    };
  }
  return {
    score: spyState.score, label: stateLabel(spyState.score), drawdownPct: spyState.drawdownPct,
    inCorrection: spyState.inCorrection, return20dPct: spyState.return20dPct, vs200Pct: spyState.vs200Pct, bySector,
    // Rates, stress and breadth as they stood that day
    dial: marketDial(sym => benchUpTo(sym, date)),
  };
}

/**
 * The board's signals, backtested on any tracked asset.
 *
 * The replay below can only judge the board on what you held. This asks the
 * wider question — does a given suggestion tend to be right, on any stock? —
 * by rebuilding the same as-of inputs for whatever symbols are sent, one day a
 * week. There is no position to read a gain from, so each date carries the
 * close a year earlier as a stand-in cost: "had you bought it a year ago".
 *
 * Sent in batches by the client: a few hundred symbols over two years is tens
 * of megabytes of inputs, and nothing needs all of it at once.
 */
router.post('/signal-backtest', async (req, res) => {
  try {
    const started = Date.now();
    const symbols = Array.isArray(req.body?.symbols) ? req.body.symbols.slice(0, 60) : [];
    const sectors = req.body?.sectors && typeof req.body.sectors === 'object' ? req.body.sectors : {};
    // Up to ten years. One stretch of market is one stretch of market: a rule
    // that looks flat over two calm years may be the one that matters in a
    // bear market, and only a longer window can say.
    const weeks = Math.min(520, Math.max(8, parseInt(req.body?.weeks, 10) || 104));
    const STEP = 5;
    const YEAR = 252;

    const spy = getBenchSeries('SPY');
    if (spy.length < 300) return res.json({ success: false, error: 'No index history to build a calendar from' });
    const dates = [];
    for (let i = spy.length - 1, k = 0; i >= 0 && k < weeks; i -= STEP, k++) dates.unshift(spy[i].d);

    await ensureDialHistory();
    const benchUpTo = makeBenchUpTo();
    const etfs = [...new Set(Object.values(sectors).map(sec => SECTOR_ETF_MAP[sec]).filter(e => e && e !== 'SPY'))];
    const market = {};
    for (const date of dates) market[date] = marketAsOf(date, etfs, benchUpTo);

    const bySymbol = {};
    for (const symbol of symbols) {
      let series;
      try { series = (await buildPriceSeries(symbol, 's')).series; } catch { continue; }
      // A year of history before the first date it can be judged on, plus the
      // 200-day average: less than that and there is nothing to replay
      if (series.length < YEAR + 60) continue;

      const idxs = dates.map(d => atOrBefore(series, 'date', d));
      const wanted = new Set(idxs.filter(i => i >= YEAR));
      // Each day read with the swing threshold as it stood that day, not today's
      const corr = correctionStatsAsOf(series, wanted);
      const flow = moneyFlowByDate(symbol);

      const rows = [];
      dates.forEach((date, k) => {
        const idx = idxs[k];
        if (idx < YEAR) return;
        // A bar more than a week stale means it was not trading then
        if (Date.parse(date) - Date.parse(series[idx].date) > 8 * 864e5) return;
        const cut = series.slice(0, idx + 1);
        const close = series[idx].close;
        rows.push({
          date,
          close,
          // "Had you bought it a year ago" — the stand-in for a cost basis
          cost: series[idx - YEAR].close,
          ind: indicatorsAsOf(cut, corr.get(idx), flow),
          f: {
            20: idx + 20 < series.length ? (series[idx + 20].close / close - 1) * 100 : null,
            60: idx + 60 < series.length ? (series[idx + 60].close / close - 1) * 100 : null,
          },
          lo: { 20: lowWithin(series, idx, 20), 60: lowWithin(series, idx, 60) },
        });
      });
      if (rows.length) bySymbol[symbol] = rows;
    }

    res.json({ success: true, weeks, horizons: [20, 60], dates, market, bySymbol, ms: Date.now() - started });
  } catch (error) {
    console.error('Signal backtest error:', error);
    res.status(500).json({ success: false, error: 'Failed to build signal backtest', message: error.message });
  }
});

/**
 * Everything the action board would have been given on past dates.
 *
 * The audit above can only look forward from the day it started recording.
 * This looks back instead: for one day a week over the last `weeks` weeks, it
 * rebuilds the board's inputs as they stood — what you held and at what cost,
 * every indicator computed from prices up to that day and no further, the
 * state of the market and each sector, and your trades up to then. The client
 * runs the real engine over each one, so what is being judged is the rule as
 * it is written today, not a second copy of it.
 *
 * It also returns what came next — the price 20 and 60 sessions on, and
 * whether you traded within two weeks — which the engine never sees.
 *
 * Not rebuilt, because there is no history of them to rebuild from: earnings
 * dates, insider activity, your price targets, Fibonacci zones, the basing
 * record and the risk record. Rules that need those stay silent in a replay.
 */
router.post('/board-replay/:portfolioId', async (req, res) => {
  try {
    const started = Date.now();
    const portfolio = loadPortfolios().get(req.params.portfolioId);
    if (!portfolio) return res.status(404).json({ success: false, error: 'Portfolio not found' });
    const trades = portfolio.trades || [];
    const weeks = Math.min(260, Math.max(8, parseInt(req.body?.weeks, 10) || 104));
    const sectors = req.body?.sectors && typeof req.body.sectors === 'object' ? req.body.sectors : {};
    const dayOf = (d) => new Date(d).toISOString().split('T')[0];
    const STEP = 5;

    // The calendar is the index's: one sample every fifth session, newest last
    const spy = getBenchSeries('SPY');
    if (spy.length < 300) return res.json({ success: false, error: 'No index history to build a calendar from' });
    const dates = [];
    for (let i = spy.length - 1, k = 0; i >= 0 && k < weeks; i -= STEP, k++) dates.unshift(spy[i].d);

    // ── per symbol, once ────────────────────────────────────────────────────
    const symbols = [...new Set(trades.map(t => t.symbol))];
    const prepared = {};
    for (const symbol of symbols) {
      const symbolTrades = trades.filter(t => t.symbol === symbol);
      const type = symbolTrades[0]?.type;
      if (type === 'c') continue;                       // crypto is outside the sleeve
      const records = (pnlCache.cache.get(symbol)?.dailyRecords || []);
      if (records.length === 0) continue;
      let series;
      try { series = (await buildPriceSeries(symbol, 's')).series; } catch { continue; }
      if (series.length < 60) continue;

      // The correction reading on exactly the bars that will be asked for
      const wanted = new Set(dates.map(d => atOrBefore(series, 'date', d)).filter(i => i >= 0));
      // Each day read with the swing threshold as it stood that day, not today's
      const corr = correctionStatsAsOf(series, wanted);

      let priced = [];
      try {
        priced = await pnlCalculator.calculateTradeRealizedPnL(symbol, symbolTrades, {
          symbol, type, currency: symbolTrades[0].currency || 'CAD',
        });
      } catch { priced = []; }
      prepared[symbol] = {
        type, series, records, corr, flow: moneyFlowByDate(symbol),
        priced: priced.map(t => ({ ...t, day: dayOf(t.date) })).sort((a, b) => (a.day < b.day ? -1 : 1)),
      };
    }

    await ensureDialHistory();
    const benchUpTo = makeBenchUpTo();
    const etfs = [...new Set(Object.values(sectors).map(s => SECTOR_ETF_MAP[s]).filter(e => e && e !== 'SPY'))];

    // ── per date ────────────────────────────────────────────────────────────
    const snapshots = [];
    for (const date of dates) {
      const positions = [];
      const indicators = {};
      const recentTrims = {};
      const recentBuys = {};
      const forward = {};
      const forwardLow = {};
      const traded = {};
      const until = new Date(Date.parse(`${date}T00:00:00Z`) + 14 * 864e5).toISOString().slice(0, 10);
      const daysAgo = (d) => Math.floor((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) / 864e5);

      for (const [symbol, s] of Object.entries(prepared)) {
        const ri = atOrBefore(s.records, 'date', date);
        if (ri < 0) continue;
        const rec = s.records[ri];
        if (!(rec.shares > 0.001) || !(rec.marketValue > 1)) continue;
        const idx = atOrBefore(s.series, 'date', date);
        if (idx < 60) continue;

        const cut = s.series.slice(0, idx + 1);
        const bar = cut[idx];
        // Marked at that day's close, so sleeve weights are the ones you saw
        const marketValue = rec.shares * bar.close;
        positions.push({ symbol, shares: rec.shares, marketValue, totalCost: rec.costBasis, type: s.type || 's' });

        indicators[symbol] = indicatorsAsOf(cut, s.corr.get(idx), s.flow);

        // Your trades up to that day, as the board would have known them
        const past = s.priced.filter(t => t.day <= date);
        const sells = past.filter(t => t.action === 'sell');
        const lastSell = sells[sells.length - 1];
        let epochStart = 0;
        for (let i = 0; i < past.length; i++) if ((past[i].sharesAfter ?? 0) < 1e-9) epochStart = i + 1;
        const gains = past.slice(epochStart).filter(t => t.action === 'sell')
          .map(t => t.realizedPnLPercent).filter(v => typeof v === 'number' && Number.isFinite(v));
        const recentSell = lastSell && daysAgo(lastSell.day) <= 180 ? lastSell : null;
        recentTrims[symbol] = {
          lastTrimDate: recentSell ? recentSell.day : null,
          daysAgo: recentSell ? daysAgo(recentSell.day) : null,
          trimCount: recentSell ? 1 : 0,
          lastTrimShares: 0, lastTrimProceedsCAD: 0, lastTrimPctOfPosition: 0,
          totalSharesSold: 0, totalProceedsCAD: 0, realizedPnLCAD: 0,
          closedOut: recentSell ? (recentSell.sharesAfter ?? 0) < 1e-9 : false,
          epoch: { startDate: null, sellCount: gains.length, maxRealizedGainPct: gains.length ? Math.max(...gains) : null },
        };
        const buys = past.filter(t => t.action === 'buy');
        const lastBuy = buys[buys.length - 1];
        if (lastBuy) {
          recentBuys[symbol] = {
            lastBuyDate: lastBuy.day, daysAgo: daysAgo(lastBuy.day), buyCount: buys.length,
            lastBuyShares: lastBuy.quantity || 0, lastBuyAmountCAD: lastBuy.totalCAD || 0,
            totalSharesBought: 0, totalAmountCAD: 0,
            events: buys.map(t => ({ date: t.day, shares: t.quantity || 0, amountCAD: t.totalCAD || 0 })),
          };
        }

        // What the engine is never shown
        forward[symbol] = {
          20: idx + 20 < s.series.length ? (s.series[idx + 20].close / bar.close - 1) * 100 : null,
          60: idx + 60 < s.series.length ? (s.series[idx + 60].close / bar.close - 1) * 100 : null,
        };
        forwardLow[symbol] = { 20: lowWithin(s.series, idx, 20), 60: lowWithin(s.series, idx, 60) };
        const after = s.priced.filter(t => t.day > date && t.day <= until);
        traded[symbol] = { buy: after.some(t => t.action === 'buy'), sell: after.some(t => t.action === 'sell') };
      }
      if (positions.length === 0) continue;

      const market = marketAsOf(date, etfs, benchUpTo);

      snapshots.push({ date, positions, indicators, recentTrims, recentBuys, market, forward, forwardLow, traded });
    }

    res.json({
      success: true, weeks, step: STEP, horizons: [20, 60],
      from: snapshots[0]?.date ?? null, to: snapshots[snapshots.length - 1]?.date ?? null,
      symbols: Object.keys(prepared).length, ms: Date.now() - started,
      snapshots,
    });
  } catch (error) {
    console.error('Board replay error:', error);
    res.status(500).json({ success: false, error: 'Failed to build board replay', message: error.message });
  }
});

/** Strip the numbers out of a row chip so "TRANCHE 2/3" and "TRANCHE 1/3" are one kind. */
const kindOfTag = (tag) => String(tag || '')
  .replace(/\*/g, '')
  .replace(/[+-]?\d+(\.\d+)?%?/g, '')
  .replace(/\/|·|@/g, ' ')
  .replace(/\s+/g, ' ')
  .trim() || 'OTHER';

/**
 * Did following the board help?
 *
 * Each proposal is counted once, on the first day of the run it appeared in —
 * a trim that sat on the board for three weeks is one proposal, not fifteen.
 * For each: whether you traded that way within two weeks, and where the price
 * went 20 and 60 sessions later. "Helped" is the price moving the way the
 * proposal implied: up after an add, down after a trim or sell.
 *
 * Grouped by the kind of reason, because the point is to find out which
 * triggers are worth listening to — not to score the board as a whole.
 */
router.get('/board-audit/:portfolioId', async (req, res) => {
  try {
    const log = loadBoardLog();
    const dates = Object.keys(log.days).sort();
    if (dates.length === 0) {
      return res.json({ success: true, since: null, daysLogged: 0, proposals: 0, byKind: [] });
    }
    const portfolio = loadPortfolios().get(req.params.portfolioId);
    const trades = portfolio?.trades || [];
    const dayOf = (d) => new Date(d).toISOString().split('T')[0];

    // First day of each run of (symbol, direction, state)
    //
    // The board is only logged on days it is opened. A suggestion first seen
    // after days away may have started on any of them, and its outcome is then
    // measured from the wrong price — later, and after whatever move made you
    // look. More than `MAX_GAP_DAYS` since the previous log and it is marked,
    // so the scorer can leave it out rather than count it from a date that is
    // really just the day you came back. Four calendar days spans a long weekend.
    const MAX_GAP_DAYS = 4;
    const gapBefore = (date, i) => (i === 0 ? 0
      : Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${dates[i - 1]}T00:00:00Z`)) / 864e5));
    const proposals = [];
    let prev = new Set();
    for (const [i, date] of dates.entries()) {
      const afterGap = gapBefore(date, i) > MAX_GAP_DAYS;
      const seen = new Set();
      for (const r of log.days[date]) {
        // By kind too, so a reason that changes mid-run is scored as its own call
        const key = `${r.symbol}|${r.direction}|${r.state}|${kindOfTag(r.tag)}`;
        seen.add(key);
        if (!prev.has(key)) proposals.push({ ...r, date, afterGap });
      }
      prev = seen;
    }

    const seriesCache = {};
    const seriesFor = async (symbol) => {
      if (!(symbol in seriesCache)) {
        try { seriesCache[symbol] = (await buildPriceSeries(symbol, 's')).series; }
        catch { seriesCache[symbol] = []; }
      }
      return seriesCache[symbol];
    };

    const HORIZONS = [20, 60];
    const movesFrom = (series, date) => {
      const i = series.findIndex(pt => pt.date >= date);
      const base = i >= 0 ? series[i].close : null;
      return Object.fromEntries(HORIZONS.map(h => [h,
        i >= 0 && i + h < series.length && base > 0 ? (series[i + h].close / base - 1) * 100 : null]));
    };
    const lowsFrom = (series, date) => {
      const i = series.findIndex(pt => pt.date >= date);
      return Object.fromEntries(HORIZONS.map(h => [h, lowWithin(series, i, h)]));
    };

    // What simply holding everything did over the same days: the middle move
    // of every position held on the day of the suggestion. The same yardstick
    // the holdings replay uses, so the two tabs can be read against each other.
    const held = [...new Set(trades.filter(t => t.type !== 'c').map(t => t.symbol))]
      .map(symbol => ({ symbol, records: pnlCache.cache.get(symbol)?.dailyRecords || [] }))
      .filter(x => x.records.length > 0);
    const medianOf = (xs) => {
      if (xs.length === 0) return null;
      const v = [...xs].sort((a, b) => a - b);
      const m = Math.floor(v.length / 2);
      return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
    };
    const baselines = {};
    const baselineFor = async (date) => {
      if (!(date in baselines)) {
        const all = [];
        for (const { symbol, records } of held) {
          const ri = atOrBefore(records, 'date', date);
          if (ri < 0 || !(records[ri].shares > 0.001)) continue;
          const series = await seriesFor(symbol);
          all.push({ moves: movesFrom(series, date), lows: lowsFrom(series, date) });
        }
        baselines[date] = {
          moves: Object.fromEntries(HORIZONS.map(h => [h, medianOf(all.map(m => m.moves[h]).filter(v => v != null))])),
          // Every holding's own outcome that day, so the scorer can work out
          // what a trim-and-buy-back would have done on a typical one
          peers: all,
        };
      }
      return baselines[date];
    };

    const rows = [];
    for (const p of proposals) {
      const series = await seriesFor(p.symbol);
      const moves = movesFrom(series, p.date);
      const lows = lowsFrom(series, p.date);
      const base = await baselineFor(p.date);
      const until = new Date(Date.parse(`${p.date}T00:00:00Z`) + 14 * 864e5).toISOString().slice(0, 10);
      const want = p.direction === 'add' ? 'buy' : 'sell';
      const followed = trades.some(t => t.symbol === p.symbol && t.action === want
        && dayOf(t.date) >= p.date && dayOf(t.date) <= until);
      rows.push({
        date: p.date, symbol: p.symbol, direction: p.direction, state: p.state,
        kind: kindOfTag(p.tag), followed, moves, lows, baseline: base.moves, peers: base.peers,
        afterGap: !!p.afterGap,
        riskOff: log.regime?.[p.date] ?? null,
      });
    }

    // Sent unscored. The client runs them through the scorer the two backtests
    // use, so a verdict here means exactly what it means there.
    const rules = log.rules || {};
    res.json({
      success: true,
      since: dates[0],
      daysLogged: dates.length,
      // Days between the first log and the last on which nothing was recorded
      daysMissed: Math.max(0, Math.round((Date.parse(`${dates[dates.length - 1]}T00:00:00Z`) - Date.parse(`${dates[0]}T00:00:00Z`)) / 864e5) + 1 - dates.length),
      afterGap: rows.filter(r => r.afterGap).length,
      proposals: rows.length,
      matured: Object.fromEntries(HORIZONS.map(h => [h, rows.filter(r => r.moves[h] != null).length])),
      horizons: HORIZONS,
      // How many different rule sets the record spans, where that was recorded
      ruleVersions: new Set(dates.map(d => rules[d]).filter(Boolean)).size,
      rows,
    });
  } catch (error) {
    console.error('Board audit error:', error);
    res.status(500).json({ success: false, error: 'Failed to build board audit', message: error.message });
  }
});

// Fetch historical price data for all assets in a portfolio
router.post('/fetch-historical/:portfolioId', async (req, res) => {
  try {
    const { portfolioId } = req.params;
    const portfolios = loadPortfolios();
    const portfolio = portfolios.get(portfolioId);

    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    if (!portfolio.trades || portfolio.trades.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Portfolio has no trades'
      });
    }

    // Get unique symbols
    const symbols = [...new Set(portfolio.trades.map(t => t.symbol))];
    console.log(`📈 Fetching historical data for ${symbols.length} symbols`);

    const axios = require('axios');
    const results = {
      success: true,
      fetched: 0,
      failed: 0,
      symbols: []
    };

    // Fetch historical data for each symbol
    for (const symbol of symbols) {
      try {
        // Canadian Fundserv codes (e.g. BNS397) must be fetched via Barchart, not Yahoo Finance
        if (isCanadianFundCode(symbol)) {
          console.log(`Fetching historical data for ${symbol} (Canadian fund via Barchart)`);
          const startDate = new Date(Date.now() - 5 * 365 * 24 * 60 * 60 * 1000);
          const rows = await fetchCanadianFundHistory(symbol, startDate);
          if (rows.length > 0) {
            const points = rows.map(r => ({ date: r.date, open: r.close, high: r.close, low: r.close, close: r.close, volume: 0 }));
            historicalDataCache.set(symbol, points, { symbol, currency: 'CAD' });
            results.fetched++;
            results.symbols.push({ symbol, success: true });
            console.log(`✅ Fetched ${symbol} (${rows.length} points)`);
          } else {
            results.failed++;
            results.symbols.push({ symbol, success: false, error: 'No data from Barchart' });
          }
          continue;
        }

        const trade = portfolio.trades.find(t => t.symbol === symbol);
        const isStock = trade.type === 's';
        const endpoint = isStock ? `/api/historical/stock/${symbol}` : `/api/historical/crypto/${symbol}`;

        console.log(`Fetching historical data for ${symbol} (${isStock ? 'stock' : 'crypto'})`);
        const response = await axios.get(`http://localhost:5000${endpoint}?period=max`);

        if (response.data && response.data.success) {
          results.fetched++;
          results.symbols.push({ symbol, success: true });
          console.log(`✅ Fetched ${symbol}`);
        } else {
          results.failed++;
          results.symbols.push({ symbol, success: false, error: 'No data returned' });
        }
      } catch (error) {
        console.error(`❌ Failed to fetch ${symbol}:`, error.message);
        results.failed++;
        results.symbols.push({ symbol, success: false, error: error.message });
      }
    }

    console.log(`📊 Historical data fetch complete: ${results.fetched} fetched, ${results.failed} failed`);
    res.json(results);

  } catch (error) {
    console.error('Fetch historical data error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch historical data',
      message: error.message
    });
  }
});

// Calculate and cache PnL for a portfolio
router.post('/calculate/:portfolioId', async (req, res) => {
  try {
    const { portfolioId } = req.params;
    const portfolios = loadPortfolios();

    const portfolio = portfolios.get(portfolioId);
    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    if (!portfolio.trades || !Array.isArray(portfolio.trades) || portfolio.trades.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Portfolio has no trades',
        portfolioId
      });
    }

    console.log(`📊 Calculating PnL for portfolio ${portfolioId} with ${portfolio.trades.length} trades`);

    const result = await pnlCalculator.calculateAndCachePortfolioPnL(portfolio);

    res.json({
      success: result.success,
      portfolioId,
      ...result,
      message: `Processed ${result.processed} assets, ${result.failed} failed`
    });

  } catch (error) {
    console.error('PnL calculation error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to calculate PnL',
      message: error.message
    });
  }
});

// Update PnL for a specific symbol
router.post('/update/:symbol', async (req, res) => {
  try {
    const { symbol } = req.params;
    const { portfolioId } = req.body;

    if (!portfolioId) {
      return res.status(400).json({
        success: false,
        error: 'portfolioId is required in request body'
      });
    }

    const portfolios = loadPortfolios();
    const portfolio = portfolios.get(portfolioId);

    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    // Get trades for this symbol
    const symbolTrades = portfolio.trades?.filter(t => t.symbol === symbol) || [];

    if (symbolTrades.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No trades found for this symbol in portfolio',
        symbol,
        portfolioId
      });
    }

    // Get asset info from first trade
    const assetInfo = {
      symbol,
      type: symbolTrades[0].type,
      currency: symbolTrades[0].currency || 'CAD'
    };

    const result = await pnlCalculator.updatePnL(symbol, symbolTrades, assetInfo);

    res.json({
      success: result.success,
      symbol,
      portfolioId,
      ...result
    });

  } catch (error) {
    console.error('PnL update error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update PnL',
      message: error.message
    });
  }
});

// Get PnL summary for all symbols in a portfolio
router.get('/portfolio/:portfolioId/summary', async (req, res) => {
  console.log('🔥🔥🔥 PnL SUMMARY ENDPOINT - USING PORTFOLIO HOLDINGS DATA 🔥🔥🔥');
  try {
    const { portfolioId } = req.params;

    // Load portfolio data directly (same way as other endpoints)
    const portfolios = loadPortfolios();
    const portfolio = portfolios.get(portfolioId);

    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    // Auto-update P&L data to include today's trading day (incremental update)
    console.log('🔄 Auto-updating P&L data to include today...');
    const today = new Date().toISOString().split('T')[0];

    // Group trades by symbol
    const tradesBySymbol = new Map();
    if (portfolio.trades) {
      portfolio.trades.forEach(trade => {
        if (!tradesBySymbol.has(trade.symbol)) {
          tradesBySymbol.set(trade.symbol, {
            trades: [],
            assetInfo: {
              symbol: trade.symbol,
              type: trade.type,
              currency: trade.currency || 'CAD'
            }
          });
        }
        tradesBySymbol.get(trade.symbol).trades.push(trade);
      });
    }

    // Update P&L for each symbol (incremental - only missing days)
    for (const [symbol, data] of tradesBySymbol.entries()) {
      try {
        const updateStatus = pnlCache.needsUpdate(symbol);
        if (updateStatus.needsUpdate) {
          console.log(`📊 Auto-updating ${symbol}: ${updateStatus.missingDays} missing days`);
          await pnlCalculator.updatePnL(symbol, data.trades, data.assetInfo);
        }
      } catch (err) {
        console.warn(`⚠️ Failed to auto-update ${symbol}: ${err.message}`);
      }
    }

    // Get holdings and enrich with current prices (same logic as portfolio.js)
    const rawHoldings = portfolio.holdings || [];
    const holdingsCache = require('../cache');

    console.log(`\n📊 PnL Summary Calculation (using portfolio holdings):`);
    console.log(`Total holdings: ${rawHoldings.length}`);

    // Enrich holdings with current prices and calculate P&L
    const enrichedHoldings = [];
    for (const holding of rawHoldings) {
      let currentPrice = null;
      let currentValue = 0;
      let unrealizedPnL = 0;

      // Fetch current price from cache (same as portfolio endpoint)
      try {
        const cachedData = await holdingsCache.get(holding.symbol);
        if (cachedData && (cachedData.cadPrice || cachedData.price)) {
          currentPrice = cachedData.cadPrice || cachedData.price;
          const exchangeRate = cachedData.exchangeRate || 1.35;

          // Convert holdings values to CAD if needed
          const totalInvestedCAD = holding.currency === 'USD'
            ? (Number(holding.totalInvested) || 0) * exchangeRate
            : (Number(holding.totalInvested) || 0);
          const totalAmountInvestedCAD = holding.currency === 'USD'
            ? (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0) * exchangeRate
            : (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0);
          const realizedPnLCAD = holding.currency === 'USD'
            ? (Number(holding.realizedPnL) || 0) * exchangeRate
            : (Number(holding.realizedPnL) || 0);

          currentValue = currentPrice * (Number(holding.quantity) || 0);
          unrealizedPnL = currentValue - totalInvestedCAD;
          const totalPnL = unrealizedPnL + realizedPnLCAD;

          // Calculate P&L percentage using totalAmountInvested (same as Breakdown tab)
          const totalPnLPercent = totalAmountInvestedCAD > 0
            ? (totalPnL / totalAmountInvestedCAD) * 100
            : 0;

          enrichedHoldings.push({
            ...holding,
            currentPrice,
            currentValue,
            unrealizedPnL,
            realizedPnL: realizedPnLCAD,
            totalPnL,
            totalPnLPercent
          });
        } else {
          // No price data, use holding as-is with zeros
          enrichedHoldings.push({
            ...holding,
            currentPrice: null,
            currentValue: 0,
            unrealizedPnL: 0,
            totalPnL: holding.realizedPnL || 0
          });
        }
      } catch (err) {
        console.warn(`Failed to fetch price for ${holding.symbol}:`, err.message);
        enrichedHoldings.push({
          ...holding,
          currentPrice: null,
          currentValue: 0,
          unrealizedPnL: 0,
          totalPnL: holding.realizedPnL || 0
        });
      }
    }

    // Filter to current holdings (quantity > 0)
    const currentHoldings = enrichedHoldings.filter(h => h.quantity > 0);
    console.log(`Current holdings (qty > 0): ${currentHoldings.length}`);
    console.log(`Fully sold holdings: ${enrichedHoldings.length - currentHoldings.length}`);

    // Calculate totals using SAME logic as Breakdown tab
    const totalUnrealizedPnL = currentHoldings.reduce((sum, h) => sum + (h.unrealizedPnL || 0), 0);
    const totalRealizedPnL = enrichedHoldings.reduce((sum, h) => sum + (h.realizedPnL || 0), 0);
    let totalPnL = totalUnrealizedPnL + totalRealizedPnL;
    let totalValue = currentHoldings.reduce((sum, h) => sum + (h.currentValue || 0), 0);

    console.log(`Total Unrealized P&L: ${totalUnrealizedPnL.toFixed(2)}`);
    console.log(`Total Realized P&L: ${totalRealizedPnL.toFixed(2)}`);
    console.log(`Trading P&L (before recurring): ${totalPnL.toFixed(2)}`);

    // Add recurring investments to totals (same as Breakdown tab)
    let recurringPnL = 0;
    try {
      const axios = require('axios');
      const recurringResponse = await axios.get('http://localhost:5000/api/recurring-investments');

      if (recurringResponse.data && recurringResponse.data.totals) {
        const recurringTotals = recurringResponse.data.totals;
        totalValue += recurringTotals.currentValue || 0;
        recurringPnL = recurringTotals.profitLoss || 0;
        totalPnL += recurringPnL;

        console.log(`📊 Including recurring investments P&L: +${recurringPnL.toFixed(2)} CAD`);
        console.log(`📊 FINAL TOTAL P&L: ${totalPnL.toFixed(2)} CAD`);
      }
    } catch (err) {
      console.warn('⚠️ Failed to fetch recurring investments for PnL summary:', err.message);
    }

    // Build assets list for UI (using enriched holdings data)
    const assets = enrichedHoldings.map(h => {
      const pnlData = pnlCache.get(h.symbol);
      return {
        symbol: h.symbol,
        assetInfo: {
          symbol: h.symbol,
          type: h.type,
          currency: h.currency || 'CAD'
        },
        currentShares: h.quantity,
        currentPrice: h.currentPrice,
        currentValue: h.currentValue,
        totalPnL: h.totalPnL,
        totalPnLPercent: h.totalPnLPercent,
        unrealizedPnL: h.unrealizedPnL,
        realizedPnL: h.realizedPnL,
        recordCount: pnlData?.dailyRecords?.length || 0,
        hasPnLData: !!(pnlData && pnlData.dailyRecords && pnlData.dailyRecords.length > 0)
      };
    });

    const summary = {
      portfolioId,
      totalSymbols: enrichedHoldings.length,
      assets: assets,
      portfolioTotals: {
        totalValue: totalValue,
        totalPnL: totalPnL,
        totalUnrealizedPnL: totalUnrealizedPnL, // Unrealized P&L from trading holdings only (matches breakdown tab)
        totalRealizedPnL: totalRealizedPnL,
        recurringPnL: recurringPnL, // Separate recurring P&L for transparency
        assetsWithData: assets.filter(a => a.hasPnLData).length,
        assetsWithoutData: assets.filter(a => !a.hasPnLData).length
      }
    };

    res.json({
      success: true,
      ...summary
    });

  } catch (error) {
    console.error('PnL summary error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get PnL summary',
      message: error.message
    });
  }
});

// Get aggregated portfolio P&L data (sum of all individual assets per day)
// This is the CORRECT way to calculate total portfolio P&L for the graph
router.get('/portfolio/:portfolioId/combined', async (req, res) => {
  console.log('📊 Aggregating individual asset P&L data for portfolio-wide graph');
  try {
    const { portfolioId } = req.params;

    // Auto-update P&L data to include today's trading day (incremental update)
    console.log('🔄 Auto-updating P&L data to include today...');
    const today = new Date().toISOString().split('T')[0];

    // Load portfolio data to get trades
    const portfolios = loadPortfolios();
    const portfolio = portfolios.get(portfolioId);

    if (portfolio && portfolio.trades) {
      // Group trades by symbol
      const tradesBySymbol = new Map();
      portfolio.trades.forEach(trade => {
        if (!tradesBySymbol.has(trade.symbol)) {
          tradesBySymbol.set(trade.symbol, {
            trades: [],
            assetInfo: {
              symbol: trade.symbol,
              type: trade.type,
              currency: trade.currency || 'CAD'
            }
          });
        }
        tradesBySymbol.get(trade.symbol).trades.push(trade);
      });

      // Update P&L for each symbol (incremental - only missing days)
      for (const [symbol, data] of tradesBySymbol.entries()) {
        try {
          const updateStatus = pnlCache.needsUpdate(symbol);
          if (updateStatus.needsUpdate) {
            console.log(`📊 Auto-updating ${symbol}: ${updateStatus.missingDays} missing days`);
            await pnlCalculator.updatePnL(symbol, data.trades, data.assetInfo);
          }
        } catch (err) {
          console.warn(`⚠️ Failed to auto-update ${symbol}: ${err.message}`);
        }
      }
    }

    // Get all symbols from pnl-cache
    const allPnLData = {};
    const cacheStats = pnlCache.getStats();

    // symbols is an object, not an array
    Object.keys(cacheStats.symbols).forEach(symbol => {
      const symbolData = pnlCache.get(symbol);
      if (symbolData && symbolData.dailyRecords) {
        allPnLData[symbol] = symbolData.dailyRecords;
      }
    });

    console.log(`Found P&L data for ${Object.keys(allPnLData).length} symbols`);

    // Build a map of date -> aggregated values
    const dateMap = new Map();

    // First, collect all unique dates across all assets
    const allDates = new Set();
    Object.values(allPnLData).forEach(records => {
      records.forEach(record => allDates.add(record.date));
    });

    // Sort dates chronologically
    const sortedDates = Array.from(allDates).sort();

    // Track the most recent data for each symbol (to carry forward when missing)
    const symbolDataByDate = new Map(); // symbol -> Map(date -> data)

    // Build per-symbol date maps
    Object.entries(allPnLData).forEach(([symbol, records]) => {
      const dateToData = new Map();
      records.forEach(record => {
        dateToData.set(record.date, {
          realizedPnL: record.realizedPnL || 0,
          unrealizedPnL: record.unrealizedPnL || 0,
          totalPnL: record.totalPnL || 0,
          marketValue: record.marketValue || 0,
          costBasis: record.costBasis || 0,
          shares: record.shares || 0,
          closePrice: record.closePrice || 0
        });
      });
      symbolDataByDate.set(symbol, dateToData);
    });

    // Process each date chronologically
    sortedDates.forEach(date => {
      const dayData = {
        date,
        totalPnL: 0,
        unrealizedPnL: 0,
        realizedPnL: 0,
        totalValue: 0,
        totalInvested: 0,
        holdings: {}
      };

      // For each symbol, get data for this date (or carry forward from previous)
      symbolDataByDate.forEach((dateToData, symbol) => {
        let symbolData = dateToData.get(date);

        // If this symbol doesn't have data for this date, carry forward from most recent previous date
        if (!symbolData) {
          // Find the most recent date before this one that has data
          for (let i = sortedDates.indexOf(date) - 1; i >= 0; i--) {
            const prevDate = sortedDates[i];
            if (dateToData.has(prevDate)) {
              symbolData = dateToData.get(prevDate);
              break;
            }
          }
        }

        // If we found data (either for this date or carried forward), add it
        if (symbolData) {
          dayData.totalPnL += symbolData.totalPnL;
          dayData.unrealizedPnL += symbolData.unrealizedPnL;
          dayData.realizedPnL += symbolData.realizedPnL;
          dayData.totalValue += symbolData.marketValue;
          dayData.totalInvested += symbolData.costBasis;

          dayData.holdings[symbol] = {
            shares: symbolData.shares,
            costBasis: symbolData.costBasis,
            marketValue: symbolData.marketValue,
            closePrice: symbolData.closePrice,
            totalPnL: symbolData.totalPnL,
            unrealizedPnL: symbolData.unrealizedPnL,
            realizedPnL: symbolData.realizedPnL
          };
        }
      });

      dateMap.set(date, dayData);
    });

    // Convert map to sorted array
    const dailyRecords = Array.from(dateMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(record => ({
        ...record,
        totalPnLPercent: record.totalInvested > 0
          ? (record.totalPnL / record.totalInvested) * 100
          : 0
      }));

    console.log(`Aggregated ${dailyRecords.length} daily records`);

    // Update the latest record with current prices if it's today
    if (dailyRecords.length > 0 && portfolio && portfolio.holdings) {
      const latestRecord = dailyRecords[dailyRecords.length - 1];
      const today = new Date().toISOString().split('T')[0];

      if (latestRecord.date === today) {
        console.log(`🔄 Updating today's record (${today}) with current prices...`);

        const holdingsCache = require('../cache');
        let totalPnL = 0;
        let unrealizedPnL = 0;
        let realizedPnL = 0;
        let totalValue = 0;
        let totalInvested = 0;

        // Update each holding with current price
        for (const holding of portfolio.holdings) {
          try {
            const cachedData = await holdingsCache.get(holding.symbol);
            if (cachedData && (cachedData.cadPrice || cachedData.price)) {
              const currentPrice = cachedData.cadPrice || cachedData.price;
              const exchangeRate = cachedData.exchangeRate || 1.35;

              // Get the holding's data from the latest record
              const holdingData = latestRecord.holdings[holding.symbol];
              if (holdingData) {
                // Recalculate market value with current price
                const marketValue = currentPrice * holdingData.shares;
                const unrealizedPnLForHolding = marketValue - holdingData.costBasis;
                const totalPnLForHolding = unrealizedPnLForHolding + holdingData.realizedPnL;

                // Update holding in the record
                latestRecord.holdings[holding.symbol] = {
                  ...holdingData,
                  closePrice: currentPrice,
                  marketValue: marketValue,
                  unrealizedPnL: unrealizedPnLForHolding,
                  totalPnL: totalPnLForHolding
                };

                // Add to totals
                totalValue += marketValue;
                totalInvested += holdingData.costBasis;
                unrealizedPnL += unrealizedPnLForHolding;
                realizedPnL += holdingData.realizedPnL;
                totalPnL += totalPnLForHolding;
              }
            }
          } catch (err) {
            console.warn(`Failed to update current price for ${holding.symbol}:`, err.message);
          }
        }

        // Update the latest record's totals
        latestRecord.totalPnL = totalPnL;
        latestRecord.unrealizedPnL = unrealizedPnL;
        latestRecord.realizedPnL = realizedPnL;
        latestRecord.totalValue = totalValue;
        latestRecord.totalInvested = totalInvested;
        latestRecord.totalPnLPercent = totalInvested > 0 ? (totalPnL / totalInvested) * 100 : 0;

        console.log(`✅ Updated today's record with current prices`);
        console.log(`  Total P&L: $${totalPnL.toFixed(2)}`);
      }
    }

    if (dailyRecords.length > 0) {
      const latest = dailyRecords[dailyRecords.length - 1];
      console.log(`Latest record (${latest.date}):`);
      console.log(`  Total P&L: $${latest.totalPnL.toFixed(2)}`);
      console.log(`  Unrealized: $${latest.unrealizedPnL.toFixed(2)}`);
      console.log(`  Realized: $${latest.realizedPnL.toFixed(2)}`);
    }

    res.json({
      success: true,
      portfolioId,
      dailyRecords,
      totalRecords: dailyRecords.length,
      startDate: dailyRecords[0]?.date || null,
      endDate: dailyRecords[dailyRecords.length - 1]?.date || null
    });

  } catch (error) {
    console.error('Portfolio combined P&L error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get combined portfolio P&L',
      message: error.message
    });
  }
});

// Clear PnL cache for a specific symbol
router.delete('/symbol/:symbol', (req, res) => {
  try {
    const { symbol } = req.params;
    const cleared = pnlCache.clearSymbol(symbol);

    res.json({
      success: true,
      symbol,
      cleared,
      message: cleared ? `Cleared PnL cache for ${symbol}` : `No PnL cache found for ${symbol}`
    });
  } catch (error) {
    console.error('PnL clear error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to clear PnL cache',
      message: error.message
    });
  }
});

// Get aggregated daily P&L for entire portfolio
router.get('/portfolio/:portfolioId/daily', async (req, res) => {
  try {
    const { portfolioId } = req.params;

    // Load portfolio data
    const portfolios = loadPortfolios();
    const portfolio = portfolios.get(portfolioId);

    if (!portfolio) {
      return res.status(404).json({
        success: false,
        error: 'Portfolio not found',
        portfolioId
      });
    }

    // Get all unique symbols from trades
    const symbols = [...new Set((portfolio.trades || []).map(t => t.symbol))];

    if (symbols.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Portfolio has no trades'
      });
    }

    console.log(`📊 Aggregating daily P&L for ${symbols.length} symbols`);

    // Collect P&L data for all symbols that have it
    const symbolsWithData = [];
    const symbolsWithoutData = [];

    for (const symbol of symbols) {
      const pnlData = pnlCache.get(symbol);
      if (pnlData && pnlData.dailyRecords && pnlData.dailyRecords.length > 0) {
        symbolsWithData.push({
          symbol,
          dailyRecords: pnlData.dailyRecords,
          assetInfo: pnlData.assetInfo
        });
      } else {
        symbolsWithoutData.push(symbol);
      }
    }

    if (symbolsWithData.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No P&L data available for any assets in portfolio',
        message: 'Calculate P&L for individual assets first',
        symbolsWithoutData
      });
    }

    console.log(`Found P&L data for ${symbolsWithData.length}/${symbols.length} symbols`);

    // Build a map of date -> aggregated values
    const dailyAggregates = new Map();

    for (const symbolData of symbolsWithData) {
      for (const record of symbolData.dailyRecords) {
        const dateKey = record.date;

        if (!dailyAggregates.has(dateKey)) {
          dailyAggregates.set(dateKey, {
            date: dateKey,
            totalValue: 0,
            totalCostBasis: 0,
            totalUnrealizedPnL: 0,
            totalRealizedPnL: 0,
            totalPnL: 0,
            assetsCount: 0
          });
        }

        const aggregate = dailyAggregates.get(dateKey);
        aggregate.totalValue += record.marketValue || 0;
        aggregate.totalCostBasis += record.costBasis || 0;
        aggregate.totalUnrealizedPnL += record.unrealizedPnL || 0;
        aggregate.totalRealizedPnL += record.realizedPnL || 0;
        aggregate.totalPnL += record.totalPnL || 0;
        aggregate.assetsCount++;
      }
    }

    // Convert map to sorted array
    const dailyRecords = Array.from(dailyAggregates.values())
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
      .map(record => ({
        ...record,
        totalPnLPercent: record.totalCostBasis > 0
          ? (record.totalPnL / record.totalCostBasis) * 100
          : 0
      }));

    const startDate = dailyRecords.length > 0 ? dailyRecords[0].date : null;
    const endDate = dailyRecords.length > 0 ? dailyRecords[dailyRecords.length - 1].date : null;

    console.log(`📈 Aggregated ${dailyRecords.length} daily records from ${startDate} to ${endDate}`);

    res.json({
      success: true,
      portfolioId,
      dailyRecords,
      totalRecords: dailyRecords.length,
      startDate,
      endDate,
      symbolsWithData: symbolsWithData.map(s => s.symbol),
      symbolsWithoutData
    });

  } catch (error) {
    console.error('Portfolio daily P&L error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get portfolio daily P&L',
      message: error.message
    });
  }
});

// Clear entire PnL cache
router.delete('/clear-all', (req, res) => {
  try {
    const count = pnlCache.clearAll();

    res.json({
      success: true,
      cleared: count,
      message: `Cleared ${count} PnL cache entries`
    });
  } catch (error) {
    console.error('PnL clear all error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to clear PnL cache',
      message: error.message
    });
  }
});

// ── Portfolio Risk Metrics: Sharpe / Sortino / Calmar / Beta ─────────────────
// Computes portfolio-level risk-adjusted return metrics from combined daily P&L.
// Uses a 5% annual risk-free rate (Canadian T-Bill proxy).
router.get('/portfolio/:portfolioId/risk-metrics', async (req, res) => {
  try {
    const { portfolioId } = req.params;
    const stats = pnlCache.getStats();
    const symbols = stats.symbols || [];

    if (symbols.length === 0) {
      return res.json({ success: false, error: 'No P&L data cached yet. Run Calculate P&L first.' });
    }

    // Aggregate daily portfolio value across all symbols
    const dailyTotals = {}; // date -> { totalValue, totalInvested }
    for (const symbol of symbols) {
      const cached = pnlCache.get(symbol);
      if (!cached || !cached.dailyRecords) continue;
      for (const [date, rec] of Object.entries(cached.dailyRecords)) {
        if (!dailyTotals[date]) dailyTotals[date] = { totalValue: 0, totalInvested: 0 };
        dailyTotals[date].totalValue += rec.marketValue || 0;
        dailyTotals[date].totalInvested += rec.costBasis || 0;
      }
    }

    const dates = Object.keys(dailyTotals).sort();
    if (dates.length < 30) {
      return res.json({ success: false, error: 'Insufficient data — need at least 30 daily records.' });
    }

    // Daily returns
    const returns = [];
    for (let i = 1; i < dates.length; i++) {
      const prev = dailyTotals[dates[i - 1]].totalValue;
      const curr = dailyTotals[dates[i]].totalValue;
      if (prev > 0) returns.push((curr - prev) / prev);
    }

    const n = returns.length;
    const mean = returns.reduce((a, b) => a + b, 0) / n;
    const annualReturn = mean * 252; // annualized

    // Standard deviation of daily returns
    const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / n;
    const stdDev = Math.sqrt(variance);
    const annualizedVol = stdDev * Math.sqrt(252);

    // Risk-free rate (5% annual → daily)
    const rfAnnual = 0.05;
    const rfDaily = rfAnnual / 252;
    const excessReturns = returns.map(r => r - rfDaily);
    const excessMean = excessReturns.reduce((a, b) => a + b, 0) / n;

    // Sharpe
    const sharpe = annualizedVol > 0 ? (excessMean * 252) / (stdDev * Math.sqrt(252)) : null;

    // Sortino — only downside deviation
    const negativeReturns = excessReturns.filter(r => r < 0);
    const downsideVariance = negativeReturns.length > 0
      ? negativeReturns.reduce((sum, r) => sum + r ** 2, 0) / negativeReturns.length
      : 0;
    const downsideStdDev = Math.sqrt(downsideVariance) * Math.sqrt(252);
    const sortino = downsideStdDev > 0 ? (excessMean * 252) / downsideStdDev : null;

    // Max Drawdown
    let peak = -Infinity;
    let maxDrawdown = 0;
    for (const date of dates) {
      const val = dailyTotals[date].totalValue;
      if (val > peak) peak = val;
      const dd = peak > 0 ? (val - peak) / peak : 0;
      if (dd < maxDrawdown) maxDrawdown = dd;
    }
    maxDrawdown = maxDrawdown * 100; // as %

    // Calmar = annualized return / abs(max drawdown)
    const calmar = maxDrawdown < 0 ? (annualReturn * 100) / Math.abs(maxDrawdown) : null;

    // Period info
    const startDate = dates[0];
    const endDate = dates[dates.length - 1];
    const dayCount = dates.length;

    res.json({
      success: true,
      portfolioId,
      metrics: {
        annualReturn: annualReturn * 100,
        annualizedVolatility: annualizedVol * 100,
        sharpe: sharpe !== null ? Math.round(sharpe * 100) / 100 : null,
        sortino: sortino !== null ? Math.round(sortino * 100) / 100 : null,
        calmar: calmar !== null ? Math.round(calmar * 100) / 100 : null,
        maxDrawdown,
        riskFreeRate: rfAnnual * 100,
        dayCount,
        startDate,
        endDate,
      }
    });
  } catch (err) {
    console.error('Risk metrics error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Advance the P&L cache to the latest priced trading day, once per launch.
 *
 * P&L is not on the hourly price cron — it only moves when something calls an
 * endpoint that writes it, and the pages that do are the P&L tracker's. The
 * Targets tab reads `/symbol/:symbol`, which is a pure cache read, so leaving
 * the dashboard up for a week showed P&L records days behind the prices drawn
 * beside them. Catching up at startup covers that without an extra schedule.
 *
 * Open positions only: a closed position has no shares to re-price, so its
 * history cannot move and recomputing it is work that produces no new records.
 *
 * MUST run after the historical preload. The incremental path skips any day it
 * has no close for, so running it against a stale price cache would no-op on
 * exactly the days it was called to fill.
 */
async function runStartupCatchUp() {
  try {
    const portfolio = loadPortfolios().get(MASTER_PORTFOLIO_ID);
    if (!portfolio?.trades?.length) {
      console.log('📊 P&L catch-up skipped: no portfolio trades');
      return { success: false, reason: 'no-trades' };
    }

    // Holdings carry the current share count; trades carry the history needed
    // to recompute. Both are keyed by symbol.
    const openSymbols = new Set(
      (portfolio.holdings || [])
        .filter(h => (h.quantity ?? h.shares ?? 0) > 1e-9)
        .map(h => h.symbol)
    );

    const tradesBySymbol = new Map();
    for (const trade of portfolio.trades) {
      if (!openSymbols.has(trade.symbol)) continue;
      if (!tradesBySymbol.has(trade.symbol)) {
        tradesBySymbol.set(trade.symbol, {
          trades: [],
          assetInfo: { symbol: trade.symbol, type: trade.type, currency: trade.currency || 'CAD' },
        });
      }
      tradesBySymbol.get(trade.symbol).trades.push(trade);
    }

    const started = Date.now();
    let updated = 0, appended = 0, current = 0, failed = 0;

    for (const [symbol, data] of tradesBySymbol.entries()) {
      try {
        if (!pnlCache.needsUpdate(symbol).needsUpdate) { current++; continue; }
        const result = await pnlCalculator.updatePnL(symbol, data.trades, data.assetInfo);
        if (!result?.success) { failed++; continue; }
        updated++;
        appended += result.newRecords || 0;
      } catch (err) {
        failed++;
        console.warn(`⚠️ P&L catch-up failed for ${symbol}: ${err.message}`);
      }
    }

    console.log(
      `✅ P&L catch-up: ${updated} symbol(s) advanced (+${appended} day(s)), ` +
      `${current} already current, ${failed} failed, ` +
      `${openSymbols.size} open of ${portfolio.holdings?.length || 0} holdings — ${Date.now() - started}ms`
    );
    return { success: true, updated, appended, current, failed };
  } catch (error) {
    console.error('❌ P&L catch-up failed:', error.message);
    return { success: false, error: error.message };
  }
}

module.exports = router;
module.exports.runStartupCatchUp = runStartupCatchUp;
// The board's price series and indicators, shared with /api/holdings/technicals
module.exports.buildPriceSeries = buildPriceSeries;
module.exports.technicalSnapshot = technicalSnapshot;
