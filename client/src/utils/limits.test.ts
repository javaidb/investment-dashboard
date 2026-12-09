import { applyLimits, DEFAULT_LIMITS, LIMITS, ROLE_TIERS, TOTAL_POSITION_CAP, SECTOR_POLICIES } from '../data/portfolio-framework';
import * as fwData from '../data/portfolio-framework';
import { resolveFramework, ResolvedPosition } from './framework';
import { computePositionActions, computeTrimCandidates, DEFAULT_TRIM_POLICY, TrimIndicators, TrimPosition } from './trimEngine';

afterEach(() => { applyLimits(); });

describe('the default portfolio limits', () => {
  it('are core-and-satellite: 70% core, 20% growth, positions of 1–5%, none past 8%', () => {
    expect(DEFAULT_LIMITS).toMatchObject({
      core: { floor: 1, cap: 5, sleeveFloor: 70 },
      growth: { floor: 1, cap: 5, sleeveCap: 20 },
      ceilingPct: 8, sectorCapPct: 25, minPositions: 15, maxPositions: 25,
      cash: { minPct: 5, maxPct: 15 },
    });
    // Anchor is the core tier, Speculative the growth tier
    expect(ROLE_TIERS.Anchor.position).toEqual({ floor: 1, cap: 5 });
    expect(ROLE_TIERS.Anchor.sleeve).toEqual({ floor: 70 });
    expect(ROLE_TIERS.Speculative.position).toEqual({ floor: 1, cap: 5 });
    expect(ROLE_TIERS.Speculative.sleeve).toEqual({ cap: 20 });
    expect(TOTAL_POSITION_CAP).toBe(25);
  });

  it('carry no hand-set sector cap above the default', () => {
    const over = Object.entries(SECTOR_POLICIES).filter(([, p]) => p.cap != null && p.cap > 25);
    expect(over).toEqual([]);
  });
});

describe('your own limits', () => {
  it('replace only what you changed, in the objects every view reads', () => {
    applyLimits({ core: { cap: 10 }, growth: { sleeveCap: 30 }, maxPositions: 30 });
    expect(ROLE_TIERS.Anchor.position).toEqual({ floor: 1, cap: 10 });
    expect(ROLE_TIERS.Speculative.sleeve).toEqual({ cap: 30 });
    expect(fwData.TOTAL_POSITION_CAP).toBe(30);
    expect(LIMITS.ceilingPct).toBe(8);
  });

  it('flow through to a position, and a position’s own cap still wins', () => {
    applyLimits({ core: { cap: 10 }, ceilingPct: 12 });
    // Give the position its role here rather than relying on the gitignored position seeds
    const msft = { role: 'Anchor', sector: 'Tech' };
    expect(resolveFramework('MSFT', { MSFT: msft } as any)).toMatchObject({ role: 'Anchor', floorPct: 1, capPct: 10, ceilingPct: 12 });
    expect(resolveFramework('MSFT', { MSFT: { ...msft, capPct: 6 } } as any)).toMatchObject({ capPct: 6, ceilingPct: 12 });
  });

  it('go back to the defaults when cleared', () => {
    applyLimits({ core: { cap: 10 } });
    applyLimits();
    expect(ROLE_TIERS.Anchor.position.cap).toBe(5);
  });
});

const anchor = (symbol: string, sector = 'Tech'): ResolvedPosition => resolveFramework(symbol, { [symbol]: { role: 'Anchor', sector } } as any)!;
const pos = (symbol: string, marketValue: number, sector: string, totalCost = marketValue * 0.8): TrimPosition =>
  ({ symbol, shares: 100, marketValue, totalCost, sector, type: 's' });

describe('limits on the board', () => {
  const DECIDE = { ...DEFAULT_TRIM_POLICY, bands: { ...DEFAULT_TRIM_POLICY.bands, decide: true }, maxTrimPctOfPosition: 100 };

  it('caps a sector you never set a cap for at the default', () => {
    // A made-up sector at 40% of the sleeve: $15,000 over the 25% default
    const input = {
      positions: [pos('AAA', 20000, 'Widgets'), pos('BBB', 20000, 'Widgets'), pos('FILL', 60000, 'Other', 60000)],
      resolved: { AAA: anchor('AAA', 'Widgets'), BBB: anchor('BBB', 'Widgets') },
      policy: DECIDE,
    };
    const hit = computeTrimCandidates(input).candidates.filter(c => c.sectorOverCap?.sector === 'Widgets');
    expect(hit).toHaveLength(2);
    expect(hit[0].sectorOverCap).toMatchObject({ cap: 25, sectorPct: 40 });

    applyLimits({ sectorCapPct: null });
    expect(computeTrimCandidates(input).candidates.filter(c => c.trigger === 'sector-cap')).toHaveLength(0);
  });

  it('says so when a position is past the ceiling for any one stock', () => {
    applyLimits({ sectorCapPct: null });
    const { candidates } = computeTrimCandidates({
      positions: [pos('MSFT', 10000, 'Tech'), pos('FILL', 90000, 'Other', 90000)],
      resolved: { MSFT: anchor('MSFT') },
      policy: DECIDE,
    });
    expect(candidates[0].reasons[0]).toBe('10.0% vs 5% cap — past the 8% ceiling for any one stock');
  });
});

