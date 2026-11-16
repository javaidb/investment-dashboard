/**
 * Corrections, and the waves they come in.
 *
 * Every other add trigger reads one snapshot: is it turning up, is it at a
 * trend line. None of them knows *where in a decline* that snapshot sits, so
 * the first bounce of a correction and the low after its third leg look the
 * same — and the first bounce is the one that usually fails.
 *
 * This walks the price history forward one bar at a time, as a state machine,
 * so the live reading and the historical record come from the same code and
 * nothing is counted with hindsight: a low only exists from the bar that
 * confirmed it, and forward returns are measured from that bar, not from the
 * low itself (which nobody could have bought).
 *
 * Definitions, all scale-free so they mean the same on a utility and a
 * small-cap:
 *
 *   swing threshold θ   1.5× a month's one-sigma move for this symbol, clamped
 *                       to 5–20%. A reversal smaller than this is noise.
 *   correction          a fall of at least max(10%, 1.5θ) from the highest
 *                       close of the prior year.
 *   confirmed low       price has bounced θ off a low. "lower" if it undercut
 *                       every earlier low of the correction — that is a new
 *                       leg down — otherwise "higher", a retest that held.
 *   lower high          price has fallen θ off a bounce.
 *   over                61.8% of the decline has been retraced, or the low has
 *                       held for a year (a base, not a correction any more).
 *
 * Defined server-side for the same reason `basingStats` is: the record below
 * has to describe the same shape that fires live.
 */

const WINDOW_DAYS = 10 * 365;
const MIN_SPAN_DAYS = 3 * 365;
const FORWARD_DAYS = 60;
const PEAK_LOOKBACK = 252;
const STALE_LOW_BARS = 252;
const RECOVERY_RETRACE = 0.618;
const VOL_BARS = 504;
// Past these, a fall has stopped being a correction. A correction is something
// expected to end; "buy it in tranches as its waves complete" assumes it will.
// A decline that has run a year without recovering, or gone deeper than the
// symbol has ever come back from, is a different thing, and staging buys into
// it is averaging down with a diagram.
const DOWNTREND_SESSIONS = 252;
const DOWNTREND_MIN_EPISODES = 3;
const DOWNTREND_THIN_DEPTH_MULT = 1.75;

function swingThresholdPct(closes) {
  const tail = closes.slice(-(VOL_BARS + 1));
  const rets = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0 && tail[i] > 0) rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (rets.length < 60) return null;
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length);
  return Math.min(20, Math.max(5, 1.5 * sd * Math.sqrt(20) * 100));
}

