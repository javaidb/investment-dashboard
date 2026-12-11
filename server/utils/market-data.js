/**
 * Shared sector/subsector benchmark maps and price-series helpers.
 *
 * Two traps this module exists to paper over:
 *
 * 1. Historical cache dates are a mix of 'YYYY-MM-DD' and full ISO timestamps
 *    ('2026-08-04T09:30:00.000Z') depending on which writer produced them, so
 *    every read normalizes to a day key and de-dupes before doing any maths.
 * 2. Period returns are anchored on calendar dates, not bar counts — crypto
 *    trades 7 days a week and equities 5, so a "63 bars ago" anchor would
 *    compare different windows across asset classes.
 *
 * Returns are computed in each asset's listing currency (US ETFs in USD,
 * .TO names in CAD). These are unitless percentages used for relative
 * sector comparison, so they are deliberately not FX-adjusted.
 */
const historicalDataCache = require('../historical-cache');
const { fetchYahooChart } = require('./yahoo-finance');

// ─── Benchmarks ─────────────────────────────────────────────────────────────

// Sector → SPDR/iShares sector ETF. Keys cover both the labels Yahoo returns
// and the shorter ones stored in the holdings cache.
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
  'Cryptocurrency': 'BTC-USD',
  'Broad Market': 'SPY',
  'Commodities': 'DBC',
  // 'Alternative Investments' has no clean listed proxy — intentionally absent
};

// Subsector → thematic ETF. Every ticker here was verified live against Yahoo.
// A few fall back to a broad sector ETF where no clean thematic fund exists;
// those are flagged via PROXY_BENCHMARKS so the UI can label them.
const SUBSECTOR_ETF_MAP = {
  'AI': 'AIQ',
  'Semiconductors': 'SMH',
  'Cloud & SaaS': 'SKYY',
  'Cybersecurity': 'CIBR',
  'Quantum Computing': 'QTUM',
  'Social Media': 'SOCL',
  'Search & Advertising': 'XLC',
  'Consumer Electronics': 'XLK',
  'Bitcoin': 'IBIT',
  'Altcoins': 'ETH-USD',
  'Defense': 'ITA',
  'Electric Vehicles': 'DRIV',
  'Aerospace': 'ITA',
  'Oil & Gas': 'XOP',
  'Natural Gas': 'FCG',
  'Pipelines': 'AMLP',
  'Uranium': 'URA',
  'Nuclear Power': 'NLR',
  'Pharmaceuticals': 'PPH',
  'Biotech': 'IBB',
  'Medical Devices': 'IHI',
  'Health Insurance': 'IHF',
  // 'Telehealth' — EDOC is delisted and no replacement fund is liquid
  'Fintech': 'FINX',
  'Payments': 'IPAY',
  'Banks': 'KBE',
  'Insurance': 'KIE',
  'Asset Management': 'IAI',
  'Fixed Income': 'AGG',
  'Gold': 'GLD',
  'Silver': 'SLV',
  'Battery Materials': 'LIT',
  'Mining': 'XME',
  'E-Commerce': 'IBUY',
  'Gaming': 'ESPO',
  'Industrial Equipment': 'PAVE',
  'Clean Technology': 'ICLN',
  'Data Centers': 'SRVR',
  'Space': 'ARKX',
  'Robotics / Automation': 'BOTZ',
  'Streaming / Media': 'XLC',
};

// Subsectors benchmarked against a broad sector ETF rather than a true
// thematic fund — the UI marks these so the comparison isn't over-read.
const PROXY_BENCHMARKS = new Set(['Search & Advertising', 'Consumer Electronics', 'Streaming / Media']);

const MARKET_BENCHMARK = 'SPY';

function allBenchmarkEtfs() {
  return [...new Set([
    MARKET_BENCHMARK,
    ...Object.values(SECTOR_ETF_MAP),
    ...Object.values(SUBSECTOR_ETF_MAP),
  ])];
}

// ─── Periods ────────────────────────────────────────────────────────────────

