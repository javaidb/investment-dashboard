const express = require('express');
const axios = require('axios');
const watchlistCache = require('../watchlist-cache');
const router = express.Router();

let earningsCache = null;
let earningsCacheTime = 0;
const EARNINGS_TTL = 60 * 60 * 1000;

let dividendEventsCache = null;
let dividendEventsCacheTime = 0;
const DIVIDEND_EVENTS_TTL = 12 * 60 * 60 * 1000;

const CRYPTO_SYMBOLS = new Set([
  'BTC','ETH','SOL','ADA','DOT','LINK','UNI','MATIC','AVAX','ATOM',
  'LTC','BCH','XRP','DOGE','SHIB','TRX','ETC','FIL','NEAR','ALGO','TRUMP'
]);

router.get('/upcoming', async (req, res) => {
  try {
    const FINNHUB_KEY = process.env.FINNHUB_API_KEY;
    if (!FINNHUB_KEY) {
      return res.json({ success: false, error: 'FINNHUB_API_KEY not configured', earnings: [] });
    }

    if (earningsCache && Date.now() - earningsCacheTime < EARNINGS_TTL) {
      return res.json({ success: true, earnings: earningsCache, cached: true });
    }

    const watchlist = watchlistCache.getAll ? watchlistCache.getAll() : watchlistCache.cache;

    // Track active vs inactive separately so frontend can toggle
    const activeSet  = new Set((watchlist.active  || []).filter(s => !CRYPTO_SYMBOLS.has(s.replace(/\.(TO|V|CN)$/, ''))));
    const inactiveSet = new Set((watchlist.inactive || []).filter(s => !CRYPTO_SYMBOLS.has(s.replace(/\.(TO|V|CN)$/, ''))));
    const customSet  = new Set((watchlist.custom   || []).filter(s => !CRYPTO_SYMBOLS.has(s.replace(/\.(TO|V|CN)$/, ''))));

    // All symbols to search for in the Finnhub response
    const allSymbols = new Set([...activeSet, ...inactiveSet, ...customSet]);

    if (allSymbols.size === 0) {
      return res.json({ success: true, earnings: [], message: 'No stock holdings found' });
    }

    const today = new Date();
    const future = new Date();
    future.setDate(today.getDate() + 45);
    const fromDate = today.toISOString().split('T')[0];
    const toDate   = future.toISOString().split('T')[0];

    const url = `https://finnhub.io/api/v1/calendar/earnings?from=${fromDate}&to=${toDate}&token=${FINNHUB_KEY}`;
    const response = await axios.get(url, { timeout: 10000 });
    const allEarnings = response.data?.earningsCalendar || [];

    const portfolioEarnings = allEarnings
      .filter(e => {
        const bare = e.symbol?.replace(/\.(TO|V|CN)$/, '') || '';
        return allSymbols.has(e.symbol) || allSymbols.has(bare);
      })
      .map(e => {
        const bare = e.symbol?.replace(/\.(TO|V|CN)$/, '') || '';
        const isActive = activeSet.has(e.symbol) || activeSet.has(bare);
        const earningsDate = new Date(e.date);
        const daysUntil = Math.round((earningsDate - today) / (1000 * 60 * 60 * 24));
        return {
          symbol: e.symbol,
          date: e.date,
          daysUntil,
          isActive,
          hour: e.hour || 'unknown',
          quarter: e.quarter,
          year: e.year,
          epsEstimate: e.epsEstimate ?? null,
          epsActual: e.epsActual ?? null,
          revenueEstimate: e.revenueEstimate ?? null,
          revenueActual: e.revenueActual ?? null,
        };
      })
      .sort((a, b) => a.daysUntil - b.daysUntil);

    earningsCache = portfolioEarnings;
    earningsCacheTime = Date.now();

    res.json({ success: true, earnings: portfolioEarnings, total: portfolioEarnings.length });
  } catch (err) {
    console.error('Earnings calendar error:', err.message);
    if (earningsCache) {
      return res.json({ success: true, earnings: earningsCache, cached: true, stale: true });
    }
    res.status(500).json({ success: false, error: err.message, earnings: [] });
  }
});

router.get('/dividends', async (req, res) => {
  try {
    if (dividendEventsCache && Date.now() - dividendEventsCacheTime < DIVIDEND_EVENTS_TTL) {
      return res.json({ success: true, dividends: dividendEventsCache, cached: true });
    }

    const watchlist = watchlistCache.getAll ? watchlistCache.getAll() : watchlistCache.cache;
    const activeSymbols = [
      ...(watchlist.active  || []),
      ...(watchlist.custom  || []),
    ].filter(s => !CRYPTO_SYMBOLS.has(s.replace(/\.(TO|V|CN)$/, '')));

    if (activeSymbols.length === 0) {
      return res.json({ success: true, dividends: [] });
    }

    const today    = new Date();
    const future   = new Date();
    future.setDate(today.getDate() + 60);
    const todayMs  = today.getTime();
    const futureMs = future.getTime();

    const fetchDividend = async (symbol) => {
      const candidates = symbol.includes('.') ? [symbol] : [symbol, `${symbol}.TO`, `${symbol}.V`];
      for (const ticker of candidates) {
        try {
          const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${ticker}?modules=calendarEvents`;
          const { data } = await axios.get(url, {
            timeout: 6000,
            headers: { 'User-Agent': 'Mozilla/5.0' },
          });
          const cal = data?.quoteSummary?.result?.[0]?.calendarEvents;
          if (!cal) continue;
          const exRaw = cal.exDividendDate?.raw;
          if (!exRaw) continue;
          const exMs = exRaw * 1000;
          if (exMs < todayMs || exMs > futureMs) return null;
          const daysUntil = Math.round((exMs - todayMs) / (1000 * 60 * 60 * 24));
          return {
            symbol,
            date: new Date(exMs).toISOString().split('T')[0],
            daysUntil,
            amount: cal.dividendRate?.raw ?? null,
          };
        } catch (_) { /* try next candidate */ }
      }
      return null;
    };

    const CONCURRENCY = 3;
    const dividends = [];
    for (let i = 0; i < activeSymbols.length; i += CONCURRENCY) {
      const batch = activeSymbols.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(batch.map(fetchDividend));
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) dividends.push(r.value);
      }
    }

    dividends.sort((a, b) => a.daysUntil - b.daysUntil);
    dividendEventsCache = dividends;
    dividendEventsCacheTime = Date.now();

    res.json({ success: true, dividends, total: dividends.length });
  } catch (err) {
    console.error('Dividend events error:', err.message);
    if (dividendEventsCache) {
      return res.json({ success: true, dividends: dividendEventsCache, cached: true, stale: true });
    }
    res.status(500).json({ success: false, error: err.message, dividends: [] });
  }
});

module.exports = router;
