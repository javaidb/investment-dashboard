/**
 * Quality checklist metrics — pure computation, no I/O.
 *
 * Implements the quantitative half of research/quality-checklist.md:
 * ROIC trend, incremental ROIC, FCF conversion, balance sheet strength,
 * buyback record, insider ownership, FCF yield / EV/EBIT, reverse DCF,
 * 200-week MA context and position-size context.
 *
 * Input is the normalized output of extractFundamentals() (Yahoo quoteSummary),
 * qualitative verdicts come from server/data/quality-assessments.json and are
 * merged in buildChecks().
 */

// Yahoo wraps every numeric as { raw, fmt } — a single missed .raw poisons
// downstream math with NaN, so all extraction goes through this helper.
function raw(x) {
  if (x == null) return null;
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  if (typeof x === 'object' && typeof x.raw === 'number' && Number.isFinite(x.raw)) return x.raw;
  return null;
}

// fundamentals-timeseries type names → our per-year field names.
// Sign conventions match Yahoo's statements: capex and repurchase are negative
// (cash out), issuance positive (cash in), interestExpense positive.
const TS_FIELD_MAP = {
  ebit: 'annualEBIT',
  taxExpense: 'annualTaxProvision',
  pretaxIncome: 'annualPretaxIncome',
  netIncome: 'annualNetIncome',
  interestExpense: 'annualInterestExpense',
  opCashflow: 'annualOperatingCashFlow',
  capex: 'annualCapitalExpenditure',
  depreciation: 'annualDepreciationAndAmortization',
  repurchase: 'annualRepurchaseOfCapitalStock',
  issuance: 'annualIssuanceOfCapitalStock',
  totalDebt: 'annualTotalDebt',
  equity: 'annualStockholdersEquity',
  cash: 'annualCashAndCashEquivalents',
  shortTermInvestments: 'annualOtherShortTermInvestments',
  totalAssets: 'annualTotalAssets',
  // Read by the 100-point score: growth, liquidity and dilution
  revenue: 'annualTotalRevenue',
  grossProfit: 'annualGrossProfit',
  currentAssets: 'annualCurrentAssets',
  currentLiabilities: 'annualCurrentLiabilities',
  dilutedShares: 'annualDilutedAverageShares',
  sbc: 'annualStockBasedCompensation',
};

const TS_TYPES = Object.values(TS_FIELD_MAP);

// ts = fetchFundamentalsTimeseries output: { type: { 'YYYY-MM-DD': raw } }
function buildYearsFromTimeseries(ts) {
  if (!ts) return [];
  const dates = new Set();
  for (const key of TS_TYPES) {
    for (const d of Object.keys(ts[key] || {})) dates.add(d);
  }
  return [...dates]
    .sort()
    .reverse()
    .slice(0, 4)
    .map(d => {
      const y = { year: parseInt(d.slice(0, 4), 10), endDate: d };
      for (const [field, key] of Object.entries(TS_FIELD_MAP)) {
        y[field] = ts[key]?.[d] ?? null;
      }
      return y;
    });
}

/**
 * Normalize a quoteSummary result (defaultKeyStatistics, financialData,
 * majorHoldersBreakdown, price, quoteType) + a fundamentals-timeseries result
 * into { years: [...newest-first annual records], current: {...} }.
 */
function extractFundamentals(qs, ts) {
  if (!qs) return null;

  const years = buildYearsFromTimeseries(ts);

  const ks = qs.defaultKeyStatistics || {};
  const fin = qs.financialData || {};
  const price = qs.price || {};
  const holders = qs.majorHoldersBreakdown || {};

  const current = {
    price: raw(price.regularMarketPrice),
    currency: price.currency || null,
    financialCurrency: fin.financialCurrency || null,
    marketCap: raw(price.marketCap) ?? raw(ks.enterpriseValue) ?? null,
    enterpriseValue: raw(ks.enterpriseValue),
    freeCashflow: raw(fin.freeCashflow),
    operatingCashflow: raw(fin.operatingCashflow),
    ebitda: raw(fin.ebitda),
    totalDebt: raw(fin.totalDebt),
    totalCash: raw(fin.totalCash),
    sharesOutstanding: raw(ks.sharesOutstanding),
    sharesShort: raw(ks.sharesShort),
    insidersPercentHeld: raw(holders.insidersPercentHeld) ?? raw(ks.heldPercentInsiders),
    institutionsPercentHeld: raw(holders.institutionsPercentHeld) ?? raw(ks.heldPercentInstitutions),
    quoteType: qs.quoteType?.quoteType || price.quoteType || null,
    shortName: price.shortName || null,
    // Latest year-on-year change, as fractions — read by the action board to
    // tell a business that is weak from one that is getting worse
    revenueGrowth: raw(fin.revenueGrowth),
    earningsGrowth: raw(fin.earningsGrowth),
  };

  return { years, current };
}

