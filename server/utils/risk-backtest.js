/**
 * What happened, on this symbol, the last times several risk factors agreed.
 *
 * The risk exit on the action board is the one rule there that argues for
 * selling something you have not marked for sale, and until this existed it
 * argued from thresholds nobody had checked. This replays the same factors
 * over the symbol's own history and counts: when this many agreed, how often
 * was the price lower sixty trading days later, and how does that compare with
 * any ordinary day.
 *
 * Four of the board's five factors are properties of the symbol and its
 * market, and are replayed here:
 *
 *   trend    well under its 200 EMA with the 50 beneath it, counted on the gap
 *            beyond the benchmark's own
 *   record   in a correction deeper, or with more legs, than its past ones
 *   falling  a 20-day slide in excess of the benchmark's, or a new leg down
 *            while the benchmark is not itself correcting
 *   dips     under its 200, and buying its past dips there mostly lost money
 *
 * The fifth — your loss on cost — is a fact about your purchase, not about the
 * symbol, and cannot be replayed.
 *
 * Everything is as-of: the correction record on a given day holds only
 * corrections that had finished by then, and a past dip only counts once its
 * sixty days had actually elapsed. Nothing is judged with data from its future.
 *
 * NOTE: the factor definitions here mirror `riskSignals` in the client's
 * trimEngine.ts, with the same thresholds passed in. They must be changed
 * together, or the record will describe a different rule from the one firing.
 */
const { correctionStats } = require('./correction-waves');

const FORWARD_DAYS = 60;
// Also measured a month out and half a year out. One window can flatter a
// signal that is right for four weeks and then reverses, or hide one that only
// shows over a longer stretch; three say which of those it is.
const HORIZONS = [20, 60, 120];
const DIP_WINDOW_DAYS = 3 * 365;     // the client's reversion window
const DIP_FAIL_WIN_PCT = 45;
const MIN_BARS = 500;

const smaAt = (vals, i, n) => {
  if (i + 1 < n) return null;
  let s = 0;
  for (let j = i + 1 - n; j <= i; j++) s += vals[j];
  return s / n;
};

/** date → { vs200, ret20, correcting } for one benchmark series. */
function benchByDate(points) {
  const out = new Map();
  const closes = points.map(p => p.close);
  let prefix200 = 0;
  for (let i = 0; i < points.length; i++) {
    prefix200 += closes[i];
    if (i >= 200) prefix200 -= closes[i - 200];
    const sma200 = i >= 199 ? prefix200 / 200 : null;
    let high = 0;
    for (let j = Math.max(0, i - 251); j <= i; j++) if (closes[j] > high) high = closes[j];
    out.set(points[i].date, {
      vs200: sma200 ? (closes[i] / sma200 - 1) * 100 : null,
      ret20: i >= 20 ? (closes[i] / closes[i - 20] - 1) * 100 : null,
      correcting: high > 0 ? ((high - closes[i]) / high) * 100 >= 10 : false,
    });
  }
  return out;
}

const weaker = (a, b) => (a == null ? (b ?? null) : b == null ? a : Math.min(a, b));

/**
 * @param {{date:string, close:number, ema50:number|null, ema200:number|null}[]} series  oldest first
 * @param {{date:string, close:number}[][]} benches  market and/or sector fund series
 * @param {{belowEma200Pct:number, momentum20Pct:number, corrMinEpisodes:number, dipMinEvents:number}} params
 */
