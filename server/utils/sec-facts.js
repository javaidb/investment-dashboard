/**
 * Ten-plus years of annual statements from SEC filings.
 *
 * Yahoo's statements go back about four years. The SEC publishes every figure
 * a company has tagged in its filings, free, back to about 2009 — and each one
 * carries the date it was filed, which is what makes "what was known at the
 * time" answerable later.
 *
 * Off until configured. The SEC asks automated clients to identify themselves
 * with a contact in the User-Agent header (sec.gov/os/accessing-edgar-data).
 * That contact is yours to give: set `SEC_USER_AGENT` in server/.env, for
 * example `SEC_USER_AGENT=Your Name you@example.com`. Without it nothing here
 * makes a request, and the scorecard carries on with the shorter history.
 *
 * Covers companies that file with the SEC: US listings, and foreign ones that
 * file 20-F or 40-F with tagged data. A Canadian company that files only on
 * SEDAR+ is not here, and there is no free equivalent feed for it.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const DIR = path.join(__dirname, '../data/cache/sec-facts');
const TICKERS_FILE = path.join(__dirname, '../data/cache/sec-tickers.json');
const TTL = 30 * 24 * 60 * 60 * 1000;
const ANNUAL_FORMS = new Set(['10-K', '10-K/A', '20-F', '20-F/A', '40-F', '40-F/A']);

const userAgent = () => (process.env.SEC_USER_AGENT || '').trim();
const configured = () => userAgent().length > 0;
const headers = () => ({ 'User-Agent': userAgent(), 'Accept-Encoding': 'gzip, deflate' });

/**
 * Tags to read each line from, most preferred first. A company changes tags
 * over the years (revenue did, for everyone, in 2018), so a line is assembled
 * across all of them: for each fiscal year, the first tag that has it.
 */
