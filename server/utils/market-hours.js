/**
 * When a cached price is actually current, as opposed to merely recent.
 *
 * The sidebar used to call a price stale after 15 minutes regardless of the
 * clock, so every symbol went red overnight, all weekend, and for ~45 minutes
 * of every hour during the session — the refresh cron only runs hourly. But an
 * official close does not go stale: outside the session there is no newer price
 * to fetch, so "fetched an hour ago" and "fetched on Friday" are both perfectly
 * current on a Sunday. Age is only meaningful while the market is moving.
 *
 * Times are US/Eastern, which is also this server's local timezone (the trade
 * records are written with Eastern offsets). No holiday calendar: on a market
 * holiday this reports the session as open and prices as ageing, which costs a
 * few needless fetches and shows amber dots, but never hides a real staleness.
 */

const MARKET_OPEN_MINUTES = 9 * 60 + 30;  // 09:30
const MARKET_CLOSE_MINUTES = 16 * 60;     // 16:00

/** Minutes since local midnight. */
function minutesOfDay(date) {
  return date.getHours() * 60 + date.getMinutes();
}

function isWeekend(date) {
  const day = date.getDay();
  return day === 0 || day === 6;
}

/**
 * A weekday the US market is closed all day (NYSE rules). Used where silence is
 * right on a holiday, such as the end-of-day summary; the price checks below do
 * without it, as explained at the top.
 */
function isUsMarketHoliday(date) {
  const y = date.getFullYear(), m = date.getMonth(), d = date.getDate(), dow = date.getDay();
  // A fixed date: on a Saturday it is taken the Friday before, on a Sunday the Monday after
  const fixed = (month, day) => {
    const h = new Date(y, month, day);
    if (h.getDay() === 6) h.setDate(day - 1);
    if (h.getDay() === 0) h.setDate(day + 1);
    return h.getMonth() === m && h.getDate() === d;
  };
  const nth = (month, weekday, n) => m === month && dow === weekday && Math.ceil(d / 7) === n;
  // Good Friday: two days before Easter Sunday (the anonymous Gregorian rule)
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const e = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  const goodFriday = new Date(y, Math.floor(e / 31) - 1, (e % 31) + 1 - 2);
  return (new Date(y, 0, 1).getDay() !== 6 && fixed(0, 1))      // New Year's Day; not moved to December 31
    || nth(0, 1, 3) || nth(1, 1, 3)                             // Martin Luther King Jr. Day, Presidents' Day
    || (goodFriday.getMonth() === m && goodFriday.getDate() === d)
    || (m === 4 && dow === 1 && d > 24)                         // Memorial Day
    || fixed(5, 19) || fixed(6, 4)                              // Juneteenth, Independence Day
    || nth(8, 1, 1) || nth(10, 4, 4)                            // Labor Day, Thanksgiving
    || fixed(11, 25);
}

/** Regular session only — pre/post-market prints are not what we cache. */
function isMarketOpen(now = new Date()) {
  if (isWeekend(now)) return false;
  const mins = minutesOfDay(now);
  return mins >= MARKET_OPEN_MINUTES && mins < MARKET_CLOSE_MINUTES;
}

/**
 * The most recent 16:00 that has already passed.
 *
 * Walks back to Friday over a weekend, and to yesterday before today's close.
 * This is the line a fetch has to land after to be holding the official close.
 */
function lastSessionClose(now = new Date()) {
  const close = new Date(now);
  close.setHours(16, 0, 0, 0);

  // Before today's bell, the last close was a previous day's
  if (close > now) close.setDate(close.getDate() - 1);
  while (isWeekend(close)) close.setDate(close.getDate() - 1);

  close.setHours(16, 0, 0, 0);
  return close;
}

/**
 * Has this price kept up with the market?
 *
 * Crypto trades continuously, so only age applies. For stocks the question
 * changes with the clock: during the session a price ages like crypto, and
 * outside it the only thing that matters is whether the fetch happened after
 * the closing bell — if it did, we are holding the close and nothing newer
 * exists to fetch until the next open.
 *
 * Mutual funds ('f') are the third case: a Fundserv NAV is struck once a day
 * after the close and does not move intraday, so age never applies to them. The
 * only question is whether we have fetched since the last strike — treating them
 * like stocks would mark a perfectly good NAV stale every 15 minutes all session
 * and refetch a number that cannot have changed.
 *
 * @returns {{current: boolean, reason: string, ageMs: number|null}}
 */
function isPriceCurrent(fetchedAt, assetType = 's', now = new Date(), maxAgeMs = 15 * 60 * 1000) {
  if (!fetchedAt) return { current: false, reason: 'never-fetched', ageMs: null };

  const fetched = new Date(fetchedAt);
  if (Number.isNaN(fetched.getTime())) {
    return { current: false, reason: 'never-fetched', ageMs: null };
  }

  const ageMs = now.getTime() - fetched.getTime();

  if (assetType === 'f') {
    return fetched >= lastSessionClose(now)
      ? { current: true, reason: 'nav-current', ageMs }
      : { current: false, reason: 'nav-missing', ageMs };
  }

  if (assetType === 'c') {
    return ageMs < maxAgeMs
      ? { current: true, reason: 'live', ageMs }
      : { current: false, reason: 'stale', ageMs };
  }

  if (isMarketOpen(now)) {
    return ageMs < maxAgeMs
      ? { current: true, reason: 'live', ageMs }
      : { current: false, reason: 'stale', ageMs };
  }

  // Market closed: holding the close is as current as it gets
  return fetched >= lastSessionClose(now)
    ? { current: true, reason: 'closed-have-close', ageMs }
    : { current: false, reason: 'closed-missing-close', ageMs };
}

/**
 * Is there any point fetching this symbol right now?
 *
 * The inverse of `isPriceCurrent`, named for the caller that acts on it. A
 * closed market with the close already cached is the one case worth skipping —
 * it is every overnight and weekend tick, which is most of them.
 */
function shouldRefreshPrice(fetchedAt, assetType = 's', now = new Date(), maxAgeMs = 15 * 60 * 1000) {
  return !isPriceCurrent(fetchedAt, assetType, now, maxAgeMs).current;
}

module.exports = {
  isMarketOpen,
  isWeekend,
  isUsMarketHoliday,
  lastSessionClose,
  isPriceCurrent,
  shouldRefreshPrice,
  MARKET_OPEN_MINUTES,
  MARKET_CLOSE_MINUTES,
};
