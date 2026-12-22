const express = require('express');
const axios = require('axios');
const historicalDataCache = require('../historical-cache');
const watchlistCache = require('../watchlist-cache');
const holdingsCache = require('../cache');
const {
  SECTOR_ETF_MAP,
  SUBSECTOR_ETF_MAP,
  PROXY_BENCHMARKS,
  MARKET_BENCHMARK,
  PERIODS,
  SEGMENTS,
  allBenchmarkEtfs,
  getSeries,
  periodReturns,
  segmentReturns,
  daysSince,
  refreshSymbol,
  ensureFresh,
  runBatched,
  marketDial,
  ensureDialHistory,
  indexState,
  stateLabel,
} = require('../utils/market-data');
const router = express.Router();

let regimeCache = null;
let regimeCacheTime = 0;
const REGIME_TTL = 60 * 60 * 1000;
const REGIME_VERSION = 6; // bump to bust stale cache on deploy
let regimeCacheVersion = 0;

function sma(prices, period) {
  if (prices.length < period) return null;
  const slice = prices.slice(prices.length - period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

// Returns the cached daily bars for a symbol, topping them up from Yahoo when
// the cache is empty or gone stale. Used for the handful of index/ETF symbols
// the regime and sector views depend on — per-holding series come straight
// from the cache without a network round trip.
async function fetchAndCacheSymbol(symbol, months = 13) {
  const series = await ensureFresh(symbol, { maxAgeDays: 4, lookbackDays: months * 31 });
  return series.map(p => ({ date: p.d, close: p.c }));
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

// GET /api/market/regime   (?fresh=1 skips the hour-long cache, for the end-of-day summary)
router.get('/regime', async (req, res) => {
  try {
    if (req.query.fresh !== '1' && regimeCache && regimeCacheVersion === REGIME_VERSION && Date.now() - regimeCacheTime < REGIME_TTL) {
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

    // ── Market state: one number from bearish to bullish ─────────────────────
    // The same reading for the index and for each sector fund, so "the market"
    // and "your part of it" are measured on one scale. Each part is -1..+1:
    //
    //   trend     where price sits against the 50- and 200-day, and the 50
    //             against the 200. Slow by design.
    //   short     the 20-day move, and how long it has closed under its
    //             50-day. This is what the slow part cannot see: eleven days
    //             under the 50 barely moves `trend`, and it should move this.
    //   drawdown  at the high is +1, 10% off is neutral, 20% off is -1.
    const clamp1 = (v) => Math.max(-1, Math.min(1, v));
    const spyState = indexState(spyPrices);
    // The eleven sector funds: how many are above their own 50-day is breadth,
    // which is what tells a rotation from a selloff.
    const BREADTH_ETFS = ['XLK', 'XLV', 'XLF', 'XLE', 'XLY', 'XLP', 'XLI', 'XLB', 'XLRE', 'XLU', 'XLC'];

    const currentYear = new Date().getFullYear().toString();
    const ytdBase = spyData.find(d => d.date?.startsWith(currentYear))?.close;
    const spyYTD = ytdBase ? ((currentSpy - ytdBase) / ytdBase) * 100 : null;

    // ── VIX ──────────────────────────────────────────────────────────────────
    let vix = null, vixLevel = 'UNKNOWN', vixRecentHigh = null;
    try {
      const vixData = await fetchAndCacheSymbol('^VIX', 1);
      if (vixData.length > 0) {
        vix = vixData[vixData.length - 1].close;
        // Fear that spiked last week has not stopped mattering because it eased
        vixRecentHigh = Math.max(...vixData.slice(-10).map(d => d.close));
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

    for (const etf of BREADTH_ETFS) etfsNeeded.add(etf);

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

    const fundStates = {}; // etf → indexState
    for (const [etf, data] of Object.entries(etfData)) {
      const st = indexState((data || []).map(d => d.close));
      if (st) fundStates[etf] = st;
    }

    const breadthFunds = BREADTH_ETFS.map(e => fundStates[e]).filter(s => s && s.vs50Pct != null);
    const breadthPct = breadthFunds.length
      ? (breadthFunds.filter(s => s.vs50Pct > 0).length / breadthFunds.length) * 100
      : null;
    const breadthScore = breadthPct != null ? clamp1((breadthPct - 50) / 50) : null;

    // VIX 15 or under is calm (+1), 22.5 neutral, 30 or over is fear (-1) —
    // read off the midpoint of today's level and the ten-day high
    const vixEffective = vix != null ? (vix + (vixRecentHigh ?? vix)) / 2 : null;
    const vixScore = vixEffective != null ? clamp1((22.5 - vixEffective) / 7.5) : null;

    // Weighted, and renormalised over whatever parts are actually available
    const parts = [
      [35, spyState?.trend], [20, spyState?.short], [15, spyState?.drawdown],
      [15, breadthScore], [15, vixScore],
    ].filter(([, v]) => v != null);
    const totalWeight = parts.reduce((s, [w]) => s + w, 0);
    const marketScore = totalWeight > 0
      ? Math.round((parts.reduce((s, [w, v]) => s + w * v, 0) / totalWeight) * 100)
      : 0;

    // Your part of the market: every active holding votes with its sector's
    // fund, so a book that is two-thirds tech reads mostly as tech.
    const votes = (watchlist.active || [])
      .map(sym => sectorMap[sym]?.etf)
      .filter(etf => etf && etf !== 'SPY' && fundStates[etf]);
    const yoursScore = votes.length
      ? Math.round(votes.reduce((s, etf) => s + fundStates[etf].score, 0) / votes.length)
      : null;
    const voteCounts = {};
    for (const etf of votes) voteCounts[etf] = (voteCounts[etf] || 0) + 1;

    const bySector = {};
    for (const [sector, etf] of Object.entries(SECTOR_ETF_MAP)) {
      const st = fundStates[etf];
      if (!st || etf === 'SPY') continue;
      bySector[sector] = {
        etf, score: st.score, label: stateLabel(st.score),
        drawdownPct: st.drawdownPct, return20dPct: st.return20dPct,
        vs200Pct: st.vs200Pct, inCorrection: st.inCorrection,
      };
    }

    let dial = null;
    try {
      await ensureDialHistory();
      dial = marketDial(sym => getSeries(sym).map(p => p.c));
    } catch (e) { /* the board reads a missing dial as no opinion */ }

    const market = {
      score: marketScore,
      label: stateLabel(marketScore),
      drawdownPct: spyState?.drawdownPct ?? 0,
      // The engine uses this to tell a stock that fell from a stock that fell
      // because everything did.
      inCorrection: !!spyState?.inCorrection,
      return20dPct: spyState?.return20dPct ?? null,
      vs200Pct: spyState?.vs200Pct ?? null,
      daysBelow50: spyState?.daysBelow50 ?? 0,
      breadthPct,
      vix,
      vixRecentHigh,
      components: {
        trend: spyState?.trend ?? null, short: spyState?.short ?? null,
        drawdown: spyState?.drawdown ?? null, breadth: breadthScore, vix: vixScore,
      },
      // Rates, stress and breadth beside the trend — see `marketDial`
      dial,
      yours: yoursScore != null
        ? {
            score: yoursScore, label: stateLabel(yoursScore), holdings: votes.length,
            // Largest first, so the reading can say what it is mostly made of
            funds: Object.entries(voteCounts).sort((a, b) => b[1] - a[1])
              .map(([etf, count]) => ({ etf, count, score: fundStates[etf].score })),
          }
        : null,
      bySector,
    };

    const result = {
      market,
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

// ═══════════════════════════════════════════════════════════════════════════
// Sector / subsector performance — powers the Market page
// ═══════════════════════════════════════════════════════════════════════════

let sectorsCache = null;
let sectorsCacheTime = 0;
const SECTORS_TTL = 15 * 60 * 1000;

// A symbol's price series is considered stale once its newest bar is this many
// days old. Generous enough to survive a long weekend without false alarms.
const STALE_AFTER_DAYS = 5;

const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);

/** Equal-weight mean of each period return across a group of member symbols. */
function aggregateReturns(members, symbolReturns) {
  const out = {};
  for (const p of PERIODS) {
    const values = members
      .map(sym => symbolReturns[sym]?.[p.key])
      .filter(v => v != null && Number.isFinite(v));
    out[p.key] = mean(values);
  }
  return out;
}

/** Share of members with a positive return, per period — i.e. how broad the move is. */
function aggregateBreadth(members, symbolReturns) {
  const out = {};
  for (const p of PERIODS) {
    const values = members
      .map(sym => symbolReturns[sym]?.[p.key])
      .filter(v => v != null && Number.isFinite(v));
    out[p.key] = values.length ? (values.filter(v => v > 0).length / values.length) * 100 : null;
  }
  return out;
}

const diffReturns = (a, b) => {
  const out = {};
  for (const p of PERIODS) {
    out[p.key] = a?.[p.key] != null && b?.[p.key] != null ? a[p.key] - b[p.key] : null;
  }
  return out;
};

// ── Segment equivalents of the three aggregate helpers above ────────────────
// Segments are arrays (oldest → newest) rather than scalars, so each helper
// walks the array positionally.

const perSegment = (fn) => {
  const out = {};
  for (const seg of SEGMENTS) {
    out[seg.key] = Array.from({ length: seg.count }, (_, i) => fn(seg.key, i));
  }
  return out;
};

const aggregateSegments = (members, symbolSegments) => perSegment((key, i) => {
  const values = members
    .map(sym => symbolSegments[sym]?.[key]?.[i])
    .filter(v => v != null && Number.isFinite(v));
  return mean(values);
});

const segmentBreadth = (members, symbolSegments) => perSegment((key, i) => {
  const values = members
    .map(sym => symbolSegments[sym]?.[key]?.[i])
    .filter(v => v != null && Number.isFinite(v));
  return values.length ? (values.filter(v => v > 0).length / values.length) * 100 : null;
});

const diffSegments = (a, b) => perSegment((key, i) => {
  const av = a?.[key]?.[i];
  const bv = b?.[key]?.[i];
  return av != null && bv != null ? av - bv : null;
});

/** Every symbol in the holdings cache that has been assigned a sector. */
function categorizedSymbols() {
  const entries = [];
  for (const symbol of holdingsCache.getAllSymbols()) {
    const cached = holdingsCache.get(symbol);
    if (!cached?.sector) continue;
    const raw = cached.subsector;
    const subsectors = Array.isArray(raw) ? raw.filter(Boolean) : (raw ? [raw] : []);
    entries.push({ symbol, sector: cached.sector, subsectors, name: cached.companyName || symbol });
  }
  return entries;
}

// GET /api/market/sectors
// Sector + subsector performance across 1W/1M/3M/6M/YTD/1Y, benchmarked
// against sector & thematic ETFs and against the user's own categorized names.
router.get('/sectors', async (req, res) => {
  try {
    if (!req.query.refresh && sectorsCache && Date.now() - sectorsCacheTime < SECTORS_TTL) {
      return res.json({ success: true, ...sectorsCache, cached: true });
    }

    const holdings = categorizedSymbols();
    const watchlist = watchlistCache.cache;
    const activeSet = new Set(watchlist.active || []);

    // Everything below is a pure cache read — no network — so the page paints
    // immediately. Topping the series up is the refresh job's business.
    const etfs = allBenchmarkEtfs();
    const etfInfo = {};
    for (const etf of etfs) {
      const series = getSeries(etf);
      const asOf = series.length ? series[series.length - 1].d : null;
      etfInfo[etf] = {
        symbol: etf,
        asOf,
        ageDays: daysSince(asOf),
        stale: asOf === null || daysSince(asOf) > STALE_AFTER_DAYS,
        returns: periodReturns(series, { maxEndAgeDays: STALE_AFTER_DAYS }),
        segments: segmentReturns(series, { maxEndAgeDays: STALE_AFTER_DAYS }),
      };
    }

    const benchmark = etfInfo[MARKET_BENCHMARK] || null;

    // Per-symbol returns, straight from the cache (no network)
    const symbolReturns = {};
    const symbolSegments = {};
    const symbols = {};
    let staleCount = 0;
    const staleSymbols = [];

    for (const { symbol, sector, subsectors, name } of holdings) {
      const series = getSeries(symbol);
      const asOf = series.length ? series[series.length - 1].d : null;
      const ageDays = daysSince(asOf);
      const stale = asOf === null || ageDays > STALE_AFTER_DAYS;
      if (stale) { staleCount++; staleSymbols.push(symbol); }

      const returns = periodReturns(series, { maxEndAgeDays: STALE_AFTER_DAYS });
      const segments = segmentReturns(series, { maxEndAgeDays: STALE_AFTER_DAYS });
      symbolReturns[symbol] = returns;
      symbolSegments[symbol] = segments;

      const sectorEtf = SECTOR_ETF_MAP[sector] || null;
      symbols[symbol] = {
        symbol,
        name,
        sector,
        subsectors,
        sectorEtf,
        isActive: activeSet.has(symbol),
        asOf,
        ageDays,
        stale,
        hasData: series.length >= 2,
        returns,
        segments,
        vsBenchmark: diffReturns(returns, benchmark?.returns),
        vsBenchmarkSegments: diffSegments(segments, benchmark?.segments),
        vsSectorEtf: sectorEtf ? diffReturns(returns, etfInfo[sectorEtf]?.returns) : null,
        vsSectorEtfSegments: sectorEtf ? diffSegments(segments, etfInfo[sectorEtf]?.segments) : null,
      };
    }

    // ── Sector rollup ────────────────────────────────────────────────────────
    const bySector = {};
    for (const { symbol, sector } of holdings) {
      (bySector[sector] = bySector[sector] || []).push(symbol);
    }

    const buildGroup = (name, members, etf, extra = {}) => {
      const withData = members.filter(s => symbols[s]?.hasData);
      const myReturns = aggregateReturns(withData, symbolReturns);
      const mySegments = aggregateSegments(withData, symbolSegments);
      const etfReturns = etf ? etfInfo[etf]?.returns : null;
      const etfSegments = etf ? etfInfo[etf]?.segments : null;
      return {
        name,
        etf: etf || null,
        etfReturns: etfReturns || null,
        etfSegments: etfSegments || null,
        etfAsOf: etf ? etfInfo[etf]?.asOf : null,
        etfStale: etf ? etfInfo[etf]?.stale : null,
        myReturns,
        mySegments,
        myVsEtf: etfReturns ? diffReturns(myReturns, etfReturns) : null,
        myVsEtfSegments: etfSegments ? diffSegments(mySegments, etfSegments) : null,
        etfVsBenchmark: etfReturns ? diffReturns(etfReturns, benchmark?.returns) : null,
        etfVsBenchmarkSegments: etfSegments ? diffSegments(etfSegments, benchmark?.segments) : null,
        breadth: aggregateBreadth(withData, symbolReturns),
        breadthSegments: segmentBreadth(withData, symbolSegments),
        symbols: members.slice().sort(),
        symbolsWithData: withData.length,
        count: members.length,
        staleCount: members.filter(s => symbols[s]?.stale).length,
        ...extra,
      };
    };

    const sectors = Object.entries(bySector)
      .map(([sector, members]) => buildGroup(sector, members, SECTOR_ETF_MAP[sector] || null))
      .sort((a, b) => (b.etfReturns?.['3m'] ?? b.myReturns?.['3m'] ?? -Infinity) - (a.etfReturns?.['3m'] ?? a.myReturns?.['3m'] ?? -Infinity));

    // ── Subsector rollup ─────────────────────────────────────────────────────
    const bySubsector = {};
    const subsectorParent = {};
    for (const { symbol, sector, subsectors: subs } of holdings) {
      for (const sub of subs) {
        (bySubsector[sub] = bySubsector[sub] || []).push(symbol);
        // Most common parent sector wins; ties break on first seen
        const tally = (subsectorParent[sub] = subsectorParent[sub] || {});
        tally[sector] = (tally[sector] || 0) + 1;
      }
    }

    const subsectors = Object.entries(bySubsector)
      .map(([sub, members]) => {
        const tally = subsectorParent[sub] || {};
        const parent = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
        return buildGroup(sub, members, SUBSECTOR_ETF_MAP[sub] || null, {
          parentSector: parent,
          isProxyBenchmark: PROXY_BENCHMARKS.has(sub),
        });
      })
      .sort((a, b) => (b.etfReturns?.['3m'] ?? b.myReturns?.['3m'] ?? -Infinity) - (a.etfReturns?.['3m'] ?? a.myReturns?.['3m'] ?? -Infinity));

    const result = {
      asOf: new Date().toISOString(),
      periods: PERIODS,
      segments: SEGMENTS,
      benchmark,
      sectors,
      subsectors,
      symbols,
      etfs: etfInfo,
      freshness: {
        totalSymbols: holdings.length,
        staleSymbols: staleCount,
        staleEtfs: etfs.filter(e => etfInfo[e].stale).length,
        staleAfterDays: STALE_AFTER_DAYS,
        symbolList: staleSymbols.sort(),
      },
    };

    sectorsCache = result;
    sectorsCacheTime = Date.now();

    // The benchmark ETFs are the backbone of this page — without them there is
    // nothing to compare against — and they're only ~50 symbols, so heal them
    // in the background on first sight rather than making the user ask.
    if (result.freshness.staleEtfs > 0 && !refreshJob.running) {
      runSectorRefresh(false, 'benchmarks').catch(err => console.error('Benchmark refresh failed:', err.message));
      result.autoRefreshStarted = true;
    }

    res.json({ success: true, ...result, cached: false });
  } catch (err) {
    console.error('Sector performance error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Background top-up of the price series the Market page reads ─────────────
// The regular preloader only refreshes symbols actually held in a portfolio,
// so watchlist-only and reference names drift months out of date.
let refreshJob = {
  running: false,
  scope: null,
  total: 0, done: 0, updated: 0, failed: 0,
  startedAt: null, finishedAt: null,
  errors: [],
};

// scope: 'benchmarks' = the ~50 sector/thematic ETFs only, 'all' = those plus
// every categorized reference stock.
async function runSectorRefresh(force, scope = 'all') {
  const candidates = scope === 'benchmarks'
    ? allBenchmarkEtfs()
    : [...new Set([...allBenchmarkEtfs(), ...categorizedSymbols().map(h => h.symbol)])];

  const targets = candidates.filter(symbol => {
    if (force) return true;
    const series = getSeries(symbol);
    if (series.length < 20) return true;
    const age = daysSince(series[series.length - 1].d);
    return age === null || age > STALE_AFTER_DAYS;
  });

  refreshJob = {
    running: true,
    scope,
    total: targets.length, done: 0, updated: 0, failed: 0,
    startedAt: new Date().toISOString(), finishedAt: null,
    errors: [],
  };

  console.log(`🔄 Sector refresh (${scope}): topping up ${targets.length} symbols${force ? ' (forced)' : ''}`);

  try {
    await runBatched(targets, async (symbol) => {
      const result = await refreshSymbol(symbol);
      refreshJob.done++;
      if (result.ok) {
        if (result.added > 0) refreshJob.updated++;
      } else {
        refreshJob.failed++;
        if (refreshJob.errors.length < 25) refreshJob.errors.push(`${symbol}: ${result.error}`);
      }
    }, { concurrency: 5, delayMs: 400 });
  } finally {
    refreshJob.running = false;
    refreshJob.finishedAt = new Date().toISOString();
    sectorsCache = null; // force a rebuild on the next read
    console.log(`✅ Sector refresh done: ${refreshJob.updated} updated, ${refreshJob.failed} failed of ${refreshJob.total}`);
  }
}

// POST /api/market/sectors/refresh — kick off the top-up, returns immediately
router.post('/sectors/refresh', (req, res) => {
  if (refreshJob.running) {
    return res.json({ success: true, alreadyRunning: true, job: refreshJob });
  }
  const force = req.query.force === '1' || req.body?.force === true;
  const scope = req.query.scope === 'benchmarks' ? 'benchmarks' : 'all';
  runSectorRefresh(force, scope).catch(err => console.error('Sector refresh failed:', err.message));
  res.json({ success: true, started: true, job: refreshJob });
});

// GET /api/market/sectors/refresh — poll progress
router.get('/sectors/refresh', (req, res) => {
  res.json({ success: true, job: refreshJob });
});

module.exports = router;
module.exports.runSectorRefresh = runSectorRefresh;
