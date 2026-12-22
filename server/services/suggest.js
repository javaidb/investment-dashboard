/**
 * One suggestion per holding, for the phone's holdings card: what to do, how much, and why.
 *
 *   sell / trim / add   the Add/Trim board is asking for it. Its rule, its size; nothing here
 *                       overrides it, so the card and the board alerts cannot disagree.
 *   review              something to look into before deciding, not a trade: a real fall that is
 *                       the holding's own and not its sector's, or one company over 15% of
 *                       everything held.
 *   ready               the board is one step from asking.
 *   wait                something the board has a signal for but is holding back (a poor track
 *                       record, a size cap, a weak business), a fall that is not confirmed, or a blip: nothing to do but look again.
 *   hold                none of these.
 *
 * The verdicts (trend-shift.js) only ever lead to review or wait. Replayed over ten years
 * they did not say where a price went next, so they are a reason to look, never to trade.
 */
const MAX_WEIGHT_PCT = 15;     // the Fundamentals page's own line for "too big"
const EARNINGS_DAYS = 5;       // as the board alerts
// An evening board has to last a long weekend; older than this it describes another market
const BOARD_MAX_AGE_MS = 4.5 * 86400000;
const FUNDS = new Set(['Broad Market', 'ETF', 'Fixed Income']);

const ORDER = ['sell', 'trim', 'add', 'review', 'ready', 'wait', 'hold'];

// The board's row chips in words. A chip not listed here is shown as it is.
const REASONS = [
  [/^EXIT/, 'your exit condition is met'], [/^STOP/, 'your stop was reached'],
  [/^RISK (\d+\/\d+)/, '$1 risk factors agree'], [/^OVER CAP/, 'over its size cap'],
  [/^SECTOR CAP/, 'its sector is over your cap'], [/^AT TARGET/, 'reached the target price'],
  [/^RICH/, 'price is stretched for the business'], [/^DETERIORATING/, 'the business is getting worse'],
  [/^OVER TGT/, 'over its build target'], [/^LOCK (\+\d+%)/, '$1 gain: your profit step'],
  [/^ARMED (\+\d+%)/, 'near your $1 profit step'], [/^LOSING SUPPORT/, 'slipping under its averages'],
  [/^RAN HOT/, 'ran up fast'], [/^TREND FADING/, 'high above trend and fading'], [/^ABOVE TREND/, 'high above its trend'],
  [/^AT CEILING/, 'at its size cap'], [/^HELD BACK/, 'business checks'], [/^POOR ODDS/, 'too little upside for the risk'],
  [/^T\d\/\d PAUSED/, 'staged buy paused while it falls'],
  [/^ON A DIP/, 'pulled back'], [/^TURNING UP/, 'turning up off a low'], [/^RECLAIMING/, 'climbing back to its average'],
  [/^DIP REVERTS/, 'its dips have usually recovered'], [/^BASING/, 'steadying after a fall'],
  [/^TRANCHE (\d+)\/(\d+)/, 'staged buy $1 of $2 in a correction'], [/^CORRECTION/, 'in a correction'],
];
function reasonOf(tag) {
  for (const [re, words] of REASONS) {
    const m = String(tag || '').match(re);
    if (m) return words.replace(/\$(\d)/g, (_, i) => m[i]);
  }
  return String(tag || 'board rule').toLowerCase();
}

const inDays = (d) => (d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`);

/**
 * h: { symbol, weightPct, shares, sector, shift }; row: this holding's row on the board, or null;
 * held: its entry in the board's `withheld` list (a poor track record), or null.
 * Returns { action, sizePct, why, note }: sizePct is a share of the position (no money amounts:
 * the card goes over a public relay), note a caution to read first, both null when there is none.
 */
function suggest(h, row, held = null) {
  const s = h.shift;
  const down = s?.direction === 'down';
  const make = (action, why, extra = {}) => ({ action, sizePct: null, why, note: null, ...extra });

  const asks = row && !row.suppressed && row.state === 'ask' && ['sell', 'trim', 'add'].includes(row.direction);
  // An add with no size is a signal the board reports but refuses: at its cap, a weak business, poor odds
  const heldBack = asks && row.direction === 'add' && !(row.shares > 0);
  if (asks && !heldBack) {
    const sizePct = row.shares > 0 && h.shares > 0 ? (row.shares / h.shares) * 100 : null;
    const er = row.earningsInDays;
    let note = null;
    if (er != null && er >= 0 && er <= EARNINGS_DAYS) note = `earnings ${inDays(er)}`;
    else if (row.direction === 'add' && h.weightPct > MAX_WEIGHT_PCT && !FUNDS.has(h.sector)) note = `already ${h.weightPct.toFixed(0)}% of holdings`;
    else if (row.direction === 'add' && s?.verdict === 'real' && down) note = 'real fall: check the news first';
    return make(row.direction, reasonOf(row.tag), {
      sizePct: sizePct == null ? null : row.direction === 'add' ? sizePct : Math.min(100, sizePct), note,
    });
  }
  if (s?.verdict === 'real' && down && s.checks.specific?.dir === -1) {
    const than = s.against === 'SPY' ? 'the S&P 500' : s.against;
    return make('review', `${Math.abs(s.checks.specific.points).toFixed(0)} points behind ${than} in 3 months`,
      { note: h.sector === 'Cryptocurrency' ? 'does your reason to hold it still stand?' : 'has the business changed?' });
  }
  if (h.weightPct > MAX_WEIGHT_PCT && h.sector && !FUNDS.has(h.sector)) {
    return make('review', `${h.weightPct.toFixed(0)}% of holdings in one name`, { note: 'is that intended?' });
  }
  if (held) {
    return make('wait', `${held.direction} held back: ${held.standing === 'against' ? 'poor track record' : 'not proven yet'}`,
      { note: `signal: ${reasonOf(held.tag)}` });
  }
  if (heldBack) return make('wait', `add held back: ${reasonOf(row.tag)}`);
  if (row && !row.suppressed && row.state === 'close' && ['sell', 'trim', 'add'].includes(row.direction)) {
    return make('ready', `close to ${row.direction}: ${reasonOf(row.tag)}`);
  }
  if (down && s.verdict === 'real') return make('wait', 'falling, but so is its sector');
  if (down && s.verdict === 'unconfirmed') return make('wait', 'fall not confirmed yet', { note: 'look again in 2 weeks' });
  if (down && s.verdict === 'blip') return make('wait', 'sharp drop, so far a blip', { note: 'no action on this alone' });
  return make('hold', s?.verdict === 'real' ? 'rising, and no rule asks to sell' : 'nothing is asking');
}

/** The board's rows by symbol, with when it was computed; rows are dropped when it is too old. */
function readBoard(snap, now = Date.now()) {
  const at = Date.parse(snap?.asOf);
  if (!Array.isArray(snap?.rows) || !Number.isFinite(at)) return { asOf: null, stale: true, rows: {}, held: {} };
  const stale = now - at > BOARD_MAX_AGE_MS;
  const bySymbol = (list) => (stale || !Array.isArray(list) ? {} : Object.fromEntries(list.map(r => [r.symbol, r])));
  return { asOf: snap.asOf, stale, rows: bySymbol(snap.rows), held: bySymbol(snap.withheld) };
}

module.exports = { suggest, readBoard, reasonOf, ORDER, MAX_WEIGHT_PCT };