// NOPAT = EBIT × (1 − effective tax rate); IC = debt + equity − cash,
// floored at 10% of total assets so cash-rich names don't divide by ~0.
function computeRoicSeries(years) {
  const series = [];
  for (const y of years) {
    if (y.ebit == null || y.equity == null) continue;
    let taxRate = 0.25;
    if (y.taxExpense != null && y.pretaxIncome != null && y.pretaxIncome > 0) {
      taxRate = Math.min(0.35, Math.max(0, y.taxExpense / y.pretaxIncome));
    }
    const nopat = y.ebit * (1 - taxRate);
    const cash = (y.cash || 0) + (y.shortTermInvestments || 0);
    let ic = (y.totalDebt || 0) + y.equity - cash;
    if (y.totalAssets != null && y.totalAssets > 0) {
      ic = Math.max(ic, 0.1 * y.totalAssets);
    }
    if (ic <= 0) continue;
    series.push({ year: y.year, roic: nopat / ic, nopat, investedCapital: ic });
  }
  return series; // newest first (input order preserved)
}

function computeIncrementalRoic(series) {
  if (series.length < 3) return null;
  const newest = series[0];
  const oldest = series[series.length - 1];
  const deltaNopat = newest.nopat - oldest.nopat;
  const deltaIC = newest.investedCapital - oldest.investedCapital;
  return { value: deltaIC !== 0 ? deltaNopat / deltaIC : null, deltaNopat, deltaIC, baseIC: oldest.investedCapital };
}

function computeFcfConversion(years) {
  let sumFcf = 0, sumNi = 0, used = 0;
  for (const y of years) {
    if (y.opCashflow == null || y.netIncome == null) continue;
    sumFcf += y.opCashflow + (y.capex || 0); // capex is negative
    sumNi += y.netIncome;
    used++;
  }
  if (used === 0) return null;
  return { ratio: sumNi > 0 ? sumFcf / sumNi : null, sumFcf, sumNi, yearsUsed: used };
}

function computeBalanceSheet(years, current) {
  const latest = years[0];
  const totalDebt = current.totalDebt ?? latest?.totalDebt ?? null;
  const totalCash = current.totalCash ?? latest?.cash ?? null;
  const netDebt = (totalDebt != null && totalCash != null) ? totalDebt - totalCash : null;

  let interestCoverage = null;
  if (latest?.ebit != null && latest?.interestExpense != null && latest.interestExpense !== 0) {
    interestCoverage = latest.ebit / Math.abs(latest.interestExpense);
  }

  let ebitda = current.ebitda;
  if (ebitda == null && latest?.ebit != null) {
    ebitda = latest.ebit + (latest.depreciation || 0);
  }
  const netDebtToEbitda = (netDebt != null && ebitda != null && ebitda > 0) ? netDebt / ebitda : null;

  return { netDebt, netDebtToEbitda, interestCoverage, hasInterestExpense: latest?.interestExpense != null && latest?.interestExpense !== 0 };
}

/**
 * Buyback record over up to 4 years of cashflow statements, with timing check:
 * were repurchase-year prices reasonable vs the 4-year median close?
 * priceHistory: [{date: 'YYYY-MM-DD', close}] (any order).
 */
