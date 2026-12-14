/**
 * Is the dashboard's data keeping up? Reported in GET /api/health as `freshness`, in the
 * format every service on the Pi shares (dashpi-watch alerts on any item that is stale):
 *   [{ name, label, updatedAt, ageMinutes, maxAgeMinutes, stale, schedule }]
 *
 * Both items are dated by trading day, so their age counts from the end of that day.
 * Four days allows for a weekend plus a holiday; any longer and the after-close rebuild
 * (weekdays) or the price refresh has stopped working.
 */
const { latestHoldings } = require('../routes/holdings');

const MAX_AGE_DAYS = 4;
// When each is rebuilt: the after-close cron in index.js ('30 16 * * 1-5', Toronto), and at start-up
const SCHEDULE = 'weekdays at 4:30 pm Toronto, after the close (and at start-up)';
const DAY_MS = 86400000;

function dated(name, label, date, now) {
  const maxAgeMinutes = MAX_AGE_DAYS * 24 * 60;
  if (!date) return { name, label, updatedAt: null, ageMinutes: null, maxAgeMinutes, stale: true, schedule: SCHEDULE };
  const endOfDay = Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`) + DAY_MS;
  const ageMinutes = Math.max(0, Math.round((now - endOfDay) / 60000));
  return { name, label, updatedAt: String(date).slice(0, 10), ageMinutes, maxAgeMinutes, stale: ageMinutes > maxAgeMinutes, schedule: SCHEDULE };
}

function latestDate(entry) {
  const data = (entry && entry.data) || [];
  let latest = null;
  for (const p of data) {
    const d = p && p.date ? new Date(p.date).toISOString().slice(0, 10) : null;
    if (d && p.close && (!latest || d > latest)) latest = d;
  }
  return latest;
}

function dashboardFreshness({ portfolioCache, historicalCache, now = Date.now() }) {
  const holdings = latestHoldings(portfolioCache.cache.get('combined'));
  return [
    dated('portfolio-history', 'Portfolio daily records', holdings && holdings.asOf, now),
    dated('prices', 'Price history (S&P 500)', latestDate(historicalCache.cache.get('SPY')), now),
  ];
}

module.exports = { dashboardFreshness, MAX_AGE_DAYS, SCHEDULE };
