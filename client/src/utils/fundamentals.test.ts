import { readFundamentals, QualityResult, CheckStatus } from './fundamentals';
import { computePositionActions, DEFAULT_TRIM_POLICY, TrimPosition } from './trimEngine';
import { ResolvedPosition } from './framework';

const check = (status: CheckStatus, detail?: string) => ({ status, detail: detail ?? null, countsTowardScore: true });
const result = (statuses: Record<string, CheckStatus>, metrics: QualityResult['metrics'] = {}): QualityResult => ({
  checks: Object.fromEntries(Object.entries(statuses).map(([id, s]) => [id, check(s)])),
  metrics,
});

const SOUND = { roic: 'pass', incrementalRoic: 'pass', fcfConversion: 'pass', balanceSheet: 'pass', capitalAllocation: 'warn' } as const;
const POOR = { roic: 'fail', incrementalRoic: 'fail', fcfConversion: 'fail', balanceSheet: 'warn', capitalAllocation: 'pass' } as const;

describe('readFundamentals', () => {
  it('has no opinion on a fund, a failed fetch, or too few answers', () => {
    expect(readFundamentals(undefined)).toBeNull();
    expect(readFundamentals({ excluded: 'etf' })).toBeNull();
    expect(readFundamentals({ error: 'No fundamentals available' })).toBeNull();
    expect(readFundamentals(result({ roic: 'fail', fcfConversion: 'fail', balanceSheet: 'na' }))).toBeNull();
  });

  it('rates the business on the checks about the business, not its price', () => {
    const f = readFundamentals(result({ ...SOUND, valuation: 'fail', reverseDcf: 'fail' }))!;
    expect(f).toMatchObject({ quality: 'strong', passed: 4, failed: 0, counted: 5, valuation: 'stretched' });
  });

  it('calls it weak when half the answers are failures, and names them', () => {
    const f = readFundamentals(result(POOR))!;
    expect(f.quality).toBe('weak');
    expect(f.failing).toEqual(['return on capital', 'returns on new capital', 'cash conversion']);
  });

  it('calls it weak when it neither earns a return nor turns profit into cash, whatever else passes', () => {
    const f = readFundamentals(result({ roic: 'fail', fcfConversion: 'fail', balanceSheet: 'pass', capitalAllocation: 'pass', insiderOwnership: 'pass', moat: 'pass' }))!;
    expect(f.quality).toBe('weak');
  });

  it('reads the price as stretched only when no leg disagrees', () => {
    expect(readFundamentals(result({ ...SOUND, valuation: 'pass', reverseDcf: 'pass' }))!.valuation).toBe('cheap');
    expect(readFundamentals(result({ ...SOUND, valuation: 'fail', reverseDcf: 'warn' }))!.valuation).toBe('stretched');
    expect(readFundamentals(result({ ...SOUND, valuation: 'fail', reverseDcf: 'pass' }))!.valuation).toBe('fair');
    expect(readFundamentals(result({ ...SOUND, valuation: 'na', reverseDcf: 'na' }))!.valuation).toBeNull();
  });

  it('tells getting worse apart from being weak', () => {
    const steady = readFundamentals(result(POOR, { roicSeries: [{ year: 2025, roic: 0.04, nopat: 100 }, { year: 2024, roic: 0.04, nopat: 98 }] }))!;
    expect(steady.quality).toBe('weak');
    expect(steady.deteriorating).toEqual([]);

    const sliding = readFundamentals(result({ ...SOUND, balanceSheet: 'fail' }, {
      roicSeries: [{ year: 2025, roic: 0.10, nopat: 60 }, { year: 2024, roic: 0.14, nopat: 100 }, { year: 2023, roic: 0.19, nopat: 110 }],
      growth: { revenue: -0.12 },
    }))!;
    expect(sliding.deteriorating).toHaveLength(4);
    expect(sliding.deteriorating[0]).toBe('operating profit down 40% in 2025');
    expect(sliding.deteriorating[1]).toBe('return on capital falling three years running (19% → 14% → 10%)');
    expect(sliding.deteriorating[2]).toBe('revenue down 12% year on year');
  });

  it('does not mistake a loss-making company with cash in the bank for one getting worse', () => {
    const f = readFundamentals(result({ ...POOR, balanceSheet: 'fail' }, {
      // Losses on next to no capital: the "return" is large, negative and meaningless
      roicSeries: [{ year: 2025, roic: -4.18, nopat: -30 }, { year: 2024, roic: -1.82, nopat: -20 }, { year: 2023, roic: -1.51, nopat: -15 }],
      netDebt: -100,
    }))!;
    expect(f.quality).toBe('weak');
    expect(f.deteriorating).toEqual([]);
  });
});

describe('fundamentals on the action board', () => {
  const fw = (symbol: string, role: 'Anchor' | 'Speculative'): ResolvedPosition =>
    ({ symbol, sector: 'Tech', role, floorPct: 2, capPct: 20 });
  const filler: TrimPosition = { symbol: 'FILL', shares: 100, marketValue: 90000, totalCost: 90000, sector: 'Filler', type: 's' };
  const held: TrimPosition = { symbol: 'ACME', shares: 100, marketValue: 10000, totalCost: 9000, sector: 'Tech', type: 's' };
  // Turning up off a low: the reversal add
  const turning = { rsi: 38, momentum5: 6, momentum20: -9, macdBullish: true, distanceFromMA50: '-8%', bollingerB: 0.3, aboveEma50Pct: -6, aboveEma200Pct: 4 };
  const weak = readFundamentals(result(POOR))!;
  const sound = readFundamentals(result(SOUND))!;
  const run = (role: 'Anchor' | 'Speculative', fundamentals: typeof weak | null, policy = DEFAULT_TRIM_POLICY) =>
    computePositionActions({
      positions: [held, filler],
      resolved: { ACME: fw('ACME', role) },
      indicators: { ACME: { ...turning, fundamentals } },
      policy,
    }).actions.find(a => a.symbol === 'ACME')!;

  it('sizes an add on a sound business as before', () => {
    const base = run('Anchor', null);
    // Only meaningful if this setup produces an add at all
    expect(base.direction).toBe('add');
    expect(base.amountCAD).toBeGreaterThan(0);
    const a = run('Anchor', sound);
    expect(a.amountCAD).toBe(base.amountCAD);
    expect(a.reasonTag).toBe(base.reasonTag);
  });

  it('holds back an add to an Anchor the scorecard rates weak, and says why', () => {
    const a = run('Anchor', weak);
    expect(a.amountCAD).toBe(0);
    expect(a.reasonTag).toBe('HELD BACK');
    expect(a.add?.informational).toBe('weak-business');
    expect(a.label).toContain('the scorecard rates the business weak');
  });

  it('leaves a Speculative alone, and everything alone when switched off', () => {
    expect(run('Speculative', weak).reasonTag).not.toBe('HELD BACK');
    const off = { ...DEFAULT_TRIM_POLICY, fundamentals: { ...DEFAULT_TRIM_POLICY.fundamentals, enabled: false } };
    expect(run('Anchor', weak, off).amountCAD).toBeGreaterThan(0);
  });
});
