/**
 * Is a holding's move a real change of direction, or a blip?
 *
 * Four checks, each pointing up (+1), down (-1) or nowhere (0):
 *
 *   size      the 20- or 60-session move, whichever is more unusual, is at least
 *             1.5 times what this symbol's own daily volatility would produce over
 *             that window. Volatility is taken from the year *before* the window,
 *             so a move cannot hide itself by raising the bar it is held to.
 *   held      the last two completed weeks both closed on one side of the 50-day EMA
 *             with no close across it since the first of them; failing that, 10 of the
 *             last 15 closes were on that side and the latest still is.
 *   trend     the 50-day EMA has turned that way over 10 sessions, and the 60-session
 *             move is clean: net distance at least 0.25 of the distance travelled
 *             (a random walk averages about 0.13).
 *   specific  over 63 sessions it has beaten or lagged its sector fund by more than
 *             one standard deviation of their usual gap, and by 2 points or more (two funds
 *             tracking one index differ by almost nothing, and that is not news).
 *
 *   real         three or more agree, `held` among them (a two-day crash sets off the
 *                other three by itself); it then stands until fewer than two do, or as many
 *                point the other way. Without that a check sitting on its threshold
 *                switched the verdict on and off every few sessions.
 *   unconfirmed  two agree, or three without `held`, and fewer point the other way
 *   blip         an unusual move (5 sessions at 2 sigma, or the size check) that the rest do not back
 *   none         nothing unusual
 *
 * size and trend overlap: a big move is usually a clean one. The four are a count of
 * readings to look at, not four independent proofs.
 *
 * Everything at bar i reads bars up to i only, so the same function gives today's
 * answer and replays the past (scripts/replay-trend-shift.js). The replay found no
 * edge: prices went on after a "real" change about as often as after any other day.
 * So this describes what has happened, not what comes next, and no rule on the
 * Add/Trim board reads it.
 */
const LIMITS = {
  sizeSigma: 1.5, sizeWindows: [20, 60], volBars: 250, minVolBars: 120,
  heldOf: 15, heldMin: 10,
  slopeBars: 10, cleanBars: 60, cleanMin: 0.25,
  specificBars: 63, specificSigma: 1, specificMinPoints: 2,
  jumpBars: 5, jumpSigma: 2,
  agree: 3,
};
// How far back today's verdict is traced; one older than this says "since" the start of it
const TRACE_BARS = 500;

const DAY = 86400000;
const weekOf = (date) => Math.floor((Date.parse(`${date}T00:00:00Z`) / DAY + 3) / 7); // Monday-based
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** Standard deviation of values[from..to] (inclusive), skipping gaps; null under `min` values. */
function sd(values, from, to, min) {
  const v = [];
  for (let i = Math.max(0, from); i <= to; i++) if (values[i] != null) v.push(values[i]);
  if (v.length < min) return null;
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  return Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / v.length) || null;
}

/**
 * series: [{date, close, ema50}] oldest first; bench: [{date, close}] or null when there
 * is nothing to compare with (a broad-market fund). Returns at(i): the reading as of bar i.
 */
