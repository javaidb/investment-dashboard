/**
 * Shared USD→CAD exchange-rate service — the single owner of FX logic.
 *
 * - getUSDtoCADRate(): spot rate, cached for 1 hour. If the API is down it
 *   falls back to the last successfully fetched rate persisted on disk, so an
 *   outage never silently reprices the portfolio with a hardcoded constant.
 * - getDailyRates(startDate): historical daily USD/CAD closes (Yahoo CAD=X),
 *   persisted append-only in fx-rates.json, with forward-fill lookup for
 *   weekends and holidays. Lets historical valuations convert each day's
 *   prices at that day's rate instead of today's.
 * - needsUsdToCadConversion(symbol, assetType): whether historical prices for
 *   the asset are quoted in USD (crypto and non-Canadian listings).
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { isCanadianListed } = require('./yahoo-finance');

const STORE_FILE = path.join(__dirname, '..', 'data', 'cache', 'fx-rates.json');
const CURRENT_RATE_TTL_MS = 60 * 60 * 1000; // re-fetch the spot rate hourly
const DAILY_FETCH_RETRY_MS = 60 * 60 * 1000; // min gap between daily-history fetch attempts
// Only used before any rate has ever been fetched (fresh install, offline)
const BOOTSTRAP_FALLBACK_RATE = 1.35;

// { current: { rate, fetchedAt } | null, daily: { 'YYYY-MM-DD': rate } }
let store = null;
let sortedDailyDates = null;
let currentRatePromise = null;
let lastDailyFetchAttempt = 0;

function dayString(date) {
  return date.toISOString().split('T')[0];
}

function getStore() {
  if (store) return store;
  try {
    if (fs.existsSync(STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      store = {
        current: parsed.current || null,
        daily: parsed.daily || {}
      };
      return store;
    }
  } catch (error) {
    console.warn('⚠️ Could not read FX rate store, starting fresh:', error.message);
  }
  store = { current: null, daily: {} };
  return store;
}

function saveStore() {
  try {
    const dir = path.dirname(STORE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store));
    fs.renameSync(tmpFile, STORE_FILE);
  } catch (error) {
    console.error('❌ Could not save FX rate store:', error.message);
  }
}

function getSortedDailyDates() {
  if (!sortedDailyDates) {
    sortedDailyDates = Object.keys(getStore().daily).sort();
  }
  return sortedDailyDates;
}

// Best available rate when a live fetch fails: last fetched spot rate, then
// the most recent historical daily rate, then the bootstrap constant.
function lastKnownRate(reason) {
  const s = getStore();
  if (s.current && s.current.rate > 0) {
    console.warn(`⚠️ USD/CAD: ${reason} — using last fetched rate ${s.current.rate} (from ${s.current.fetchedAt})`);
    return s.current.rate;
  }
  const dates = getSortedDailyDates();
  if (dates.length > 0) {
    const last = dates[dates.length - 1];
    console.warn(`⚠️ USD/CAD: ${reason} — using last historical daily rate ${s.daily[last]} (${last})`);
    return s.daily[last];
  }
  console.warn(`⚠️ USD/CAD: ${reason} — no stored rate available, using bootstrap fallback ${BOOTSTRAP_FALLBACK_RATE}`);
  return BOOTSTRAP_FALLBACK_RATE;
}

async function fetchCurrentRate() {
  try {
    const response = await axios.get('https://api.exchangerate-api.com/v4/latest/USD', {
      timeout: 10000
    });
    const rate = response.data?.rates?.CAD;
    if (typeof rate !== 'number' || !(rate > 0)) {
      throw new Error('response did not include a CAD rate');
    }
    const s = getStore();
    s.current = { rate, fetchedAt: new Date().toISOString() };
    saveStore();
    console.log(`💱 Fetched USD/CAD spot rate: ${rate}`);
    return rate;
  } catch (error) {
    return lastKnownRate(`spot rate fetch failed (${error.message})`);
  }
}

// Current USD→CAD rate. Concurrent callers share one in-flight fetch.
async function getUSDtoCADRate() {
  const s = getStore();
  if (s.current && Date.now() - new Date(s.current.fetchedAt).getTime() < CURRENT_RATE_TTL_MS) {
    return s.current.rate;
  }
  if (!currentRatePromise) {
    currentRatePromise = fetchCurrentRate().finally(() => {
      currentRatePromise = null;
    });
  }
  return currentRatePromise;
}

// Fetch daily USD/CAD closes from Yahoo (CAD=X) covering [startDate, today]
// and merge them into the persisted store. Failures are non-fatal: lookups
// fall back to the nearest stored rate.
async function ensureDailyRates(startDate) {
  const s = getStore();
  const startStr = dayString(startDate);
  const dates = getSortedDailyDates();

  // Covered if history reaches back to startDate and forward to within a few
  // days of now (FX markets close on weekends, so "latest" can lag).
  const recentBoundary = dayString(new Date(Date.now() - 4 * 24 * 60 * 60 * 1000));
  const covered = dates.length > 0 && dates[0] <= startStr && dates[dates.length - 1] >= recentBoundary;
  if (covered) return;

  // Throttle re-fetch attempts; existing data remains usable in the meantime
  if (Date.now() - lastDailyFetchAttempt < DAILY_FETCH_RETRY_MS) return;
  lastDailyFetchAttempt = Date.now();
  await fetchDailyRates(startDate);
}

/** Fetch the daily closes from startDate to now into the store; a day already there takes the newer figure. */
async function fetchDailyRates(startDate) {
  const s = getStore();
  try {
    const period1 = Math.floor((startDate.getTime() - 5 * 24 * 60 * 60 * 1000) / 1000);
    const response = await axios.get('https://query1.finance.yahoo.com/v8/finance/chart/CAD=X', {
      params: {
        period1,
        period2: Math.floor(Date.now() / 1000),
        interval: '1d',
        includePrePost: false
      },
      timeout: 15000
    });

    const result = response.data?.chart?.result?.[0];
    const timestamps = result?.timestamp || [];
    const closes = result?.indicators?.quote?.[0]?.close || [];
    let added = 0, changed = 0;
    for (let i = 0; i < timestamps.length; i++) {
      const close = closes[i];
      if (close == null || !(close > 0)) continue;
      const dateStr = dayString(new Date(timestamps[i] * 1000));
      if (s.daily[dateStr] === undefined) added++;
      else if (s.daily[dateStr] !== close) changed++;
      s.daily[dateStr] = close;
    }
    sortedDailyDates = null;
    if (added + changed > 0) {
      saveStore();
    }
    console.log(`💱 USD/CAD daily history updated: ${added} new rates, ${Object.keys(s.daily).length} total`);
  } catch (error) {
    console.warn(`⚠️ Could not fetch USD/CAD daily history: ${error.message} — falling back to nearest known rates`);
  }
}