function computeBuybackRecord(years, priceHistory, marketCap) {
  const rows = years.filter(y => y.repurchase != null || y.issuance != null);
  if (rows.length === 0) return null;

  let net = 0;
  let repurchaseYears = 0;
  const buybackYearsList = [];
  for (const y of rows) {
    const bought = Math.abs(y.repurchase || 0);
    const issued = Math.abs(y.issuance || 0);
    net += bought - issued;
    if (bought > issued && bought > 0) { repurchaseYears++; buybackYearsList.push(y.year); }
  }

  // Timing: avg close during repurchase years vs median close over the window
  let timingOk = null;
  if (buybackYearsList.length > 0 && Array.isArray(priceHistory) && priceHistory.length > 50) {
    const minYear = Math.min(...rows.map(y => y.year));
    const window = priceHistory.filter(p => {
      const py = parseInt(String(p.date).slice(0, 4), 10);
      return py >= minYear && p.close != null;
    });
    if (window.length > 50) {
      const closes = window.map(p => p.close).sort((a, b) => a - b);
      const median = closes[Math.floor(closes.length / 2)];
      const buybackCloses = window
        .filter(p => buybackYearsList.includes(parseInt(String(p.date).slice(0, 4), 10)))
        .map(p => p.close);
      if (buybackCloses.length > 0 && median > 0) {
        const avgBuybackPrice = buybackCloses.reduce((a, b) => a + b, 0) / buybackCloses.length;
        timingOk = avgBuybackPrice <= 1.1 * median;
      }
    }
  }

  const pctOfMktCapPerYr = (marketCap && marketCap > 0) ? (net / rows.length) / marketCap : null;
  return { netRepurchase: net, repurchaseYears, totalYears: rows.length, timingOk, pctOfMktCapPerYr };
}

function computeValuation(current, latestEbit) {
  const fcfYield = (current.freeCashflow != null && current.marketCap > 0)
    ? current.freeCashflow / current.marketCap : null;
  const evToEbit = (current.enterpriseValue != null && latestEbit != null && latestEbit > 0)
    ? current.enterpriseValue / latestEbit : null;
  return { fcfYield, evToEbit };
}

/**
 * Reverse DCF: solve for the constant 10y FCF growth rate implied by the
 * current price. price = Σ FCFps(1+g)^t/(1+r)^t + terminal (Gordon) value.
 */
function solveImpliedGrowth({ price, fcfPerShare, discountRate = 0.10, years = 10, terminalGrowth = 0.025 }) {
  if (!price || price <= 0 || !fcfPerShare || fcfPerShare <= 0) return null;

  const valueAt = g => {
    let v = 0;
    let fcf = fcfPerShare;
    for (let t = 1; t <= years; t++) {
      fcf *= 1 + g;
      v += fcf / Math.pow(1 + discountRate, t);
    }
    const terminal = (fcf * (1 + terminalGrowth)) / (discountRate - terminalGrowth);
    v += terminal / Math.pow(1 + discountRate, years);
    return v;
  };

  let lo = -0.20, hi = 0.60;
  if (valueAt(hi) < price) return hi; // priced beyond even 60% growth
  if (valueAt(lo) > price) return lo; // cheaper than a shrinking business
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (valueAt(mid) < price) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * 200-week MA from daily history via weekly (ISO week) last-close resample.
 * Returns { ma, weeksUsed, approximate } or null.
 */
function computeWeeklyMA(priceHistory, weeks = 200) {
  if (!Array.isArray(priceHistory) || priceHistory.length === 0) return null;
  const sorted = [...priceHistory]
    .filter(p => p.close != null && p.date)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  if (sorted.length === 0) return null;

  const weekKey = dateStr => {
    // Cache dates may be 'YYYY-MM-DD' or full ISO timestamps — use the day part
    const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00Z');
    const day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day); // ISO week anchor: Thursday
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const week = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
    return `${d.getUTCFullYear()}-${week}`;
  };

  const weekly = [];
  let lastKey = null;
  for (const p of sorted) {
    const key = weekKey(p.date);
    if (key === lastKey) weekly[weekly.length - 1] = p.close;
    else { weekly.push(p.close); lastKey = key; }
  }

  const used = Math.min(weeks, weekly.length);
  if (used < 30) return null;
  const slice = weekly.slice(-used);
  const ma = slice.reduce((a, b) => a + b, 0) / used;
  return { ma, weeksUsed: used, approximate: used < 150 };
}

// ── Scoring ───────────────────────────────────────────────────────────────────

