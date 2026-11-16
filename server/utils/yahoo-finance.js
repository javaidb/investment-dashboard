/**
 * Yahoo Finance fetch utility with automatic Canadian exchange suffix fallback.
 * Tries bare symbol first, then .TO (TSX), .V (TSXV), .CN (CSE).
 */
const axios = require('axios');

const CANADIAN_SUFFIXES = ['.TO', '.V', '.CN'];

/**
 * Fetch a Yahoo Finance chart, trying .TO / .V / .CN suffixes if the bare
 * symbol returns no data. Returns { data, resolvedSymbol } or null on failure.
 *
 * `data` is the raw Yahoo Finance response body (same as axios response.data).
 */
async function fetchYahooChart(symbol, params = {}, timeout = 8000) {
  const candidates = symbol.includes('.')
    ? [symbol]
    : [symbol, ...CANADIAN_SUFFIXES.map(s => symbol + s)];

  // Yahoo Finance v8 requires period2; default to now if not supplied
  const mergedParams = { period2: Math.floor(Date.now() / 1000), ...params };

  for (const ticker of candidates) {
    try {
      const response = await axios.get(
        `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}`,
        { params: mergedParams, timeout }
      );
      const result = response.data?.chart?.result?.[0];
      if (!result) continue;

      // Require at least one non-null close price
      const closes = result.indicators?.quote?.[0]?.close ?? [];
      if (!closes.some(c => c != null)) continue;

      if (ticker !== symbol) {
        console.log(`📈 Yahoo Finance: ${symbol} → ${ticker}`);
      }
      return { data: response.data, resolvedSymbol: ticker };
    } catch (_) {
      // try next candidate
    }
  }
  return null;
}

// Canadian listings (TSX/TSXV/CSE) are quoted in CAD on Yahoo
function isCanadianListed(symbol) {
  return CANADIAN_SUFFIXES.some(suffix => symbol.endsWith(suffix));
}

// Yahoo's quoteSummary API (v10) has required a session cookie + crumb since
// 2023 — unauthenticated requests get 401 "Invalid Crumb". The session is
// obtained by hitting fc.yahoo.com for a cookie, then /v1/test/getcrumb.
let crumbSession = null; // { cookie, crumb, fetchedAt }
let crumbPromise = null;
const CRUMB_TTL_MS = 6 * 60 * 60 * 1000;

async function fetchCrumbSession() {
  let cookie = '';
  try {
    await axios.get('https://fc.yahoo.com', {
      timeout: 8000,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
  } catch (error) {
    // fc.yahoo.com 404s by design; the Set-Cookie header is what we need
    cookie = (error.response?.headers?.['set-cookie'] || [])
      .map(c => c.split(';')[0])
      .join('; ');
  }
  if (!cookie) throw new Error('could not obtain Yahoo session cookie');

  const { data: crumb } = await axios.get('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    timeout: 8000,
    headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie }
  });
  if (typeof crumb !== 'string' || crumb.length === 0 || crumb.includes('<')) {
    throw new Error('could not obtain Yahoo crumb');
  }
  return { cookie, crumb, fetchedAt: Date.now() };
}

async function getCrumbSession(forceRefresh = false) {
  if (!forceRefresh && crumbSession && Date.now() - crumbSession.fetchedAt < CRUMB_TTL_MS) {
    return crumbSession;
  }
  if (!crumbPromise) {
    crumbPromise = fetchCrumbSession()
      .then(session => { crumbSession = session; return session; })
      .finally(() => { crumbPromise = null; });
  }
  return crumbPromise;
}

/**
 * Fetch quoteSummary modules for a symbol. Returns the result object, or
 * null when Yahoo doesn't know the symbol. Retries once with a fresh crumb
 * on 401 (session expiry). Throws on other errors so callers can distinguish
 * "no data for symbol" from "request failed".
 */
async function fetchQuoteSummary(symbol, modules, timeout = 8000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await getCrumbSession(attempt > 0);
    try {
      const { data } = await axios.get(
        `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}`,
        {
          params: { modules: modules.join(','), crumb: session.crumb },
          timeout,
          headers: { 'User-Agent': 'Mozilla/5.0', Cookie: session.cookie }
        }
      );
      return data?.quoteSummary?.result?.[0] ?? null;
    } catch (error) {
      const status = error.response?.status;
      if (status === 401 && attempt === 0) continue; // stale crumb — refresh and retry
      if (status === 404) return null; // unknown symbol
      throw error;
    }
  }
  return null;
}

/**
 * Fetch annual/quarterly fundamentals from Yahoo's fundamentals-timeseries API.
 * The quoteSummary statement modules (incomeStatementHistory etc.) are
 * deprecated and return empty arrays; this endpoint is where the statement
 * data lives now. No crumb needed, but a browser User-Agent is required.
 *
 * Returns { [type]: { 'YYYY-MM-DD': rawValue } }, e.g.
 * { annualEBIT: { '2025-09-30': 1.33e11, ... }, ... }
 */
async function fetchFundamentalsTimeseries(symbol, types, timeout = 15000) {
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - 6 * 365 * 24 * 60 * 60; // 6y window → up to ~5 annual periods
  const { data } = await axios.get(
    `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symbol)}`,
    {
      params: { symbol, type: types.join(','), period1, period2, merge: false },
      timeout,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }
  );
  const results = data?.timeseries?.result || [];
  const out = {};
  for (const r of results) {
    const type = r?.meta?.type?.[0];
    if (!type || !Array.isArray(r[type])) continue;
    out[type] = {};
    for (const entry of r[type]) {
      if (entry?.asOfDate && entry.reportedValue && typeof entry.reportedValue.raw === 'number') {
        out[type][entry.asOfDate] = entry.reportedValue.raw;
      }
    }
  }
  return out;
}

module.exports = { fetchYahooChart, fetchQuoteSummary, fetchFundamentalsTimeseries, isCanadianListed, CANADIAN_SUFFIXES };