// Trailing (cumulative) lookbacks, all ending at the newest bar.
// '1d' is bar-based rather than calendar-based — a 1-calendar-day cutoff lands
// on a weekend half the time. 'ytd' is special-cased against Jan 1.
const PERIODS = [
  { key: '1d',  label: '1D',  days: null, bars: 1 },
  { key: '1w',  label: '1W',  days: 7 },
  { key: '1m',  label: '1M',  days: 30 },
  { key: '3m',  label: '3M',  days: 91 },
  { key: '6m',  label: '6M',  days: 182 },
  { key: 'ytd', label: 'YTD', days: null },
  { key: '1y',  label: '1Y',  days: 365 },
];

/**
 * The short periods are also broken into three back-to-back windows so the
 * grid shows a trajectory, not just an endpoint: three consecutive days, then
 * three consecutive weeks, then three consecutive months. Segments run oldest
 * → newest, so the last segment of each set equals that period's trailing
 * return (window [-7d, now] IS the 1W return).
 */
const SEGMENTS = [
  { key: '1d', label: '1D', unit: 'bar',  size: 1,  count: 3 },
  { key: '1w', label: '1W', unit: 'days', size: 7,  count: 3 },
  { key: '1m', label: '1M', unit: 'days', size: 30, count: 3 },
];

// ─── Series helpers ─────────────────────────────────────────────────────────

const dayKey = (d) => String(d).slice(0, 10);

/**
 * Cached bars → ascending [{ d: 'YYYY-MM-DD', c: number }], one bar per day.
 * Later bars win on duplicate days, which is what we want when a symbol has
 * both a legacy date-only bar and a newer ISO-timestamped one for the same day.
 */
function normalizeSeries(rawData) {
  if (!Array.isArray(rawData)) return [];
  const byDay = new Map();
  for (const point of rawData) {
    const close = Number(point?.close);
    if (!point?.date || !Number.isFinite(close) || close <= 0) continue;
    byDay.set(dayKey(point.date), close);
  }
  return [...byDay.entries()]
    .map(([d, c]) => ({ d, c }))
    .sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
}

function getSeries(symbol) {
  const cached = historicalDataCache.cache.get(symbol);
  return normalizeSeries(cached?.data);
}

function isoDaysAgo(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().split('T')[0];
}

/**
 * % return from the last bar at or before `cutoff` to the most recent bar.
 * Returns null when the series doesn't actually reach back that far — a
 * grace window lets a symbol that IPO'd/started a few days after the cutoff
 * still report, rather than silently comparing a shorter window.
 */
function returnSinceDate(series, cutoff, graceDays = 10) {
  if (series.length < 2) return null;
  const latest = series[series.length - 1];

  let base = null;
  for (let i = series.length - 1; i >= 0; i--) {
    if (series[i].d <= cutoff) { base = series[i]; break; }
  }
  if (!base) {
    const graceCutoff = new Date(cutoff);
    graceCutoff.setDate(graceCutoff.getDate() + graceDays);
    if (series[0].d > graceCutoff.toISOString().split('T')[0]) return null;
    base = series[0];
  }
  if (base.d === latest.d || base.c <= 0) return null;
  return ((latest.c - base.c) / base.c) * 100;
}

function ytdCutoff() {
  return `${new Date().getFullYear()}-01-01`;
}

/** The newest bar dated at or before `cutoff`, or null if the series starts later. */
function barAtOrBefore(series, cutoff) {
  for (let i = series.length - 1; i >= 0; i--) {
    if (series[i].d <= cutoff) return series[i];
  }
  return null;
}

/** % return between two bars, resolved from calendar cutoffs. */
function returnBetweenDates(series, fromCutoff, toCutoff) {
  const base = barAtOrBefore(series, fromCutoff);
  const end = barAtOrBefore(series, toCutoff);
  if (!base || !end || base.d === end.d || base.c <= 0) return null;
  return ((end.c - base.c) / base.c) * 100;
}

/** % return of the single bar `offset` bars back from the newest (0 = latest). */
function barReturn(series, offset) {
  const end = series[series.length - 1 - offset];
  const base = series[series.length - 2 - offset];
  if (!end || !base || base.c <= 0) return null;
  return ((end.c - base.c) / base.c) * 100;
}

