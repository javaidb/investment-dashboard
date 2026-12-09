/**
 * What the Quality Scorecard says about a business, in the three terms the
 * action board acts on.
 *
 * The scorecard (`POST /api/quality/batch`) answers twelve questions about a
 * company. The board does not need twelve answers; it needs to know:
 *
 *  - Is this a business worth owning more of?        → `quality`
 *  - Is the price already paying for a lot?          → `valuation`
 *  - Is the business getting worse, not just weak?   → `deteriorating`
 *
 * Kept apart on purpose. Quality and valuation are different questions — a
 * fine business at a silly price and a poor one at a fair price call for
 * different things — and "weak" is a standing fact where "deteriorating" is a
 * change, which is the only one of the three that can argue for selling.
 *
 * Read off the scorecard's own verdicts rather than re-deriving thresholds, so
 * the board and the Fundamentals page cannot disagree about a company.
 */

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'na';

/** One symbol's entry in `POST /api/quality/batch` — only what is read here. */
/** The 100-point investment score, as `server/utils/quality-score.js` returns it. */
export interface Score100 {
  /** Points earned, out of the points that could be scored. */
  earned: number;
  available: number;
  /** That share, on a 0–100 scale. */
  scaled: number | null;
  /** null when too little could be scored to band. */
  band: string | null;
  bandNote: string | null;
  parts: { key: string; label: string; max: number; earned: number; available: number }[];
  items: { part: string; id: string; label: string; max: number; points: number | null; basis: string }[];
  unscored: { label: string; max: number; reason: string }[];
  concerns: string[];
  historyYears: number;
  source: string | null;
}

export interface QualityResult {
  excluded?: string;
  error?: string;
  score100?: Score100;
  checks?: Record<string, { status: CheckStatus; value?: string | null; detail?: string | null; countsTowardScore?: boolean }>;
  metrics?: {
    /** Newest year first. */
    roicSeries?: { year: number; roic: number; nopat: number }[];
    /** Negative means net cash. */
    netDebt?: number | null;
    netDebtToEbitda?: number | null;
    interestCoverage?: number | null;
    fcfYield?: number | null;
    evToEbit?: number | null;
    /** Latest year-on-year change, as a fraction. Absent on older cache entries. */
    growth?: { revenue?: number | null; earnings?: number | null } | null;
  };
}

export interface FundamentalsReading {
  /** Checks about the business itself, not its price. */
  passed: number;
  failed: number;
  counted: number;
  quality: 'strong' | 'adequate' | 'weak';
  /** The failing business checks, named. */
  failing: string[];
  /** null when neither valuation check could be computed. */
  valuation: 'cheap' | 'fair' | 'stretched' | null;
  /**
   * Stretched on at least two independent readings, with none disagreeing.
   * The bar for acting on price: one borderline multiple is not it.
   */
  clearlyRich?: boolean;
  valuationNote?: string;
  /** Signs the business is getting worse, each in words. */
  deteriorating: string[];
  /** The 100-point score, when the server sent one. */
  score?: Score100;
}

/** The checks that are about price. Everything else scored is about the business. */
const PRICE_CHECKS = ['valuation', 'reverseDcf'];

const CHECK_NAME: Record<string, string> = {
  roic: 'return on capital',
  incrementalRoic: 'returns on new capital',
  fcfConversion: 'cash conversion',
  reinvestmentRunway: 'reinvestment runway',
  moat: 'moat',
  dependencies: 'dependencies',
  balanceSheet: 'balance sheet',
  maturityWall: 'debt maturities',
  capitalAllocation: 'capital allocation',
  insiderOwnership: 'insider ownership',
};

/** Fewer answered questions than this is not a view of the business. */
export const MIN_CHECKS = 3;
/** A fall in operating profit this large, year on year, is a change worth naming. */
const PROFIT_DROP_PCT = 20;
const REVENUE_DROP_PCT = 5;
/** Points of return on capital lost over three straight falling years. */
const ROIC_SLIDE_PTS = 5;

const pct = (v: number) => `${Math.abs(v * 100).toFixed(0)}%`;

/**
 * @returns null when there is nothing to read — a fund, a crypto asset, a
 *   failed fetch, or too few answered checks. Null means "no opinion", and the
 *   board treats it as such: nothing is gated on evidence that is not there.
 */
