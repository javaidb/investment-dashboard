/**
 * How far a price is likely to travel over the next 60 sessions, from its own volatility.
 *
 *   range   8 in 10 of the time the close 60 sessions on is inside it
 *   bad     the lowest price on the way there is worse than this about 1 time in 10
 *   chance  that a price above today's is touched at some point in those 60 sessions
 *
 * Each is a multiple of the last year's daily volatility times the square root of 60. The
 * multiples were measured on 168 US stocks, weekly, 2015-2026 (94,608 samples). A range fitted
 * to 2020 held 81% of the time afterwards, evenly from the calmest stocks to the jumpiest, and
 * chances fitted to 2020 matched what followed (said 32%, happened 29%). Checked, not fitted, on
 * others: funds 83% and 12% (range held, bad case passed), coins 73% and 10%: a coin's range is a
 * little narrow, mostly on the upside.
 *
 * The range is not centred on today because stocks drifted up over those years. None of this says
 * which way a price will go, or which stock will do better: the same tests found nothing that did.
 * And 1 in 10 is not never: a crash or an earnings shock goes past it.
 */
const SESSIONS = 60;
const VOL_BARS = 250, MIN_VOL_BARS = 120;
const LOW = -1.08, HIGH = 1.29, BAD = -1.73;
// Distance above today's price in the same units -> share of times it was touched
const TOUCH = [[0, 1], [0.1, 0.93], [0.25, 0.83], [0.5, 0.64], [0.75, 0.47], [1, 0.32], [1.25, 0.21], [1.5, 0.13], [2, 0.04], [2.5, 0.01], [3, 0]];
const MAX_SIZE_PCT = 10;   // however calm: volatility does not see a company-specific disaster coming

const pct = (log) => (Math.exp(log) - 1) * 100;

/** A typical 60-session move, in log terms; null with under about half a year of prices. */
function typicalMove(series) {
  const closes = series.slice(-VOL_BARS - 1).map(p => p.close);
  if (closes.length <= MIN_VOL_BARS) return null;
  const rets = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((s, v) => s + (v - mean) ** 2, 0) / rets.length);
  return sd > 0 ? sd * Math.sqrt(SESSIONS) : null;
}

/** series: [{ close }] oldest first. { sessions, lowPct, highPct, badPct }, or null. */
function riskRange(series) {
  const m = typicalMove(series);
  return m && { sessions: SESSIONS, lowPct: pct(LOW * m), highPct: pct(HIGH * m), badPct: pct(BAD * m) };
}

/** Percent chance that `target` is touched within 60 sessions; null when it is not above today's price. */
function touchChancePct(series, target) {
  const m = typicalMove(series), last = series[series.length - 1]?.close;
  if (!m || !(target > last)) return null;
  const d = Math.log(target / last) / m;
  const i = TOUCH.findIndex(([x]) => x >= d);
  if (i < 0) return 0;
  if (i === 0) return 100;
  const [x0, y0] = TOUCH[i - 1], [x1, y1] = TOUCH[i];
  return (y0 + ((d - x0) / (x1 - x0)) * (y1 - y0)) * 100;
}

/** The position, as a percent of everything held, whose bad case costs `riskPct` percent of it. */
const equalRiskSizePct = (badPct, riskPct) => Math.min(MAX_SIZE_PCT, (riskPct / Math.abs(badPct)) * 100);

module.exports = { riskRange, touchChancePct, equalRiskSizePct, SESSIONS, MAX_SIZE_PCT };