/**
 * Consecutive, non-overlapping window returns for each entry in SEGMENTS,
 * oldest first. Same staleness guard as periodReturns.
 */
function segmentReturns(series, { maxEndAgeDays = null } = {}) {
  const out = {};
  const tooOld = maxEndAgeDays !== null && (
    series.length === 0 || (daysSince(series[series.length - 1].d) ?? Infinity) > maxEndAgeDays
  );

  for (const seg of SEGMENTS) {
    const values = [];
    for (let k = seg.count - 1; k >= 0; k--) {
      if (tooOld) { values.push(null); continue; }
      values.push(
        seg.unit === 'bar'
          ? barReturn(series, k * seg.size)
          : returnBetweenDates(series, isoDaysAgo(seg.size * (k + 1)), isoDaysAgo(seg.size * k))
      );
    }
    out[seg.key] = values;
  }
  return out;
}

/**
 * All period returns for one series, keyed by PERIODS[].key.
 *
 * A series whose newest bar is older than `maxEndAgeDays` returns all nulls:
 * every window would end at that stale bar, so a "1Y" figure would really be
 * "1Y ending four months ago" — worse than reporting nothing.
 */
function periodReturns(series, { maxEndAgeDays = null } = {}) {
  const out = {};
  const tooOld = maxEndAgeDays !== null && (
    series.length === 0 || (daysSince(series[series.length - 1].d) ?? Infinity) > maxEndAgeDays
  );
  for (const p of PERIODS) {
    if (tooOld) { out[p.key] = null; continue; }
    out[p.key] = p.bars
      ? barReturn(series, 0)
      : returnSinceDate(series, p.days === null ? ytdCutoff() : isoDaysAgo(p.days));
  }
  return out;
}

function daysSince(isoDate) {
  if (!isoDate) return null;
  const ms = Date.now() - new Date(`${dayKey(isoDate)}T00:00:00Z`).getTime();
  return Math.floor(ms / (24 * 60 * 60 * 1000));
}

// ─── Fetching ───────────────────────────────────────────────────────────────

/** Yahoo v8 chart payload → cache-shaped bars. */
function chartToPoints(fetched) {
  const chart = fetched?.data?.chart?.result?.[0];
  if (!chart) return [];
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
  return points;
}

/**
 * Top a symbol up to today and persist it. Only bars for days the cache
 * doesn't already have are merged, so mixed-format dates can't produce two
 * bars for the same trading day.
 *
 * @returns {Promise<{ ok: boolean, added: number, error?: string }>}
 */
async function refreshSymbol(symbol, { lookbackDays = 400, timeout = 12000 } = {}) {
  try {
    const existing = getSeries(symbol);
    const lastDate = existing.length ? existing[existing.length - 1].d : null;

    // Re-fetch from a few days before the last known bar so revisions land,
    // or the full lookback when there's nothing cached at all.
    const fromMs = lastDate
      ? new Date(`${lastDate}T00:00:00Z`).getTime() - 5 * 24 * 60 * 60 * 1000
      : Date.now() - lookbackDays * 24 * 60 * 60 * 1000;

    const fetched = await fetchYahooChart(symbol, {
      period1: Math.floor(fromMs / 1000),
      period2: Math.floor(Date.now() / 1000),
      interval: '1d',
    }, timeout);

    const points = chartToPoints(fetched);
    if (points.length === 0) return { ok: false, added: 0, error: 'no data returned' };

    const haveDays = new Set(existing.map(p => p.d));
    const fresh = points.filter(p => !haveDays.has(dayKey(p.date)));
    if (fresh.length === 0) return { ok: true, added: 0 };

    historicalDataCache.updateIncremental(symbol, fresh);
    return { ok: true, added: fresh.length };
  } catch (error) {
    return { ok: false, added: 0, error: error.message };
  }
}