const LINES = {
  revenue: ['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'SalesRevenueNet', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'Revenue'],
  grossProfit: ['GrossProfit'],
  ebit: ['OperatingIncomeLoss', 'ProfitLossFromOperatingActivities'],
  pretaxIncome: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments', 'ProfitLossBeforeTax'],
  taxExpense: ['IncomeTaxExpenseBenefit', 'IncomeTaxExpenseContinuingOperations'],
  netIncome: ['NetIncomeLoss', 'ProfitLoss', 'ProfitLossAttributableToOwnersOfParent'],
  interestExpense: ['InterestExpense', 'InterestExpenseNonoperating', 'InterestExpenseDebt', 'FinanceCosts'],
  opCashflow: ['NetCashProvidedByUsedInOperatingActivities', 'CashFlowsFromUsedInOperatingActivities'],
  capex: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities'],
  sbc: ['ShareBasedCompensation', 'AllocatedShareBasedCompensationExpense'],
  dilutedShares: ['WeightedAverageNumberOfDilutedSharesOutstanding', 'AdjustedWeightedAverageShares'],
  // Balance-sheet lines: a value at the year's end, not over it
  equity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest', 'Equity'],
  cash: ['CashAndCashEquivalentsAtCarryingValue', 'CashAndCashEquivalents'],
  totalAssets: ['Assets'],
  currentAssets: ['AssetsCurrent', 'CurrentAssets'],
  currentLiabilities: ['LiabilitiesCurrent', 'CurrentLiabilities'],
  longTermDebt: ['LongTermDebt', 'LongTermDebtNoncurrent', 'NoncurrentPortionOfNoncurrentBorrowings'],
};
const INSTANT = new Set(['equity', 'cash', 'totalAssets', 'currentAssets', 'currentLiabilities', 'longTermDebt']);

const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 864e5;

/**
 * One line of the statements, by fiscal-year end date.
 *
 * A filing repeats earlier years as comparatives, so a year appears several
 * times. The value kept is from the latest filing (restatements win); the
 * filed date kept is the earliest, which is when the figure first became
 * public.
 */
function lineByYearEnd(taxonomies, tags, instant) {
  const out = new Map();
  for (const tag of tags) {
    for (const facts of taxonomies) {
      const units = facts?.[tag]?.units;
      if (!units) continue;
      // Money in whatever currency it reports; share counts in shares
      const unit = Object.keys(units).find(u => u !== 'pure') || Object.keys(units)[0];
      for (const f of units[unit] || []) {
        if (!ANNUAL_FORMS.has(f.form) || typeof f.val !== 'number' || !f.end) continue;
        if (!instant) {
          // A full year, not a quarter or a year-to-date stub
          if (!f.start) continue;
          const len = days(f.start, f.end);
          if (len < 340 || len > 380) continue;
        }
        const have = out.get(f.end);
        if (have && have.tag !== tag) continue;             // a preferred tag already has this year
        if (!have) out.set(f.end, { val: f.val, filed: f.filed, latest: f.filed, tag, unit });
        else {
          if (f.filed < have.filed) have.filed = f.filed;
          if (f.filed >= have.latest) { have.latest = f.filed; have.val = f.val; }
        }
      }
    }
  }
  return out;
}

/** The SEC's company-facts payload → annual statements, newest first. */
function extractAnnual(json) {
  const taxonomies = [json?.facts?.['us-gaap'], json?.facts?.['ifrs-full']].filter(Boolean);
  if (taxonomies.length === 0) return { years: [], currency: null };
  const lines = {};
  for (const [field, tags] of Object.entries(LINES)) lines[field] = lineByYearEnd(taxonomies, tags, INSTANT.has(field));

  // The income statement defines which years exist
  const ends = [...new Set([...lines.netIncome.keys(), ...lines.revenue.keys()])].sort().reverse();
  // Balance-sheet dates can sit a day or two off the income statement's
  const near = (map, end) => map.get(end) ?? [...map.entries()].find(([d]) => Math.abs(days(d, end)) <= 7)?.[1];

  const years = ends.map(end => {
    const y = { year: parseInt(end.slice(0, 4), 10), endDate: end, filed: null };
    for (const field of Object.keys(LINES)) {
      const f = near(lines[field], end);
      y[field] = f ? f.val : null;
      if (f && (field === 'netIncome' || field === 'revenue') && (!y.filed || f.filed < y.filed)) y.filed = f.filed;
    }
    // Reported as a positive payment; the rest of the code expects an outflow
    if (y.capex != null) y.capex = -Math.abs(y.capex);
    y.totalDebt = y.longTermDebt;
    return y;
  }).filter(y => y.netIncome != null || y.revenue != null);

  const currency = [...lines.revenue.values(), ...lines.netIncome.values()][0]?.unit ?? null;
  return { years, currency, entity: json?.entityName ?? null };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

async function cikFor(symbol) {
  let map = readJson(TICKERS_FILE);
  if (!map || Date.now() - (map.fetchedAt || 0) > TTL) {
    const { data } = await axios.get('https://www.sec.gov/files/company_tickers.json', { headers: headers(), timeout: 20000 });
    map = { fetchedAt: Date.now(), byTicker: {} };
    for (const row of Object.values(data || {})) {
      if (row?.ticker && row.cik_str != null) map.byTicker[String(row.ticker).toUpperCase()] = row.cik_str;
    }
    fs.mkdirSync(path.dirname(TICKERS_FILE), { recursive: true });
    fs.writeFileSync(TICKERS_FILE, JSON.stringify(map));
  }
  return map.byTicker[String(symbol).toUpperCase().replace('.', '-')] ?? null;
}

/**
 * Annual statements for a symbol, via a 30-day file cache.
 *
 * @returns {Promise<{years: object[], currency: string|null, entity?: string}|null>}
 *   null when the source is not configured, the symbol does not file with the
 *   SEC, or the request failed. Never throws: this is an enrichment, and the
 *   scorecard works without it.
 */
async function getAnnual(symbol) {
  if (!configured()) return null;
  const key = String(symbol).toUpperCase();
  // A Canadian listing is a different company from the US ticker of the same name
  if (/\.(TO|V|CN)$/.test(key)) return null;
  const file = path.join(DIR, `${key}.json`);
  const cached = readJson(file);
  if (cached && Date.now() - cached.fetchedAt < TTL) return cached.none ? null : cached;
  try {
    const cik = await cikFor(key);
    if (cik == null) {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ fetchedAt: Date.now(), none: true }));
      return null;
    }
    const url = `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`;
    const { data } = await axios.get(url, { headers: headers(), timeout: 30000 });
    const out = { fetchedAt: Date.now(), cik, ...extractAnnual(data) };
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(out));
    return out;
  } catch (e) {
    console.warn(`⚠️ SEC statements unavailable for ${key}: ${e.message}`);
    return null;
  }
}

module.exports = { configured, getAnnual, extractAnnual };
