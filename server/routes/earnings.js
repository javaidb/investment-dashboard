const express = require('express');
const axios = require('axios');
const watchlistCache = require('../watchlist-cache');
const { fetchQuoteSummary } = require('../utils/yahoo-finance');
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

// Days from today (UTC midnight) to a YYYY-MM-DD date. Comparing midnights
// avoids the off-by-one where an event tomorrow rounds to "today".
function daysFromToday(dateStr) {
  const todayUTC = new Date(`${new Date().toISOString().split('T')[0]}T00:00:00Z`);
  return Math.round((new Date(`${dateStr}T00:00:00Z`) - todayUTC) / (1000 * 60 * 60 * 24));
}

function dayStr(date) {
  return date.toISOString().split('T')[0];
}

// Finnhub silently caps the earnings calendar at 1500 rows per response, so a
// wide window loses most of it. Fetch in short chunks and split any chunk
// that comes back at the cap (peak earnings weeks exceed 1500 globally).
async function fetchFinnhubEarnings(key, fromDate, toDate) {
  const FINNHUB_ROW_CAP = 1500;
  const results = [];

  const fetchChunk = async (from, to) => {
    const { data } = await axios.get('https://finnhub.io/api/v1/calendar/earnings', {
      params: { from, to, token: key },
      timeout: 10000
    });
    const entries = data?.earningsCalendar || [];
    if (entries.length >= FINNHUB_ROW_CAP && from !== to) {
      const mid = new Date(`${from}T00:00:00Z`);
      mid.setUTCDate(mid.getUTCDate() + Math.floor((daysFromToday(to) - daysFromToday(from)) / 2));
      const midStr = dayStr(mid);
      const next = new Date(mid);
      next.setUTCDate(next.getUTCDate() + 1);
      await fetchChunk(from, midStr);
      await fetchChunk(dayStr(next), to);
      return;
    }
    results.push(...entries);
  };

  const CHUNK_DAYS = 5;
  let cursor = new Date(`${fromDate}T00:00:00Z`);
  const end = new Date(`${toDate}T00:00:00Z`);
  while (cursor <= end) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + CHUNK_DAYS - 1);
    await fetchChunk(dayStr(cursor), dayStr(chunkEnd > end ? end : chunkEnd));
    cursor.setUTCDate(cursor.getUTCDate() + CHUNK_DAYS);
  }
  return results;
}

// Finnhub's free calendar omits some foreign ADRs (e.g. TSM, NVO). For active
// symbols it didn't cover, ask Yahoo for the next scheduled earnings date.
async function backfillEarningsFromYahoo(symbols, fromDate, toDate) {
  const backfilled = [];
  const CONCURRENCY = 3;
  for (let i = 0; i < symbols.length; i += CONCURRENCY) {
    const batch = symbols.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(batch.map(async (symbol) => {
      const summary = await fetchQuoteSummary(symbol, ['calendarEvents']);
      const raw = summary?.calendarEvents?.earnings?.earningsDate?.[0]?.raw;
      if (!raw) return null;
      const date = dayStr(new Date(raw * 1000));
      if (date < fromDate || date > toDate) return null;
      // Yahoo doesn't state the fiscal quarter; estimate the just-ended
      // calendar quarter from the report date
      const month = new Date(`${date}T00:00:00Z`).getUTCMonth();
      const q = Math.floor(month / 3);
      const year = new Date(`${date}T00:00:00Z`).getUTCFullYear();
      return {
        symbol,
        date,
        daysUntil: daysFromToday(date),
        isActive: true,
        hour: 'unknown',
        quarter: q === 0 ? 4 : q,
        year: q === 0 ? year - 1 : year,
        epsEstimate: null,
        epsActual: null,
        revenueEstimate: null,
        revenueActual: null,
      };
    }));
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) backfilled.push(r.value);
    }
  }
  return backfilled;
}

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
    const fromDate = dayStr(today);
    const toDate   = dayStr(future);

    const allEarnings = await fetchFinnhubEarnings(FINNHUB_KEY, fromDate, toDate);

    const seen = new Set();
    const portfolioEarnings = allEarnings
      .filter(e => {
        const bare = e.symbol?.replace(/\.(TO|V|CN)$/, '') || '';
        if (!(allSymbols.has(e.symbol) || allSymbols.has(bare))) return false;
        const key = `${e.symbol}|${e.date}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(e => {
        const bare = e.symbol?.replace(/\.(TO|V|CN)$/, '') || '';
        const isActive = activeSet.has(e.symbol) || activeSet.has(bare);
        return {
          symbol: e.symbol,
          date: e.date,
          daysUntil: daysFromToday(e.date),
          isActive,
          hour: e.hour || 'unknown',
          quarter: e.quarter,
          year: e.year,
          epsEstimate: e.epsEstimate ?? null,
          epsActual: e.epsActual ?? null,
          revenueEstimate: e.revenueEstimate ?? null,
          revenueActual: e.revenueActual ?? null,
        };
      });

    // Backfill active symbols Finnhub didn't cover (foreign ADRs etc.)
    const covered = new Set(portfolioEarnings.map(e => e.symbol.replace(/\.(TO|V|CN)$/, '')));
    const missingActive = [...activeSet].filter(s => !covered.has(s.replace(/\.(TO|V|CN)$/, '')));
    try {
      portfolioEarnings.push(...await backfillEarningsFromYahoo(missingActive, fromDate, toDate));
    } catch (backfillErr) {
      console.warn('Yahoo earnings backfill failed:', backfillErr.message);
    }

    portfolioEarnings.sort((a, b) => a.daysUntil - b.daysUntil);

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

    const todayStr = dayStr(new Date());
    const future   = new Date();
    future.setDate(future.getDate() + 60);
    const futureStr = dayStr(future);

    // Yahoo reports the most recently *declared* ex-dividend date, so payers
    // whose next dividend isn't announced yet return a past date (filtered
    // out below) and appear once declared.
    const fetchDividend = async (symbol) => {
      const candidates = symbol.includes('.') ? [symbol] : [symbol, `${symbol}.TO`, `${symbol}.V`];
      for (const ticker of candidates) {
        try {
          const summary = await fetchQuoteSummary(ticker, ['calendarEvents', 'summaryDetail'], 6000);
          if (!summary) continue;
          const exRaw = summary.calendarEvents?.exDividendDate?.raw;
          if (!exRaw) continue;
          const date = dayStr(new Date(exRaw * 1000));
          if (date < todayStr || date > futureStr) return null;
          return {
            symbol,
            date,
            daysUntil: daysFromToday(date),
            // Forward annual rate — calendarEvents has no per-payment amount
            amount: summary.summaryDetail?.dividendRate?.raw
              ?? summary.summaryDetail?.trailingAnnualDividendRate?.raw
              ?? null,
          };
        } catch (_) { /* try next candidate */ }
      }
      return null;
    };

    const CONCURRENCY = 5;
    const dividends = [];
    for (let i = 0; i < activeSymbols.length; i += CONCURRENCY) {
      const batch = activeSymbols.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(batch.map(fetchDividend));
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) dividends.push(r.value);
      }
    }

    dividends.sort((a, b) => a.daysUntil - b.daysUntil);
    // An empty list means the fetches failed (e.g. Yahoo auth broke), not
    // that no dividends exist — don't cache it for 12h
    if (dividends.length > 0) {
      dividendEventsCache = dividends;
      dividendEventsCacheTime = Date.now();
    }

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