/**
 * Where an index or a sector fund stands, from its closes alone. Each part is
 * -1..+1:
 *
 *   trend     where price sits against the 50- and 200-day, and the 50
 *             against the 200. Slow by design.
 *   short     the 20-day move, and how long it has closed under its 50-day.
 *             This is what the slow part cannot see: eleven days under the 50
 *             barely moves `trend`, and it should move this.
 *   drawdown  at the high is +1, 10% off is neutral, 20% off is -1.
 *
 * Takes the closes up to the day in question, so the same function answers for
 * today and for any past date.
 */
function indexState(prices) {
  if (!prices || prices.length < 60) return null;
  const smaOf = (vals, n) => (vals.length < n ? null : vals.slice(-n).reduce((a, b) => a + b, 0) / n);
  const clamp1 = (v) => Math.max(-1, Math.min(1, v));
  const last = prices[prices.length - 1];
  const s50 = smaOf(prices, 50);
  const s200 = smaOf(prices, 200);
  const high = Math.max(...prices.slice(-252));
  const drawdownPct = ((high - last) / high) * 100;
  const back = prices.length > 20 ? prices[prices.length - 21] : null;
  const return20dPct = back ? ((last - back) / back) * 100 : null;
  let daysBelow50 = 0;
  for (let i = prices.length - 1; i >= 49; i--) {
    if (prices[i] < smaOf(prices.slice(0, i + 1), 50)) daysBelow50++; else break;
  }
  const trend = s50 && s200
    ? ((last > s200 ? 1 : -1) + (last > s50 ? 1 : -1) + (s50 > s200 ? 1 : -1)) / 3
    : (s50 ? (last > s50 ? 1 : -1) : 0);
  const short = ((return20dPct != null ? clamp1(return20dPct / 5) : 0)
    + (daysBelow50 > 0 ? -Math.min(1, daysBelow50 / 10) : 1)) / 2;
  const drawdown = clamp1(1 - drawdownPct / 10);
  return {
    drawdownPct, return20dPct, daysBelow50,
    vs50Pct: s50 ? (last / s50 - 1) * 100 : null,
    vs200Pct: s200 ? (last / s200 - 1) * 100 : null,
    // The conventional line for a correction
    inCorrection: drawdownPct >= 10,
    trend, short, drawdown,
    // On its own, for a single fund: no breadth or fear gauge to add
    score: Math.round(50 * trend + 30 * short + 20 * drawdown),
  };
}

const stateLabel = (s) => (s >= 50 ? 'Bullish'
  : s >= 15 ? 'Leaning bullish'
  : s > -15 ? 'Neutral'
  : s > -50 ? 'Leaning bearish' : 'Bearish');

/**
 * Extend a symbol's cached history *backwards*.
 *
 * `refreshSymbol` only ever tops a series up from its last bar, so a benchmark
 * first fetched for a 13-month view never gets any older than that. Replaying
 * a rule over ten years of a stock against two years of its index measures two
 * different rules, which is what this is for.
 *
 * Tried once per symbol per process: a fund that simply did not exist ten years
 * ago would otherwise be asked for again on every request.
 */
const backfillTried = new Set();
async function backfillSymbol(symbol, { years = 11, timeout = 15000 } = {}) {
  if (backfillTried.has(symbol)) return { ok: true, added: 0, skipped: true };
  backfillTried.add(symbol);
  try {
    const existing = getSeries(symbol);
    const wantFromMs = Date.now() - years * 365 * 24 * 60 * 60 * 1000;
    const firstMs = existing.length ? new Date(`${existing[0].d}T00:00:00Z`).getTime() : Date.now();
    // Already reaches back far enough (a month's grace for holidays and gaps)
    if (firstMs <= wantFromMs + 30 * 24 * 60 * 60 * 1000) return { ok: true, added: 0 };

    const fetched = await fetchYahooChart(symbol, {
      period1: Math.floor(wantFromMs / 1000),
      period2: Math.floor(firstMs / 1000),
      interval: '1d',
    }, timeout);
    const points = chartToPoints(fetched);
    if (points.length === 0) return { ok: true, added: 0 };

    const haveDays = new Set(existing.map(p => p.d));
    const older = points.filter(p => !haveDays.has(dayKey(p.date)));
    if (older.length === 0) return { ok: true, added: 0 };
    historicalDataCache.updateIncremental(symbol, older);
    return { ok: true, added: older.length };
  } catch (error) {
    return { ok: false, added: 0, error: error.message };
  }
}