describe('the ceiling for any one stock', () => {
  const turning: TrimIndicators = { rsi: 38, momentum5: 6, momentum20: -9, macdBullish: true, distanceFromMA50: '-8%', bollingerB: 0.3, aboveEma50Pct: -6, aboveEma200Pct: 4 };
  const run = (marketValue: number, ceilingPct?: number) => {
    applyLimits({ sectorCapPct: null });
    return computePositionActions({
      positions: [pos('ACME', marketValue, 'Tech', marketValue * 0.9), pos('FILL', 100000 - marketValue, 'Other', 100000 - marketValue)],
      resolved: { ACME: { symbol: 'ACME', sector: 'Tech', role: 'Anchor', floorPct: 1, capPct: 5, ceilingPct } },
      indicators: { ACME: turning },
    }).actions.find(a => a.symbol === 'ACME')!;
  };

  it('shrinks an add over the cap but under the ceiling', () => {
    const a = run(6000, 8);
    expect(a.direction).toBe('add');
    expect(a.amountCAD).toBeGreaterThan(0);
    expect(a.add?.adjustments?.join(' ')).toContain('against its 5% cap');
  });

  it('sizes no add at or past the ceiling, and says why', () => {
    const a = run(9900, 8);
    expect(a.amountCAD).toBe(0);
    expect(a.reasonTag).toBe('AT CEILING');
    expect(a.label).toContain('already 9.9% of the sleeve, at or past the 8% ceiling for any one stock');
  });

  it('does nothing where no ceiling is set', () => {
    expect(run(9900).amountCAD).toBeGreaterThan(0);
  });
});

describe('the cash reserve', () => {
  // Turning up off a low: the reversal add
  const turning: TrimIndicators = { rsi: 38, momentum5: 6, momentum20: -9, macdBullish: true, distanceFromMA50: '-8%', bollingerB: 0.3, aboveEma50Pct: -6, aboveEma200Pct: 4 };
  const fw: ResolvedPosition = { symbol: 'ACME', sector: 'Tech', role: 'Anchor', floorPct: 2, capPct: 20 };
  const run = (cash?: { balanceCAD: number; minPct: number } | null) => {
    applyLimits({ sectorCapPct: null });
    return computePositionActions({
      positions: [pos('ACME', 10000, 'Tech', 9000), pos('FILL', 90000, 'Other', 90000)],
      resolved: { ACME: fw }, indicators: { ACME: turning }, cash,
    });
  };
  const base = run().actions.find(a => a.symbol === 'ACME')!;

  it('changes nothing when cash is not known', () => {
    expect(base.direction).toBe('add');
    expect(base.amountCAD).toBeGreaterThan(0);
    expect(run().cash).toBeUndefined();
    expect(run(null).actions.find(a => a.symbol === 'ACME')!.amountCAD).toBe(base.amountCAD);
  });

  it('leaves adds alone when there is cash to spare above the reserve', () => {
    // $20,000 against a $100,000 sleeve: 16.7%, with $14,000 free above 5%
    const b = run({ balanceCAD: 20000, minPct: 5 });
    expect(b.cash).toMatchObject({ balanceCAD: 20000, reserveCAD: 6000, freeCAD: 14000 });
    expect(b.cash!.pct).toBeCloseTo(16.67, 1);
    expect(b.actions.find(a => a.symbol === 'ACME')!.amountCAD).toBe(base.amountCAD);
  });

  it('scales adds down to what is free above the reserve', () => {
    // $5,800 in cash: the reserve is $5,290, so $510 is free
    const b = run({ balanceCAD: 5800, minPct: 5 });
    const a = b.actions.find(x => x.symbol === 'ACME')!;
    expect(b.cash!.freeCAD).toBeCloseTo(510);
    expect(a.amountCAD).toBeCloseTo(510);
    expect(a.points!.find(p => p.k === 'Cash')!.v).toContain('is the 5% reserve');
  });

  it('sizes no add at all while cash is under its reserve', () => {
    const a = run({ balanceCAD: 2000, minPct: 5 }).actions.find(x => x.symbol === 'ACME')!;
    expect(a.amountCAD).toBe(0);
    expect(a.points!.find(p => p.k === 'Cash')!.v).toContain('nothing is free');
  });
});