function riskRecord(series, benches, params) {
  const pts = (series || []).filter(p => p && p.close > 0);
  if (pts.length < MIN_BARS) return { eligible: false, reason: 'insufficient-history', bars: pts.length };

  const n = pts.length;
  const closes = pts.map(p => p.close);
  const benchMaps = (benches || []).filter(b => b && b.length >= 220).map(benchByDate);
  const benchAt = (date) => {
    let vs200 = null, ret20 = null, correcting = false, any = false;
    for (const m of benchMaps) {
      const b = m.get(date);
      if (!b) continue;
      any = true;
      vs200 = weaker(vs200, b.vs200);
      ret20 = weaker(ret20, b.ret20);
      correcting = correcting || b.correcting;
    }
    return any ? { vs200, ret20, correcting } : null;
  };
  const benchFrom = benchMaps.length
    ? pts.find(p => benchAt(p.date) && benchAt(p.date).vs200 != null)?.date ?? null
    : null;

  // ── the correction state on every bar, and the record as it stood then ────
  const corr = new Array(n).fill(null);
  let recCache = { len: -1, p90: null, maxLegs: null };
  correctionStats(pts, (i, ep, done) => {
    if (recCache.len !== done.length) {
      const depths = done.map(e => ((e.peak - e.low) / e.peak) * 100).sort((a, b) => a - b);
      const legs = done.map(e => Math.max(1, e.lows.filter(l => l.kind === 'lower').length));
      recCache = {
        len: done.length,
        p90: depths.length ? depths[Math.min(depths.length - 1, Math.floor(depths.length * 0.9))] : null,
        maxLegs: legs.length ? Math.max(...legs) : null,
      };
    }
    if (!ep) { corr[i] = { inCorrection: false, episodes: recCache.len }; return; }
    const lowerLows = ep.lows.filter(l => l.kind === 'lower').length;
    const priorLow = ep.lows.length ? Math.min(...ep.lows.map(l => l.price)) : null;
    const newLeg = ep.dir === 'down' && (priorLow == null || closes[i] < priorLow);
    corr[i] = {
      inCorrection: true,
      maxDepthPct: ((ep.peak - ep.low) / ep.peak) * 100,
      legsDown: lowerLows + (newLeg ? 1 : 0),
      newLegUnderway: newLeg,
      episodes: recCache.len, p90: recCache.p90, maxLegs: recCache.maxLegs,
    };
  });

  // ── past dips under the 200, each with what it did over the next 60 days ──
  const dips = [];
  for (let i = 1; i < n; i++) {
    const a = pts[i - 1], b = pts[i];
    if (a.ema200 == null || b.ema200 == null) continue;
    if (!(a.close < a.ema200) && b.close < b.ema200) {
      dips.push({ idx: i, fwd: i + FORWARD_DAYS < n ? (closes[i + FORWARD_DAYS] / closes[i] - 1) * 100 : null });
    }
  }
  // Mirrors the client's dip verdict: every crossing in the last three calendar
  // years counts toward "enough of them", but only those whose sixty days had
  // run by day i can vote on how they turned out — nothing from its future.
  const firstEma = pts.find(p => p.ema200 != null)?.date ?? null;
  const dipsFailedAt = (i) => {
    const today = Date.parse(pts[i].date);
    if (!firstEma || today - Date.parse(firstEma) < DIP_WINDOW_DAYS * 864e5) return false;
    const from = new Date(today - DIP_WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
    const seen = dips.filter(d => d.idx <= i && pts[d.idx].date >= from);
    if (seen.length < params.dipMinEvents) return false;
    const known = seen.filter(d => d.idx + FORWARD_DAYS <= i && d.fwd != null);
    if (known.length === 0) return false;
    const win = (known.filter(d => d.fwd > 0).length / known.length) * 100;
    const mean = known.reduce((s, d) => s + d.fwd, 0) / known.length;
    return win < DIP_FAIL_WIN_PCT || mean < 0;
  };

  // ── the four factors on every bar ─────────────────────────────────────────
  const factorsAt = (i) => {
    const p = pts[i];
    if (p.ema200 == null || p.ema50 == null) return null;
    const b = benchAt(p.date);
    const e200 = (p.close / p.ema200 - 1) * 100;
    const bench200 = Math.min(0, b?.vs200 ?? 0);
    const trend = e200 - bench200 <= -params.belowEma200Pct && p.ema50 < p.ema200;

    const c = corr[i];
    const record = !!(c && c.inCorrection && c.episodes >= params.corrMinEpisodes
      && ((c.p90 != null && c.maxDepthPct > c.p90) || (c.maxLegs != null && c.legsDown > c.maxLegs)));

    const ret20 = i >= 20 ? (closes[i] / closes[i - 20] - 1) * 100 : null;
    const bench20 = b?.ret20 ?? null;
    const excess20 = ret20 != null ? ret20 - (bench20 ?? 0) : null;
    const falling = (excess20 != null && excess20 <= params.momentum20Pct)
      || !!(c && c.inCorrection && c.newLegUnderway && !(b && b.correcting)
        && !(bench20 != null && excess20 != null && excess20 > 0));

    const dipsFailed = e200 < 0 && dipsFailedAt(i);
    const count = (trend ? 1 : 0) + (record ? 1 : 0) + (falling ? 1 : 0) + (dipsFailed ? 1 : 0);
    return { trend, record, falling, dips: dipsFailed, count, evidence: record || dipsFailed };
  };

  const flags = new Array(n).fill(null);
  for (let i = 0; i < n; i++) flags[i] = factorsAt(i);

  // Any ordinary day, for comparison: a 60% "lower" rate means little on a
  // symbol that was lower sixty days later on 55% of all days anyway.
  const baselineAt = (h) => {
    let total = 0, lower = 0;
    for (let i = 0; i + h < n; i++) {
      if (!flags[i]) continue;
      total++;
      if (closes[i + h] < closes[i]) lower++;
    }
    return total ? (lower / total) * 100 : null;
  };
  const baselineByHorizon = {};
  for (const h of HORIZONS) baselineByHorizon[h] = baselineAt(h);

  const byCount = {};
  for (const k of [2, 3, 4]) {
    // The signal days themselves do not depend on the horizon — only how many
    // of them are old enough to have an outcome at each one.
    const starts = [];
    let inRun = false;
    for (let i = 0; i < n; i++) {
      const f = flags[i];
      // At least one factor that is not just price has to be among them, the
      // same condition the board applies before it will propose anything
      const q = !!f && f.count >= k && f.evidence;
      // Only the first day of a run: a three-week stretch is one signal
      if (q && !inRun) starts.push(i);
      inRun = q;
    }
    const measure = (h) => {
      const done = starts.filter(i => i + h < n);
      const fwds = done.map(i => (closes[i + h] / closes[i] - 1) * 100);
      return {
        count: fwds.length,
        pending: starts.length - done.length,
        lowerPct: fwds.length ? (fwds.filter(v => v < 0).length / fwds.length) * 100 : null,
        meanPct: fwds.length ? fwds.reduce((s, v) => s + v, 0) / fwds.length : null,
        worstPct: fwds.length ? Math.min(...fwds) : null,
        bestPct: fwds.length ? Math.max(...fwds) : null,
        lastDate: done.length ? pts[done[done.length - 1]].date : null,
      };
    };
    const horizons = {};
    for (const h of HORIZONS) horizons[h] = measure(h);
    // The 60-day reading stays at the top level, where it has always been
    byCount[k] = { ...horizons[FORWARD_DAYS], horizons };
  }

  return {
    eligible: true,
    bars: n,
    fromDate: pts.find((p, i) => flags[i])?.date ?? null,
    // Before this date the price factors are unadjusted: no benchmark history
    benchFromDate: benchFrom,
    forwardDays: FORWARD_DAYS,
    baselineLowerPct: baselineByHorizon[FORWARD_DAYS],
    baselineByHorizon,
    horizons: HORIZONS,
    byCount,
    // The same four flags on the latest bar, to check against the live board
    now: flags[n - 1],
  };
}

module.exports = { riskRecord };