/** Fetch only if the cached series is missing or older than maxAgeDays. */
async function ensureFresh(symbol, { maxAgeDays = 4, lookbackDays = 400 } = {}) {
  const series = getSeries(symbol);
  const age = series.length ? daysSince(series[series.length - 1].d) : null;
  if (series.length >= 20 && age !== null && age <= maxAgeDays) return series;
  await refreshSymbol(symbol, { lookbackDays });
  return getSeries(symbol);
}

// ─── The market dial ────────────────────────────────────────────────────────

const DIAL_SECTOR_FUNDS = ['XLK', 'XLV', 'XLF', 'XLE', 'XLY', 'XLP', 'XLI', 'XLB', 'XLRE', 'XLU', 'XLC'];
const DIAL_SYMBOLS = ['SPY', 'TLT', '^VIX', 'HYG', ...DIAL_SECTOR_FUNDS];
const DIAL_RISK_OFF_AT = 2;

/**
 * Whether conditions are against buying, as a count of named factors.
 *
 * `indexState` reads one price series. It cannot see three things that make a
 * falling market a different kind of falling market: what money costs, whether
 * anyone is afraid, and whether the index is being held up by a few names.
 * Each is read here from something tradable, so it can be rebuilt for any past
 * day from closes alone — which is what lets the audit ask whether it helps.
 *
 *   trend    the S&P 500 is under its 200-day average
 *   rates    long Treasuries (TLT) have fallen 5% or more in 60 sessions —
 *            long rates rising fast
 *   stress   the VIX is at 25 or more, or touched 30 in the last ten sessions;
 *            failing that, high-yield credit (HYG) is down 3% in 20 sessions
 *   breadth  fewer than 40% of the eleven sector funds are above their 200-day
 *
 * A factor with no data is unknown, not false: it neither counts nor is
 * reported as calm. Risk-off is two or more agreeing.
 *
 * @param {(symbol: string) => number[]} closesOf  closes up to the day in
 *   question, oldest first
 */
function marketDial(closesOf) {
  const smaOf = (vals, n) => (vals.length < n ? null : vals.slice(-n).reduce((a, b) => a + b, 0) / n);
  const changeOver = (vals, n) => (vals.length > n && vals[vals.length - 1 - n] > 0
    ? (vals[vals.length - 1] / vals[vals.length - 1 - n] - 1) * 100 : null);
  const factors = [];
  let known = 0;

  const spy = closesOf('SPY') || [];
  const spy200 = smaOf(spy, 200);
  const spyVs200Pct = spy200 ? (spy[spy.length - 1] / spy200 - 1) * 100 : null;
  if (spyVs200Pct != null) {
    known++;
    if (spyVs200Pct < 0) factors.push(`trend — the S&P 500 is ${Math.abs(spyVs200Pct).toFixed(1)}% under its 200-day`);
  }

  const tlt60dPct = changeOver(closesOf('TLT') || [], 60);
  if (tlt60dPct != null) {
    known++;
    if (tlt60dPct <= -5) factors.push(`rates — long Treasuries (TLT) down ${Math.abs(tlt60dPct).toFixed(1)}% in 60 sessions, long rates rising fast`);
  }

  const vixCloses = closesOf('^VIX') || [];
  const vix = vixCloses.length ? vixCloses[vixCloses.length - 1] : null;
  const vixHigh10 = vixCloses.length ? Math.max(...vixCloses.slice(-10)) : null;
  const hyg20dPct = changeOver(closesOf('HYG') || [], 20);
  if (vix != null || hyg20dPct != null) {
    known++;
    if (vix != null && (vix >= 25 || vixHigh10 >= 30)) {
      factors.push(vix >= 25 ? `stress — the VIX is at ${vix.toFixed(0)}` : `stress — the VIX touched ${vixHigh10.toFixed(0)} in the last ten sessions`);
    } else if (hyg20dPct != null && hyg20dPct <= -3) {
      factors.push(`stress — high-yield credit (HYG) down ${Math.abs(hyg20dPct).toFixed(1)}% in 20 sessions`);
    }
  }

  const funds = DIAL_SECTOR_FUNDS.map(etf => closesOf(etf) || []).filter(c => c.length >= 200);
  const above = funds.filter(c => c[c.length - 1] > smaOf(c, 200)).length;
  const breadthPct = funds.length >= 6 ? (above / funds.length) * 100 : null;
  if (breadthPct != null) {
    known++;
    if (breadthPct < 40) factors.push(`breadth — only ${above} of ${funds.length} sector funds are above their 200-day`);
  }

  return {
    riskOff: factors.length >= DIAL_RISK_OFF_AT,
    count: factors.length,
    known,
    of: 4,
    factors,
    readings: { spyVs200Pct, tlt60dPct, vix, hyg20dPct, breadthPct },
  };
}

