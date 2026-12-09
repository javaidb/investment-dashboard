/**
 * The 100-point investment score — pure computation, no I/O.
 *
 * Six parts, weighted as the long-term approach sets them out:
 *
 *   A  Fundamental quality      30
 *   B  Growth potential         20
 *   C  Valuation                20
 *   D  Financial stability      15
 *   E  Market confirmation      10
 *   F  Management, governance    5
 *
 * Two rules keep the number honest.
 *
 * 1. An item that cannot be measured is left out, not guessed. Addressable
 *    market, catalysts, peer multiples, margin of safety and a few others have
 *    no data behind them here. Each is listed as unscored with the reason, and
 *    the total is reported two ways: points earned out of points that could be
 *    scored, and that share scaled to 100. A score built on 62 of 100 points is
 *    labelled as such, and under `MIN_AVAILABLE` it gets no band at all.
 *
 * 2. A high score is not a verdict. Failing cash conversion or a failing
 *    balance sheet is reported as a concern beside the score and caps the band
 *    at Watchlist, whatever the arithmetic says.
 *
 * Judgement items (moat, reinvestment runway, management) come from the
 * qualitative assessments file. They are opinions; the item says so.
 *
 * Banks, insurers and REITs are not scored on return on invested capital,
 * free cash flow or net debt to EBITDA: those measures do not describe them.
 * Those items are left unscored for such sectors rather than scored wrongly.
 */

const MIN_AVAILABLE = 55;

const BANDS = [
  { min: 85, label: 'Exceptional candidate' },
  { min: 75, label: 'Strong candidate' },
  { min: 65, label: 'Watchlist' },
  { min: 50, label: 'Weak candidate' },
  { min: -Infinity, label: 'Reject' },
];

const FINANCIAL_SECTORS = new Set(['Financial Services', 'Financials', 'Real Estate', 'Insurance', 'Banks']);

const pct = (v, d = 0) => `${(v * 100).toFixed(d)}%`;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Step function: the first threshold `v` clears, highest first. */
const tier = (v, steps, otherwise = 0) => {
  for (const [min, pts] of steps) if (v >= min) return pts;
  return otherwise;
};
const VERDICT_SHARE = { pass: 1, warn: 0.6, fail: 0 };

/** Compound annual growth from the oldest to the newest of a newest-first series. */
function cagr(series) {
  const xs = series.filter(v => v != null);
  if (xs.length < 3) return null;
  const newest = xs[0], oldest = xs[xs.length - 1];
  if (!(oldest > 0) || !(newest > 0)) return null;
  return Math.pow(newest / oldest, 1 / (xs.length - 1)) - 1;
}

/** How many year-on-year steps of a newest-first series went down. */
function downYears(series) {
  const xs = series.filter(v => v != null);
  let n = 0;
  for (let i = 0; i < xs.length - 1; i++) if (xs[i] < xs[i + 1]) n++;
  return n;
}

/**
 * @param {object} input
 * @param {object[]} input.years        annual statements, newest first
 * @param {object}   input.current      latest snapshot (price, market cap…)
 * @param {object}   input.checks       the scorecard's checks, by id
 * @param {object}   input.metrics      the scorecard's computed metrics
 * @param {object}   [input.qualitative] assessment items, by key
 * @param {number|null} [input.relStrengthPts] 12-month return minus the index's, in points
 * @param {string}   [input.sector]
 * @param {string}   [input.source]     where the statements came from
 */
