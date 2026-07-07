const express = require('express');
const axios = require('axios');
const historicalDataCache = require('../historical-cache');
const watchlistCache = require('../watchlist-cache');
const holdingsCache = require('../cache');
const { fetchYahooChart } = require('../utils/yahoo-finance');
const router = express.Router();

let regimeCache = null;
let regimeCacheTime = 0;
const REGIME_TTL = 60 * 60 * 1000;
const REGIME_VERSION = 2; // bump to bust stale cache on deploy
let regimeCacheVersion = 0;

// Sector → SPDR/iShares US sector ETF
const SECTOR_ETF_MAP = {
  'Tech': 'XLK',
  'Technology': 'XLK',
  'Healthcare': 'XLV',
  'Health Care': 'XLV',
  'Financial Services': 'XLF',
  'Finance': 'XLF',
  'Financials': 'XLF',
  'Energy': 'XLE',
  'Consumer Cyclical': 'XLY',
  'Consumer Discretionary': 'XLY',
  'Consumer Defensive': 'XLP',
  'Consumer Staples': 'XLP',
  'Industrials': 'XLI',
  'Materials': 'XLB',
  'Basic Materials': 'XLB',
  'Real Estate': 'XLRE',
  'Utilities': 'XLU',
  'Telecommunications': 'XLC',
  'Communication Services': 'XLC',
  'Telecom': 'XLC',
};

function sma(prices, period) {
  if (prices.length < period) return null;
  const slice = prices.slice(prices.length - period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

async function fetchAndCacheSymbol(symbol, months = 13) {
  let cached = historicalDataCache.get(symbol, '1y');
  if (!cached || !cached.data || cached.data.length < 20) {
    try {
      const chart = await fetchYahooChart(symbol, {
        period1: Math.floor((Date.now() - months * 31 * 24 * 60 * 60 * 1000) / 1000),
        period2: Math.floor(Date.now() / 1000),
        interval: '1d',
      }, 8000);
      if (chart && chart.length > 0) {
        historicalDataCache.set(symbol, chart);
        cached = historicalDataCache.get(symbol, '1y');
      }
    } catch (e) {
      console.warn(`Could not fetch ${symbol}:`, e.message);
    }
  }
  return (cached?.data || []).filter(d => d.close > 0);
}

// Returns % return of priceData array from `months` ago to now
function periodReturn(priceData, months) {
  if (priceData.length === 0) return null;
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - months);
  const cutoffStr = cutoff.toISOString().split('T')[0];
  const base = priceData.find(d => d.date >= cutoffStr);
  const latest = priceData[priceData.length - 1];
  if (!base || !latest) return null;
  return ((latest.close - base.close) / base.close) * 100;
}

// GET /api/market/regime
router.get('/regime', async (req, res) => {
  try {
    if (regimeCache && regimeCacheVersion === REGIME_VERSION && Date.now() - regimeCacheTime < REGIME_TTL) {
      return res.json({ success: true, ...regimeCache, cached: true });
    }

    // ── SPY data ──────────────────────────────────────────────────────────────
    const spyData = await fetchAndCacheSymbol('SPY');
    if (spyData.length < 50) {
      return res.json({ success: false, error: 'SPY historical data not yet loaded. Try again shortly.' });
    }
    const spyPrices = spyData.map(d => d.close);
    const currentSpy = spyPrices[spyPrices.length - 1];
    const spy50 = sma(spyPrices, 50);
    const spy200 = sma(spyPrices, 200);

    let regime, regimeColor;
    if (spy50 && spy200) {
      if (currentSpy > spy50 && spy50 > spy200)       { regime = 'BULL';       regimeColor = '#059669'; }
      else if (currentSpy < spy50 && spy50 < spy200)  { regime = 'BEAR';       regimeColor = '#dc2626'; }
      else if (currentSpy > spy200)                   { regime = 'RECOVERING'; regimeColor = '#d97706'; }
      else                                             { regime = 'CORRECTING'; regimeColor = '#ca8a04'; }
    } else {
      regime = 'UNKNOWN'; regimeColor = '#9ca3af';
    }

    const currentYear = new Date().getFullYear().toString();
    const ytdBase = spyData.find(d => d.date?.startsWith(currentYear))?.close;
    const spyYTD = ytdBase ? ((currentSpy - ytdBase) / ytdBase) * 100 : null;

    // ── VIX ──────────────────────────────────────────────────────────────────
    let vix = null, vixLevel = 'UNKNOWN';
    try {
      const vixData = await fetchAndCacheSymbol('^VIX', 1);
      if (vixData.length > 0) {
        vix = vixData[vixData.length - 1].close;
        if (vix < 15)      vixLevel = 'LOW_FEAR';
        else if (vix < 20) vixLevel = 'NORMAL';
        else if (vix < 30) vixLevel = 'ELEVATED';
        else               vixLevel = 'HIGH_FEAR';
      }
    } catch (e) { /* ignore */ }

    // ── Per-holding relative strength vs SPY + vs sector ETF ─────────────────
    const watchlist = watchlistCache.cache;
    const activeSet = new Set(watchlist.active || []);
    const activeSymbols = [...new Set([...(watchlist.active || []), ...(watchlist.custom || [])])];

    // Collect unique sector ETFs we'll need
    const sectorMap = {}; // symbol → { sector, etf }
    const etfsNeeded = new Set();
    for (const symbol of activeSymbols) {
      const cached = holdingsCache.get(symbol);
      const sector = cached?.sector || null;
      const etf = sector ? (SECTOR_ETF_MAP[sector] || null) : null;
      sectorMap[symbol] = { sector, etf };
      if (etf) etfsNeeded.add(etf);
    }

    // Fetch all needed sector ETF histories in parallel
    const etfData = {}; // etfSymbol → priceData[]
    await Promise.all([...etfsNeeded].map(async etf => {
      etfData[etf] = await fetchAndCacheSymbol(etf);
    }));

    const relativeStrength = {};
    for (const symbol of activeSymbols) {
      const hCached = historicalDataCache.get(symbol, '1y');
      const prices = (hCached?.data || []).filter(d => d.close > 0);
      if (prices.length < 20) continue;

      const { sector, etf } = sectorMap[symbol] || {};
      const sectorPrices = etf ? (etfData[etf] || []) : [];

      const rs = { sector: sector || null, sectorEtf: etf || null };

      for (const months of [3, 6, 12]) {
        const assetReturn = periodReturn(prices, months);
        const spyRet = periodReturn(spyData, months);
        const sectorRet = sectorPrices.length > 0 ? periodReturn(sectorPrices, months) : null;

        rs[`${months}m`]         = assetReturn !== null && spyRet !== null ? assetReturn - spyRet : null;
        rs[`${months}mRaw`]      = assetReturn;
        rs[`${months}mVsSector`] = assetReturn !== null && sectorRet !== null ? assetReturn - sectorRet : null;
        rs[`${months}mSectorRet`]= sectorRet;
      }

      rs.isActive = activeSet.has(symbol);
      relativeStrength[symbol] = rs;
    }

    const result = {
      spy: {
        current: currentSpy,
        sma50: spy50,
        sma200: spy200,
        ytdReturn: spyYTD,
        return3m: periodReturn(spyData, 3),
        return6m: periodReturn(spyData, 6),
        return12m: periodReturn(spyData, 12),
      },
      regime, regimeColor, vix, vixLevel,
      relativeStrength,
    };

    regimeCache = result;
    regimeCacheTime = Date.now();
    regimeCacheVersion = REGIME_VERSION;
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('Market regime error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