/**
 * Make sure what the dial reads reaches back far enough to replay it.
 *
 * The VIX and the bond funds were only ever fetched for a snapshot, so they
 * hold weeks of history where the replay needs years. Once per process per
 * six hours; a failed fetch leaves that factor unknown rather than failing
 * whatever asked.
 */
let dialEnsuredAt = 0;
async function ensureDialHistory() {
  if (Date.now() - dialEnsuredAt < 6 * 60 * 60 * 1000) return;
  dialEnsuredAt = Date.now();
  await runBatched(DIAL_SYMBOLS, async (symbol) => {
    try {
      await ensureFresh(symbol, { maxAgeDays: 4, lookbackDays: 1500 });
      await backfillSymbol(symbol, { years: 11 });
    } catch (e) { /* that factor stays unknown */ }
  }, { concurrency: 4, delayMs: 250 });
}

/**
 * Everything the dashboard compares against rather than holds: the S&P 500 and the
 * sector / thematic benchmark funds, and what the market dial reads (bonds, VIX,
 * credit). None of them is a portfolio asset, so the after-close rebuild — which
 * walks the portfolio's symbols — never reached them, and they were fetched only
 * once a page found them over four days old: the benchmarks, the dial and the
 * health check's "Price history (S&P 500)" all ran up to four closes behind.
 */
function marketSymbols() {
  return [...new Set([...DIAL_SYMBOLS, ...allBenchmarkEtfs()])];
}

/**
 * Bring every market symbol up to the last close. Cheap once they are current:
 * refreshSymbol asks Yahoo only for the days since the last stored bar. One
 * symbol failing is reported, not thrown, so the rest of the rebuild goes on.
 */
async function refreshMarketSymbols({ refresh = refreshSymbol, symbols = marketSymbols(),
                                      concurrency = 4, delayMs = 250 } = {}) {
  const result = { symbols: symbols.length, added: 0, failed: [] };
  await runBatched(symbols, async (symbol) => {
    let r;
    try { r = await refresh(symbol); } catch (e) { r = { ok: false, error: e.message }; }
    if (r && r.ok) result.added += r.added || 0;
    else result.failed.push({ symbol, error: (r && r.error) || 'unknown error' });
  }, { concurrency, delayMs });
  return result;
}

/** Run an async worker over items with bounded concurrency and a pause between batches. */
async function runBatched(items, worker, { concurrency = 5, delayMs = 350 } = {}) {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(worker));
    if (i + concurrency < items.length && delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}

module.exports = {
  SECTOR_ETF_MAP,
  SUBSECTOR_ETF_MAP,
  PROXY_BENCHMARKS,
  MARKET_BENCHMARK,
  PERIODS,
  SEGMENTS,
  allBenchmarkEtfs,
  dayKey,
  normalizeSeries,
  getSeries,
  backfillSymbol,
  indexState,
  stateLabel,
  periodReturns,
  segmentReturns,
  returnSinceDate,
  returnBetweenDates,
  barReturn,
  isoDaysAgo,
  ytdCutoff,
  daysSince,
  chartToPoints,
  refreshSymbol,
  ensureFresh,
  runBatched,
  marketSymbols,
  refreshMarketSymbols,
  marketDial,
  ensureDialHistory,
};