export function readFundamentals(q: QualityResult | null | undefined): FundamentalsReading | null {
  if (!q || q.excluded || q.error || !q.checks) return null;

  const business = Object.entries(q.checks)
    .filter(([id, c]) => c.countsTowardScore !== false && c.status !== 'na' && !PRICE_CHECKS.includes(id));
  if (business.length < MIN_CHECKS) return null;
  const passed = business.filter(([, c]) => c.status === 'pass').length;
  const failedIds = business.filter(([, c]) => c.status === 'fail').map(([id]) => id);
  const counted = business.length;

  // Weak: half the answers are failures, or the two that say whether it earns
  // money and whether that money is real both fail.
  const weak = failedIds.length * 2 >= counted
    || (failedIds.includes('roic') && failedIds.includes('fcfConversion'));
  const strong = failedIds.length === 0 && passed * 2 >= counted;

  // ── price ────────────────────────────────────────────────────────────────
  // Each leg has to be able to say something. A negative cash-flow yield or a
  // negative earnings multiple fails the scorecard's check by arithmetic: that
  // is "cannot be valued this way", not "expensive", and is left out.
  const m = q.metrics ?? {};
  const legs: CheckStatus[] = [];
  if (m.fcfYield != null || m.evToEbit != null) {
    if (m.fcfYield != null && m.fcfYield > 0) legs.push(m.fcfYield >= 0.04 ? 'pass' : m.fcfYield >= 0.02 ? 'warn' : 'fail');
    if (m.evToEbit != null && m.evToEbit > 0) legs.push(m.evToEbit <= 20 ? 'pass' : m.evToEbit <= 30 ? 'warn' : 'fail');
  } else if (q.checks.valuation && q.checks.valuation.status !== 'na') {
    legs.push(q.checks.valuation.status);
  }
  if (q.checks.reverseDcf && q.checks.reverseDcf.status !== 'na') legs.push(q.checks.reverseDcf.status);
  const valuation: FundamentalsReading['valuation'] = legs.length === 0 ? null
    : legs.every(l => l === 'pass') ? 'cheap'
    // Every leg leans expensive and at least one says so outright
    : legs.includes('fail') && !legs.includes('pass') ? 'stretched'
    : 'fair';
  // Enough to act on: at least two independent readings, and all of them fail
  const clearlyRich = legs.length >= 2 && legs.every(l => l === 'fail');
  const valuationNote = legs.length === 0 ? undefined : (PRICE_CHECKS
    .map(id => q.checks![id])
    .filter(c => c && c.status !== 'na' && c.detail)
    .map(c => c!.detail as string)
    .join('; ') || undefined);

  // ── getting worse ────────────────────────────────────────────────────────
  const deteriorating: string[] = [];
  const s = q.metrics?.roicSeries ?? [];
  if (s.length >= 2 && s[1].nopat > 0) {
    if (s[0].nopat <= 0) deteriorating.push(`operating profit turned to a loss in ${s[0].year}`);
    else {
      const change = s[0].nopat / s[1].nopat - 1;
      if (change * 100 <= -PROFIT_DROP_PCT) deteriorating.push(`operating profit down ${pct(change)} in ${s[0].year}`);
    }
  } else if (s.length < 2 && q.metrics?.growth?.earnings != null && q.metrics.growth.earnings * 100 <= -PROFIT_DROP_PCT) {
    deteriorating.push(`earnings down ${pct(q.metrics.growth.earnings)} year on year`);
  }
  // Only from a business that was earning a return to begin with. A company
  // still making losses has a return on capital that is negative and often
  // meaningless (tiny or negative capital), and "falling" says nothing there.
  if (s.length >= 3 && s[2].roic > 0 && s[0].roic < s[1].roic && s[1].roic < s[2].roic
    && (s[2].roic - s[0].roic) * 100 >= ROIC_SLIDE_PTS) {
    const signed = (v: number) => `${(v * 100).toFixed(0)}%`;
    deteriorating.push(`return on capital falling three years running (${signed(s[2].roic)} → ${signed(s[1].roic)} → ${signed(s[0].roic)})`);
  }
  const rev = q.metrics?.growth?.revenue;
  if (rev != null && rev * 100 <= -REVENUE_DROP_PCT) deteriorating.push(`revenue down ${pct(rev)} year on year`);
  // Debt, not burn: a company with net cash fails the scorecard's coverage
  // test whenever it is loss-making, and that is not a stretched balance sheet
  const netCash = q.metrics?.netDebt != null && q.metrics.netDebt <= 0;
  if (q.checks.balanceSheet?.status === 'fail' && !netCash) {
    deteriorating.push(`balance sheet stretched${q.checks.balanceSheet.detail ? ` (${q.checks.balanceSheet.detail})` : ''}`);
  }

  return {
    passed,
    failed: failedIds.length,
    counted,
    quality: weak ? 'weak' : strong ? 'strong' : 'adequate',
    failing: failedIds.map(id => CHECK_NAME[id] ?? id),
    valuation,
    clearlyRich,
    valuationNote,
    deteriorating,
    score: q.score100,
  };
}

/** The score in a sentence: the number, what it rests on, and what it leaves out. */
export function scoreNote(s: Score100): string {
  return `${s.scaled ?? '—'} of 100${s.band ? ` — ${s.band}` : ''}, from ${s.earned} of the ${s.available} points that could be scored`
    + (s.unscored.length ? `; ${100 - s.available} points have no data behind them` : '')
    + (s.bandNote ? ` (${s.bandNote})` : '')
    + (s.concerns.length ? `. Concerns: ${s.concerns.join('; ')}` : '');
}

/** One line for a row: what the scorecard says, and why. */
export function fundamentalsNote(f: FundamentalsReading): string {
  return (f.score ? `Score ${scoreNote(f.score)}. ` : '') + `${f.quality} — ${f.passed} of ${f.counted} checks on the business pass`
    + (f.failing.length ? `; fails ${f.failing.join(', ')}` : '')
    + (f.valuation ? `. Price: ${f.valuation}${f.valuationNote ? ` (${f.valuationNote})` : ''}` : '')
    + (f.deteriorating.length ? `. Getting worse: ${f.deteriorating.join('; ')}` : '');
}
