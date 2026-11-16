import {
  computePositionActions, DEFAULT_TRIM_POLICY, withLongTermApproach, isLongTermApproach, TrimIndicators, TrimPolicy, TrimPosition,
} from './trimEngine';
import { ResolvedPosition } from './framework';
import { readFundamentals, QualityResult, CheckStatus, FundamentalsReading } from './fundamentals';
import { applyLimits } from '../data/portfolio-framework';

// The rest of the sleeve sits in one made-up sector
applyLimits({ sectorCapPct: null });

const P = DEFAULT_TRIM_POLICY;
const LT = withLongTermApproach(P);

const result = (statuses: Record<string, CheckStatus>, metrics: QualityResult['metrics'] = {}): QualityResult => ({
  checks: Object.fromEntries(Object.entries(statuses).map(([id, s]) => [id, { status: s, detail: null, countsTowardScore: true }])),
  metrics,
});
const SOUND = { roic: 'pass', incrementalRoic: 'pass', fcfConversion: 'pass', balanceSheet: 'pass', capitalAllocation: 'warn' } as const;
const sound = readFundamentals(result(SOUND))!;
const rich = readFundamentals(result({ ...SOUND, valuation: 'fail', reverseDcf: 'fail' }, { fcfYield: 0.01, evToEbit: 45 }))!;
const worsening = readFundamentals(result({ ...SOUND, balanceSheet: 'fail' }, {
  roicSeries: [{ year: 2025, roic: 0.10, nopat: 60 }, { year: 2024, roic: 0.14, nopat: 100 }, { year: 2023, roic: 0.19, nopat: 110 }],
  netDebt: 500,
}))!;

const fw = (role: 'Anchor' | 'Speculative'): ResolvedPosition => ({ symbol: 'ACME', sector: 'Tech', role, floorPct: 2, capPct: 20 });
const filler: TrimPosition = { symbol: 'FILL', shares: 100, marketValue: 90000, totalCost: 90000, sector: 'Other', type: 's' };
const held = (totalCost: number): TrimPosition => ({ symbol: 'ACME', shares: 100, marketValue: 10000, totalCost, sector: 'Tech', type: 's' });
// Turning up off a low: the reversal add
const turning: TrimIndicators = { rsi: 38, momentum5: 6, momentum20: -9, macdBullish: true, distanceFromMA50: '-8%', bollingerB: 0.3, aboveEma50Pct: -6, aboveEma200Pct: 4 };
// Overbought on three counts: the "ran hot" trim
const hot: TrimIndicators = { rsi: 81, momentum5: 15, distanceFromMA50: '23%', bollingerB: 1.1 };

const run = (o: { ind?: TrimIndicators; f?: FundamentalsReading | null; cost?: number; role?: 'Anchor' | 'Speculative'; policy?: TrimPolicy }) =>
  computePositionActions({
    positions: [held(o.cost ?? 8000), filler], resolved: { ACME: fw(o.role ?? 'Anchor') },
    indicators: { ACME: { ...(o.ind ?? {}), fundamentals: o.f ?? null } }, policy: o.policy ?? P,
  }).actions.find(a => a.symbol === 'ACME')!;

describe('reading the price', () => {
  it('does not call a company with no earnings stretched — it cannot be valued that way', () => {
    const lossMaker = readFundamentals(result({ ...SOUND, valuation: 'fail' }, { fcfYield: -0.15, evToEbit: null }))!;
    expect(lossMaker.valuation).toBeNull();
    expect(rich.valuation).toBe('stretched');
    expect(rich.clearlyRich).toBe(true);
  });

  it('does not act on one borderline multiple beside a negative cash-flow yield', () => {
    // Heavy investment makes the cash-flow yield negative; only the earnings multiple can speak
    const investing = readFundamentals(result({ ...SOUND, valuation: 'fail', reverseDcf: 'na' }, { fcfYield: -0.012, evToEbit: 30.9 }))!;
    expect(investing.valuation).toBe('stretched');
    expect(investing.clearlyRich).toBe(false);
    expect(run({ f: investing }).reasonTag).not.toBe('RICH');
  });
});

