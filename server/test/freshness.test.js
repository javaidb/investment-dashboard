// Run: cd server && npm test
// The freshness items in GET /api/health.
const test = require('node:test');
const assert = require('node:assert');
const { dashboardFreshness } = require('../services/freshness');

const portfolio = (date) => ({ cache: new Map(date ? [['combined', { dailyRecords: [
  { date, holdings: { NVDA: { shares: 1, marketValue: 100 } } }] }]] : []) });
const prices = (dates) => ({ cache: new Map(dates ? [['SPY', { data: dates.map(d => ({ date: d, close: 600 })) }]] : []) });
const at = (iso) => Date.parse(iso);

test('fresh through a weekend, stale after four days', () => {
  // Friday's close, checked on Monday afternoon: 2 days 14 hours after the end of Friday
  let [hist, px] = dashboardFreshness({ portfolioCache: portfolio('2026-12-04'), historicalCache: prices(['2026-12-03', '2026-12-04']),
                                       now: at('2026-12-07T14:00:00Z') });
  assert.strictEqual(hist.name, 'portfolio-history');
  assert.strictEqual(hist.updatedAt, '2026-12-04');
  assert.strictEqual(hist.ageMinutes, (2 * 24 + 14) * 60);
  assert.strictEqual(hist.stale, false);
  assert.strictEqual(px.updatedAt, '2026-12-04');
  assert.strictEqual(hist.schedule, 'weekdays at 4:30 pm Toronto, after the close (and at start-up)');
  assert.strictEqual(px.schedule, hist.schedule);
  // Still Friday's on Wednesday afternoon: Monday and Tuesday are missing
  [hist, px] = dashboardFreshness({ portfolioCache: portfolio('2026-12-04'), historicalCache: prices(['2026-12-04']),
                                   now: at('2026-12-09T14:00:00Z') });
  assert.strictEqual(hist.stale, true);
  assert.strictEqual(px.stale, true);
});

test('no data at all is stale', () => {
  const items = dashboardFreshness({ portfolioCache: portfolio(null), historicalCache: prices(null), now: Date.now() });
  assert.deepStrictEqual(items.map(i => [i.name, i.updatedAt, i.stale]),
                         [['portfolio-history', null, true], ['prices', null, true]]);
});
