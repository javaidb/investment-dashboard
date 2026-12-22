/**
 * The Add / Trim / Sell board, computed on the server.
 *
 * The board used to exist only in the browser: PositionActionBoard ran the
 * engine on render and posted the result to /api/pnl/board-log once a day, so
 * on a day nobody opened the Allocation page there was no board, and anything
 * reading the log (the phone alerts, `board` over ntfy) was a day or more old.
 *
 * This runs the same thing headlessly. Two rules keep it from drifting from
 * what the page shows:
 *   1. The engine is the client's own TypeScript (trimEngine.ts and friends),
 *      loaded through sucrase — not a server-side copy.
 *   2. Its inputs come from the same API endpoints with the same parameters
 *      the page uses, assembled by a line-for-line port of the page's
 *      useMemo blocks (Allocation.tsx fetchMomentumData, PositionActionBoard
 *      enrichedIndicators / resolved / governed / board-log effect).
 * If either of those changes in the client, change it here too.
 */
const path = require('path');
const Module = require('module');
const axios = require('axios');

const CLIENT_SRC = path.join(__dirname, '../../client/src');
const SECTORS_KEY = 'portfolio-framework-sectors-v2';
const TARGETS_KEY = 'timing-user-targets';

// ── engine loading ───────────────────────────────────────────────────────────
const store = new Map();
let engine = null;

/** The browser globals the client modules touch: settings in localStorage, and window events. */
function installShims() {
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  if (typeof globalThis.window === 'undefined') {
    globalThis.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
  }
}

function loadEngine() {
  if (engine) return engine;
  installShims();
  // The client's node_modules are removed after a build on the Pi; anything the
  // engine's imports pull in (axios, via userSettings) resolves from the server's
  process.env.NODE_PATH = [path.join(__dirname, '../node_modules'), process.env.NODE_PATH]
    .filter(Boolean).join(path.delimiter);
  Module._initPaths();
  require('sucrase/register/ts');
  engine = {
    trim: require(path.join(CLIENT_SRC, 'utils/trimEngine')),
    framework: require(path.join(CLIENT_SRC, 'utils/framework')),
    portfolio: require(path.join(CLIENT_SRC, 'data/portfolio-framework')),
    fundamentals: require(path.join(CLIENT_SRC, 'utils/fundamentals')),
    settings: require(path.join(CLIENT_SRC, 'utils/userSettings')),
    replay: require(path.join(CLIENT_SRC, 'utils/boardReplay')),
  };
  return engine;
}

const parse = (k, fallback) => { try { return JSON.parse(store.get(k) ?? 'null') ?? fallback; } catch { return fallback; } };

// ── the run ──────────────────────────────────────────────────────────────────

/**
 * Compute the board. Returns `null` when the inputs the board cannot do
 * without (positions, EMAs) are missing — a board built without them would
 * report holds that are really "not known yet", which is exactly what the
 * page refuses to log.
 *
 * @param {object} opts
 * @param {string} [opts.base]        API base, default this server
 * @param {string} [opts.portfolioId]
 * @param {boolean} [opts.log]        also write today's board log, as the page does
 */