describe('trimming on value, not on the chart', () => {
  it('proposes taking some off a position in profit whose price is stretched', () => {
    const a = run({ f: rich });
    expect(a.direction).toBe('trim');
    expect(a.reasonTag).toBe('RICH');
    expect(a.amountCAD).toBeCloseTo(10000 * (P.fundamentals.richTrimPct / 100));
  });

  it('does not when the position is under water, or the price is fair', () => {
    expect(run({ f: rich, cost: 12000, policy: { ...P, neverSellAtALoss: false } }).direction).not.toBe('trim');
    expect(run({ f: sound }).direction).toBe('hold');
  });
});

describe('reducing when the business gets worse', () => {
  it('proposes a reduction whatever the price is doing, and says what changed', () => {
    const a = run({ f: worsening, cost: 12000, policy: { ...P, neverSellAtALoss: false } });
    expect(a.direction).toBe('trim');
    expect(a.reasonTag).toBe('DETERIORATING');
    expect(a.amountCAD).toBeCloseTo(10000 * (P.fundamentals.deterioratingTrimPct / 100));
    expect(a.label).toContain('operating profit down 40% in 2025');
  });

  it('needs more than one sign', () => {
    const oneSign = { ...worsening, deteriorating: worsening.deteriorating.slice(0, 1) };
    expect(run({ f: oneSign }).reasonTag).not.toBe('DETERIORATING');
  });
});

describe('every add answers to the business first', () => {
  const base = run({ ind: turning, f: sound, cost: 9000 });
  it('starts from a real add on a sound business', () => {
    expect(base.direction).toBe('add');
    expect(base.amountCAD).toBeGreaterThan(0);
  });

  it('is held back while the price is stretched, in either tier', () => {
    for (const role of ['Anchor', 'Speculative'] as const) {
      const a = run({ ind: turning, f: rich, cost: 12000, role });
      expect(a.amountCAD).toBe(0);
      expect(a.label).toContain('the price is stretched against the business');
    }
  });

  it('is held back while the business is getting worse', () => {
    const off = { ...P, fundamentals: { ...P.fundamentals, reduceWhenDeteriorating: false } };
    const a = run({ ind: turning, f: worsening, cost: 12000, policy: off });
    expect(a.amountCAD).toBe(0);
    expect(a.label).toContain('the business is getting worse');
  });
});

describe('the long-term approach as a set of rules', () => {
  it('reports whether it is in force', () => {
    expect(isLongTermApproach(P)).toBe(false);
    expect(isLongTermApproach(LT)).toBe(true);
    expect(isLongTermApproach({ ...LT, neverSellAtALoss: true })).toBe(false);
  });

  it('keeps every setting it does not name', () => {
    const mine = { ...P, minTradeCAD: 777, cooldownDays: 12 };
    expect(withLongTermApproach(mine)).toMatchObject({ minTradeCAD: 777, cooldownDays: 12 });
  });

  it('no longer sells because the price ran', () => {
    expect(run({ ind: hot, f: sound }).reasonTag).toBe('RAN HOT');
    const a = run({ ind: hot, f: sound, policy: LT });
    expect(a.direction).toBe('hold');
  });

  it('no longer holds because the price fell', () => {
    // Getting worse and under water: blocked by the loss rule before, proposed now
    expect(run({ f: worsening, cost: 12000 }).direction).toBe('hold');
    expect(run({ f: worsening, cost: 12000, policy: LT }).direction).toBe('trim');
  });

  it('gates growth-tier adds on quality too', () => {
    const weak = readFundamentals(result({ roic: 'fail', incrementalRoic: 'fail', fcfConversion: 'fail', balanceSheet: 'warn', capitalAllocation: 'pass' }))!;
    expect(run({ ind: turning, f: weak, cost: 9000, role: 'Speculative' }).amountCAD).toBeGreaterThan(0);
    expect(run({ ind: turning, f: weak, cost: 9000, role: 'Speculative', policy: LT }).amountCAD).toBe(0);
  });
});