const median = (arr) => {
  if (arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const quantile = (arr, q) => {
  if (arr.length === 0) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
};

/**
 * @param {{date: string, close: number}[]} series  oldest first
 * @param {(i: number, episode: object|null, finished: object[]) => void} [onBar]
 *   Called once per bar after it has been processed, with the correction in
 *   progress (or null) and those finished *so far* — for replaying the state
 *   machine as-of each day, without anything from that day's future.
 */
function correctionStats(series, onBar, thetaPct) {
  const pts = (series || []).filter(p => p && typeof p.close === 'number' && p.close > 0);
  if (pts.length < PEAK_LOOKBACK + 60) return { eligible: false, reason: 'insufficient-history' };

  const closes = pts.map(p => p.close);
  // `thetaPct` is only passed by `correctionStatsAsOf`, which has worked out
  // the threshold as it stood on an earlier day
  const theta = thetaPct != null ? thetaPct : swingThresholdPct(closes);
  if (theta == null) return { eligible: false, reason: 'insufficient-history' };
  const t = theta / 100;
  const minDepthPct = Math.max(10, 1.5 * theta);

  const episodes = [];
  let ep = null;
  // The peak search never reaches back past the last correction's low: the
  // high before that low belongs to the correction that already happened.
  let floorIdx = 0;

  const step = (j, officialIdx) => {
    const c = closes[j];
    if (c < ep.low) { ep.low = c; ep.lowIdx = j; }
    for (const l of ep.lows) if (!l.undercut && c < l.price) l.undercut = true;

    if (ep.dir === 'down') {
      if (c < closes[ep.extIdx]) {
        ep.extIdx = j;
      } else if (c >= closes[ep.extIdx] * (1 + t)) {
        const price = closes[ep.extIdx];
        const prior = ep.lows.length ? Math.min(...ep.lows.map(l => l.price)) : Infinity;
        ep.lows.push({
          idx: ep.extIdx,
          price,
          // A low that formed before the fall was deep enough to call a
          // correction could not have been acted on as one until it was.
          confirmIdx: Math.max(j, officialIdx),
          kind: price < prior ? 'lower' : 'higher',
          undercut: false,
        });
        ep.dir = 'up';
        ep.extIdx = j;
      }
    } else {
      const lastHigh = ep.highs[ep.highs.length - 1];
      if (lastHigh && !ep.brokeLowerHigh && c > lastHigh.price) ep.brokeLowerHigh = true;
      if (c > closes[ep.extIdx]) {
        ep.extIdx = j;
      } else if (c <= closes[ep.extIdx] * (1 - t)) {
        ep.highs.push({ idx: ep.extIdx, price: closes[ep.extIdx] });
        ep.dir = 'down';
        ep.extIdx = j;
        // The break is a statement about the latest high; a new one resets it
        ep.brokeLowerHigh = false;
      }
    }
  };

  /**
   * The full reading as it stood at bar i: the record of corrections finished
   * by then, and the state of the one in progress. Used for the final answer
   * (i = the last bar) and handed to `onBar` so a replay can ask for it on any
   * earlier day without re-walking the series.
   */
  const snapshotAt = (i, ep, episodes, floorIdx) => {
  // ── the record ────────────────────────────────────────────────────────────
  const spanDays = (Date.parse(pts[i].date) - Date.parse(pts[0].date)) / 864e5;
  const cutoff = new Date(Date.parse(pts[i].date) - WINDOW_DAYS * 864e5).toISOString().slice(0, 10);
  // Finished corrections only. The one in progress has not had its outcome yet
  // and must not vote on itself.
  const done = episodes.filter(e => pts[e.peakIdx].date >= cutoff);

  const legsOf = (e) => Math.max(1, e.lows.filter(l => l.kind === 'lower').length);
  const depthOf = (e) => ((e.peak - e.low) / e.peak) * 100;

  // Every swing of one correction in date order, for the chart. A low is
  // numbered by the leg it ended; a retest that held carries no number.
  const swingsOf = (e) => {
    let leg = 0;
    const lows = e.lows.map(l => ({
      date: pts[l.idx].date, price: l.price, type: 'low', kind: l.kind,
      leg: l.kind === 'lower' ? ++leg : null,
      confirmedDate: pts[l.confirmIdx].date,
    }));
    const highs = e.highs.map(hh => ({ date: pts[hh.idx].date, price: hh.price, type: 'high' }));
    return [{ date: pts[e.peakIdx].date, price: e.peak, type: 'peak' }, ...lows, ...highs]
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  };

  /**
   * The corrections that have finished, each with its own swings.
   *
   * The live markers only ever show the correction in progress, so a name that
   * has recovered shows nothing — and it looks as though the model never had
   * anything to say about it. These are what it *would* have marked at the
   * time: when it would first have been called a correction, where each low was
   * confirmed, and how it ended.
   */
  const past = done.map(e => ({
    peakDate: pts[e.peakIdx].date,
    peakPrice: e.peak,
    // The first day the fall was deep enough to be called one
    flaggedDate: pts[e.startIdx].date,
    lowDate: pts[e.lowIdx].date,
    lowPrice: e.low,
    depthPct: depthOf(e),
    legs: legsOf(e),
    endDate: pts[e.endIdx].date,
    endReason: e.endReason,
    swings: swingsOf(e),
  }));

  // What happened after the 1st, 2nd and 3rd-or-later confirmed low
  const byLow = [1, 2, 3].map(k => {
    const lows = [];
    for (const e of done) {
      e.lows.forEach((l, idx) => {
        const ordinal = idx + 1;
        if (k < 3 ? ordinal === k : ordinal >= 3) lows.push(l);
      });
    }
    const fwd = lows
      // Only lows whose sixty days had run by bar i: nothing from its future
      .map(l => (l.confirmIdx + FORWARD_DAYS <= i
        ? ((closes[l.confirmIdx + FORWARD_DAYS] - closes[l.confirmIdx]) / closes[l.confirmIdx]) * 100
        : null))
      .filter(v => v != null);
    return {
      low: k,
      count: lows.length,
      // Share of these lows that price later closed beneath, in the same
      // correction. This is the number that says whether to wait.
      undercutPct: lows.length ? (lows.filter(l => l.undercut).length / lows.length) * 100 : null,
      forward60WinPct: fwd.length ? (fwd.filter(v => v > 0).length / fwd.length) * 100 : null,
      forward60MeanPct: fwd.length ? fwd.reduce((s, v) => s + v, 0) / fwd.length : null,
      forward60Count: fwd.length,
    };
  });

  const history = {
    sufficientSpan: spanDays >= MIN_SPAN_DAYS,
    spanDays: Math.round(spanDays),
    episodes: done.length,
    medianLegs: median(done.map(legsOf)),
    maxLegs: done.length ? Math.max(...done.map(legsOf)) : null,
    medianDepthPct: median(done.map(depthOf)),
    p90DepthPct: quantile(done.map(depthOf), 0.9),
    // Trading days from the peak to the lowest close
    medianDaysToLow: median(done.map(e => e.lowIdx - e.peakIdx)),
    recovered: done.filter(e => e.endReason === 'recovered').length,
    byLow,
  };

  // ── right now ─────────────────────────────────────────────────────────────
  const last = closes[i];
  let now;
  if (ep) {
    const lastLow = ep.lows[ep.lows.length - 1] || null;
    const lastHigh = ep.highs[ep.highs.length - 1] || null;
    const lowerLows = ep.lows.filter(l => l.kind === 'lower').length;
    const priorLow = ep.lows.length ? Math.min(...ep.lows.map(l => l.price)) : null;
    // Falling, and already through every low that was confirmed: a new leg is
    // being made right now, whatever it ends up being called.
    const newLegUnderway = ep.dir === 'down' && (priorLow == null || last < priorLow);
    const range = ep.peak - ep.low;
    now = {
      inCorrection: true,
      peakDate: pts[ep.peakIdx].date,
      peakPrice: ep.peak,
      sinceDate: pts[ep.startIdx].date,
      daysSincePeak: Math.round((Date.parse(pts[i].date) - Date.parse(pts[ep.peakIdx].date)) / 864e5),
      drawdownPct: ((ep.peak - last) / ep.peak) * 100,
      maxDepthPct: ((ep.peak - ep.low) / ep.peak) * 100,
      lowDate: pts[ep.lowIdx].date,
      lowPrice: ep.low,
      retracedPct: range > 0 ? ((last - ep.low) / range) * 100 : 0,
      phase: ep.dir === 'down' ? 'declining' : 'rallying',
      legsDown: lowerLows + (newLegUnderway ? 1 : 0),
      newLegUnderway,
      confirmedLows: ep.lows.length,
      higherLows: ep.lows.length - lowerLows,
      firstLowDate: ep.lows.length ? pts[ep.lows[0].idx].date : null,
      lastLow: lastLow
        ? {
            date: pts[lastLow.idx].date,
            price: lastLow.price,
            kind: lastLow.kind,
            confirmedDate: pts[lastLow.confirmIdx].date,
            bouncePct: ((last - lastLow.price) / lastLow.price) * 100,
          }
        : null,
      lastLowerHigh: lastHigh ? { date: pts[lastHigh.idx].date, price: lastHigh.price } : null,
      brokeLowerHigh: ep.brokeLowerHigh,
      // Whether this has gone past being a correction — see DOWNTREND_SESSIONS.
      // Judged on the record as it stood at bar i, like everything else here.
      downtrend: (() => {
        const reasons = [];
        const sessions = i - ep.peakIdx;
        const depth = ((ep.peak - ep.low) / ep.peak) * 100;
        if (sessions > DOWNTREND_SESSIONS) {
          reasons.push(`${Math.round(sessions / 21)} months since its high without recovering`);
        }
        if (history.episodes >= DOWNTREND_MIN_EPISODES && history.p90DepthPct != null) {
          if (depth > history.p90DepthPct) {
            reasons.push(`${depth.toFixed(0)}% deep, beyond the corrections it has come back from (${history.p90DepthPct.toFixed(0)}% at the deep end of ${history.episodes})`);
          }
        } else if (depth >= DOWNTREND_THIN_DEPTH_MULT * minDepthPct) {
          // Too few past corrections to compare with, so the bar is absolute:
          // well beyond what would have been called a correction at all
          reasons.push(`${depth.toFixed(0)}% deep, with no record of it recovering from a fall like this`);
        }
        return reasons.length ? { reasons } : null;
      })(),
      // Every swing of this correction in date order, for the chart. A low is
      // numbered by the leg it ended; a retest that held carries no number.
      swings: swingsOf(ep),
    };
  } else {
    const from = Math.max(floorIdx, i - PEAK_LOOKBACK);
    let peak = closes[from];
    for (let j = from + 1; j <= i; j++) if (closes[j] > peak) peak = closes[j];
    now = { inCorrection: false, drawdownPct: ((peak - last) / peak) * 100 };
  }

  return {
    eligible: true,
    thresholdPct: theta,
    minDepthPct,
    history,
    now,
    past,
  };
  };


  for (let i = PEAK_LOOKBACK; i < closes.length; i++) {
    const c = closes[i];

    if (!ep) {
      const from = Math.max(floorIdx, i - PEAK_LOOKBACK);
      let peakIdx = from;
      for (let j = from + 1; j <= i; j++) if (closes[j] >= closes[peakIdx]) peakIdx = j;
      const peak = closes[peakIdx];
      if (((peak - c) / peak) * 100 < minDepthPct) { if (onBar) onBar(i, null, episodes, () => snapshotAt(i, null, episodes, floorIdx)); continue; }

      ep = {
        peakIdx, peak, startIdx: i,
        low: peak, lowIdx: peakIdx,
        dir: 'down', extIdx: peakIdx,
        lows: [], highs: [], brokeLowerHigh: false,
        endIdx: null, endReason: null,
      };
      // Replay the fall from the peak, so swings inside it are not lost
      for (let j = peakIdx + 1; j <= i; j++) step(j, i);
      if (onBar) onBar(i, ep, episodes, () => snapshotAt(i, ep, episodes, floorIdx));
      continue;
    }

    step(i, i);

    const range = ep.peak - ep.low;
    const retraced = range > 0 ? (c - ep.low) / range : 0;
    if (retraced >= RECOVERY_RETRACE) ep.endReason = 'recovered';
    else if (i - ep.lowIdx > STALE_LOW_BARS) ep.endReason = 'based';

    if (ep.endReason) {
      ep.endIdx = i;
      episodes.push(ep);
      floorIdx = ep.lowIdx;
      ep = null;
    }
    if (onBar) onBar(i, ep, episodes, () => snapshotAt(i, ep, episodes, floorIdx));
  }

  return snapshotAt(closes.length - 1, ep, episodes, floorIdx);
}

/**
 * The reading exactly as `correctionStats` would have given it on earlier
 * days: for each bar index asked for, the result of running it on the series
 * cut off at that bar.
 *
 * The swing threshold is measured from the two years before the day in
 * question, so it differs from day to day — and one walk of the whole series
 * with today's threshold would judge the past by volatility it had not seen
 * yet. The walk itself only depends on the threshold, so days that share one
 * (common: it is clamped at 5% and 20%) share a walk.
 *
 * @param {{date: string, close: number}[]} series  oldest first, closes > 0
 * @param {Iterable<number>} indices  bar indices into `series`
 * @returns {Map<number, object>}  only the indices with an eligible reading
 */
function correctionStatsAsOf(series, indices) {
  const closes = series.map(p => p.close);
  const byTheta = new Map();
  for (const idx of new Set(indices)) {
    // The same floor `correctionStats` puts on a series cut at this bar
    if (idx + 1 < PEAK_LOOKBACK + 60) continue;
    const theta = swingThresholdPct(closes.slice(Math.max(0, idx - VOL_BARS), idx + 1));
    if (theta == null) continue;
    if (!byTheta.has(theta)) byTheta.set(theta, new Set());
    byTheta.get(theta).add(idx);
  }
  const out = new Map();
  for (const [theta, wanted] of byTheta) {
    const upTo = Math.max(...wanted);
    correctionStats(series.slice(0, upTo + 1), (i, ep, eps, snapshot) => {
      if (wanted.has(i)) out.set(i, snapshot());
    }, theta);
  }
  return out;
}

module.exports = { correctionStats, correctionStatsAsOf, swingThresholdPct };
