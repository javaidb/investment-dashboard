/**
 * Quality Scorecard API — scores holdings against the 12-point checklist in
 * research/quality-checklist.md.
 *
 * Quantitative checks come from Yahoo quoteSummary annual statements (7-day
 * file cache) + the historical price cache; qualitative checks are merged from
 * server/data/quality-assessments.json (Claude-authored, regenerated on prompt).
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const { fetchQuoteSummary, fetchYahooChart, fetchFundamentalsTimeseries } = require('../utils/yahoo-finance');
const { getSuffix } = require('../utils/canadian-listings');
const historicalDataCache = require('../historical-cache');
const { KNOWN_CRYPTOS } = require('./rebalancing-recommendations');
const { scoreCompany } = require('../utils/quality-score');
const secFacts = require('../utils/sec-facts');
const { getSeries: getBenchSeries } = require('../utils/market-data');
const {
  TS_TYPES,
  extractFundamentals,
  computeRoicSeries,
  computeIncrementalRoic,
  computeFcfConversion,
  computeBalanceSheet,
  computeBuybackRecord,
  computeValuation,
  solveImpliedGrowth,
  computeWeeklyMA,
  buildChecks,
} = require('../utils/quality-metrics');

// Current-snapshot modules only — annual statements come from the
// fundamentals-timeseries endpoint (the quoteSummary statement modules are
// deprecated and return empty arrays).
const MODULES = ['defaultKeyStatistics', 'financialData', 'majorHoldersBreakdown', 'price', 'quoteType'];

// quoteType lookup misses these before the first successful fetch
const KNOWN_ETFS = new Set(['XEQT', 'XEQT.TO']);

const ASSESSMENTS_FILE = path.join(__dirname, '../data/quality-assessments.json');
const ASSESSMENT_STALE_MS = 180 * 24 * 60 * 60 * 1000;

// ── Fundamentals cache (dividend-cache pattern: file-backed, TTL on load) ────
const CACHE_FILE = path.join(__dirname, '../data/cache/quality-fundamentals.json');
const DATA_TTL = 7 * 24 * 60 * 60 * 1000;      // statements change quarterly
const TRANSIENT_RETRY_TTL = 6 * 60 * 60 * 1000; // 429/5xx/network
let qualityCache = {};

function loadQualityCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      qualityCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      console.log(`📦 Loaded quality fundamentals cache: ${Object.keys(qualityCache).length} symbols`);
    }
  } catch (e) {
    console.warn('⚠️ Could not load quality fundamentals cache:', e.message);
    qualityCache = {};
  }
}

function saveQualityCache() {
  try {
    const dir = path.dirname(CACHE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(qualityCache, null, 2));
  } catch (e) {
    console.warn('⚠️ Could not save quality fundamentals cache:', e.message);
  }
}

loadQualityCache();

// Bumped when the fetched fields change, so older entries are fetched again
// rather than scored on lines they never had.
const CACHE_SCHEMA = 2;

function cacheEntryUsable(entry) {
  if (!entry) return false;
  if (!entry.skipped && !entry.excluded && entry.v !== CACHE_SCHEMA) return false;
  const age = Date.now() - entry.fetchedAt;
  if (entry.skipped) return age < (entry.transient ? TRANSIENT_RETRY_TTL : DATA_TTL);
  return age < DATA_TTL;
}

// Fetch + extract fundamentals for a symbol, via the 7-day cache.
// Returns { data } | { excluded: 'etf' } | { skipped: true }.
async function getQualityFundamentals(symbol) {
  const cached = qualityCache[symbol];
  if (cacheEntryUsable(cached)) {
    if (cached.excluded) return { excluded: cached.excluded };
    if (cached.skipped) return { skipped: true };
    return { data: cached.data };
  }

  try {
    const qs = await fetchQuoteSummary(symbol, MODULES, 15000);
    if (!qs) {
      qualityCache[symbol] = { fetchedAt: Date.now(), skipped: true, transient: false };
      return { skipped: true };
    }
    const quoteType = qs.quoteType?.quoteType || qs.price?.quoteType;
    if (quoteType === 'ETF' || quoteType === 'MUTUALFUND') {
      qualityCache[symbol] = { fetchedAt: Date.now(), excluded: 'etf' };
      return { excluded: 'etf' };
    }
    // Statements are a separate endpoint; a failure here still leaves the
    // snapshot-based checks (valuation, reverse DCF, insiders) usable
    let ts = null;
    try {
      ts = await fetchFundamentalsTimeseries(symbol, TS_TYPES, 15000);
    } catch (e) {
      console.warn(`⚠️ Fundamentals timeseries failed for ${symbol}: ${e.message}`);
    }
    const data = extractFundamentals(qs, ts);
    qualityCache[symbol] = { fetchedAt: Date.now(), v: CACHE_SCHEMA, data };
    return { data };
  } catch (error) {
    const status = error.response?.status;
    const transient = status === 429 || (status >= 500 && status < 600) || !status;
    qualityCache[symbol] = { fetchedAt: Date.now(), skipped: true, transient };
    console.warn(`⚠️ Quality fundamentals fetch failed for ${symbol}: ${error.message}`);
    return { skipped: true };
  }
}

// Daily closes for 200w MA / buyback timing; backfill 5y from Yahoo if the
// historical cache is short. Append-only cache — always updateIncremental.
async function getPriceHistory(symbol) {
  const cached = historicalDataCache.get(symbol);
  if (cached?.data?.length >= 1050) return cached.data;

  try {
    const fiveYearsAgo = Math.floor(Date.now() / 1000) - 5 * 365 * 24 * 60 * 60;
    const result = await fetchYahooChart(symbol, { period1: fiveYearsAgo, interval: '1d' }, 15000);
    const chart = result?.data?.chart?.result?.[0];
    if (chart) {
      const timestamps = chart.timestamp || [];
      const quote = chart.indicators?.quote?.[0] || {};
      const points = [];
      for (let i = 0; i < timestamps.length; i++) {
        if (quote.close?.[i] == null) continue;
        points.push({
          date: new Date(timestamps[i] * 1000).toISOString().split('T')[0],
          open: quote.open?.[i] ?? null,
          high: quote.high?.[i] ?? null,
          low: quote.low?.[i] ?? null,
          close: quote.close[i],
          volume: quote.volume?.[i] ?? 0,
        });
      }
      if (points.length > 0) {
        historicalDataCache.updateIncremental(symbol, points);
        return historicalDataCache.get(symbol)?.data || points;
      }
    }
  } catch (e) {
    console.warn(`⚠️ Price history backfill failed for ${symbol}: ${e.message}`);
  }
  return cached?.data || null;
}

// Historical cache dates are a mix of 'YYYY-MM-DD' and full ISO timestamps
// (and backfills can duplicate a day across formats) — normalize to one
// close per day so MA/median math stays honest.
function normalizeHistory(data) {
  if (!Array.isArray(data)) return null;
  const byDay = new Map();
  for (const p of data) {
    if (p?.date == null || p.close == null) continue;
    byDay.set(String(p.date).slice(0, 10), p.close);
  }
  if (byDay.size === 0) return null;
  return [...byDay.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, close]) => ({ date, close }));
}

function loadAssessments() {
  try {
    if (fs.existsSync(ASSESSMENTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ASSESSMENTS_FILE, 'utf8'));
      return parsed.assessments || {};
    }
  } catch (e) {
    console.warn('⚠️ Could not load quality assessments:', e.message);
  }
  return {};
}

// Run tasks with bounded concurrency (statement payloads are heavy)
async function pLimit(tasks, concurrency = 3) {
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      try { results[i] = await tasks[i](); } catch { results[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

async function scoreSymbol(symbol, weight, assessments, sector) {
  const upper = symbol.toUpperCase();
  const base = upper.replace(/\.(TO|V|CN)$/, '');
  if (KNOWN_CRYPTOS.has(base) || upper.includes('-USD')) {
    return { symbol, excluded: 'crypto' };
  }
  if (KNOWN_ETFS.has(upper)) {
    return { symbol, excluded: 'etf' };
  }

  // Bare tickers known to be Canadian (learned registry) must not fall
  // through to the US-listing collision on Yahoo (DLR/CCO trap)
  let yahooSymbol = symbol;
  if (!upper.includes('.')) {
    const suffix = getSuffix(upper);
    if (suffix) yahooSymbol = `${upper}.${suffix}`;
  }

  const fetched = await getQualityFundamentals(yahooSymbol);
  if (fetched.excluded) return { symbol, excluded: fetched.excluded };
  if (fetched.skipped || !fetched.data) return { symbol, error: 'No fundamentals available' };

  const { years, current } = fetched.data;
  const priceHistory = normalizeHistory(await getPriceHistory(yahooSymbol));

  const roicSeries = computeRoicSeries(years);
  const incrementalRoic = computeIncrementalRoic(roicSeries);
  const fcfConversion = computeFcfConversion(years);
  const balanceSheet = computeBalanceSheet(years, current);
  const buyback = computeBuybackRecord(years, priceHistory, current.marketCap);
  const latestEbit = years[0]?.ebit ?? null;
  const valuation = computeValuation(current, latestEbit);

  // ADRs sometimes report financials in a different currency than the quote —
  // price-vs-fundamentals ratios are meaningless in that case
  const currencyMismatch = (current.financialCurrency && current.currency && current.financialCurrency !== current.currency)
    ? `Financials in ${current.financialCurrency}, price in ${current.currency}`
    : null;

  const fcfPerShare = (current.freeCashflow != null && current.sharesOutstanding > 0)
    ? current.freeCashflow / current.sharesOutstanding : null;
  const impliedGrowth = solveImpliedGrowth({ price: current.price, fcfPerShare });

  const wma200 = priceHistory ? computeWeeklyMA(priceHistory) : null;
  let off52wHighPct = null;
  if (priceHistory?.length > 0 && current.price != null) {
    const yearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const lastYear = priceHistory.filter(p => p.date >= yearAgo && p.close != null);
    if (lastYear.length > 20) {
      const high = Math.max(...lastYear.map(p => p.close));
      if (high > 0) off52wHighPct = (current.price - high) / high;
    }
  }

  const rawAssessment = assessments[upper] || assessments[base] || null;
  const qualitative = rawAssessment ? {
    ...rawAssessment,
    stale: rawAssessment.assessedAt
      ? (Date.now() - new Date(rawAssessment.assessedAt).getTime()) > ASSESSMENT_STALE_MS
      : false,
  } : null;

  const metrics = {
    roicSeries,
    incrementalRoic,
    fcfConversion,
    balanceSheet,
    buyback,
    insidersPercentHeld: current.insidersPercentHeld,
    marketCap: current.marketCap,
    valuation,
    impliedGrowth,
    currencyMismatch,
    price: current.price,
    wma200,
    off52wHighPct,
    positionWeight: weight ?? null,
  };

  const { checks, score } = buildChecks({ metrics, qualitative, positionWeight: weight ?? null });

  // ── the 100-point score ────────────────────────────────────────────────
  // A longer history from SEC filings where it is configured and the company
  // files there; otherwise the same four-odd years the checks above used.
  let scoreYears = years;
  let source = 'Yahoo annual statements';
  const filed = await secFacts.getAnnual(yahooSymbol);
  if (filed && filed.years.length > years.length) {
    scoreYears = filed.years;
    source = 'SEC filings';
  }
  // Twelve months against the index, in points. Each in its own currency: a
  // return is a ratio, so the listing currency drops out of the stock's side.
  let relStrengthPts = null;
  const yearAgoIso = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const ownBase = priceHistory?.find(p => p.date >= yearAgoIso);
  const spy = getBenchSeries('SPY');
  const spyBase = spy.find(p => p.d >= yearAgoIso);
  if (ownBase && spyBase && current.price != null && ownBase.close > 0 && spyBase.c > 0 && priceHistory[0].date <= yearAgoIso) {
    relStrengthPts = ((current.price / ownBase.close) - (spy[spy.length - 1].c / spyBase.c)) * 100;
  }
  const score100 = scoreCompany({
    years: scoreYears, current, checks, metrics, qualitative, relStrengthPts, sector: sector ?? null, source,
  });

  return {
    symbol,
    name: current.shortName,
    currency: current.currency,
    metrics: {
      roicSeries,
      incrementalRoic: incrementalRoic?.value ?? null,
      fcfToNi: fcfConversion?.ratio ?? null,
      netDebt: balanceSheet?.netDebt ?? null,
      netDebtToEbitda: balanceSheet?.netDebtToEbitda ?? null,
      interestCoverage: balanceSheet?.interestCoverage ?? null,
      buyback,
      insidersPercentHeld: current.insidersPercentHeld,
      fcfYield: valuation?.fcfYield ?? null,
      evToEbit: valuation?.evToEbit ?? null,
      impliedGrowth,
      wma200: wma200 ? {
        ma: wma200.ma,
        distancePct: current.price != null ? (current.price - wma200.ma) / wma200.ma : null,
        approximate: wma200.approximate,
        weeksUsed: wma200.weeksUsed,
      } : null,
      off52wHighPct,
      positionWeight: weight ?? null,
      // Absent on entries cached before these were fetched; filled on refresh
      growth: { revenue: current.revenueGrowth ?? null, earnings: current.earningsGrowth ?? null },
    },
    checks,
    score100,
    qualitative: qualitative ? {
      items: qualitative.items || {},
      bearCase: qualitative.bearCase || null,
      assessedAt: qualitative.assessedAt || null,
      stale: qualitative.stale,
    } : null,
    score,
  };
}

// POST /api/quality/batch  { symbols: string[], weights?: { [symbol]: number } }
router.post('/batch', async (req, res) => {
  // `sectors` is optional: it lets the score leave out measures that do not
  // describe a bank, an insurer or a REIT
  const { symbols, weights = {}, sectors = {} } = req.body || {};
  if (!Array.isArray(symbols) || symbols.length === 0) {
    return res.status(400).json({ success: false, error: 'symbols array required' });
  }

  const assessments = loadAssessments();
  const unique = [...new Set(symbols.map(s => String(s).trim()).filter(Boolean))];

  const tasks = unique.map(symbol => async () => {
    try {
      return await scoreSymbol(symbol, weights[symbol], assessments, sectors[symbol]);
    } catch (error) {
      console.warn(`⚠️ Quality scoring failed for ${symbol}: ${error.message}`);
      return { symbol, error: error.message };
    }
  });

  const scored = await pLimit(tasks, 3);
  saveQualityCache(); // one disk write per batch

  const results = {};
  for (const r of scored) {
    if (r?.symbol) results[r.symbol] = r;
  }
  res.json({ success: true, results, longHistory: secFacts.configured() ? 'SEC filings' : null });
});

module.exports = router;