const SCORING = {
  roic: { pass: 'avg ≥ 15% and latest ≥ 12%', warn: 'avg 8–15%, or strong avg but latest < 12%', fail: 'avg < 8%' },
  incrementalRoic: { pass: '≥ 15% on new capital (or returning capital with avg ROIC ≥ 15%)', warn: '8–15%', fail: '< 8% — the compounding engine is dying' },
  fcfConversion: { pass: 'ΣFCF / ΣNI ≥ 0.8 over up to 4y', warn: '0.5–0.8', fail: '< 0.5 — accounting red flag' },
  reinvestmentRunway: { qual: true },
  moat: { qual: true },
  dependencies: { qual: true },
  balanceSheet: { pass: 'net cash, or ND/EBITDA < 1.5 with coverage > 6×', warn: 'ND/EBITDA 1.5–3 or coverage 3–6×', fail: 'ND/EBITDA > 3 or coverage < 3×' },
  maturityWall: { qual: true },
  capitalAllocation: { pass: 'net repurchases in ≥ 2y, bought below peak prices', warn: 'neutral or peak-priced buybacks', fail: 'persistent dilution > 2%/yr of market cap' },
  insiderOwnership: { pass: '≥ 3% held by insiders (≥ 0.5% for megacaps)', warn: '0.5–3%', fail: '< 0.5%' },
  valuation: { pass: 'FCF yield ≥ 4% and EV/EBIT ≤ 20', warn: 'one leg misses', fail: 'FCF yield < 2% and EV/EBIT > 30' },
  reverseDcf: { pass: 'implied 10y growth ≤ 10%', warn: '10–20%', fail: '> 20% — priced for heroics' },
  sentiment: { context: true },
  positionSize: { context: true },
};

const QUAL_ITEM_MAP = {
  reinvestmentRunway: 'reinvestmentRunway',
  moat: 'moat',
  dependencies: 'dependencies',
  maturityWall: 'maturityWall',
};

const STATUS_RANK = { pass: 0, warn: 1, fail: 2 };
const worseOf = (a, b) => {
  if (a === 'na') return b;
  if (b === 'na') return a;
  return STATUS_RANK[a] >= STATUS_RANK[b] ? a : b;
};

const pctStr = v => v == null ? '—' : `${(v * 100).toFixed(1)}%`;

/**
 * Turn computed metrics + qualitative verdicts into the 14 checks and score.
 * metrics: { roicSeries, incrementalRoic, fcfConversion, balanceSheet, buyback,
 *            insidersPercentHeld, marketCap, valuation, impliedGrowth,
 *            wma200, price, off52wHighPct }
 * qualitative: assessments-file entry for this symbol or null.
 */