function shiftReader(series, bench, { crypto = false } = {}) {
  const L = LIMITS;
  const logs = series.map(p => Math.log(p.close));
  const rets = logs.map((v, i) => (i ? v - logs[i - 1] : null));

  // The benchmark's last close on or before each of the symbol's dates (crypto trades weekends)
  let gapRets = null, gap = null;
  if (bench && bench.length) {
    let j = -1;
    gap = series.map((p, i) => {
      while (j + 1 < bench.length && bench[j + 1].date <= p.date) j++;
      // Over a week behind is a benchmark that stopped updating, not a holiday
      if (j < 0 || Date.parse(p.date) - Date.parse(bench[j].date) > 7 * DAY) return null;
      return logs[i] - Math.log(bench[j].close);
    });
    gapRets = gap.map((v, i) => (i && v != null && gap[i - 1] != null ? v - gap[i - 1] : null));
  }

  const side = (i) => (i >= 0 && series[i].ema50 != null ? Math.sign(series[i].close - series[i].ema50) : 0);

  // The move over n sessions in units of the symbol's own volatility before it
  const sigmas = (i, n) => {
    if (i < n) return null;
    const vol = sd(rets, i - n - L.volBars + 1, i - n, L.minVolBars);
    return vol ? (logs[i] - logs[i - n]) / (vol * Math.sqrt(n)) : null;
  };

  function held(i) {
    // Completed weeks only: this week counts once its last session has closed
    let k = i, weeks = weekday(series[i].date) === (crypto ? 0 : 5) ? 1 : 0;
    // Back through the closes on today's side, counting the week ends among them
    while (weeks < 2 && k > 0 && side(k - 1) === side(i)) {
      k--;
      if (weekOf(series[k].date) !== weekOf(series[k + 1].date)) weeks++;
    }
    let up = 0, down = 0;
    for (let j = Math.max(0, i - L.heldOf + 1); j <= i; j++) { if (side(j) > 0) up++; else if (side(j) < 0) down++; }
    const now = side(i);
    const dir = weeks === 2 || (now > 0 ? up : down) >= L.heldMin ? now : 0;
    return { dir, days: now > 0 ? up : down, of: L.heldOf, side: now };
  }

  return function at(i) {
    if (i < L.minVolBars + Math.max(...L.sizeWindows) || series[i - L.slopeBars]?.ema50 == null) return null;

    let sigma = null, sizeBars = null;
    for (const n of L.sizeWindows) {
      const z = sigmas(i, n);
      if (z != null && (sigma == null || Math.abs(z) > Math.abs(sigma))) { sigma = z; sizeBars = n; }
    }
    if (sigma == null) return null;
    const size = { dir: Math.abs(sigma) >= L.sizeSigma ? Math.sign(sigma) : 0, sigma, bars: sizeBars };

    const slopePct = (series[i].ema50 / series[i - L.slopeBars].ema50 - 1) * 100;
    let travelled = 0;
    for (let j = i - L.cleanBars + 1; j <= i; j++) travelled += Math.abs(rets[j]);
    const net = logs[i] - logs[i - L.cleanBars];
    const clean = travelled ? Math.abs(net) / travelled : 0;
    const trend = {
      dir: clean >= L.cleanMin && Math.sign(net) === Math.sign(slopePct) ? Math.sign(net) : 0,
      slopePct, clean,
    };

    let specific = null;
    if (gap && gap[i] != null && gap[i - L.specificBars] != null) {
      const vol = sd(gapRets, i - L.volBars + 1, i, L.minVolBars);
      const diff = gap[i] - gap[i - L.specificBars];
      if (vol) {
        const z = diff / (vol * Math.sqrt(L.specificBars));
        const ret = (s) => (Math.exp(s) - 1) * 100;
        const own = logs[i] - logs[i - L.specificBars];
        const points = ret(own) - ret(own - diff);
        specific = {
          dir: Math.abs(z) >= L.specificSigma && Math.abs(points) >= L.specificMinPoints ? Math.sign(z) : 0,
          points, sigma: z,
        };
      }
    }

    const checks = { size, held: held(i), trend, specific };
    const dirs = Object.values(checks).filter(Boolean).map(c => c.dir);
    const up = dirs.filter(d => d > 0).length, down = dirs.filter(d => d < 0).length;
    const jump = sigmas(i, L.jumpBars);
    const jumped = jump != null && Math.abs(jump) >= L.jumpSigma;

    let verdict = 'none', dir = 0;
    if (Math.max(up, down) >= 2 && up !== down) {
      dir = up > down ? 1 : -1;
      verdict = Math.max(up, down) >= L.agree && checks.held.dir === dir ? 'real' : 'unconfirmed';
    }
    else if (jumped || size.dir) { verdict = 'blip'; dir = jumped ? Math.sign(jump) : size.dir; }
    return { verdict, dir, up, down, of: dirs.length, jumpSigma: jump, checks };
  };
}

/** The verdict at every bar from `from` on (null where there is too little history). */
function shiftHistory(series, bench, opts, from = 0) {
  const at = shiftReader(series, bench, opts);
  let standing = 0; // direction of the real change still in force
  return series.slice(from).map((_, k) => {
    const r = at(from + k);
    if (!r) { standing = 0; return null; }
    if (r.verdict === 'real') standing = r.dir;
    else if (standing) {
      const [same, other] = standing > 0 ? [r.up, r.down] : [r.down, r.up];
      if (same >= 2 && same > other) { r.verdict = 'real'; r.dir = standing; } else standing = 0;
    }
    return r;
  });
}

/** Today's reading, with when this verdict began and how far price has moved since. */
function trendShift(series, bench, opts) {
  const from = Math.max(0, series.length - TRACE_BARS);
  const history = shiftHistory(series, bench, opts, from);
  const last = history.length - 1;
  const now = history[last];
  if (!now) return null;
  let k = last;
  while (k > 0 && history[k - 1]?.verdict === now.verdict && history[k - 1].dir === now.dir) k--;
  const start = series[from + k];
  return {
    verdict: now.verdict,
    direction: now.dir > 0 ? 'up' : now.dir < 0 ? 'down' : null,
    agree: now.dir > 0 ? now.up : now.dir < 0 ? now.down : Math.max(now.up, now.down),
    of: now.of,
    since: start.date,
    sessions: last - k + 1,
    movePct: (series[series.length - 1].close / start.close - 1) * 100,
    jumpSigma: now.jumpSigma,
    checks: now.checks,
  };
}

module.exports = { trendShift, shiftHistory, LIMITS };