async function computeBoard({ base, portfolioId = 'master-portfolio', log = false } = {}) {
  const started = Date.now();
  base = base || `http://127.0.0.1:${process.env.PORT || 5000}`;
  const get = (u, params) => axios.get(base + u, { params, timeout: 180000 }).then((r) => r.data);
  const post = (u, body) => axios.post(base + u, body, { timeout: 300000 }).then((r) => r.data);
  const soft = (p, what) => p.catch((e) => { console.warn(`[board] optional input ${what || ''} failed: ${e.message}`); return null; });
  const E = loadEngine();

  // Settings, the way syncSettingsFromServer hydrates the browser
  const remote = (await get('/api/settings')) || {};
  store.clear();
  for (const key of E.settings.SYNCED_KEYS) {
    if (remote[key] !== undefined) store.set(key, JSON.stringify(remote[key]));
  }
  E.portfolio.applyLimits(E.framework.loadLimitOverrides());
  const overrides = E.framework.loadFrameworkOverrides();
  const sectorOverrides = parse(SECTORS_KEY, {});
  const userTargets = parse(TARGETS_KEY, {});
  const policy = E.trim.loadTrimPolicy();
  const { LIMITS, POSITION_SEEDS, isFrameworkExcluded } = E.portfolio;

  // Positions — Allocation.tsx fetchData
  const insights = await get('/api/portfolio/insights');
  const positions = insights?.positions || [];
  if (positions.length === 0) return null;

  // Stretch indicators — Allocation.tsx fetchSubsectorData / fetchMomentumData
  const indicators = {};
  const cache = await soft(get('/api/portfolio/cache/data'), 'portfolio cache');
  const subsectorSymbols = Object.entries(cache?.cache || {})
    .filter(([, e]) => (Array.isArray(e?.subsector) ? e.subsector.length > 0 : !!e?.subsector))
    .map(([s]) => s);
  if (subsectorSymbols.length) {
    const recs = await soft(post('/api/rebalancing-recommendations/all-active', {
      holdings: subsectorSymbols.map((symbol) => ({ symbol, currentInvestment: 0, unrealizedPnL: 0, realizedPnL: 0 })),
    }), 'indicators (rebalancing-recommendations)');
    for (const rec of recs?.recommendations || []) {
      if (!rec.indicators) continue;
      indicators[rec.symbol] = {
        rsi: rec.indicators.rsi, momentum5: rec.indicators.momentum5, momentum20: rec.indicators.momentum20,
        distanceFromMA20: rec.indicators.distanceFromMA20, distanceFromMA50: rec.indicators.distanceFromMA50,
        bollingerB: rec.indicators.bollingerB, atrPercent: rec.indicators.atrPercent,
        macdBullish: rec.indicators.macdBullish, sellScore: rec.sellScore, buyScore: rec.buyScore,
      };
    }
  }

  // PositionActionBoard's queries
  const emaSymbols = positions.filter((p) => p.shares > 0.001 && p.marketValue > 1).map((p) => p.symbol).sort();
  const types = Object.fromEntries(positions.map((p) => [p.symbol, p.type ?? 's']));
  const lookbackDays = Math.max(180, Math.ceil(policy.cooldownDays * 2));
  const riskParams = {
    belowEma200Pct: policy.riskExit.belowEma200Pct,
    momentum20Pct: policy.riskExit.momentum20Pct,
    corrMinEpisodes: policy.correction.minEpisodes,
    dipMinEvents: policy.meanReversion.minEvents,
    sectors: Object.fromEntries(emaSymbols.map((s) => [s, E.framework.resolveFramework(s, overrides)?.sector ?? ''])),
  };
  const sectorsForQuality = Object.fromEntries(emaSymbols
    .map((s) => [s, E.framework.resolveFramework(s, overrides)?.sector]).filter(([, v]) => v));

  const [trimsData, regime, emaData, insiderData, qualityData, fibData, corrData, earningsData, analystData] = await Promise.all([
    soft(get(`/api/pnl/recent-trims/${portfolioId}`, { days: lookbackDays, buyDays: 1825 }), 'recent trades'),
    soft(get('/api/market/regime'), 'market regime'),
    emaSymbols.length ? soft(post('/api/pnl/ema-batch', { symbols: emaSymbols, types, risk: riskParams }), 'EMAs') : null,
    emaSymbols.length ? soft(post('/api/analyst/insider/batch', { symbols: emaSymbols }), 'insiders') : null,
    emaSymbols.length ? soft(post('/api/quality/batch', { symbols: emaSymbols, sectors: sectorsForQuality }), 'quality') : null,
    emaSymbols.length ? soft(get('/api/fibonacci/batch', { symbols: emaSymbols.join(','), period: '6m' }), 'Fibonacci') : null,
    emaSymbols.length > 1 ? soft(post('/api/pnl/correlation', { symbols: emaSymbols, types }), 'correlations') : null,
    soft(get('/api/earnings/upcoming'), 'earnings'),
    policy.riskTrim.analystTargets && emaSymbols.length
      ? soft(post('/api/analyst/price-targets/batch', { symbols: emaSymbols }), 'analyst targets') : null,
  ]);
  if (!emaData?.bySymbol) return null;
  const market = regime?.success && regime.market ? regime.market : null;
  const recentTrims = trimsData?.bySymbol ?? {};
  const recentBuys = trimsData?.buysBySymbol ?? {};

  // enrichedIndicators — PositionActionBoard
  const enriched = { ...indicators };
  const earningsIn = {};
  for (const e of earningsData?.earnings ?? []) {
    if (e.daysUntil >= 0 && (earningsIn[e.symbol] == null || e.daysUntil < earningsIn[e.symbol])) earningsIn[e.symbol] = e.daysUntil;
  }
  const analyst = analystData?.targets ?? {};
  const insiders = insiderData?.insiders ?? {};
  const fibs = {};
  for (const f of Array.isArray(fibData) ? fibData : []) fibs[f.symbol] = f;
  const pairs = corrData?.pairs ?? {};
  const quality = qualityData?.results ?? {};
  for (const [sym, e] of Object.entries(emaData.bySymbol)) {
    const mine = userTargets[sym];
    const theirs = analyst[sym]?.targetMeanCAD;
    enriched[sym] = {
      ...enriched[sym],
      aboveEma50Pct: e.aboveEma50Pct,
      aboveEma200Pct: e.aboveEma200Pct,
      reversion: e.reversion ?? null,
      basing: e.basing ?? null,
      correction: e.correction ?? null,
      extension: e.extension ?? null,
      riskRecord: e.riskRecord ?? null,
      closeCAD: e.close ?? null,
      targetCAD: mine != null ? mine : (theirs ?? null),
      targetSource: mine != null ? 'yours' : theirs != null ? 'analyst' : undefined,
      earningsInDays: earningsIn[sym] ?? null,
      fundamentals: E.fundamentals.readFundamentals(quality[sym]),
      insider: insiders[sym]?.hasData
        ? { sentiment: insiders[sym].sentiment, buyCount: insiders[sym].buyCount, sellCount: insiders[sym].sellCount }
        : null,
      fib: fibs[sym]?.zone
        ? { label: fibs[sym].zone.fibLabel, signal: fibs[sym].zone.signal,
            holdingAbove: fibs[sym].holding?.holdingAbove, strength: fibs[sym].holding?.strength }
        : null,
      volatilityPct: e.volatility?.dailyPct ?? null,
      peers: pairs[sym] ?? [],
    };
  }

  // resolved — PositionActionBoard
  const resolved = {};
  for (const sym of Object.keys(POSITION_SEEDS).concat(Object.keys(overrides))) {
    if (resolved[sym] || isFrameworkExcluded(sym)) continue;
    const fw = E.framework.resolveFramework(sym, overrides);
    if (fw) resolved[sym] = fw;
  }

  const board = E.trim.computePositionActions({
    positions, resolved, sectorOverrides, recentTrims, recentBuys, indicators: enriched, policy, market,
    cash: LIMITS.cash.balanceCAD != null ? { balanceCAD: LIMITS.cash.balanceCAD, minPct: LIMITS.cash.minPct } : null,
  });

  // governed — PositionActionBoard: a kind of suggestion with a poor record gives no order. The
  // records are the audit's last results, which the page saves with the other settings.
  const kept = parse(E.replay.savedBacktestsKey(portfolioId), {});
  const records = E.replay.trackRecords(kept.universe, kept.holdings, E.replay.policyKeyOf(policy));
  const governed = E.replay.governActions(board.actions, records, policy.audit);
  const heldBack = governed.filter((a) => a.governed?.from);
  const heldSymbols = new Set(heldBack.map((a) => a.symbol));

  // The board-log rows, exactly as the page builds them: ungoverned, so a rule held back keeps being graded …
  const asking = (a) => a.direction !== 'hold' || (a.pending && a.near);
  const logRows = board.actions.filter(asking).filter((a) => !a.suppressed).map((a) => ({
    symbol: a.symbol,
    direction: a.direction === 'hold' ? a.pending : a.direction,
    state: a.direction === 'hold' ? 'close' : 'ask',
    tag: a.reasonTag,
    amountCAD: a.amountCAD,
    priceCAD: enriched[a.symbol]?.closeCAD ?? null,
    ...(heldSymbols.has(a.symbol) ? { withheld: true } : {}),
  }));
  // … and a fuller copy for the phone, of what the page shows: shares, the reason in words, earnings
  const rows = governed.filter(asking).map((a) => ({
    symbol: a.symbol,
    direction: a.direction === 'hold' ? a.pending : a.direction,
    state: a.direction === 'hold' ? 'close' : 'ask',
    tag: a.reasonTag,
    label: a.label,
    amountCAD: Math.round(a.amountCAD || 0),
    shares: a.shares || 0,
    priceCAD: enriched[a.symbol]?.closeCAD ?? null,
    currentPct: a.currentPct,
    unrealizedPnLPct: a.unrealizedPnLPct ?? null,
    earningsInDays: enriched[a.symbol]?.earningsInDays ?? null,
    suppressed: !!a.suppressed,
  }));

  const withheld = heldBack.map((a) => ({
    symbol: a.symbol, direction: a.governed.from, tag: a.reasonTag,
    standing: a.governed.standing, note: a.governed.note,
  }));

  let h = 5381;
  const rulesText = JSON.stringify({ ...policy, audit: undefined });
  for (let i = 0; i < rulesText.length; i++) h = ((h * 33) ^ rulesText.charCodeAt(i)) >>> 0;
  const rules = h.toString(16);

  if (log && board.actions.length > 0) {
    await post('/api/pnl/board-log', { rows: logRows, rules, riskOff: market?.dial?.riskOff ?? null });
  }
  return { asOf: new Date().toISOString(), rules, riskOff: market?.dial?.riskOff ?? null, rows, withheld, logged: log, tookMs: Date.now() - started };
}

module.exports = { computeBoard, loadEngine };