/**
 * Bring the last days' rates up to now. Otherwise they are only topped up once the newest is
 * four days old, so a daily change in CAD would miss the currency's move and then show several
 * days of it at once.
 */
const refreshRecentRates = () => fetchDailyRates(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));

/**
 * Per-date USD→CAD lookup for historical conversions.
 * Returns { get(dateStr), fallbackRate } where get() forward-fills weekends
 * and holidays from the most recent prior trading day. Dates before recorded
 * history use the earliest known rate; an empty store uses the spot rate.
 */
async function getDailyRates(startDate) {
  await ensureDailyRates(startDate);
  const fallbackRate = await getUSDtoCADRate();
  const daily = getStore().daily;
  const dates = getSortedDailyDates();

  function rateOn(dateStr) {
    const exact = daily[dateStr];
    if (exact !== undefined) return exact;
    if (dates.length === 0) return fallbackRate;
    // Binary search: greatest recorded date <= dateStr
    let lo = 0;
    let hi = dates.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (dates[mid] <= dateStr) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? daily[dates[best]] : daily[dates[0]];
  }

  return { get: rateOn, fallbackRate };
}

// Yahoo quotes historical closes in the listing currency: Canadian listings
// (.TO/.V/.CN) are already CAD; US listings and crypto are USD.
function needsUsdToCadConversion(symbol, assetType) {
  if (assetType === 'c') return true;
  return !isCanadianListed(symbol);
}

module.exports = {
  getUSDtoCADRate,
  getDailyRates,
  refreshRecentRates,
  needsUsdToCadConversion,
  BOOTSTRAP_FALLBACK_RATE
};