function scoreCompany({ years = [], current = {}, checks = {}, metrics = {}, qualitative = null, relStrengthPts = null, sector = null, source = null }) {
  const items = [];
  const add = (part, id, label, max, points, basis) => items.push({ part, id, label, max, points, basis });
  const skip = (part, id, label, max, reason) => items.push({ part, id, label, max, points: null, basis: reason });

  const financial = sector != null && FINANCIAL_SECTORS.has(sector);
  const notForFinancials = 'not a meaningful measure for a bank, insurer or REIT';
  const qual = qualitative?.items || {};
  const opinion = (key) => {
    const it = qual[key];
    return it && VERDICT_SHARE[it.verdict] != null ? it : null;
  };
  const opinionNote = (it) => `assessed ${it.verdict}${qualitative?.assessedAt ? ` on ${qualitative.assessedAt}` : ''} — a judgement, not a measurement${qualitative?.stale ? '; stale' : ''}`;

  const revenue = years.map(y => num(y.revenue));
  const netIncome = years.map(y => num(y.netIncome));
  const fcf = years.map(y => (num(y.opCashflow) != null && num(y.capex) != null ? y.opCashflow - Math.abs(y.capex) : null));
  const span = (xs) => xs.filter(v => v != null).length;
  const yearsNote = (xs) => `${span(xs)} years${source ? `, ${source}` : ''}`;

  // ── A. Fundamental quality: 30 ───────────────────────────────────────────
  const revCagr = cagr(revenue);
  if (span(revenue) < 3) skip('A', 'revenue', 'Revenue consistency and growth', 5, 'fewer than three years of revenue on file');
  else {
    const down = downYears(revenue);
    const growth = revCagr == null ? 0 : tier(revCagr, [[0.10, 3], [0.05, 2], [0, 1]]);
    const steady = down === 0 ? 2 : down === 1 ? 1 : 0;
    add('A', 'revenue', 'Revenue consistency and growth', 5, growth + steady,
      `${revCagr == null ? 'no positive base to grow from' : `${pct(revCagr, 1)} a year`}, ${down} down year${down === 1 ? '' : 's'} (${yearsNote(revenue)})`);
  }

  const niCagr = cagr(netIncome);
  const niSpan = span(netIncome);
  const lossYears = netIncome.filter(v => v != null && v <= 0).length;
  if (niSpan < 3) skip('A', 'earnings', 'Earnings consistency and growth', 5, 'fewer than three years of earnings on file');
  else {
    const growth = niCagr == null ? 0 : tier(niCagr, [[0.10, 3], [0.05, 2], [0, 1]]);
    const steady = lossYears === 0 ? 2 : lossYears === 1 ? 1 : 0;
    add('A', 'earnings', 'Earnings consistency and growth', 5, growth + steady,
      `${niCagr == null ? 'no positive base to grow from' : `${pct(niCagr, 1)} a year`}, ${lossYears} loss year${lossYears === 1 ? '' : 's'} (${yearsNote(netIncome)})`);
  }

  if (financial) skip('A', 'fcf', 'Free cash flow generation', 5, notForFinancials);
  else if (span(fcf) < 2) skip('A', 'fcf', 'Free cash flow generation', 5, 'cash-flow statements missing');
  else {
    const neg = fcf.filter(v => v != null && v <= 0).length;
    const positive = neg === 0 ? 3 : neg === 1 ? 2 : neg * 2 <= span(fcf) ? 1 : 0;
    const conv = num(metrics.fcfConversion?.ratio ?? metrics.fcfToNi);
    const converts = conv == null ? 0 : tier(conv, [[0.8, 2], [0.5, 1]]);
    add('A', 'fcf', 'Free cash flow generation', 5, positive + converts,
      `positive in ${span(fcf) - neg} of ${span(fcf)} years${conv != null ? `, ${pct(conv)} of net income turned into cash` : ''}`);
  }

  const roics = (metrics.roicSeries || []).map(r => num(r.roic)).filter(v => v != null);
  if (financial) skip('A', 'roic', 'Return on invested capital', 5, notForFinancials);
  else if (roics.length < 2) skip('A', 'roic', 'Return on invested capital', 5, 'fewer than two years of usable statements');
  else {
    const avg = roics.reduce((a, b) => a + b, 0) / roics.length;
    add('A', 'roic', 'Return on invested capital', 5, tier(avg, [[0.20, 5], [0.15, 4], [0.12, 3], [0.08, 2], [0.0001, 1]]),
      `${pct(avg)} on average over ${roics.length} years`);
  }

  const bs = checks.balanceSheet;
  if (!bs || bs.status === 'na') skip('A', 'balanceSheet', 'Balance sheet strength', 5, 'no debt data');
  else add('A', 'balanceSheet', 'Balance sheet strength', 5, Math.round(5 * VERDICT_SHARE[bs.status]), bs.detail || bs.status);

  const moat = opinion('moat');
  if (!moat) skip('A', 'moat', 'Competitive advantages', 5, 'no assessment on file');
  else add('A', 'moat', 'Competitive advantages', 5, Math.round(5 * VERDICT_SHARE[moat.verdict]), opinionNote(moat));

  // ── B. Growth potential: 20 ──────────────────────────────────────────────
  if (revCagr == null) skip('B', 'revenueGrowth', 'Historical revenue growth', 5, span(revenue) < 3 ? 'fewer than three years of revenue on file' : 'no positive base to grow from');
  else add('B', 'revenueGrowth', 'Historical revenue growth', 5, tier(revCagr, [[0.20, 5], [0.15, 4], [0.10, 3], [0.05, 2], [0.0001, 1]]),
    `${pct(revCagr, 1)} a year over ${span(revenue) - 1} years`);

  const runway = opinion('reinvestmentRunway');
  if (!runway) skip('B', 'earningsPotential', 'Earnings growth potential', 5, 'no assessment of the reinvestment runway on file');
  else add('B', 'earningsPotential', 'Earnings growth potential', 5, Math.round(5 * VERDICT_SHARE[runway.verdict]), `reinvestment runway ${opinionNote(runway)}`);

  skip('B', 'addressableMarket', 'Addressable market', 4, 'no sourced estimate of the market on file');
  skip('B', 'positioning', 'Competitive positioning', 3, 'no market-share data on file');
  skip('B', 'catalysts', 'Future growth catalysts', 3, 'no sourced catalysts on file');

  // ── C. Valuation: 20 ─────────────────────────────────────────────────────
  skip('C', 'peVsPeers', 'Price-to-earnings against peers', 4, 'no peer set to compare against');

  const fy = num(metrics.valuation?.fcfYield ?? metrics.fcfYield);
  if (financial) skip('C', 'priceToFcf', 'Price to free cash flow', 4, notForFinancials);
  else if (metrics.currencyMismatch) skip('C', 'priceToFcf', 'Price to free cash flow', 4, metrics.currencyMismatch);
  else if (fy == null) skip('C', 'priceToFcf', 'Price to free cash flow', 4, 'free cash flow not reported');
  else add('C', 'priceToFcf', 'Price to free cash flow', 4, fy <= 0 ? 0 : tier(fy, [[0.06, 4], [0.04, 3], [0.03, 2], [0.02, 1]]),
    fy <= 0 ? 'no free cash flow for the price to be a multiple of' : `free cash flow yield ${pct(fy, 1)}`);

  const g = num(metrics.impliedGrowth);
  if (metrics.currencyMismatch) skip('C', 'dcf', 'Discounted cash flow', 6, metrics.currencyMismatch);
  else if (g == null) skip('C', 'dcf', 'Discounted cash flow', 6, 'no positive free cash flow per share to discount');
  else add('C', 'dcf', 'Discounted cash flow', 6, g <= 0.05 ? 6 : g <= 0.10 ? 5 : g <= 0.15 ? 3 : g <= 0.20 ? 2 : 0,
    `the price implies ${pct(g, 1)} a year of cash-flow growth for ten years (10% discount, 2.5% terminal)`);

  skip('C', 'marginOfSafety', 'Margin of safety', 4, 'needs an intrinsic value estimate, which is not built yet');
  skip('C', 'historicalRange', 'Historical valuation range', 2, 'no history of its own multiples on file');

  // ── D. Financial stability: 15 ───────────────────────────────────────────
  const b = metrics.balanceSheet || {};
  const nd = num(b.netDebtToEbitda ?? metrics.netDebtToEbitda);
  const netDebt = num(b.netDebt ?? metrics.netDebt);
  if (financial) skip('D', 'leverage', 'Debt and leverage', 4, notForFinancials);
  else if (netDebt == null && nd == null) skip('D', 'leverage', 'Debt and leverage', 4, 'no debt data');
  else if (netDebt != null && netDebt <= 0) add('D', 'leverage', 'Debt and leverage', 4, 4, 'net cash');
  else if (nd == null) skip('D', 'leverage', 'Debt and leverage', 4, 'net debt with no positive EBITDA to measure it against');
  else add('D', 'leverage', 'Debt and leverage', 4, nd < 1 ? 4 : nd < 1.5 ? 3 : nd < 3 ? 2 : nd < 4 ? 1 : 0, `net debt ${nd.toFixed(1)}× EBITDA`);

  const cov = num(b.interestCoverage ?? metrics.interestCoverage);
  if (financial) skip('D', 'coverage', 'Interest coverage', 3, notForFinancials);
  else if (b.hasInterestExpense === false) add('D', 'coverage', 'Interest coverage', 3, 3, 'no interest expense');
  else if (cov == null) skip('D', 'coverage', 'Interest coverage', 3, 'interest expense not reported');
  else add('D', 'coverage', 'Interest coverage', 3, cov > 10 ? 3 : cov > 6 ? 2 : cov > 3 ? 1 : 0, `operating profit covers interest ${cov.toFixed(1)}×`);

  const y0 = years[0] || {};
  const ca = num(y0.currentAssets), cl = num(y0.currentLiabilities);
  if (financial) skip('D', 'liquidity', 'Liquidity', 2, notForFinancials);
  else if (ca != null && cl != null && cl > 0) add('D', 'liquidity', 'Liquidity', 2, tier(ca / cl, [[1.5, 2], [1, 1]]), `current assets ${(ca / cl).toFixed(1)}× current liabilities`);
  else skip('D', 'liquidity', 'Liquidity', 2, 'current assets and liabilities not reported');

  if (niSpan < 3) skip('D', 'earningsConsistency', 'Earnings consistency', 3, 'fewer than three years of earnings on file');
  else add('D', 'earningsConsistency', 'Earnings consistency', 3, lossYears === 0 ? 3 : lossYears === 1 ? 2 : lossYears * 2 <= niSpan ? 1 : 0,
    `profitable in ${niSpan - lossYears} of ${niSpan} years`);

  if (niSpan < 3) skip('D', 'resilience', 'Financial resilience', 3, 'fewer than three years of earnings on file');
  else {
    const xs = netIncome.filter(v => v != null);
    const worst = Math.min(...xs);
    const avg = xs.reduce((a, c) => a + c, 0) / xs.length;
    const pts = worst <= 0 ? 0 : avg > 0 && worst >= 0.5 * avg ? 3 : 2;
    add('D', 'resilience', 'Financial resilience', 3, pts,
      worst <= 0 ? `its worst of ${xs.length} years was a loss` : `its worst of ${xs.length} years still earned ${pct(worst / avg)} of its average`);
  }

  // ── E. Market confirmation: 10 ───────────────────────────────────────────
  const wma = metrics.wma200;
  const dist = wma && num(wma.ma) != null && num(metrics.price) != null ? (metrics.price - wma.ma) / wma.ma : num(wma?.distancePct);
  const off = num(metrics.off52wHighPct);
  if (dist == null) skip('E', 'trend', 'Long-term price trend', 3, 'not enough price history for a 200-week average');
  else add('E', 'trend', 'Long-term price trend', 3, (dist > 0 ? 2 : 0) + (off != null && off > -0.20 ? 1 : 0),
    `${dist >= 0 ? '+' : ''}${pct(dist)} against its 200-week average${off != null ? `, ${pct(off)} from its one-year high` : ''}`);

  if (relStrengthPts == null) skip('E', 'relativeStrength', 'Relative strength', 3, 'no twelve-month comparison with the index available');
  else add('E', 'relativeStrength', 'Relative strength', 3, relStrengthPts >= 10 ? 3 : relStrengthPts >= 0 ? 2 : relStrengthPts >= -10 ? 1 : 0,
    `${relStrengthPts >= 0 ? '+' : ''}${relStrengthPts.toFixed(0)} points against the S&P 500 over twelve months`);

  skip('E', 'institutional', 'Institutional ownership trend', 2, 'the level is known, the trend is not');

  const cap = num(metrics.marketCap ?? current.marketCap);
  if (cap == null) skip('E', 'liquidity', 'Trading liquidity', 2, 'market value not reported');
  else add('E', 'liquidity', 'Trading liquidity', 2, cap >= 10e9 ? 2 : cap >= 2e9 ? 1 : 0, `market value ${(cap / 1e9).toFixed(1)}B, used as a stand-in for trading volume`);

  // ── F. Management and governance: 5 ──────────────────────────────────────
  const mgmt = opinion('management');
  if (!mgmt) skip('F', 'execution', 'Management execution', 2, 'no assessment on file');
  else add('F', 'execution', 'Management execution', 2, Math.round(2 * VERDICT_SHARE[mgmt.verdict]), opinionNote(mgmt));

  const capAlloc = checks.capitalAllocation;
  if (!capAlloc || capAlloc.status === 'na') skip('F', 'capitalAllocation', 'Capital allocation', 2, 'no buyback or dilution record');
  else add('F', 'capitalAllocation', 'Capital allocation', 2, Math.round(2 * VERDICT_SHARE[capAlloc.status]), capAlloc.detail || capAlloc.status);

  skip('F', 'governance', 'Governance and transparency', 1, 'no sourced assessment on file');

  // ── totals ───────────────────────────────────────────────────────────────
  const scored = items.filter(i => i.points != null);
  const earned = scored.reduce((s, i) => s + i.points, 0);
  const available = scored.reduce((s, i) => s + i.max, 0);
  const scaled = available > 0 ? Math.round((earned / available) * 100) : null;

  const PART_NAMES = { A: 'Fundamental quality', B: 'Growth potential', C: 'Valuation', D: 'Financial stability', E: 'Market confirmation', F: 'Management and governance' };
  const parts = Object.entries(PART_NAMES).map(([key, label]) => {
    const mine = items.filter(i => i.part === key);
    const done = mine.filter(i => i.points != null);
    return {
      key, label,
      max: mine.reduce((s, i) => s + i.max, 0),
      earned: done.reduce((s, i) => s + i.points, 0),
      available: done.reduce((s, i) => s + i.max, 0),
    };
  });

  // Concerns that outrank the arithmetic
  const concerns = [];
  if (checks.fcfConversion?.status === 'fail' && !financial) concerns.push(`reported earnings are not turning into cash${checks.fcfConversion.detail ? ` (${checks.fcfConversion.detail})` : ''}`);
  if (checks.balanceSheet?.status === 'fail' && !(netDebt != null && netDebt <= 0)) concerns.push(`the balance sheet fails its test${checks.balanceSheet.detail ? ` (${checks.balanceSheet.detail})` : ''}`);
  if (checks.capitalAllocation?.status === 'fail') concerns.push('shareholders are being diluted or capital is being misallocated');

  // A part with nothing scored drops out of the scaling, which flatters the
  // rest. For valuation that is not acceptable: a fine business with no price
  // in the number is half an answer, and gets no band.
  const valuationScored = parts.find(x => x.key === 'C').available > 0;
  let band = null;
  if (scaled != null && available >= MIN_AVAILABLE && valuationScored) {
    band = BANDS.find(x => scaled >= x.min).label;
    if (concerns.length && scaled >= 65) band = 'Watchlist';
  }

  return {
    earned, available, scaled, band,
    // Why there is no band, when there is none
    bandNote: band ? (concerns.length && scaled >= 75 ? 'held at Watchlist by the concerns listed' : null)
      : !valuationScored && available >= MIN_AVAILABLE
        ? 'valuation could not be scored, so this says how good the business is and nothing about its price'
        : `only ${available} of 100 points could be scored — under ${MIN_AVAILABLE}, too little to band`,
    parts,
    items,
    unscored: items.filter(i => i.points == null).map(i => ({ label: i.label, max: i.max, reason: i.basis })),
    concerns,
    historyYears: Math.max(span(revenue), niSpan),
    source,
  };
}

module.exports = { scoreCompany, MIN_AVAILABLE, BANDS, cagr, downYears };