function buildChecks({ metrics, qualitative, positionWeight }) {
  const checks = {};
  const add = (id, status, value, detail, countsTowardScore = true) => {
    checks[id] = { status, value: value ?? null, detail: detail ?? null, countsTowardScore };
  };

  // 1. ROIC
  const series = metrics.roicSeries || [];
  if (series.length < 2) {
    add('roic', 'na', null, 'Fewer than 2 years of usable statements');
  } else {
    const avg = series.reduce((a, s) => a + s.roic, 0) / series.length;
    const latest = series[0].roic;
    const detail = series.map(s => `${s.year}: ${pctStr(s.roic)}`).join(' · ');
    let status;
    if (avg >= 0.15 && latest >= 0.12) status = 'pass';
    else if (avg >= 0.08 || (avg >= 0.15 && latest < 0.12)) status = 'warn';
    else status = 'fail';
    add('roic', status, `avg ${pctStr(avg)}`, detail);
  }

  // 2. Incremental ROIC
  const inc = metrics.incrementalRoic;
  const avgRoic = series.length ? series.reduce((a, s) => a + s.roic, 0) / series.length : null;
  if (!inc) {
    add('incrementalRoic', 'na', null, 'Fewer than 3 years of statements');
  } else if (inc.deltaIC <= 0) {
    if (avgRoic != null && avgRoic >= 0.15) {
      add('incrementalRoic', 'pass', 'returning capital', `Invested capital shrank while avg ROIC ${pctStr(avgRoic)} — capital returns, engine intact`);
    } else {
      add('incrementalRoic', 'na', null, 'Invested capital shrank — incremental returns not meaningful');
    }
  } else if (Math.abs(inc.deltaIC) < 0.05 * inc.baseIC) {
    add('incrementalRoic', 'na', null, 'No meaningful new capital deployed over the window');
  } else {
    const v = inc.value;
    const status = v >= 0.15 ? 'pass' : v >= 0.08 ? 'warn' : 'fail';
    add('incrementalRoic', status, pctStr(v), `ΔNOPAT ${(inc.deltaNopat / 1e9).toFixed(2)}B on ΔIC ${(inc.deltaIC / 1e9).toFixed(2)}B`);
  }

  // 3. FCF conversion
  const fcf = metrics.fcfConversion;
  if (!fcf) {
    add('fcfConversion', 'na', null, 'Cashflow statements missing');
  } else if (fcf.ratio == null) {
    if (fcf.sumFcf > 0) add('fcfConversion', 'warn', 'NI ≤ 0, FCF > 0', `Cumulative net income ≤ 0 but FCF positive over ${fcf.yearsUsed}y`);
    else add('fcfConversion', 'fail', 'both ≤ 0', `Cumulative FCF and net income both non-positive over ${fcf.yearsUsed}y`);
  } else {
    const r = fcf.ratio;
    const status = r >= 0.8 ? 'pass' : r >= 0.5 ? 'warn' : 'fail';
    add('fcfConversion', status, `${(r * 100).toFixed(0)}%`, `ΣFCF ${(fcf.sumFcf / 1e9).toFixed(2)}B / ΣNI ${(fcf.sumNi / 1e9).toFixed(2)}B over ${fcf.yearsUsed}y`);
  }

  // 4–6, 8. Qualitative items
  const qualItems = qualitative?.items || {};
  for (const [checkId, itemKey] of Object.entries(QUAL_ITEM_MAP)) {
    const item = qualItems[itemKey];
    if (item?.verdict && ['pass', 'warn', 'fail'].includes(item.verdict)) {
      add(checkId, item.verdict, null, item.note || null);
    } else {
      add(checkId, 'na', null, 'No qualitative assessment on file — ask Claude to generate one');
    }
  }

  // 7. Balance sheet
  const bs = metrics.balanceSheet;
  if (!bs || (bs.netDebt == null && bs.interestCoverage == null)) {
    add('balanceSheet', 'na', null, 'No debt data available');
  } else {
    const nd = bs.netDebtToEbitda;
    const cov = bs.interestCoverage;
    const covLeg = !bs.hasInterestExpense ? 'pass' : cov == null ? 'na' : cov > 6 ? 'pass' : cov >= 3 ? 'warn' : 'fail';
    const ndLeg = (bs.netDebt != null && bs.netDebt <= 0) ? 'pass' : nd == null ? 'na' : nd < 1.5 ? 'pass' : nd <= 3 ? 'warn' : 'fail';
    const status = worseOf(ndLeg, covLeg);
    const parts = [];
    if (bs.netDebt != null) parts.push(bs.netDebt <= 0 ? `net cash ${(-bs.netDebt / 1e9).toFixed(1)}B` : `net debt ${(bs.netDebt / 1e9).toFixed(1)}B${nd != null ? ` (${nd.toFixed(1)}× EBITDA)` : ''}`);
    if (bs.hasInterestExpense && cov != null) parts.push(`coverage ${cov.toFixed(1)}×`);
    else if (!bs.hasInterestExpense) parts.push('no interest expense');
    add('balanceSheet', status === 'na' ? 'na' : status, parts[0] || null, parts.join(' · '));
  }

  // 9. Capital allocation — worse of quant buyback record and qual management verdict
  const bb = metrics.buyback;
  let quantStatus = 'na';
  let quantDetail = 'No cashflow history for buyback record';
  if (bb) {
    if (bb.pctOfMktCapPerYr != null && bb.pctOfMktCapPerYr < -0.02) {
      quantStatus = 'fail';
      quantDetail = `Net dilution ${pctStr(-bb.pctOfMktCapPerYr)}/yr of market cap`;
    } else if (bb.repurchaseYears >= 2 && bb.netRepurchase > 0 && bb.timingOk !== false) {
      quantStatus = 'pass';
      quantDetail = `Net repurchases in ${bb.repurchaseYears}/${bb.totalYears}y${bb.timingOk ? ', bought below peak prices' : ''}`;
    } else {
      quantStatus = 'warn';
      quantDetail = bb.timingOk === false
        ? 'Buybacks concentrated at peak prices'
        : `Roughly neutral capital returns (${bb.repurchaseYears}/${bb.totalYears}y net repurchases)`;
    }
  }
  const mgmt = qualItems.management;
  const mgmtStatus = (mgmt?.verdict && ['pass', 'warn', 'fail'].includes(mgmt.verdict)) ? mgmt.verdict : 'na';
  const capStatus = worseOf(quantStatus, mgmtStatus);
  const capDetail = [quantDetail, mgmt?.note ? `Management: ${mgmt.note}` : null].filter(Boolean).join(' · ');
  add('capitalAllocation', capStatus, null, capDetail || null);

  // 10. Insider ownership
  const ins = metrics.insidersPercentHeld;
  if (ins == null) {
    add('insiderOwnership', 'na', null, 'Insider ownership not reported (common for Canadian listings)');
  } else {
    const megacap = metrics.marketCap != null && metrics.marketCap > 200e9;
    const status = ins >= 0.03 || (megacap && ins >= 0.005) ? 'pass' : ins >= 0.005 ? 'warn' : 'fail';
    add('insiderOwnership', status, pctStr(ins), `Insiders hold ${pctStr(ins)}${megacap ? ' (megacap threshold applied)' : ''}`);
  }

  // 11. Valuation
  const val = metrics.valuation;
  if (!val || metrics.currencyMismatch) {
    add('valuation', 'na', null, metrics.currencyMismatch || 'FCF or EBIT not positive');
  } else if (val.fcfYield == null && val.evToEbit == null) {
    add('valuation', 'na', null, 'FCF or EBIT not positive');
  } else {
    const fy = val.fcfYield, ev = val.evToEbit;
    const fyLeg = fy == null ? 'na' : fy >= 0.04 ? 'pass' : fy >= 0.02 ? 'warn' : 'fail';
    const evLeg = ev == null ? 'na' : ev <= 20 ? 'pass' : ev <= 30 ? 'warn' : 'fail';
    // Fail only when every available leg fails; pass only when every available
    // leg passes; anything mixed is a warn
    const legs = [fyLeg, evLeg].filter(l => l !== 'na');
    const status = legs.every(l => l === 'pass') ? 'pass'
      : legs.every(l => l === 'fail') ? 'fail'
      : 'warn';
    const parts = [];
    if (fy != null) parts.push(`FCF yield ${pctStr(fy)}`);
    if (ev != null) parts.push(`EV/EBIT ${ev.toFixed(1)}`);
    add('valuation', status, parts[0] || null, parts.join(' · '));
  }

  // 12. Reverse DCF
  const g = metrics.impliedGrowth;
  if (g == null || metrics.currencyMismatch) {
    add('reverseDcf', 'na', null, metrics.currencyMismatch || 'FCF per share not positive');
  } else {
    const status = g <= 0.10 ? 'pass' : g <= 0.20 ? 'warn' : 'fail';
    add('reverseDcf', status, pctStr(g), `Price implies ${pctStr(g)}/yr FCF growth for 10y (10% discount, 2.5% terminal)`);
  }

  // 13. Sentiment (context, non-scored)
  const wma = metrics.wma200;
  const off = metrics.off52wHighPct;
  if (wma?.ma != null && metrics.price != null) {
    const distPct = (metrics.price - wma.ma) / wma.ma;
    const belowMA = metrics.price < wma.ma;
    const deepOffHigh = off != null && off <= -0.20;
    const euphoric = off != null && off >= -0.05 && distPct > 0.5;
    const status = (belowMA || deepOffHigh) ? 'pass' : euphoric ? 'warn' : 'na';
    const detail = `${distPct >= 0 ? '+' : ''}${(distPct * 100).toFixed(0)}% vs 200w MA${wma.approximate ? ` (~${wma.weeksUsed}w only)` : ''}${off != null ? ` · ${(off * 100).toFixed(0)}% off 52w high` : ''}`;
    add('sentiment', status, null, detail, false);
  } else {
    add('sentiment', 'na', null, 'Insufficient price history', false);
  }

  // 14. Position size (context, non-scored)
  if (positionWeight != null) {
    const status = positionWeight <= 0.10 ? 'pass' : positionWeight <= 0.15 ? 'warn' : 'fail';
    add('positionSize', status, pctStr(positionWeight), `${pctStr(positionWeight)} of portfolio — sized to survive a 40% drawdown?`, false);
  } else {
    add('positionSize', 'na', null, 'Weight not supplied', false);
  }

  // Score over scored, non-na checks
  let passed = 0, warned = 0, failed = 0, total = 0;
  for (const c of Object.values(checks)) {
    if (!c.countsTowardScore || c.status === 'na') continue;
    total++;
    if (c.status === 'pass') passed++;
    else if (c.status === 'warn') warned++;
    else failed++;
  }

  return { checks, score: { passed, warned, failed, total } };
}

module.exports = {
  raw,
  TS_TYPES,
  extractFundamentals,
  computeRoicSeries,
  computeIncrementalRoic,
  computeFcfConversion,
  computeBalanceSheet,
  computeBuybackRecord,
  computeValuation,
  solveImpliedGrowth,
  computeWeeklyMA,
  buildChecks,
  SCORING,
};
