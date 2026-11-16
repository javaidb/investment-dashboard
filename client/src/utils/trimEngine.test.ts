import {
  computeTrimCandidates, computePositionActions, computeEntryCandidates,
  DEFAULT_TRIM_POLICY, LADDER_PRESETS,
  TrimPosition, RecentTrim, dipHistoryVerdict,
} from './trimEngine';

/**
 * The shipped default is the 2x/3x/5x ladder firing only once a run stalls.
 * Tests of ladder *mechanics* pin an explicit scheme instead, so they keep
 * testing the mechanism rather than whichever preset is currently default.
 */
const STEADY_NOW = {
  ladder: { ...LADDER_PRESETS.steady, preset: 'steady' as const, enabled: true, fireOn: 'level' as const },
};
const FIRE_NOW = { ladder: { ...DEFAULT_TRIM_POLICY.ladder, fireOn: 'level' as const } };
import { ResolvedPosition } from './framework';
import { applyLimits, SECTOR_POLICIES } from '../data/portfolio-framework';

/**
 * These suites describe the engine with bands allowed to decide a trade: over
 * a cap is a trim by itself, an Anchor under its floor is protected, an add at
 * its cap gets no size. That is no longer the shipped default — see
 * `policy.bands` — and the default is covered in bands.test.ts. Pinned here so
 * every band rule keeps being tested exactly as it was.
 */
DEFAULT_TRIM_POLICY.bands.decide = true;
// Likewise the 25% default for a sector with no cap of its own: these suites
// park the rest of the sleeve in one made-up sector. Covered in limits.test.ts.
applyLimits({ sectorCapPct: null });
// …and the hand-set Tech cap these suites were written against
SECTOR_POLICIES.Tech.cap = 35;

const anchor = (symbol: string, extra: Partial<ResolvedPosition> = {}): ResolvedPosition => ({
  symbol, sector: 'Tech', role: 'Anchor', floorPct: 8, capPct: 15, ...extra,
});

/** A wide cap, so structural rules stay quiet and a trigger can be tested alone. */
const plain = (symbol: string, extra: Partial<ResolvedPosition> = {}): ResolvedPosition => ({
  symbol, sector: 'Tech', role: 'Speculative', floorPct: 0, capPct: 90, ...extra,
});

/** A position worth `marketValue` sitting on `gainPct` of unrealized gain. */
const atGain = (symbol: string, marketValue: number, gainPct: number): TrimPosition => ({
  symbol, shares: 100, marketValue, totalCost: marketValue / (1 + gainPct / 100),
  sector: 'Tech', type: 's',
});

const booked = (maxRealizedGainPct: number | null): RecentTrim => ({
  lastTrimDate: null, daysAgo: null, trimCount: 0,
  lastTrimShares: 0, lastTrimProceedsCAD: 0, lastTrimPctOfPosition: 0,
  totalSharesSold: 0, totalProceedsCAD: 0, realizedPnLCAD: 0, closedOut: false,
  epoch: { startDate: '2026-01-01', sellCount: maxRealizedGainPct == null ? 0 : 1, maxRealizedGainPct },
});

const pos = (symbol: string, marketValue: number, extra: Partial<TrimPosition> = {}): TrimPosition => ({
  symbol, shares: 100, marketValue, totalCost: marketValue, sector: 'Tech', type: 's', ...extra,
});

/** Filler so the sleeve is a round 100k and percentages read as dollars/1000. */
// In a sector of its own, with no cap: the filler must not put the sector under
// test over a cap that the test never mentioned.
const filler = pos('FILL', 100000, { sector: 'Filler' });

/** A history that backs a risk signal: it has happened, and the price fell after. */
const BACKED = {
  eligible: true, baselineLowerPct: 42,
  byCount: {
    '2': { count: 9, lowerPct: 67, meanPct: -9 },
    '3': { count: 6, lowerPct: 75, meanPct: -14 },
    '4': { count: 5, lowerPct: 100, meanPct: -22 },
  },
};

const sleeveOf = (held: TrimPosition[]) => [
  ...held,
  { ...filler, marketValue: 100000 - held.reduce((s, p) => s + p.marketValue, 0) },
];

describe('computeTrimCandidates', () => {
  it('sizes an oversized position back to the top of its band', () => {
    const p = pos('NVDA', 19000);
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([p]),
      resolved: { NVDA: anchor('NVDA') },
    });

    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    expect(c.trigger).toBe('oversized');
    expect(c.currentPct).toBeCloseTo(19);
    expect(c.bandHi).toBe(15);
    // 19% → 15% of a 100k sleeve
    expect(c.trimCAD).toBeCloseTo(4000);
    expect(c.resultingPct).toBeCloseTo(15);
    expect(c.trimShares).toBeCloseTo(100 * (4000 / 19000));
    expect(c.capReason).toBeUndefined();
  });

  it('leaves a position inside the tolerance band alone', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('NVDA', 15800)]), // 15.8% vs cap 15 + 1pt tolerance
      resolved: { NVDA: anchor('NVDA') },
    });
    expect(candidates).toHaveLength(0);
  });

  it('clamps to maxTrimPctOfPosition and reports the full amount', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('NVDA', 40000)]),
      resolved: { NVDA: anchor('NVDA') },
    });

    const c = candidates[0];
    expect(c.rawTrimCAD).toBeCloseTo(25000);      // 40% → 15%
    expect(c.trimCAD).toBeCloseTo(13200);          // 33% of 40k
    expect(c.capReason).toBe('max-trim-pct');
    expect(c.resultingPct).toBeCloseTo(26.8);      // still over the cap: next pass
  });

  it('flags a trim smaller than minTradeCAD rather than deleting it', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('NVDA', 15100)]),
      resolved: { NVDA: anchor('NVDA') },
      policy: { overshootTolerancePct: 0 },        // 15.1% now counts as a breach
    });
    // A row that silently vanishes is indistinguishable from a broken rule
    expect(candidates).toHaveLength(1);
    expect(candidates[0].trimCAD).toBeCloseTo(100);
    expect(candidates[0].capReason).toBe('below-min-trade');
  });

  it('says so on the row when a trim is under the minimum', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([pos('NVDA', 15100)]),
      resolved: { NVDA: anchor('NVDA') },
      policy: { overshootTolerancePct: 0 },
    });
    expect(actions.find(a => a.symbol === 'NVDA')!.label).toContain('under the $250 min trade');
  });

  it('trims a buildTarget position back to the point target', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('NOW', 8000)]),
      resolved: { NOW: anchor('NOW', { buildTarget: 6 }) },
    });

    const c = candidates[0];
    // buildTarget outranks the cap, exactly as getPositionStatus orders them:
    // 8% is inside the 8–15 Anchor band, and still over its point target.
    expect(c.trigger).toBe('above-build-target');
    expect(c.bandHi).toBe(6);
    expect(c.trimCAD).toBeCloseTo(2000);           // 2000 is 25% of 8k — under the clamp
    expect(c.capReason).toBeUndefined();
  });

  it('applies the max-trim clamp to buildTarget positions too', () => {
    // 9% → 6% is a 3000 trim on a 9000 position: 33.3%, just over the ceiling
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('NOW', 9000)]),
      resolved: { NOW: anchor('NOW', { buildTarget: 6 }) },
    });
    expect(candidates[0].rawTrimCAD).toBeCloseTo(3000);
    expect(candidates[0].trimCAD).toBeCloseTo(2970);
    expect(candidates[0].capReason).toBe('max-trim-pct');
  });

  it('exits the whole position on a sell verdict, ignoring band and clamps', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('OSCR', 3000)]),    // well inside the cap
      resolved: { OSCR: anchor('OSCR', { verdict: 'sell' }) },
    });

    const c = candidates[0];
    expect(c.trigger).toBe('exit');
    expect(c.bandHi).toBe(0);
    expect(c.trimCAD).toBeCloseTo(3000);           // not clamped to 33%
    expect(c.trimShares).toBeCloseTo(100);
    expect(c.capReason).toBeUndefined();
  });

  it('produces nothing for decide, the review queue, or an unclassified symbol', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('A', 19000), pos('B', 19000), pos('C', 19000)]),
      resolved: {
        A: anchor('A', { verdict: 'decide' }),
        B: anchor('B', { role: null }),
        // C deliberately absent — never classified, so no declared rule to breach
      },
      // Three 19% positions would breach the sector cap, which is a different
      // rule from the position-level ones this is about
      sectorOverrides: { Tech: { cap: 100 } },
    });
    expect(candidates).toHaveLength(0);
  });

  it('suppresses a position trimmed inside the cooldown, but never an exit', () => {
    const recent = (daysAgo: number, closedOut = false): RecentTrim => ({
      ...booked(null),
      lastTrimDate: '2026-07-18', daysAgo, trimCount: 1,
      lastTrimShares: 5, lastTrimProceedsCAD: 1500, lastTrimPctOfPosition: 12,
      totalSharesSold: 5, totalProceedsCAD: 1500, realizedPnLCAD: 300, closedOut,
    });

    const input = {
      positions: sleeveOf([pos('NVDA', 19000), pos('OSCR', 3000)]),
      resolved: { NVDA: anchor('NVDA'), OSCR: anchor('OSCR', { verdict: 'sell' }) },
      recentTrims: { NVDA: recent(10), OSCR: recent(10) },
    };

    const { candidates, suppressed } = computeTrimCandidates(input);
    expect(suppressed.map(c => c.symbol)).toEqual(['NVDA']);
    expect(candidates.map(c => c.symbol)).toEqual(['OSCR']);
    expect(suppressed[0].lastTrim?.lastTrimPctOfPosition).toBe(12);

    // Past the cooldown it comes back
    const past = computeTrimCandidates({ ...input, recentTrims: { NVDA: recent(60) } });
    expect(past.candidates.map(c => c.symbol)).toContain('NVDA');

    // A trim that closed the position out is stale — these shares are a re-buy
    const reopened = computeTrimCandidates({ ...input, recentTrims: { NVDA: recent(10, true) } });
    expect(reopened.candidates.map(c => c.symbol)).toContain('NVDA');
  });

  it('ignores closed positions carrying 1e-9 shares', () => {
    const { candidates, sleeveValue } = computeTrimCandidates({
      positions: [
        { symbol: 'DEAD', shares: 1e-9, marketValue: 0, totalCost: 0, type: 's' },
        pos('NVDA', 19000),
        { ...filler, marketValue: 81000 },
      ],
      resolved: { DEAD: anchor('DEAD', { verdict: 'sell' }), NVDA: anchor('NVDA') },
    });

    expect(sleeveValue).toBe(100000);
    expect(candidates.map(c => c.symbol)).toEqual(['NVDA']);
  });

  it('excludes crypto and excludeFromSleeve positions from the denominator', () => {
    const { sleeveValue } = computeTrimCandidates({
      positions: [
        pos('BTC', 50000, { type: 'c' }),
        pos('BRDM.TO', 50000),
        pos('NVDA', 19000),
        { ...filler, marketValue: 81000 },
      ],
      resolved: {
        NVDA: anchor('NVDA'),
        'BRDM.TO': anchor('BRDM.TO', { excludeFromSleeve: true }),
      },
    });
    expect(sleeveValue).toBe(100000);
  });

  it('ranks exits first, then by how far over the band', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('FAR', 30000), pos('NEAR', 18000), pos('OUT', 2000)]),
      resolved: {
        FAR: anchor('FAR'), NEAR: anchor('NEAR'), OUT: anchor('OUT', { verdict: 'sell' }),
      },
    });
    expect(candidates.map(c => c.symbol)).toEqual(['OUT', 'FAR', 'NEAR']);
  });

  it('reports the post-trim sleeve, since proceeds leave it', () => {
    const r = computeTrimCandidates({
      positions: sleeveOf([pos('NVDA', 19000)]),
      resolved: { NVDA: anchor('NVDA') },
    });
    expect(r.sleeveValue).toBe(100000);
    expect(r.totalTrimCAD).toBeCloseTo(4000);
    expect(r.postTrimSleeveValue).toBeCloseTo(96000);
  });

  it('flags a met exit condition and a sector over its cap as context', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([pos('NVDA', 19000, { totalCost: 10000 })]), // +90%
      resolved: {
        NVDA: anchor('NVDA', { exitCondition: { type: 'pnl', pnlPct: 50 } }),
      },
      sectorOverrides: { Tech: { cap: 10 } },
    });

    const c = candidates[0];
    expect(c.unrealizedPnLPct).toBeCloseTo(90);
    expect(c.exitConditionMet).toBe(true);
    expect(c.exitConditionLabel).toBe('Exit at +50%');
    expect(c.sectorOverCap).toEqual({ sector: 'Tech', sectorPct: 19, cap: 10 });
  });

  it('returns nothing when the sleeve is empty', () => {
    const r = computeTrimCandidates({ positions: [], resolved: {} });
    expect(r.sleeveValue).toBe(0);
    expect(r.candidates).toHaveLength(0);
  });
});

describe('profit ladder', () => {
  it('fires the +50% rung and takes 10% of the position', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 20000, 60)]),
      resolved: { AMD: plain('AMD') },
      policy: STEADY_NOW,
    });

    const c = candidates[0];
    expect(c.trigger).toBe('profit-target');
    expect(c.bandHi).toBeUndefined();               // no band was breached
    expect(c.ladder?.rungAtGainPct).toBe(50);
    expect(c.trimCAD).toBeCloseTo(2000);            // 10% of 20k
    expect(c.reasons).toEqual(['+50% rung — take 10%']);
  });

  /**
   * The rung that matters. Selling does not move average cost, so the position
   * is still up 60% tomorrow — only the booked gain retires the rung.
   */
  it('does not re-fire a rung whose gain has already been booked', () => {
    const input = {
      positions: sleeveOf([atGain('AMD', 20000, 60)]),
      resolved: { AMD: plain('AMD') },
      policy: STEADY_NOW,
    };
    expect(computeTrimCandidates({ ...input, recentTrims: { AMD: booked(55) } }).candidates).toHaveLength(0);
    // Booked below the rung — it is still open
    expect(computeTrimCandidates({ ...input, recentTrims: { AMD: booked(30) } }).candidates).toHaveLength(1);
    // And the next rung up still waits for +100%
    expect(computeTrimCandidates({ ...input, recentTrims: { AMD: booked(55) } }).candidates).toHaveLength(0);
  });

  it('takes the deepest open rung when a position gaps past several', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 20000, 130)]),
      resolved: { AMD: plain('AMD') },
      policy: STEADY_NOW,
    });

    const c = candidates[0];
    expect(c.ladder?.rungAtGainPct).toBe(100);      // not the +50 it also cleared
    expect(c.ladder?.rungsCrossed).toBe(2);
    expect(c.trimCAD).toBeCloseTo(3000);            // 15%, not 10%
  });

  it('stretches the rungs for Anchors so they compound', () => {
    // +60% trips a Speculative's +50 rung but not an Anchor's doubled +100
    const speculative = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 20000, 60)]),
      resolved: { AMD: plain('AMD') },
      policy: STEADY_NOW,
    });
    expect(speculative.candidates).toHaveLength(1);

    const anchored = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 12000, 60)]),
      resolved: { AMD: anchor('AMD', { capPct: 90 }) },
      policy: STEADY_NOW,
    });
    expect(anchored.candidates).toHaveLength(0);

    // At +120% the Anchor's doubled +100 rung finally opens
    const deep = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 12000, 120)]),
      resolved: { AMD: anchor('AMD', { capPct: 90 }) },
      policy: STEADY_NOW,
    });
    expect(deep.candidates[0].ladder).toMatchObject({ rungAtGainPct: 100, stretchedForAnchor: true });
  });

  it('fires on positions the structural rules ignore, like the review queue', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 20000, 60)]),
      resolved: { AMD: plain('AMD', { role: null }) },
      policy: STEADY_NOW,
    });
    expect(candidates[0].trigger).toBe('profit-target');
  });

  it('can be turned off', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('AMD', 20000, 60)]),
      resolved: { AMD: plain('AMD') },
      policy: { ladder: { ...DEFAULT_TRIM_POLICY.ladder, enabled: false } },
    });
    expect(candidates).toHaveLength(0);
  });
});

describe('ladder presets and when a rung fires', () => {
  const stalling = { momentum5: -1.2, macdBullish: true };
  const running = { momentum5: 6, macdBullish: true };

  it('arms on crossing but waits for the run to stall', () => {
    const input = {
      positions: sleeveOf([atGain('NVDA', 20000, 130)]),
      resolved: { NVDA: plain('NVDA') },
    };

    const mid = computeTrimCandidates({ ...input, indicators: { NVDA: running } });
    expect(mid.candidates).toHaveLength(0);
    expect(mid.armed).toEqual([expect.objectContaining({
      symbol: 'NVDA', rungAtGainPct: 100, rungTrimPct: 20, wouldTrimCAD: 4000,
    })]);

    const rolled = computeTrimCandidates({ ...input, indicators: { NVDA: stalling } });
    expect(rolled.armed).toHaveLength(0);
    expect(rolled.candidates[0].trigger).toBe('profit-target');
    expect(rolled.candidates[0].trimCAD).toBeCloseTo(4000);   // 20% at the 2x rung
    expect(rolled.candidates[0].reasons[0]).toContain('-1.2% in 5d');
  });

  it('fires immediately when set to level', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('NVDA', 20000, 130)]),
      resolved: { NVDA: plain('NVDA') },
      indicators: { NVDA: running },
      policy: { ladder: { ...DEFAULT_TRIM_POLICY.ladder, fireOn: 'level' } },
    });
    expect(candidates[0].trigger).toBe('profit-target');
  });

  it('surfaces an armed rung as a hold, not silence', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('NVDA', 20000, 130)]),
      resolved: { NVDA: plain('NVDA') },
      indicators: { NVDA: running },
    });
    const n = actions.find(a => a.symbol === 'NVDA')!;
    expect(n.direction).toBe('hold');
    expect(n.reasonTag).toBe('ARMED +100%');
    expect(n.label).toContain('would take $4,000');
  });

  it('honours a preset rung larger than the max-trim clamp', () => {
    // Free carry sells half at a double; the 33% clamp must not quietly gut it
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('NVDA', 20000, 130)]),
      resolved: { NVDA: plain('NVDA') },
      indicators: { NVDA: stalling },
      policy: { ladder: { ...LADDER_PRESETS['free-carry'], preset: 'free-carry', enabled: true, fireOn: 'weakness' } },
    });
    expect(candidates[0].trimCAD).toBeCloseTo(10000);   // the full 50%
    expect(candidates[0].capReason).toBeUndefined();
  });

  it('still clamps a derived size', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('NVDA', 40000, 5)]),   // 40% vs a 15% cap
      resolved: { NVDA: anchor('NVDA') },
    });
    expect(candidates[0].capReason).toBe('max-trim-pct');
  });

  it('keeps every preset ordered and where its label says', () => {
    expect(LADDER_PRESETS.multiples.rungs.map(r => r.atGainPct)).toEqual([100, 200, 400]);
    expect(LADDER_PRESETS['free-carry'].rungs[0]).toEqual({ atGainPct: 100, trimPct: 50 });
    for (const p of Object.values(LADDER_PRESETS)) {
      const gains = p.rungs.map(r => r.atGainPct);
      expect(gains).toEqual([...gains].sort((a, b) => a - b));
    }
  });
});

describe('extended / spike', () => {
  const hot = { rsi: 74, momentum5: 14, distanceFromMA50: '18.2%', bollingerB: 1.05, sellScore: 71 };

  it('trims slightly when signals agree and the position is in profit', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('SPCX', 20000, 20)]),   // in profit, below the +50 rung
      resolved: { SPCX: plain('SPCX') },
      indicators: { SPCX: hot },
    });

    const c = candidates[0];
    expect(c.trigger).toBe('extended');
    expect(c.trimCAD).toBeCloseTo(2000);               // 10% of the position
    expect(c.spike?.signals).toEqual(['RSI 74', '18% over MA50', '+14% in 5d', 'above upper band']);
    expect(c.spike?.sellScore).toBe(71);
  });

  it('parses the percent-suffixed distanceFromMA50 string', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('SPCX', 20000, 20)]),
      resolved: { SPCX: plain('SPCX') },
      // Only two signals, both needing the string parsed or a threshold compared
      indicators: { SPCX: { distanceFromMA50: '16.0%', momentum5: 13 } },
    });
    expect(candidates[0].spike?.signals).toEqual(['16% over MA50', '+13% in 5d']);
  });

  it('stays quiet on a position that is down', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('SPCX', 20000, -15)]),
      resolved: { SPCX: plain('SPCX') },
      indicators: { SPCX: hot },
    });
    expect(candidates).toHaveLength(0);
  });

  it('needs more than one signal', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('SPCX', 20000, 20)]),
      resolved: { SPCX: plain('SPCX') },
      indicators: { SPCX: { rsi: 74, momentum5: 2, distanceFromMA50: '3%', bollingerB: 0.6 } },
    });
    expect(candidates).toHaveLength(0);
  });
});

describe('a position the framework wants bigger', () => {
  // 4% against an 8% floor — subscale, so the board is asking for adds.
  // A Speculative: an Anchor in this spot is protected from chart-reading trims.
  const subscale = {
    positions: sleeveOf([atGain('MSFT', 4000, 60)]),
    resolved: { MSFT: anchor('MSFT', { role: 'Speculative' }) },
  };

  const hot = { rsi: 81, momentum5: 15, distanceFromMA50: '23%', bollingerB: 1.1 };

  /**
   * Being short of a band no longer vetoes a timing trim. It did while adds
   * fired on subscale alone — the two would have contradicted on every such
   * position — but adds need their own reason now, so the conflict is gone.
   */
  it('can still be trimmed on timing', () => {
    const { candidates } = computeTrimCandidates({ ...subscale, indicators: { MSFT: hot } });
    expect(candidates[0].trigger).toBe('extended');
    expect(candidates[0].belowBand).toEqual({ bandLo: 8, kind: 'floor' });
  });

  it('carries both horizons on the row', () => {
    const { actions } = computePositionActions({ ...subscale, indicators: { MSFT: hot } });
    const m = actions.find(a => a.symbol === 'MSFT')!;
    expect(m.direction).toBe('trim');
    expect(m.label).toContain('Extended');
    expect(m.label).toContain('4.0% vs 8% floor');
  });

  it('is offered as an add once something says buy now', () => {
    const { actions } = computePositionActions({
      ...subscale,
      // Bouncing: down over 20d, up over 5d, MACD confirming
      indicators: { MSFT: { momentum5: 3, momentum20: -12, macdBullish: true, rsi: 40 } },
    });
    const msft = actions.find(a => a.symbol === 'MSFT')!;
    expect(msft.direction).toBe('add');
    expect(msft.add?.trigger).toBe('reversal');
    expect(msft.add?.structural).toBe('subscale');
    expect(msft.amountCAD).toBeCloseTo(4000);        // 4% → 8% of a 100k sleeve
  });

  it('still honours an explicit exit verdict', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('MSFT', 4000, 60)]),
      resolved: { MSFT: anchor('MSFT', { verdict: 'sell' }) },
    });
    expect(candidates[0].trigger).toBe('exit');
  });
});

describe('the action board', () => {
  it('classifies every sleeve position as trim, add or hold', () => {
    const turning = { momentum5: 3, momentum20: -12, macdBullish: true, rsi: 40 };
    const { actions, sleeveValue } = computePositionActions({
      positions: [
        atGain('OVER', 19000, 10),     // 19% vs 15% cap → trim
        atGain('UNDER', 4000, 10),     // subscale AND turning up → add
        atGain('QUIET', 4000, 10),     // subscale but nothing says now → hold
        atGain('FINE', 10000, 10),     // 10%, in band → hold
        { ...filler, marketValue: 63000 },
      ],
      resolved: {
        OVER: anchor('OVER'), UNDER: anchor('UNDER'), QUIET: anchor('QUIET'), FINE: anchor('FINE'),
      },
      indicators: { UNDER: turning },
      // 37% in one sector: keep the sector cap out of a test of position bands
      sectorOverrides: { Tech: { cap: 50 } },
    });

    expect(sleeveValue).toBe(100000);
    const by = Object.fromEntries(actions.map(a => [a.symbol, a.direction]));
    expect(by).toMatchObject({ OVER: 'trim', UNDER: 'add', QUIET: 'hold', FINE: 'hold', FILL: 'hold' });
    expect(actions.find(a => a.symbol === 'QUIET')!.reasonTag).toBe('SUBSCALE');
    expect(actions.find(a => a.symbol === 'FINE')!.reasonTag).toBe('IN BAND');
  });

  it('marks a suppressed trim as a trim, not a hold', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('NVDA', 19000, 10)]),
      resolved: { NVDA: anchor('NVDA') },
      recentTrims: {
        NVDA: { ...booked(null), lastTrimDate: '2026-07-18', daysAgo: 5, trimCount: 1, lastTrimPctOfPosition: 12 },
      },
    });
    const nvda = actions.find(a => a.symbol === 'NVDA')!;
    expect(nvda.direction).toBe('trim');
    expect(nvda.suppressed).toBe(true);
  });
});

describe('add on a dip', () => {
  const weak = { rsi: 28, momentum5: -11, distanceFromMA50: '-14%', bollingerB: -0.05 };
  // In band at 10% against an 8–15 Anchor band, so no structural add applies
  const inBand = { positions: sleeveOf([atGain('TSM', 10000, 5)]), resolved: { TSM: anchor('TSM') } };

  it('gives an in-band Anchor a reason to add when it pulls back', () => {
    const { actions } = computePositionActions({ ...inBand, indicators: { TSM: weak } });
    const tsm = actions.find(a => a.symbol === 'TSM')!;
    expect(tsm.direction).toBe('add');
    expect(tsm.add?.trigger).toBe('dip');
    expect(tsm.reasonTag).toBe('ON A DIP');
    expect(tsm.amountCAD).toBeCloseTo(1000);          // 10% of the position
    expect(tsm.label).toContain('RSI 28');
  });

  it('holds when the position is not weak enough', () => {
    const { actions } = computePositionActions({
      ...inBand,
      indicators: { TSM: { rsi: 48, momentum5: -2, distanceFromMA50: '-3%', bollingerB: 0.4 } },
    });
    expect(actions.find(a => a.symbol === 'TSM')!.direction).toBe('hold');
  });

  it('leaves Speculatives alone by default — a dip there may be the thesis breaking', () => {
    const spec = computePositionActions({
      positions: sleeveOf([atGain('SPCX', 3000, 5)]),
      resolved: { SPCX: plain('SPCX') },
      indicators: { SPCX: weak },
    });
    expect(spec.actions.find(a => a.symbol === 'SPCX')!.direction).toBe('hold');

    const opened = computePositionActions({
      positions: sleeveOf([atGain('SPCX', 3000, 5)]),
      resolved: { SPCX: plain('SPCX') },
      indicators: { SPCX: weak },
      policy: { dip: { ...DEFAULT_TRIM_POLICY.dip, anchorsOnly: false } },
    });
    expect(opened.actions.find(a => a.symbol === 'SPCX')!.add?.trigger).toBe('dip');
  });

  it('clamps the add to the cap rather than overshooting it', () => {
    // 14.6% against a 15% cap: 10% of the position would be 1460, but only 400
    // fits underneath the cap — and adding 1460 would make it oversized, so the
    // very next render would ask for a trim.
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('TSM', 14600, 5)]),
      resolved: { TSM: anchor('TSM') },
      indicators: { TSM: weak },
    });
    const tsm = actions.find(a => a.symbol === 'TSM')!;
    expect(tsm.add?.trigger).toBe('dip');
    expect(tsm.amountCAD).toBeCloseTo(400);
    expect((tsm.currentValueCAD + tsm.amountCAD) / 1000).toBeCloseTo(15); // exactly the cap
  });

  it('flags the sliver left under the cap rather than dropping it', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('TSM', 14900, 5)]),   // 100 of headroom, under minTradeCAD
      resolved: { TSM: anchor('TSM') },
      indicators: { TSM: weak },
    });
    const tsm = actions.find(a => a.symbol === 'TSM')!;
    expect(tsm.direction).toBe('add');
    expect(tsm.amountCAD).toBeCloseTo(100);
    expect(tsm.label).toContain('under the $250 min trade');
  });

  it('does not outrank a position genuinely under its floor', () => {
    const { actions } = computePositionActions({
      positions: [atGain('DIPPED', 10000, 5), atGain('SUB', 4000, 5), { ...filler, marketValue: 86000 }],
      resolved: { DIPPED: anchor('DIPPED'), SUB: anchor('SUB') },
      indicators: { DIPPED: weak, SUB: weak },
    });
    const adds = actions.filter(a => a.direction === 'add').sort((x, y) => y.urgency - x.urgency);
    expect(adds[0].symbol).toBe('SUB');
  });
});

describe('reclaiming the trend lines', () => {
  // CMDT as it actually stood: just over the 50, just under the 200, running up
  const cmdt = { aboveEma50Pct: 1.13, aboveEma200Pct: -0.75, momentum5: 9.62, macdBullish: true };
  const subscale = { positions: sleeveOf([atGain('CMDT', 4025, 6.2)]), resolved: { CMDT: anchor('CMDT') } };

  it('adds when price is at both EMAs on the way up', () => {
    const { actions } = computePositionActions({ ...subscale, indicators: { CMDT: cmdt } });
    const s = actions.find(a => a.symbol === 'CMDT')!;
    expect(s.direction).toBe('add');
    expect(s.reasonTag).toBe('RECLAIMING');
    expect(s.add?.trigger).toBe('reclaim');
    // Still under the 200, already over the 50 — the wording tracks which
    expect(s.label).toContain('nearing EMA200 (-0.8%)');
    expect(s.label).toContain('at EMA50 (+1.1%)');
    expect(s.amountCAD).toBeCloseTo(3975);  // 4.0% → the 8% floor of a 100k sleeve
  });

  it('closes the window once price is clear of the 200', () => {
    const { actions } = computePositionActions({
      ...subscale,
      // +6% over the 200 is past the 2% ceiling — the reclaim already happened
      indicators: { CMDT: { ...cmdt, aboveEma200Pct: 6, aboveEma50Pct: 5 } },
    });
    const s = actions.find(a => a.symbol === 'CMDT')!;
    expect(s.add).toBeUndefined();
    // Clear of both lines, but +6% is not a gain worth protecting
    expect(s.direction).toBe('hold');

    // Same position on a real gain does read the other way
    const rich = computePositionActions({
      positions: sleeveOf([atGain('CMDT', 4025, 30)]),
      resolved: { CMDT: anchor('CMDT') },
      // …and a real stretch: with no history to rank it against, 15% over the
      // 200 is the bar, so +6% no longer counts as extended
      indicators: { CMDT: { ...cmdt, aboveEma200Pct: 18, aboveEma50Pct: 5 } },
    });
    // An Anchor under its floor is not trimmed for it — the stretch is a note
    // on the hold, not a trade
    const r = rich.actions.find(a => a.symbol === 'CMDT')!;
    expect(r.reasonTag).toBe('SUBSCALE');
    expect(r.label).toContain('above trend');
  });

  it('ignores a knife falling through the same lines', () => {
    const { actions } = computePositionActions({
      ...subscale,
      indicators: { CMDT: { ...cmdt, momentum5: -6, macdBullish: false } },
    });
    expect(actions.find(a => a.symbol === 'CMDT')!.direction).toBe('hold');
  });

  it('needs price actually near a line, not merely below the 200', () => {
    const { actions } = computePositionActions({
      ...subscale,
      indicators: { CMDT: { ...cmdt, aboveEma50Pct: -9, aboveEma200Pct: -14 } },
    });
    expect(actions.find(a => a.symbol === 'CMDT')!.direction).toBe('hold');
  });

  it('counts approaching from below, but not being clear above', () => {
    // RCLM: 5.4% under the 50 and 4.0% under the 200, rising
    const rclm = { aboveEma50Pct: -5.4, aboveEma200Pct: -4.03, momentum5: 3.72, macdBullish: true };
    const near = computePositionActions({
      positions: sleeveOf([atGain('RCLM', 519, -32.6)]),
      resolved: { RCLM: anchor('RCLM') },
      indicators: { RCLM: rclm },
    });
    const s = near.actions.find(a => a.symbol === 'RCLM')!;
    expect(s.add?.trigger).toBe('reclaim');
    expect(s.label).toContain('nearing EMA200 (-4.0%)');
  });

  it('flags a reclaim on an exit-marked position as an add, distinctly', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('RCLM', 519, -32.6)]),
      resolved: { RCLM: anchor('RCLM', { verdict: 'sell' }) },
      indicators: { RCLM: { aboveEma50Pct: -5.4, aboveEma200Pct: -4.03, momentum5: 3.72, macdBullish: true } },
    });
    const s = actions.find(a => a.symbol === 'RCLM')!;
    expect(s.direction).toBe('add');
    expect(s.add?.onExit).toBe(true);
    expect(s.reasonTag).toBe('RECLAIMING');
    // Averaging down never reaches breakeven; it shrinks the rise still needed
    expect(s.label).toContain('needs +48% to break even, +42% after this add');
    // 10% of the position, then 1.5x because it is under water
    expect(s.amountCAD).toBeCloseTo(77.85);
    expect(s.add?.underwaterBoosted).toBe(true);
    expect(s.label).toContain('under the $250 min trade');
  });

  it('sizes a reclaim up only while it is under water', () => {
    // In band and well inside its cap, so the size is a clean 10% of position
    // and nothing structural competes. Only the P&L differs between the two.
    const reclaiming = { aboveEma50Pct: -5.4, aboveEma200Pct: -4.03, momentum5: 3.72, macdBullish: true };
    const at = (gainPct: number) => computePositionActions({
      positions: sleeveOf([atGain('RCLM', 519, gainPct)]),
      resolved: { RCLM: plain('RCLM') },
      indicators: { RCLM: reclaiming },
    }).actions.find(a => a.symbol === 'RCLM')!;

    const up = at(12);
    expect(up.direction).toBe('add');
    expect(up.add?.underwaterBoosted).toBeFalsy();
    expect(up.amountCAD).toBeCloseTo(51.9);

    const down = at(-30);
    expect(down.direction).toBe('add');
    expect(down.add?.underwaterBoosted).toBe(true);
    expect(down.amountCAD).toBeCloseTo(77.85);
    expect(down.label).toContain('sized up 1.5x to close the gap faster');
  });

  /**
   * OVRC: $3,012 in a $16,686 sleeve, so 18% against a 4%
   * cap. A small sleeve is the whole point — the same position inside the
   * default 100k sleeve is under its cap and proves nothing.
   */
  const overCapSleeve = (extra: Partial<ResolvedPosition> = {}, gainPct = -7.01) => ({
    positions: [
      atGain('OVRC', 3012, gainPct),
      pos('FILL', 16686 - 3012),
    ],
    resolved: { OVRC: plain('OVRC', { capPct: 4, floorPct: 2, ...extra }) },
    indicators: { OVRC: { aboveEma50Pct: 2.9, aboveEma200Pct: 0.77, momentum5: 22, macdBullish: true } },
  });

  it('lets an exit add exceed the cap, since the cap is about what you keep', () => {
    // The cap answers "how much do I want to own", which is already settled at
    // "none" — so it must not delete the signal that shortens the exit.
    const { actions } = computePositionActions(overCapSleeve({ verdict: 'sell' }));
    const g = actions.find(a => a.symbol === 'OVRC')!;
    expect(g.currentPct).toBeCloseTo(18.05, 1);
    expect(g.direction).toBe('add');
    expect(g.add?.onExit).toBe(true);
    expect(g.add?.overCap).toBe(true);
    // 10% of the position, 1.5x for being under water — not headroom it lacks
    expect(g.amountCAD).toBeCloseTo(451.8);
    expect(g.label).toContain('sized to shorten the exit, not to hold');
  });

  it('lets a Speculative over its cap take a reclaim, as a loss budget not a limit', () => {
    // UTIL's shape: no exit verdict, 5.4% against a 4% cap, reclaiming
    const { actions } = computePositionActions(overCapSleeve());
    const g = actions.find(a => a.symbol === 'OVRC')!;
    expect(g.direction).toBe('add');
    expect(g.add?.overCap).toBe(true);
    expect(g.label).toContain('over budget on a live thesis');
  });

  it('reports but will not size an Anchor over its cap', () => {
    const { actions } = computePositionActions(overCapSleeve({ role: 'Anchor', capPct: 4 }));
    const g = actions.find(a => a.symbol === 'OVRC')!;
    expect(g.add?.informational).toBe('at-cap');
    expect(g.amountCAD).toBe(0);
    expect(g.label).toContain('signal only — already 18.1% vs its 4% cap');
  });

  it('reports a signal on an unroled position without inventing a size', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('CMDT', 4500, 8)]),
      // Review-queue shape: no role, so there is no band to size against
      resolved: { CMDT: { symbol: 'CMDT', sector: 'Commodities', role: null, reviewBy: '2026-11-02' } },
      indicators: { CMDT: { aboveEma50Pct: 3.4, aboveEma200Pct: 0.9, momentum5: 5, macdBullish: true } },
    });
    const s = actions.find(a => a.symbol === 'CMDT')!;
    expect(s.add?.informational).toBe('unroled');
    expect(s.amountCAD).toBe(0);
    expect(s.label).toContain('no role set — classify it to size an add');
  });

  it('honours the cap exemptions being turned off', () => {
    const { actions } = computePositionActions({
      ...overCapSleeve({ verdict: 'sell' }),
      policy: {
        reclaim: {
          ...DEFAULT_TRIM_POLICY.reclaim, capExemptOnExit: false, capExemptRoles: [],
        },
      },
    });
    // Reported, but with no size — the signal survives, the trade does not
    const g = actions.find(a => a.symbol === 'OVRC')!;
    expect(g.add?.informational).toBe('at-cap');
    expect(g.amountCAD).toBe(0);
  });

  it('greys an add you already made, without dropping it', () => {
    const buy = (daysAgo: number) => ({
      RCLM: {
        lastBuyDate: '2026-08-01', daysAgo, buyCount: 1,
        lastBuyShares: 3, lastBuyAmountCAD: 240,
        totalSharesBought: 3, totalAmountCAD: 240,
      },
    });
    const at = (daysAgo: number) => computePositionActions({
      positions: sleeveOf([atGain('RCLM', 519, -30)]),
      resolved: { RCLM: plain('RCLM') },
      indicators: { RCLM: { aboveEma50Pct: -5.4, aboveEma200Pct: -4.03, momentum5: 3.72, macdBullish: true } },
      recentBuys: buy(daysAgo),
    }).actions.find(a => a.symbol === 'RCLM')!;

    // Inside the window: still an add, still sized, just not asking again
    const fresh = at(3);
    expect(fresh.direction).toBe('add');
    expect(fresh.suppressed).toBe(true);
    expect(fresh.amountCAD).toBeCloseTo(77.85);
    expect(fresh.label).toContain('already added $240 3d ago');

    // Past it, the row is live again
    const old = at(30);
    expect(old.suppressed).toBe(false);
    expect(old.label).not.toContain('already added');
  });

  /** PIPE as measured: 13 dips in 3y, median reclaim 2d, p90 10d, 83% higher at 60d. */
  const enbStats = {
    eligible: true, events: 13, unreclaimed: 1,
    medianReclaimDays: 2, p90ReclaimDays: 10,
    forward60WinPct: 83, forward60MeanPct: 8.9, forward60Count: 12,
    below: true, belowByPct: 1.41, daysBelow: 4,
  };
  const reverting = (over: Partial<typeof enbStats> = {}) => ({
    positions: sleeveOf([atGain('PIPE', 1700, -2)]),
    resolved: { PIPE: plain('PIPE') },
    indicators: { PIPE: { aboveEma200Pct: -1.41, aboveEma50Pct: -5.4, reversion: { ...enbStats, ...over } } },
  });

  it('flags a shallow dip under the 200 on a symbol that historically reclaims', () => {
    const { actions } = computePositionActions(reverting());
    const a = actions.find(x => x.symbol === 'PIPE')!;
    expect(a.direction).toBe('add');
    expect(a.reasonTag).toBe('DIP REVERTS');
    expect(a.label).toContain('1.4% under EMA200 for 4d');
    expect(a.label).toContain('last 13 dips reclaimed in 2d median (p90 10d)');
    expect(a.label).toContain('83% were higher 60d later');
    // The dip that never came back is the risk, so it is stated
    expect(a.label).toContain('1 never reclaimed');
  });

  it('refuses the same dip when the history does not support it', () => {
    // Each of these alone must be disqualifying — no scoring, no averaging
    const cases: Partial<typeof enbStats>[] = [
      { eligible: false },                 // under 3 years of history
      { events: 4 },                       // too small a sample to mean anything
      { medianReclaimDays: 25 },           // typically stays under
      { p90ReclaimDays: 327 },             // fine median, ruinous tail
      { forward60WinPct: 36 },             // comes back, but lower
      { belowByPct: 14.8 },                // a downtrend, not a dip
      { daysBelow: 133 },                  // not a fresh crossing
      { below: false },                    // not under the line at all
    ];
    for (const over of cases) {
      const { actions } = computePositionActions(reverting(over));
      const a = actions.find(x => x.symbol === 'PIPE')!;
      expect([a.reasonTag, JSON.stringify(over)]).not.toEqual(['DIP REVERTS', JSON.stringify(over)]);
    }
  });

  it('yields to a reclaim, which is the turn actually happening', () => {
    const { actions } = computePositionActions({
      ...reverting(),
      // Back at the line and rising: that is a reclaim, and it outranks history
      indicators: {
        PIPE: {
          aboveEma200Pct: -1.41, aboveEma50Pct: -1.0, momentum5: 4, macdBullish: true,
          reversion: enbStats,
        },
      },
    });
    expect(actions.find(x => x.symbol === 'PIPE')!.reasonTag).toBe('RECLAIMING');
  });

  it('will not average down into an exit on a mere dip', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('RCLM', 519, -32.6)]),
      resolved: { RCLM: anchor('RCLM', { verdict: 'sell' }) },
      // dip signals, but nowhere near the trend lines
      indicators: { RCLM: { rsi: 28, momentum5: -11, distanceFromMA50: '-14%', aboveEma200Pct: -30 } },
    });
    expect(actions.find(a => a.symbol === 'RCLM')!.direction).toBe('hold');
  });

  it('yields to a bounce off a low, which is the stronger statement', () => {
    const { actions } = computePositionActions({
      ...subscale,
      indicators: { CMDT: { ...cmdt, momentum5: 3, momentum20: -12 } },
    });
    expect(actions.find(a => a.symbol === 'CMDT')!.add?.trigger).toBe('reversal');
  });
});

describe('being under a band is a size, not a reason', () => {
  const subscale = { positions: sleeveOf([atGain('TSLA', 1600, -10)]), resolved: { TSLA: anchor('TSLA') } };

  it('does not add just because a position is subscale', () => {
    const { actions } = computePositionActions(subscale);
    const t = actions.find(a => a.symbol === 'TSLA')!;
    expect(t.direction).toBe('hold');
    expect(t.reasonTag).toBe('SUBSCALE');
    expect(t.amountCAD).toBe(0);
    expect(t.label).toContain('waiting for an entry');
    expect(t.label).toContain('vs 8% floor');   // the gap is still reported
  });

  it('still does not add while the position is only falling', () => {
    const { actions } = computePositionActions({
      ...subscale,
      indicators: { TSLA: { momentum5: -4, momentum20: -18, macdBullish: false, rsi: 38 } },
    });
    expect(actions.find(a => a.symbol === 'TSLA')!.direction).toBe('hold');
  });

  it('adds the full gap once it turns up', () => {
    const { actions } = computePositionActions({
      ...subscale,
      indicators: { TSLA: { momentum5: 2, momentum20: -16.8, macdBullish: true, rsi: 35, distanceFromMA20: '-4.3%' } },
    });
    const t = actions.find(a => a.symbol === 'TSLA')!;
    expect(t.direction).toBe('add');
    expect(t.reasonTag).toBe('TURNING UP');
    expect(t.amountCAD).toBeCloseTo(6400);      // 1.6% → 8% of a 100k sleeve
    expect(t.label).toContain('+2.0% in 5d');
    expect(t.label).toContain('MACD turned up');
  });

  it('ignores a position grinding higher — that is a trend, not an entry', () => {
    const { actions } = computePositionActions({
      ...subscale,
      // up on both horizons, so there was no dip to bounce from
      indicators: { TSLA: { momentum5: 3, momentum20: 11, macdBullish: true, rsi: 63 } },
    });
    expect(actions.find(a => a.symbol === 'TSLA')!.direction).toBe('hold');
  });

  it('needs the turn confirmed, not just a green week', () => {
    const { actions } = computePositionActions({
      ...subscale,
      // bouncing, but nothing confirms: MACD still bearish, below MA20, RSI high
      indicators: { TSLA: { momentum5: 3, momentum20: -8, macdBullish: false, rsi: 70, distanceFromMA20: '-6%' } },
    });
    expect(actions.find(a => a.symbol === 'TSLA')!.direction).toBe('hold');
  });
});

describe('never selling at a loss', () => {
  it('blocks an exit verdict while the position is under water', () => {
    const input = {
      positions: sleeveOf([atGain('OVRC', 3000, -21)]),
      resolved: { OVRC: anchor('OVRC', { verdict: 'sell' }) },
    };
    const { candidates, blocked } = computeTrimCandidates(input);
    expect(candidates).toHaveLength(0);
    expect(blocked.map(c => c.symbol)).toEqual(['OVRC']);
    expect(blocked[0].blockedByLoss).toBe(true);

    // Back above water and the exit is a trade again
    const green = computeTrimCandidates({
      positions: sleeveOf([atGain('OVRC', 3000, 4)]),
      resolved: { OVRC: anchor('OVRC', { verdict: 'sell' }) },
    });
    expect(green.candidates.map(c => c.symbol)).toEqual(['OVRC']);
  });

  it('blocks a cap breach too — a trim is still a sale', () => {
    const { candidates, blocked } = computeTrimCandidates({
      positions: sleeveOf([atGain('UTIL', 19000, -3)]),
      resolved: { UTIL: anchor('UTIL') },
    });
    expect(candidates).toHaveLength(0);
    expect(blocked[0].trigger).toBe('oversized');
  });

  it('surfaces the blocked position as a hold, with the move back to flat', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('OVRC', 3000, -21)]),
      resolved: { OVRC: anchor('OVRC', { verdict: 'sell' }) },
    });
    const g = actions.find(a => a.symbol === 'OVRC')!;
    expect(g.direction).toBe('hold');
    expect(g.amountCAD).toBe(0);
    expect(g.reasonTag).toBe('EXIT @ BE');
    // -21% needs +26.6% to get back to flat, not +21%
    expect(g.label).toContain('needs +27%');
  });

  it('can be turned off', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('OVRC', 3000, -21)]),
      resolved: { OVRC: anchor('OVRC', { verdict: 'sell' }) },
      policy: { neverSellAtALoss: false },
    });
    expect(candidates.map(c => c.symbol)).toEqual(['OVRC']);
  });
});

describe('sell and trim are different directions', () => {
  it('separates closing a position from taking something off one', () => {
    const { actions } = computePositionActions({
      positions: [atGain('OUT', 3000, 5), atGain('BIG', 19000, 5), { ...filler, marketValue: 78000 }],
      resolved: { OUT: anchor('OUT', { verdict: 'sell' }), BIG: anchor('BIG') },
    });
    const by = Object.fromEntries(actions.map(a => [a.symbol, a.direction]));
    expect(by.OUT).toBe('sell');
    expect(by.BIG).toBe('trim');
  });
});

describe('reason tags', () => {
  it('names the argument, so an exit and a profit-lock do not look alike', () => {
    const tagOf = (input: Parameters<typeof computePositionActions>[0], sym: string) =>
      computePositionActions(input).actions.find(a => a.symbol === sym)!.reasonTag;

    expect(tagOf({
      positions: sleeveOf([atGain('A', 3000, 5)]), resolved: { A: anchor('A', { verdict: 'sell' }) },
    }, 'A')).toBe('EXIT');

    expect(tagOf({
      positions: sleeveOf([atGain('B', 19000, 5)]), resolved: { B: anchor('B') },
    }, 'B')).toBe('OVER CAP');

    expect(tagOf({
      positions: sleeveOf([atGain('C', 12000, 130)]), resolved: { C: plain('C') }, policy: FIRE_NOW,
    }, 'C')).toBe('LOCK +100%');

    // Same position, run still going: the rung is queued rather than fired
    expect(tagOf({
      positions: sleeveOf([atGain('C', 12000, 130)]), resolved: { C: plain('C') },
      indicators: { C: { momentum5: 6, macdBullish: true } },
    }, 'C')).toBe('ARMED +100%');

    expect(tagOf({
      positions: sleeveOf([atGain('D', 12000, 20)]), resolved: { D: plain('D') },
      indicators: { D: { rsi: 78, momentum5: 16 } },
    }, 'D')).toBe('RAN HOT');

    expect(tagOf({
      positions: sleeveOf([atGain('E', 4000, 5)]), resolved: { E: anchor('E') },
    }, 'E')).toBe('SUBSCALE');

    expect(tagOf({
      positions: sleeveOf([atGain('F', 10000, 5)]), resolved: { F: anchor('F') },
      indicators: { F: { rsi: 28, momentum5: -11, distanceFromMA50: '-14%' } },
    }, 'F')).toBe('ON A DIP');

    expect(tagOf({
      positions: sleeveOf([atGain('G', 10000, 5)]), resolved: { G: anchor('G') },
    }, 'G')).toBe('IN BAND');
  });
});

describe('an add beats a weak trim on a position under its band', () => {
  // TSM as it stood: 3% of sleeve vs an 8% floor, turning up, above both EMAs
  const turningAndAbove = {
    momentum5: 3.4, momentum20: -0.4, macdBullish: true, rsi: 57,
    distanceFromMA20: '2.6%', aboveEma50Pct: 1.1, aboveEma200Pct: 16.7,
  };

  it('takes the add rather than a token above-trend trim', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('TSM', 3000, 30)]),
      resolved: { TSM: anchor('TSM') },
      indicators: { TSM: turningAndAbove },
    });
    const t = actions.find(a => a.symbol === 'TSM')!;
    expect(t.direction).toBe('add');
    expect(t.reasonTag).toBe('TURNING UP');
    expect(t.amountCAD).toBeCloseTo(5000);   // 3% → the 8% floor, not a 10% trim
  });

  it('still lets a structural trim or a rung win', () => {
    // Over the cap and under nothing — the trim is the same kind of claim
    const over = computePositionActions({
      positions: sleeveOf([atGain('TSM', 19000, 30)]),
      resolved: { TSM: anchor('TSM') },
      indicators: { TSM: turningAndAbove },
    });
    expect(over.actions.find(a => a.symbol === 'TSM')!.direction).toBe('trim');

    // Under its band and turning up, but an explicit profit rung is an
    // instruction about size, so it outranks the add
    const rung = computePositionActions({
      positions: sleeveOf([atGain('TSM', 3000, 130)]),
      resolved: { TSM: anchor('TSM') },
      indicators: { TSM: { momentum5: 3, momentum20: -12, macdBullish: true, rsi: 40 } },
      policy: { ladder: { ...DEFAULT_TRIM_POLICY.ladder, fireOn: 'level', anchorMultiplier: 1 } },
    });
    const r = rung.actions.find(a => a.symbol === 'TSM')!;
    expect(r.direction).toBe('trim');
    expect(r.reasonTag).toBe('LOCK +100%');
  });
});

describe('broad-market holdings skip the technical triggers', () => {
  const hot = {
    rsi: 78, momentum5: 14, distanceFromMA50: '20%', bollingerB: 1.2,
    aboveEma50Pct: 12, aboveEma200Pct: 18, macdBullish: true,
  };

  it('does not trim an index fund for being above its own averages', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('BRDM.TO', 10000, 30)]),
      resolved: { 'BRDM.TO': anchor('BRDM.TO', { sector: 'Broad Market' }) },
      indicators: { 'BRDM.TO': hot },
    });
    expect(candidates).toHaveLength(0);
  });

  it('still applies the band and the profit ladder to it', () => {
    const overCap = computeTrimCandidates({
      positions: sleeveOf([atGain('BRDM.TO', 19000, 30)]),
      resolved: { 'BRDM.TO': anchor('BRDM.TO', { sector: 'Broad Market' }) },
      indicators: { 'BRDM.TO': hot },
    });
    expect(overCap.candidates[0].trigger).toBe('oversized');

    const rung = computeTrimCandidates({
      positions: sleeveOf([atGain('BRDM.TO', 10000, 130)]),
      resolved: { 'BRDM.TO': anchor('BRDM.TO', { sector: 'Broad Market', capPct: 90 }) },
      indicators: { 'BRDM.TO': hot },
      policy: { ladder: { ...DEFAULT_TRIM_POLICY.ladder, fireOn: 'level', anchorMultiplier: 1 } },
    });
    // The ladder is about the gain, not the trend — the exemption leaves it alone
    expect(rung.candidates[0].trigger).toBe('profit-target');
  });

  it('does not propose timing-based adds on it either', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('BRDM.TO', 2500, 12)]),
      resolved: { 'BRDM.TO': anchor('BRDM.TO', { sector: 'Broad Market' }) },
      indicators: { 'BRDM.TO': { momentum5: 3, momentum20: -12, macdBullish: true, rsi: 40 } },
    });
    const x = actions.find(a => a.symbol === 'BRDM.TO')!;
    expect(x.direction).toBe('hold');
    expect(x.reasonTag).toBe('SUBSCALE');
  });
});

describe('losing support while still above the 200', () => {
  const inBand = (gainPct: number) => ({
    positions: sleeveOf([atGain('AMZN', 10000, gainPct)]),
    resolved: { AMZN: anchor('AMZN') },
  });
  // Still 16% over the 200, but under the MA20 and rolling over
  const cracking = {
    aboveEma200Pct: 16, aboveEma50Pct: -1.5,
    distanceFromMA20: '-3.4%', momentum5: -3.4, macdBullish: true,
  };

  it('trims when the near-term structure gives way', () => {
    const { candidates } = computeTrimCandidates({ ...inBand(14), indicators: { AMZN: cracking } });
    const c = candidates[0];
    expect(c.trigger).toBe('losing-support');
    expect(c.trimCAD).toBeCloseTo(1000);
    expect(c.reasons[0]).toContain('lost MA20 (-3.4%)');
    expect(c.reasons[0]).toContain('lost EMA50 (-1.5%)');
    expect(c.reasons[0]).toContain('still +16.0% over EMA200');
  });

  it('needs more than one crack', () => {
    const { candidates } = computeTrimCandidates({
      ...inBand(14),
      // only the MA20 lost; momentum flat, EMA50 held, MACD fine
      indicators: { AMZN: { aboveEma200Pct: 16, aboveEma50Pct: 2, distanceFromMA20: '-1%', momentum5: 1, macdBullish: true } },
    });
    expect(candidates.map(c => c.trigger)).not.toContain('losing-support');
  });

  it('stops once the 200 itself is gone — that is not a trim any more', () => {
    const { candidates } = computeTrimCandidates({
      ...inBand(14),
      indicators: { AMZN: { ...cracking, aboveEma200Pct: -4 } },
    });
    expect(candidates).toHaveLength(0);
  });

  it('outranks a merely overbought reading', () => {
    const { candidates } = computeTrimCandidates({
      ...inBand(14),
      indicators: { AMZN: { ...cracking, rsi: 75, bollingerB: 1.1 } },
    });
    // Both fire; the one already happening names the row
    expect(candidates[0].trigger).toBe('losing-support');
    expect(candidates[0].reasons.length).toBeGreaterThan(1);
  });

  it('stays quiet on a position that is not in profit', () => {
    expect(computeTrimCandidates({ ...inBand(-6), indicators: { AMZN: cracking } }).candidates).toHaveLength(0);
  });
});

describe('above its own trend', () => {
  const above = { aboveEma50Pct: 20, aboveEma200Pct: 18 };
  // In band at 10% of a 8-15 Anchor band, so nothing structural applies
  const inBand = (gainPct: number) => ({
    positions: sleeveOf([atGain('MSFT', 10000, gainPct)]),
    resolved: { MSFT: anchor('MSFT') },
  });

  it('flags a profitable position sitting above both EMAs', () => {
    const { candidates } = computeTrimCandidates({ ...inBand(27), indicators: { MSFT: above } });
    const c = candidates[0];
    expect(c.trigger).toBe('above-trend');
    expect(c.trimCAD).toBeCloseTo(1000);            // 10% of the position
    expect(c.aboveTrend).toMatchObject({ aboveEma50Pct: 20, aboveEma200Pct: 18, fading: false });
    expect(c.reasons[0]).toContain('+18% over EMA200');
  });

  it('ranks a fading one above a still-climbing one', () => {
    const climbing = computeTrimCandidates({
      ...inBand(27), indicators: { MSFT: { ...above, momentum5: 4, macdBullish: true } },
    }).candidates[0];
    const fading = computeTrimCandidates({
      ...inBand(27), indicators: { MSFT: { ...above, momentum5: -3.4, macdBullish: true } },
    }).candidates[0];

    expect(fading.urgency).toBeGreaterThan(climbing.urgency);
    expect(fading.aboveTrend?.fading).toBe(true);
    expect(fading.reasons[0]).toContain('Fading above trend');
    expect(fading.reasons[0]).toContain('-3.4% in 5d');
  });

  it('stays quiet when the position is not in profit', () => {
    expect(computeTrimCandidates({ ...inBand(-8), indicators: { MSFT: above } }).candidates).toHaveLength(0);
  });

  it('stays quiet below either EMA', () => {
    const under50 = { aboveEma50Pct: -3, aboveEma200Pct: 18 };
    expect(computeTrimCandidates({ ...inBand(27), indicators: { MSFT: under50 } }).candidates).toHaveLength(0);
    // …unless only the 200 is required
    const loosened = computeTrimCandidates({
      ...inBand(27), indicators: { MSFT: under50 },
      policy: { aboveTrend: { ...DEFAULT_TRIM_POLICY.aboveTrend, requireBoth: false } },
    });
    expect(loosened.candidates[0].trigger).toBe('above-trend');
  });

  it('fires even on a position under its band, and reports both', () => {
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('MSFT', 4000, 27)]),   // 4% vs an 8% floor
      resolved: { MSFT: anchor('MSFT', { role: 'Speculative' }) },
      indicators: { MSFT: above },
    });
    expect(candidates[0].trigger).toBe('above-trend');
    expect(candidates[0].belowBand).toEqual({ bandLo: 8, kind: 'floor' });
  });

  it('never outranks an exit verdict', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('MSFT', 10000, 27)]),
      resolved: { MSFT: anchor('MSFT', { verdict: 'sell' }) },
      indicators: { MSFT: above },
    });
    const m = actions.find(a => a.symbol === 'MSFT')!;
    expect(m.direction).toBe('sell');
    expect(m.reasonTag).toBe('EXIT');
    expect(m.amountCAD).toBeCloseTo(10000);   // the whole position, not 10%
  });
});

describe('combining triggers', () => {
  it('keeps one row per symbol, named by precedence and sized by the largest', () => {
    // 19% against a 15% cap → structural wants 4000.
    // Up 130% → the +100 rung wants 20% of 19000 = 3800. Structural is larger.
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('NVDA', 19000, 130)]),
      resolved: { NVDA: plain('NVDA', { capPct: 15 }) },
      indicators: { NVDA: { rsi: 75, momentum5: 15 } },
      policy: FIRE_NOW,
    });

    expect(candidates).toHaveLength(1);
    const c = candidates[0];
    expect(c.trigger).toBe('oversized');     // structural outranks the rules of thumb
    expect(c.sizedBy).toBe('oversized');     // and here it is also the biggest
    expect(c.trimCAD).toBeCloseTo(4000);
    expect(c.reasons).toHaveLength(3);       // but all three are reported
    expect(c.ladder?.rungAtGainPct).toBe(100);
    expect(c.spike?.signals).toHaveLength(2);
  });

  it('lets a rule of thumb size the trim when it asks for more', () => {
    // 16.2% against a 15% cap → structural wants only ~200.
    // Up 130% → the +100 rung wants 20% of 16200 = 3240, which wins.
    const { candidates } = computeTrimCandidates({
      positions: sleeveOf([atGain('NVDA', 16200, 130)]),
      resolved: { NVDA: plain('NVDA', { capPct: 15 }) },
      policy: FIRE_NOW,
    });

    const c = candidates[0];
    expect(c.trigger).toBe('oversized');
    expect(c.sizedBy).toBe('profit-target');
    expect(c.trimCAD).toBeCloseTo(3240);
  });
});

describe('entry candidates', () => {
  const turningUp = { momentum5: 4, momentum20: -8, macdBullish: true, rsi: 40 };
  // These are about what qualifies at all, so the score bar is lifted out of the way
  const noBar = { entry: { ...DEFAULT_TRIM_POLICY.entry, minScore: 0 } };
  const base = { symbols: ['HOOD'], resolved: {} as any, indicators: { HOOD: turningUp }, sleeveValue: 64459, policy: noBar };

  it('opens a row for a watchlist name that is turning up', () => {
    const [e] = computeEntryCandidates(base);
    expect(e.direction).toBe('enter');
    expect(e.reasonTag).toBe('TURNING UP');
    expect(e.currentPct).toBe(0);
    expect(e.currentValueCAD).toBe(0);
    // No role in the framework, so it gets the default starter and says so
    expect(e.amountCAD).toBeCloseTo(1289.18);        // 2% of the sleeve
    expect(e.points!.find(p => p.key)!.v).toContain('a 2% starter (unclassified');
  });

  it('sizes a starter off the band when the framework declares one', () => {
    const [e] = computeEntryCandidates({
      ...base,
      resolved: { HOOD: plain('HOOD', { floorPct: 2, capPct: 4 }) },
    });
    expect(e.amountCAD).toBeCloseTo(1289.18); // 2% of the sleeve
    expect(e.label).toContain('toward its 2% floor');
  });

  it('never lists something you already hold', () => {
    expect(computeEntryCandidates({ ...base, heldSymbols: ['hood'] })).toHaveLength(0);
  });

  it('never lists something you decided to exit', () => {
    const out = computeEntryCandidates({
      ...base, resolved: { HOOD: plain('HOOD', { verdict: 'sell' }) },
    });
    expect(out).toHaveLength(0);
  });

  it('refuses a name that is not actually rising', () => {
    // MACD alone counts as "rising" for a reclaim, which is far too loose to
    // open a position on — this admitted names down 10% on the week.
    const falling = { aboveEma200Pct: -1, aboveEma50Pct: -2, momentum5: -10.3, macdBullish: true };
    expect(computeEntryCandidates({ ...base, indicators: { HOOD: falling } })).toHaveLength(0);
  });

  it('caps the column so it stays a shortlist', () => {
    const many = Array.from({ length: 40 }, (_, i) => `S${i}`);
    const indicators = Object.fromEntries(many.map(s => [s, turningUp]));
    const out = computeEntryCandidates({ ...base, symbols: many, indicators });
    expect(out).toHaveLength(DEFAULT_TRIM_POLICY.entry.maxRows);
  });

  it('ranks by score, then by the strength of the move', () => {
    const out = computeEntryCandidates({
      ...base,
      symbols: ['WEAK', 'STRONG', 'BEST'],
      indicators: {
        WEAK: { momentum5: 2, momentum20: -8, macdBullish: true },
        // same score, bigger move
        STRONG: { momentum5: 9, momentum20: -8, macdBullish: true },
        // long trend intact as well: a higher score
        BEST: { momentum5: 3, momentum20: -8, macdBullish: true, aboveEma200Pct: 4 },
      },
    });
    expect(out.map(e => e.symbol)).toEqual(['BEST', 'STRONG', 'WEAK']);
  });
});

describe('basing under the 200', () => {
  /** GRAB's shape, but with the trend already levelled off. */
  const based = {
    eligible: true, episodes: 3,
    forward60WinPct: 100, forward60MeanPct: 8.0, forward60Count: 3,
    basingNow: true, belowEma200Pct: 10.4,
    cvRecent: 5.5, cvBaseline: 14.3, cvRatio: 0.39, ema50SlopePct: -0.4,
  };
  const at = (over: Partial<typeof based> = {}, extra: any = {}) => computePositionActions({
    positions: sleeveOf([atGain('GRAB', 1200, -18)]),
    resolved: { GRAB: plain('GRAB') },
    indicators: { GRAB: { aboveEma200Pct: -10.4, aboveEma50Pct: -0.6, basing: { ...based, ...over }, ...extra } },
  }).actions.find(a => a.symbol === 'GRAB')!;

  it('flags a compressed, levelled base as an add', () => {
    const a = at();
    expect(a.direction).toBe('add');
    expect(a.reasonTag).toBe('BASING');
    expect(a.label).toContain('10.4% under EMA200');
    expect(a.label).toContain('range compressed to 39% of its usual');
    expect(a.label).toContain('EMA50 flat (-0.4% over 60d)');
    expect(a.label).toContain('3 past bases, 100% higher 60d later');
  });

  it('will not fire while the trend is still falling', () => {
    // GRAB as it actually stands: compressed, but the 50 EMA is still rolling
    // over. basingNow is the server's verdict and it is decisive.
    expect(at({ basingNow: false }).reasonTag).not.toBe('BASING');
  });

  it('refuses a base its own history does not support', () => {
    // CRM's shape: qualifying right now, but past bases resolved badly
    expect(at({ episodes: 5, forward60WinPct: 33 }).reasonTag).not.toBe('BASING');
    expect(at({ episodes: 2 }).reasonTag).not.toBe('BASING');
    expect(at({ eligible: false }).reasonTag).not.toBe('BASING');
  });

  it('yields to a fresh shallow dip, which is the better-evidenced shape', () => {
    const a = at({}, {
      reversion: {
        eligible: true, events: 13, unreclaimed: 0,
        medianReclaimDays: 2, p90ReclaimDays: 10, forward60WinPct: 83,
        below: true, belowByPct: 1.4, daysBelow: 4,
      },
    });
    expect(a.reasonTag).toBe('DIP REVERTS');
  });
});

/**
 * Confluence scales its dip-buy votes by this. "proven" must be exactly the
 * Action Board's ADD bar, so the two views cannot disagree about a name.
 */
describe('dip history verdict', () => {
  const stats = {
    eligible: true, events: 13, unreclaimed: 1,
    medianReclaimDays: 2, p90ReclaimDays: 10,
    forward60WinPct: 83, forward60MeanPct: 8.9, forward60Count: 12,
    below: true, belowByPct: 1.41, daysBelow: 4,
  };
  const under = (over: Partial<typeof stats> = {}, above = -1.41) =>
    dipHistoryVerdict(DEFAULT_TRIM_POLICY, { aboveEma200Pct: above, reversion: { ...stats, ...over } });

  it('has no opinion above the 200 EMA', () => {
    expect(under({}, 3)).toBeNull();
    expect(dipHistoryVerdict(DEFAULT_TRIM_POLICY, { aboveEma200Pct: null })).toBeNull();
  });

  it('is proven when the ADD gates pass, and boosts', () => {
    const v = under()!;
    expect(v.verdict).toBe('proven');
    expect(v.multiplier).toBeGreaterThan(1);
    expect(v.note).toContain('83% were higher 60d later');
  });

  it('stays proven when the ADD trigger is switched off on the board', () => {
    const off = { ...DEFAULT_TRIM_POLICY, meanReversion: { ...DEFAULT_TRIM_POLICY.meanReversion, enabled: false } };
    expect(dipHistoryVerdict(off, { aboveEma200Pct: -1.41, reversion: stats })!.verdict).toBe('proven');
  });

  it('vetoes a name whose dips mostly kept falling', () => {
    const v = under({ forward60WinPct: 38, forward60MeanPct: -4.2 })!;
    expect(v.verdict).toBe('failed');
    expect(v.multiplier).toBe(0);
    expect(v.note).toContain('38% higher 60d later');
  });

  it('vetoes a decent hit rate that still lost money on average', () => {
    expect(under({ forward60WinPct: 50, forward60MeanPct: -1 })!.verdict).toBe('failed');
  });

  it('is mixed when this dip is deeper than the record covers, and says so', () => {
    const v = under({ belowByPct: 12, daysBelow: 60 }, -12)!;
    expect(v.verdict).toBe('mixed');
    expect(v.multiplier).toBeGreaterThan(0);
    expect(v.multiplier).toBeLessThan(1);
    expect(v.note).toContain('deeper/longer');
  });

  it('is mixed when reclaims are slow despite a good win rate', () => {
    const v = under({ p90ReclaimDays: 200 })!;
    expect(v.verdict).toBe('mixed');
    expect(v.note).toContain('slow to reclaim');
  });

  it('treats too little history as unproven, not as licence', () => {
    expect(under({ events: 2 })!.verdict).toBe('unproven');
    const none = dipHistoryVerdict(DEFAULT_TRIM_POLICY, {
      aboveEma200Pct: -5, reversion: { eligible: false, reason: 'under 3y of EMA-200 history' },
    })!;
    expect(none.verdict).toBe('unproven');
    expect(none.note).toBe('under 3y of EMA-200 history');
  });

  it('judges a base by its base record, not the dip record', () => {
    const v = dipHistoryVerdict(DEFAULT_TRIM_POLICY, {
      aboveEma200Pct: -10,
      reversion: { ...stats, forward60WinPct: 30, forward60MeanPct: -5, belowByPct: 10, daysBelow: 150 },
      basing: { eligible: true, basingNow: true, episodes: 4, forward60WinPct: 75, forward60MeanPct: 6, belowEma200Pct: -10 },
    })!;
    expect(v.verdict).toBe('proven');
    expect(v.note).toContain('4 past bases');
  });
});

describe('dip history verdict — thin base record', () => {
  it('falls back to the dip record when the base sample is too small', () => {
    // UTIL as measured: basing now on 2 episodes, but 10 dips at 25% win
    const v = dipHistoryVerdict(DEFAULT_TRIM_POLICY, {
      aboveEma200Pct: -6.4,
      reversion: { eligible: true, events: 10, medianReclaimDays: 6, p90ReclaimDays: 81,
        forward60WinPct: 25, forward60MeanPct: 2.6, below: true, belowByPct: 6.4, daysBelow: 9 },
      basing: { eligible: true, basingNow: true, episodes: 2, forward60WinPct: 0 },
    })!;
    expect(v.verdict).toBe('failed');
    expect(v.note).toContain('10 past dips');
  });
});

describe('a correction is bought in tranches, as its waves complete', () => {
  // 1.6% of a 100k sleeve against an 8% floor: a $6,400 gap to stage
  const held = { positions: sleeveOf([atGain('TSLA', 1600, -25)]), resolved: { TSLA: anchor('TSLA') } };
  // Would fire `reversal` for the full gap on its own
  const turningUp = { momentum5: 2, momentum20: -16.8, macdBullish: true, rsi: 35, distanceFromMA20: '-4.3%' };

  const record = (episodes: number, firstLowUndercutPct: number | null) => ({
    sufficientSpan: true, episodes, medianLegs: 2, medianDepthPct: 38,
    byLow: [
      { low: 1, count: episodes, undercutPct: firstLowUndercutPct, forward60WinPct: 70, forward60MeanPct: 12, forward60Count: episodes },
      { low: 2, count: 2, undercutPct: 0, forward60WinPct: 60, forward60MeanPct: 9, forward60Count: 2 },
      { low: 3, count: 0, undercutPct: null, forward60WinPct: null, forward60MeanPct: null, forward60Count: 0 },
    ],
  });
  const low = (kind: 'lower' | 'higher', bouncePct = 22) =>
    ({ date: '2026-07-29', price: 300, kind, confirmedDate: '2026-08-05', bouncePct });

  const inCorrection = (now: object, history = record(6, 30)) => ({
    TSLA: {
      ...turningUp,
      correction: {
        eligible: true, thresholdPct: 20, minDepthPct: 30, history,
        now: {
          inCorrection: true, drawdownPct: 32, maxDepthPct: 39, peakDate: '2026-03-02',
          phase: 'rallying' as const, legsDown: 1, confirmedLows: 1, lastLow: low('lower'), ...now,
        },
      },
    },
  });
  const row = (indicators: any, extra: object = {}) =>
    computePositionActions({ ...held, indicators, ...extra }).actions.find(a => a.symbol === 'TSLA')!;

  it('releases the first tranche at a confirmed low, not the whole gap', () => {
    const t = row(inCorrection({}));
    expect(t.direction).toBe('add');
    expect(t.reasonTag).toBe('TRANCHE 1/3');
    expect(t.amountCAD).toBeCloseTo(6400 * 0.3);
    expect(t.label).toContain('tranche 1 of 3');
    expect(t.label).toContain('first low undercut 30% of the time');
  });

  it('will not buy while the first leg is still falling, whatever the oscillators say', () => {
    const t = row(inCorrection({ phase: 'declining', confirmedLows: 0, lastLow: null, newLegUnderway: true }));
    expect(t.direction).toBe('hold');
    expect(t.reasonTag).toBe('CORRECTION · LEG 1');
    expect(t.label).toContain('no tranche released yet');
    expect(t.label).toContain('20% bounce to confirm a low');
  });

  it('skips the first low on a symbol whose first lows usually break', () => {
    const t = row(inCorrection({}, record(6, 67)));
    expect(t.direction).toBe('hold');
    expect(t.label).toContain('first low undercut 67% of the time');
  });

  it('treats a thin record the same way — absent evidence is not licence', () => {
    const t = row(inCorrection({}, record(1, 0)));
    expect(t.direction).toBe('hold');
    expect(t.label).toContain('only 1 finished correction on record');
    // …and starts at the second low instead
    const second = row(inCorrection({ confirmedLows: 2, legsDown: 2 }, record(1, 0)));
    expect(second.reasonTag).toBe('TRANCHE 1/3');
  });

  it('releases the next tranche at a second low, a retest that held included', () => {
    const t = row(inCorrection({ confirmedLows: 2, higherLows: 1, lastLow: low('higher', 21) }));
    expect(t.reasonTag).toBe('TRANCHE 2/3');
    expect(t.amountCAD).toBeCloseTo(6400 * 0.6);
    expect(t.label).toContain('higher low of 2026-07-29 holding');
  });

  it('releases the last tranche when price closes above its last lower high', () => {
    const t = row(inCorrection({ confirmedLows: 2, brokeLowerHigh: true }));
    expect(t.reasonTag).toBe('TRANCHE 3/3');
    expect(t.amountCAD).toBeCloseTo(6400);
  });

  it('holds a released tranche back while a new decline is underway', () => {
    const t = row(inCorrection({ phase: 'declining', confirmedLows: 1, lastLow: low('lower', 4) }));
    expect(t.direction).toBe('hold');
    expect(t.label).toContain('not buying into the decline');
    expect(t.reasonTag).toBe('T1/3 PAUSED');
  });

  const bought = (amountCAD: number, date: string, daysAgo = 3) => ({
    TSLA: {
      lastBuyDate: date, daysAgo, buyCount: 1, lastBuyShares: 5, lastBuyAmountCAD: amountCAD,
      totalSharesBought: 5, totalAmountCAD: amountCAD, events: [{ date, shares: 5, amountCAD }],
    },
  });

  it('nets what you have bought since the peak off the released share', () => {
    const t = row(inCorrection({ confirmedLows: 2 }), { recentBuys: bought(1000, '2026-08-06') });
    // plan = 6400 still short + 1000 already in; 60% released; 1000 of it bought
    expect(t.amountCAD).toBeCloseTo(7400 * 0.6 - 1000);
    expect(t.label).toContain('$1,000 already in since the peak');
    // Not greyed by the 14-day add cooldown: tranche two must not be muted
    // for having just bought tranche one
    expect(t.suppressed).toBe(false);
  });

  it('stops asking once the released tranche is filled', () => {
    const t = row(inCorrection({}), { recentBuys: bought(3000, '2026-08-06') });
    expect(t.direction).toBe('hold');
    expect(t.label).toContain('tranche 1 of 3 already in');
    expect(t.reasonTag).toBe('T1/3 FILLED');
  });

  it('does not count buys from before the correction began', () => {
    const t = row(inCorrection({}), { recentBuys: bought(3000, '2026-01-15', 300) });
    expect(t.amountCAD).toBeCloseTo(6400 * 0.3);
  });

  it('stages a share of the position when it is already inside its band', () => {
    const t = computePositionActions({
      positions: sleeveOf([atGain('TSLA', 10000, -25)]),
      resolved: { TSLA: anchor('TSLA') },
      indicators: inCorrection({}),
    }).actions.find(a => a.symbol === 'TSLA')!;
    expect(t.amountCAD).toBeCloseTo(10000 * 0.2 * 0.3);   // 20% plan, first 30%
  });

  it('hands back to the snapshot triggers outside a correction', () => {
    const t = row({ TSLA: { ...turningUp, correction: { eligible: true, now: { inCorrection: false, drawdownPct: 6 } } } });
    expect(t.reasonTag).toBe('TURNING UP');
    expect(t.amountCAD).toBeCloseTo(6400);
  });

  it('summarises the row as separate lines, ending on what would make it an add', () => {
    const last = (t: { points?: { k: string; v: string; key?: boolean }[] }) => t.points![t.points!.length - 1];

    const falling = row(inCorrection({ phase: 'declining', confirmedLows: 0, lastLow: null, newLegUnderway: true }));
    expect(falling.points!.map(p => p.k)).toEqual(
      ['Drawdown', 'Wave', 'Tranches', 'Bought', 'Track record', 'Size', 'Becomes an add when']);
    expect(last(falling)).toMatchObject({ key: true, v: expect.stringContaining('bounces 20% off a low') });
    expect(last(falling).v).toContain('releases tranche 1');

    const filled = row(inCorrection({ lastLowerHigh: { date: '2026-06-01', price: 427.15 }, confirmedLows: 2 }),
      { recentBuys: bought(9000, '2026-08-06') });
    expect(last(filled).v).toContain('closes above the $427.15 lower high');
    expect(last(filled).v).toContain('releases tranche 3');

    // With something to buy, the last lines are the amount and the next step
    const due = row(inCorrection({}));
    expect(due.points!.find(p => p.key)).toMatchObject({ k: 'Add now', v: '$1,920 — tranche 1 of 3' });
    expect(last(due).k).toBe('Next tranche when');
  });

  it('can be turned off', () => {
    const t = row(inCorrection({ phase: 'declining', confirmedLows: 0, lastLow: null }), { policy: { correction: { ...DEFAULT_TRIM_POLICY.correction, enabled: false } } });
    expect(t.reasonTag).toBe('TURNING UP');
  });

  it('never proposes a first bounce as a new entry, and stages the starter', () => {
    const entry = (now: object) => computeEntryCandidates({
      symbols: ['TSLA'], resolved: { TSLA: anchor('TSLA') }, sleeveValue: 100000,
      indicators: inCorrection(now), policy: { entry: { ...DEFAULT_TRIM_POLICY.entry, minScore: 0 } },
    });
    expect(entry({ confirmedLows: 0, lastLow: null, phase: 'declining' })).toHaveLength(0);
    const [e] = entry({});
    expect(e.reasonTag).toBe('TRANCHE 1/3');
    expect(e.amountCAD).toBeCloseTo(8000 * 0.3);
  });
});

describe('every row carries its summary as separate lines', () => {
  const lastKey = (a: { points?: { k: string; v: string; key?: boolean }[] }) =>
    a.points!.filter(p => p.key).map(p => p.k);

  it('ends a trim on the amount, and a sell on the amount', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([pos('NVDA', 19000), pos('OSCR', 3000)]),
      resolved: { NVDA: anchor('NVDA'), OSCR: anchor('OSCR', { verdict: 'sell' }) },
      policy: { neverSellAtALoss: false },
    });
    const trim = actions.find(a => a.symbol === 'NVDA')!;
    expect(trim.points![0]).toEqual({ k: 'Why', v: '19.0% vs 15% cap' });
    expect(lastKey(trim)).toEqual(['Trim now']);
    expect(trim.points!.find(p => p.key)!.v).toContain('$4,000');
    expect(lastKey(actions.find(a => a.symbol === 'OSCR')!)).toEqual(['Sell now']);
  });

  it('says when a blocked exit becomes a sell', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('OSCR', 3000, -20)]),
      resolved: { OSCR: anchor('OSCR', { verdict: 'sell' }) },
    });
    const t = actions.find(a => a.symbol === 'OSCR')!;
    expect(lastKey(t)).toEqual(['Becomes a sell when']);
    expect(t.points!.find(p => p.key)!.v).toContain('needs +25% from here');
  });

  it('says what a subscale hold is waiting for, and how big the add would be', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('TSLA', 1600, -10)]), resolved: { TSLA: anchor('TSLA') },
    });
    const t = actions.find(a => a.symbol === 'TSLA')!;
    expect(lastKey(t)).toEqual(['Becomes an add when']);
    expect(t.points!.find(p => p.key)!.v).toContain('$6,400 gap');
  });

  it('gives an in-band hold both directions', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([pos('NVDA', 10000)]), resolved: { NVDA: anchor('NVDA') },
    });
    const t = actions.find(a => a.symbol === 'NVDA')!;
    expect(lastKey(t)).toEqual(['Becomes an add when', 'Becomes a trim when']);
    expect(t.points![0].v).toContain('inside its band (8–15%)');
    expect(t.points!.find(p => p.k === 'Becomes a trim when')!.v).toContain('passes 16% of sleeve');
  });

  it('ends an ordinary add on the amount', () => {
    const { actions } = computePositionActions({
      positions: sleeveOf([atGain('TSLA', 1600, -10)]), resolved: { TSLA: anchor('TSLA') },
      indicators: { TSLA: { momentum5: 2, momentum20: -16.8, macdBullish: true, rsi: 35, distanceFromMA20: '-4.3%' } },
    });
    const t = actions.find(a => a.symbol === 'TSLA')!;
    expect(t.points![0].v).toContain('Turning up: +2.0% in 5d');
    expect(lastKey(t)).toEqual(['Add now']);
    expect(t.points!.find(p => p.key)!.v).toContain('$6,400');
  });
});

describe('an exit you made conditional waits for its condition', () => {
  const exit = (gainPct: number, exitCondition: object, policy: object = {}) => computePositionActions({
    positions: sleeveOf([atGain('BIOX', 3000, gainPct)]),
    resolved: { BIOX: plain('BIOX', { verdict: 'sell', exitCondition: exitCondition as any }) },
    policy,
  }).actions.find(a => a.symbol === 'BIOX')!;

  it('holds a profit-target exit that has not been reached, and says how far it is', () => {
    const t = exit(3, { type: 'pnl', pnlPct: 25 });
    expect(t.direction).toBe('hold');
    expect(t.reasonTag).toBe('EXIT AT +25%');
    const last = t.points![t.points!.length - 1];
    expect(last).toMatchObject({ k: 'Becomes a sell when', key: true });
    expect(last.v).toContain('it reaches +25% — a +21% move from here');
  });

  it('sells once the target is reached', () => {
    const t = exit(27, { type: 'pnl', pnlPct: 25 });
    expect(t.direction).toBe('sell');
    expect(t.amountCAD).toBeCloseTo(3000);
    expect(t.points!.find(p => p.k === 'Your condition')!.v).toBe('Exit at +25% — met');
  });

  it('keeps a breakeven exit in hold under water even with the loss rule off', () => {
    const t = exit(-20, { type: 'pnl', pnlPct: 0, breakeven: true }, { neverSellAtALoss: false });
    expect(t.direction).toBe('hold');
    expect(t.reasonTag).toBe('EXIT @ BE');
  });

  it('reads a negative target as a stop, and lets it sell at a loss', () => {
    // Above the stop: nothing to do
    const above = exit(-8, { type: 'pnl', pnlPct: -20 });
    expect(above.direction).toBe('hold');
    expect(above.reasonTag).toBe('STOP AT -20%');
    // Through it: a sell, even with "never sell at a loss" on — a stop can only
    // ever be a loss, so the loss rule cannot be allowed to veto it
    const hit = exit(-24, { type: 'pnl', pnlPct: -20 });
    expect(hit.direction).toBe('sell');
  });

  it('still sells on a verdict with no condition, or one it cannot evaluate', () => {
    expect(exit(5, { type: 'now' }).direction).toBe('sell');
    expect(exit(5, { type: 'custom', note: 'after earnings' }).direction).toBe('sell');
  });
});

describe('risk-based sells', () => {
  const history = {
    sufficientSpan: true, episodes: 5, medianLegs: 2, maxLegs: 3, medianDepthPct: 35, p90DepthPct: 50,
    byLow: [{ low: 1, count: 5, undercutPct: 40, forward60WinPct: 60, forward60MeanPct: 5, forward60Count: 5 }],
  };
  // Three factors: trend broken, beyond its record, still falling
  const broken = {
    riskRecord: BACKED,
    aboveEma50Pct: -8, aboveEma200Pct: -22, momentum20: -6,
    correction: {
      eligible: true, thresholdPct: 15, history,
      now: { inCorrection: true, drawdownPct: 58, maxDepthPct: 58, peakDate: '2026-02-02', phase: 'declining' as const, legsDown: 3, newLegUnderway: true, confirmedLows: 2 },
    },
  };
  const board = (gainPct: number, ind: object, policy: object = {}, fw = plain('XYZ')) => computePositionActions({
    positions: sleeveOf([atGain('XYZ', 3000, gainPct)]), resolved: { XYZ: fw },
    indicators: { XYZ: ind as any }, policy,
  });
  const row = (...a: Parameters<typeof board>) => board(...a).actions.find(x => x.symbol === 'XYZ')!;

  it('proposes closing a position when three factors agree', () => {
    const t = row(-10, broken, { neverSellAtALoss: false });
    expect(t.direction).toBe('sell');
    expect(t.reasonTag).toBe('RISK 3/7');
    expect(t.amountCAD).toBeCloseTo(3000);
    expect(t.points!.filter(p => p.k.startsWith('Risk')).map(p => p.v)).toEqual([
      'long trend broken — 22% under its EMA200, with the EMA50 beneath it',
      '58% off its high — deeper than 90% of its 5 past corrections (50%)',
      'still falling — leg 3 down underway, no low yet',
    ]);
  });

  it('counts the loss budget as a fourth', () => {
    expect(row(-45, broken, { neverSellAtALoss: false }).reasonTag).toBe('RISK 4/7');
  });

  it('does not fire on two factors', () => {
    const t = row(-10, { ...broken, aboveEma200Pct: -4 }, { neverSellAtALoss: false });
    expect(t.direction).not.toBe('sell');
  });

  it('waits in hold under the loss rule, flagged and counted', () => {
    const b = board(-10, broken);
    const t = b.actions.find(x => x.symbol === 'XYZ')!;
    expect(t.direction).toBe('hold');
    expect(t.reasonTag).toBe('RISK 3/7 @ BE');
    expect(b.trim.blocked.map(c => c.trigger)).toEqual(['risk-exit']);
    expect(t.points![t.points!.length - 1].v).toContain('"no sells at a loss" is switched off');
  });

  it('vetoes an add on the same position rather than averaging into it', () => {
    // Rallying at a confirmed low would release a tranche — but not with three flags up
    const rallying = {
      ...broken, momentum20: -20,
      correction: { ...broken.correction, now: { ...broken.correction.now, phase: 'rallying' as const, newLegUnderway: false,
        lastLow: { date: '2026-10-01', price: 10, kind: 'lower' as const, confirmedDate: '2026-10-09', bouncePct: 16 } } },
    };
    const t = row(-10, rallying);
    expect(t.direction).toBe('hold');
    expect(t.points!.find(p => p.k === 'Add vetoed')).toBeDefined();
  });

  it('sells part of it when set to, as a trim', () => {
    const t = row(-10, broken, { neverSellAtALoss: false, riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, sellPct: 50 } });
    expect(t.direction).toBe('trim');
    expect(t.amountCAD).toBeCloseTo(1500);
  });

  it('leaves exit-marked and broad-market positions alone, and can be turned off', () => {
    expect(row(-10, broken, { neverSellAtALoss: false }, plain('XYZ', { sector: 'Broad Market' })).direction).not.toBe('sell');
    expect(row(-10, broken, { neverSellAtALoss: false, riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, enabled: false } }).direction).not.toBe('sell');
    const marked = row(-10, broken, { neverSellAtALoss: false }, plain('XYZ', { verdict: 'sell' }));
    expect(marked.reasonTag).toBe('EXIT');
  });
});

describe('risk exits are judged against the market', () => {
  const history = {
    sufficientSpan: true, episodes: 5, medianLegs: 2, maxLegs: 3, medianDepthPct: 35, p90DepthPct: 50,
    byLow: [{ low: 1, count: 5, undercutPct: 40, forward60WinPct: 60, forward60MeanPct: 5, forward60Count: 5 }],
  };
  // Trend broken, beyond its record, and an 18% slide in 20 days
  const ind = {
    riskRecord: BACKED,
    aboveEma50Pct: -8, aboveEma200Pct: -22, momentum20: -18,
    correction: {
      eligible: true, thresholdPct: 15, history,
      now: { inCorrection: true, drawdownPct: 58, maxDepthPct: 58, peakDate: '2026-02-02', phase: 'rallying' as const, legsDown: 3, newLegUnderway: false, confirmedLows: 3 },
    },
  };
  const calm = { score: 40, label: 'Leaning bullish', drawdownPct: 1.4, inCorrection: false, return20dPct: -1 };
  const selloff = { score: -60, label: 'Bearish', drawdownPct: 14, inCorrection: true, return20dPct: -11 };
  const row = (market: object | null, policy: object = {}) => computePositionActions({
    positions: sleeveOf([atGain('XYZ', 3000, -10)]), resolved: { XYZ: plain('XYZ') },
    indicators: { XYZ: ind as any }, market: market as any, policy: { neverSellAtALoss: false, ...policy },
  }).actions.find(x => x.symbol === 'XYZ')!;

  it('counts a slide in full when the market is flat, and says whose weakness it is', () => {
    const t = row(calm);
    expect(t.reasonTag).toBe('RISK 3/7');
    expect(t.points!.map(p => p.v)).toContain('still falling — -18% in 20 days, 17 points worse than the market');
    expect(t.points!.find(p => p.k === 'Market')!.v).toContain("this weakness is the position's own");
  });

  it('does not count the slide twice while the index itself is correcting', () => {
    const t = row(selloff);
    // Trend broken + beyond its record is two, not three
    expect(t.direction).not.toBe('sell');
  });

  it('does not call it falling when it only fell with the market', () => {
    // Index not in a correction, so nothing is absorbed — the slide just is not excess
    const t = row({ ...calm, return20dPct: -12 });
    expect(t.direction).not.toBe('sell');
  });

  it('falls back to the raw reading with no market data, or with the adjustment off', () => {
    expect(row(null).reasonTag).toBe('RISK 3/7');
    const off = row(selloff, { riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, marketAdjust: false } });
    expect(off.reasonTag).toBe('RISK 3/7');
    expect(off.points!.find(p => p.k === 'Market')).toBeUndefined();
  });
});

describe('risk exits are judged against the sector as well', () => {
  const history = {
    sufficientSpan: true, episodes: 5, medianLegs: 2, maxLegs: 3, medianDepthPct: 35, p90DepthPct: 50,
    byLow: [{ low: 1, count: 5, undercutPct: 40, forward60WinPct: 60, forward60MeanPct: 5, forward60Count: 5 }],
  };
  // Beyond its record, 14% under its 200, and an 18% slide — in a calm market
  const ind = {
    riskRecord: BACKED,
    aboveEma50Pct: -6, aboveEma200Pct: -14, momentum20: -18,
    correction: {
      eligible: true, thresholdPct: 15, history,
      now: { inCorrection: true, drawdownPct: 58, maxDepthPct: 58, peakDate: '2026-02-02', phase: 'rallying' as const, legsDown: 3, newLegUnderway: false, confirmedLows: 3 },
    },
  };
  const market = (tech: object | null) => ({
    score: 40, label: 'Leaning bullish', drawdownPct: 3, inCorrection: false, return20dPct: -1, vs200Pct: 3,
    bySector: tech ? { Tech: { etf: 'XLK', drawdownPct: 16, inCorrection: true, ...tech } } : {},
  });
  const row = (m: object) => computePositionActions({
    positions: sleeveOf([atGain('XYZ', 3000, -10)]), resolved: { XYZ: plain('XYZ') },
    indicators: { XYZ: ind as any }, market: m as any, policy: { neverSellAtALoss: false },
  }).actions.find(x => x.symbol === 'XYZ')!;

  it('is a risk exit against a calm market alone', () => {
    expect(row(market(null)).reasonTag).toBe('RISK 3/7');
  });

  it('is not one when its sector fell nearly as far', () => {
    // Sector fund 9% under its own 200 and down 12% in 20 days: the position is
    // only 5 points and 6 points worse, which is neither a broken trend nor a slide
    const t = row(market({ return20dPct: -12, vs200Pct: -9 }));
    expect(t.direction).not.toBe('sell');
  });

  it('still is when it is far worse than a weak sector, and names the benchmark', () => {
    const t = row(market({ return20dPct: -2, vs200Pct: -1 }));
    expect(t.reasonTag).toBe('RISK 3/7');
    expect(t.points!.map(p => p.v)).toContain('still falling — -18% in 20 days, 16 points worse than its sector (XLK)');
    expect(t.points!.find(p => p.k === 'Market')!.v).toContain('Tech (XLK) 16% off its high, -2% in 20 days');
  });
});

describe('risk-based trims', () => {
  const tag = (actions: { symbol: string; reasonTag: string }[], s: string) => actions.find(a => a.symbol === s)!;

  describe('a sector over its cap', () => {
    // Tech at 30% of a 100k sleeve against a 20% cap: $10,000 to come off
    const input = {
      positions: sleeveOf([pos('AAA', 14000), pos('BBB', 10000), pos('CCC', 6000)]),
      resolved: { AAA: anchor('AAA'), BBB: anchor('BBB'), CCC: anchor('CCC'), FILL: plain('FILL', { sector: 'Other' }) },
      sectorOverrides: { Tech: { cap: 20 } },
      // The per-pass clamp applies to a sector trim as to any derived size;
      // lifted here so the allocation itself is what is being read
      policy: { maxTrimPctOfPosition: 100 },
    };

    it('shares the excess by room above each floor, and never goes below one', () => {
      const { actions } = computePositionActions(input);
      // Room above the 8% floor: AAA 6000, BBB 2000, CCC none. Only $8,000 of
      // room exists for a $10,000 excess, so each gives up all it has
      const a = tag(actions, 'AAA') as any;
      expect(a.reasonTag).toBe('SECTOR CAP');
      expect(a.direction).toBe('trim');
      expect(a.amountCAD).toBeCloseTo(6000);
      expect((tag(actions, 'BBB') as any).amountCAD).toBeCloseTo(2000);
      expect((tag(actions, 'CCC') as any).direction).toBe('hold');
      expect(a.points[0].v).toContain('Tech is 30% of the sleeve vs its 20% cap');
    });

    it('splits proportionally when there is more room than excess', () => {
      const { actions } = computePositionActions({ ...input, sectorOverrides: { Tech: { cap: 26 } } });
      // $4,000 excess over $8,000 of room: half of each position's room
      expect((tag(actions, 'AAA') as any).amountCAD).toBeCloseTo(3000);
      expect((tag(actions, 'BBB') as any).amountCAD).toBeCloseTo(1000);
    });

    it('gives a position under water no share while the loss rule is on', () => {
      const under = { ...input, positions: sleeveOf([pos('AAA', 14000), atGain('BBB', 10000, -20), pos('CCC', 6000)]) };
      const { actions } = computePositionActions({ ...under, sectorOverrides: { Tech: { cap: 26 } } });
      // The whole $4,000 excess lands on AAA; BBB is not asked to sell at a loss
      expect((tag(actions, 'AAA') as any).amountCAD).toBeCloseTo(4000);
      expect((tag(actions, 'BBB') as any).direction).toBe('hold');
      // With the rule off it shares again
      const off = computePositionActions({ ...under, sectorOverrides: { Tech: { cap: 26 } }, policy: { ...under.policy, neverSellAtALoss: false } });
      expect((tag(off.actions, 'BBB') as any).amountCAD).toBeCloseTo(1000);
    });

    it('stays quiet inside the tolerance, and can be turned off', () => {
      const within = computePositionActions({ ...input, sectorOverrides: { Tech: { cap: 29.5 } } });
      expect((tag(within.actions, 'AAA') as any).direction).toBe('hold');
      const off = computePositionActions({ ...input, policy: { ...input.policy, riskTrim: { ...DEFAULT_TRIM_POLICY.riskTrim, sectorCap: false } } });
      expect((tag(off.actions, 'AAA') as any).direction).toBe('hold');
    });
  });

  describe('a price target', () => {
    const at = (closeCAD: number, extra: object = {}, policy: object = {}, gain = 30) => computePositionActions({
      positions: sleeveOf([atGain('NVDA', 10000, gain)]), resolved: { NVDA: anchor('NVDA') },
      indicators: { NVDA: { closeCAD, targetCAD: 200, targetSource: 'yours', ...extra } as any }, policy,
    }).actions.find(a => a.symbol === 'NVDA')!;

    it('takes a slice when price reaches the target you set', () => {
      const t = at(204);
      expect(t.direction).toBe('trim');
      expect(t.reasonTag).toBe('AT TARGET');
      expect(t.amountCAD).toBeCloseTo(2500);
      expect(t.points![0].v).toContain('At your price target: $204.00 vs $200.00 (2% past it)');
    });

    it('counts just short of it, but not well short', () => {
      expect(at(197).reasonTag).toBe('AT TARGET');
      expect(at(190).direction).toBe('hold');
    });

    it('ignores the analyst mean unless asked, and never trims a loser to a target', () => {
      expect(at(204, { targetSource: 'analyst' }).direction).toBe('hold');
      const on = at(204, { targetSource: 'analyst' }, { riskTrim: { ...DEFAULT_TRIM_POLICY.riskTrim, analystTargets: true } });
      expect(on.points![0].v).toContain('the analyst mean target');
      expect(at(204, {}, {}, -5).direction).toBe('hold');
    });
  });

  describe('earnings and a weak sector', () => {
    // In profit and above both EMAs: an ordinary 10% above-trend trim
    const hot = { aboveEma50Pct: 6, aboveEma200Pct: 18, momentum5: 2, macdBullish: true };
    const weakTech = {
      score: 10, label: 'Neutral', drawdownPct: 3, inCorrection: false, return20dPct: -1,
      bySector: { Tech: { etf: 'XLK', label: 'Bearish', drawdownPct: 16, return20dPct: -7, inCorrection: true } },
    };
    const row = (ind: object, market: object | null = null) => computePositionActions({
      positions: sleeveOf([atGain('NVDA', 10000, 30)]), resolved: { NVDA: anchor('NVDA') },
      indicators: { NVDA: ind as any }, market: market as any,
    }).actions.find(a => a.symbol === 'NVDA')!;

    it('never trim on their own', () => {
      expect(row({ earningsInDays: 2 }, weakTech).direction).toBe('hold');
    });

    it('make an existing rule-of-thumb trim larger, and say why', () => {
      expect(row(hot).amountCAD).toBeCloseTo(1000);
      const t = row({ ...hot, earningsInDays: 3 }, weakTech);
      expect(t.amountCAD).toBeCloseTo(2000);                 // 10% + 5% + 5%
      expect(t.points!.filter(p => p.k === 'Adds risk').map(p => p.v)).toEqual([
        'earnings in 3 days', 'Tech (XLK) is bearish, 16% off its high',
      ]);
      expect(t.points!.find(p => p.k === 'Sized up')!.v).toBe('+10% of the position for that');
    });

    it('ignore earnings that are further out', () => {
      expect(row({ ...hot, earningsInDays: 20 }).amountCAD).toBeCloseTo(1000);
    });
  });
});

describe('the chart-reading trims are harder to trip', () => {
  const inBand = { positions: sleeveOf([atGain('ADP', 10000, 27)]), resolved: { ADP: anchor('ADP') } };
  const above = { aboveEma50Pct: 10, aboveEma200Pct: 21 };
  const ranked = (percentile: number) => ({ eligible: true, percentile, current: 21, days: 750 });

  it('does not call a position extended when this is where it usually sits', () => {
    const { candidates } = computeTrimCandidates({
      ...inBand, indicators: { ADP: { ...above, extension: ranked(55) } },
    });
    expect(candidates).toHaveLength(0);
  });

  it('does when the stretch is rare for it, and says how rare', () => {
    const c = computeTrimCandidates({
      ...inBand, indicators: { ADP: { ...above, extension: ranked(93) } },
    }).candidates[0];
    expect(c.trigger).toBe('above-trend');
    expect(c.reasons[0]).toContain('further above its EMA200 than on 93% of days in three years');
  });

  it('falls back to a fixed distance when there is no record to rank against', () => {
    const none = { eligible: false, reason: 'insufficient-history' };
    expect(computeTrimCandidates({ ...inBand, indicators: { ADP: { ...above, extension: none } } }).candidates).toHaveLength(1);
    // 9% over the 200 is under the 15% fallback
    expect(computeTrimCandidates({ ...inBand, indicators: { ADP: { aboveEma50Pct: 4, aboveEma200Pct: 9, extension: none } } }).candidates).toHaveLength(0);
  });

  it('ignores a hairline break of a line', () => {
    // 0.1% under the 20-day and MACD rolled over: one real crack, not two
    const wobble = { aboveEma200Pct: 8.9, aboveEma50Pct: 4, distanceFromMA20: '-0.1%', momentum5: 2.5, macdBullish: false };
    const { candidates } = computeTrimCandidates({ ...inBand, indicators: { ADP: wobble } });
    expect(candidates.map(c => c.trigger)).not.toContain('losing-support');
  });

  it('does not read a flat week as fading', () => {
    const c = computeTrimCandidates({
      ...inBand, indicators: { ADP: { ...above, momentum5: -0.1, macdBullish: true } },
    }).candidates[0];
    expect(c.aboveTrend?.fading).toBe(false);
  });

  it('leaves an Anchor under its floor alone, but still honours its band and rungs', () => {
    const subscale = { positions: sleeveOf([atGain('AMZN', 4000, 27)]), resolved: { AMZN: anchor('AMZN') } };
    const hot = { ...above, rsi: 81, momentum5: 15, distanceFromMA50: '23%', bollingerB: 1.1 };
    expect(computeTrimCandidates({ ...subscale, indicators: { AMZN: hot } }).candidates).toHaveLength(0);
    // The row still says it is stretched — as a note on a hold, not a trade
    const row = computePositionActions({ ...subscale, indicators: { AMZN: above } }).actions.find(a => a.symbol === 'AMZN')!;
    expect(row.direction).toBe('hold');
    expect(row.label).toContain('above trend');
    // A profit rung is an instruction, so it is not blocked
    const rung = computeTrimCandidates({
      positions: sleeveOf([atGain('AMZN', 4000, 160)]), resolved: { AMZN: anchor('AMZN') },
      policy: { ladder: { ...DEFAULT_TRIM_POLICY.ladder, fireOn: 'level' } },
    });
    expect(rung.candidates[0].trigger).toBe('profit-target');
    // And the protection can be switched off
    const off = computeTrimCandidates({ ...subscale, indicators: { AMZN: above }, policy: { protectSubscaleAnchors: false } });
    expect(off.candidates[0].trigger).toBe('above-trend');
  });
});

describe('a risk exit has to earn the right to propose a sale', () => {
  const history = {
    sufficientSpan: true, episodes: 5, medianLegs: 2, maxLegs: 3, medianDepthPct: 35, p90DepthPct: 50,
    byLow: [{ low: 1, count: 5, undercutPct: 40, forward60WinPct: 60, forward60MeanPct: 5, forward60Count: 5 }],
  };
  const deep = {
    eligible: true, thresholdPct: 15, history,
    now: { inCorrection: true, drawdownPct: 58, maxDepthPct: 58, peakDate: '2026-02-02', phase: 'declining' as const, legsDown: 3, newLegUnderway: true, confirmedLows: 2 },
  };
  const shallow = { ...deep, now: { ...deep.now, drawdownPct: 30, maxDepthPct: 30, legsDown: 2 } };
  // Trend broken + beyond its record + still falling
  const three = { riskRecord: BACKED, aboveEma50Pct: -8, aboveEma200Pct: -22, momentum20: -6, correction: deep };
  const row = (ind: object, gainPct = -10, fw = plain('XYZ'), policy: object = {}) => computePositionActions({
    positions: sleeveOf([atGain('XYZ', 3000, gainPct)]), resolved: { XYZ: fw },
    indicators: { XYZ: ind as any }, policy: { neverSellAtALoss: false, ...policy },
  });
  const one = (...a: Parameters<typeof row>) => row(...a).actions.find(x => x.symbol === 'XYZ')!;
  const lastLine = (t: { points?: { k: string; v: string }[] }) => t.points![t.points!.length - 1];

  describe('more than price', () => {
    // Trend broken, down 45% on cost, a new leg underway — and nothing else
    const priceOnly = { riskRecord: BACKED, aboveEma50Pct: -8, aboveEma200Pct: -22, momentum20: -6, correction: shallow };

    it('will not sell on a sharp drop alone, however many ways it is read', () => {
      const b = row(priceOnly, -45);
      const t = b.actions.find(x => x.symbol === 'XYZ')!;
      expect(t.direction).toBe('hold');
      expect(t.reasonTag).toBe('RISK 3/7 · WATCH');
      expect(b.trim.watch[0].reason).toBe('price-only');
      expect(t.points!.find(p => p.k === 'Not a sell because')!.v).toContain('reading of the price having fallen');
      expect(lastLine(t)).toMatchObject({ k: 'Becomes a sell when', key: true });
      expect(lastLine(t).v).toContain('more than price');
    });

    it('does once a factor of another kind joins them', () => {
      expect(one(three).direction).toBe('sell');
    });

    it('can be switched off', () => {
      expect(one(priceOnly, -45, plain('XYZ'), { riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, requireEvidence: false } }).direction).toBe('sell');
    });
  });

  describe('Anchors', () => {
    it('are only watched at three factors', () => {
      const b = row(three, -10, anchor('XYZ'));
      const t = b.actions.find(x => x.symbol === 'XYZ')!;
      expect(t.reasonTag).toBe('RISK 3/7 · WATCH');
      expect(b.trim.watch[0].reason).toBe('anchor');
      expect(lastLine(t).v).toContain('1 more factor agrees — an Anchor needs 4 of 7, and then only 50% is sold');
    });

    it('are reduced, not closed, at four', () => {
      const t = one(three, -45, anchor('XYZ'));
      expect(t.reasonTag).toBe('RISK 4/7');
      expect(t.direction).toBe('trim');
      expect(t.amountCAD).toBeCloseTo(1500);
    });

    it('leave a Speculative on the ordinary rule', () => {
      const t = one(three, -10);
      expect(t.direction).toBe('sell');
      expect(t.amountCAD).toBeCloseTo(3000);
    });
  });

  describe('its own record', () => {
    const withRecord = (riskRecord: object | null) => ({ ...three, riskRecord });

    it('sells where the signal has happened before and the price fell after', () => {
      const t = one(three);
      expect(t.direction).toBe('sell');
      expect(t.points!.find(p => p.k === 'Its record')!.v).toBe(
        '6 past times 3+ of these agreed: lower 60 days later 75% of the time (average -14%), against 42% on any day');
    });

    it('only watches where the price usually recovered', () => {
      const bounced = { ...BACKED, byCount: { ...BACKED.byCount, '3': { count: 5, lowerPct: 40, meanPct: 6 } } };
      const b = row(withRecord(bounced));
      const t = b.actions.find(x => x.symbol === 'XYZ')!;
      expect(t.reasonTag).toBe('RISK 3/7 · WATCH');
      expect(b.trim.watch[0].reason).toBe('unproven');
      expect(t.points!.find(p => p.k === 'Its record')!.v).toContain('lower 60 days later 40% of the time (average +6%)');
    });

    it('only watches where it has happened too rarely to say', () => {
      // Four clean cases is still under the bar of five
      const rare = { ...BACKED, byCount: { ...BACKED.byCount, '3': { count: 4, lowerPct: 100, meanPct: -30 } } };
      const t = one(withRecord(rare));
      expect(t.reasonTag).toBe('RISK 3/7 · WATCH');
      expect(t.points!.find(p => p.k === 'Not a sell because')!.v).toBe('it has only happened 4 times — too few to trust');
    });

    it('only watches where the signal adds little to the base rate', () => {
      // Lower 60% of the time after the signal — on a name lower 52% of all days
      const weak = { ...BACKED, baselineLowerPct: 52, byCount: { ...BACKED.byCount, '3': { count: 8, lowerPct: 60, meanPct: -4 } } };
      const t = one(withRecord(weak));
      expect(t.reasonTag).toBe('RISK 3/7 · WATCH');
      expect(t.points!.find(p => p.k === 'Not a sell because')!.v).toContain('barely more often than any ordinary day');
      // The same record on a name that rarely falls is a real edge
      expect(one(withRecord({ ...weak, baselineLowerPct: 35 })).direction).toBe('sell');
    });

    it('treats no record, or too little history, as no licence', () => {
      const never = { ...BACKED, byCount: { ...BACKED.byCount, '3': { count: 0, lowerPct: null, meanPct: null } } };
      expect(one(withRecord(never)).points!.find(p => p.k === 'Its record')!.v).toContain('have never agreed on it before');
      expect(one(withRecord({ eligible: false, reason: 'insufficient-history' })).reasonTag).toBe('RISK 3/7 · WATCH');
      expect(one(withRecord(null)).reasonTag).toBe('RISK 3/7 · WATCH');
    });

    it('looks the record up by the factors that can be replayed, not by your loss', () => {
      // Four factors, one of them the loss on cost: the record consulted is "3+"
      const t = one(three, -45);
      expect(t.reasonTag).toBe('RISK 4/7');
      expect(t.points!.find(p => p.k === 'Its record')!.v).toContain('6 past times 3+ of these agreed');
    });

    describe('at more than one window', () => {
      // Right for a month, wrong by half a year: falls after 80% of signals at
      // 20 days, but only 30% at 120
      const h = (count: number, lowerPct: number, meanPct: number) => ({ count, lowerPct, meanPct });
      const fades = {
        eligible: true, baselineLowerPct: 42, baselineByHorizon: { '20': 45, '60': 42, '120': 38 },
        byCount: {
          ...BACKED.byCount,
          '3': { ...h(6, 75, -14), horizons: { '20': h(7, 86, -9), '60': h(6, 75, -14), '120': h(6, 33, 21) } },
        },
      };

      it('shows the other windows beside the one the bar is measured at', () => {
        const t = one(withRecord(fades));
        expect(t.direction).toBe('sell');
        expect(t.points!.find(p => p.k === 'Its record')!.v).toContain('lower 60 days later 75% of the time');
        expect(t.points!.find(p => p.k === 'Other windows')!.v).toBe(
          '20 days: lower 86% of 7 (average -9%, any day 45%) · 120 days: lower 33% of 6 (average +21%, any day 38%)');
      });

      it('measures the bar at whichever window is chosen', () => {
        const at120 = one(withRecord(fades), -10, plain('XYZ'), { riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, recordHorizonDays: 120 } });
        expect(at120.reasonTag).toBe('RISK 3/7 · WATCH');
        expect(at120.points!.find(p => p.k === 'Its record')!.v).toContain('lower 120 days later 33% of the time (average +21%), against 38% on any day');
        expect(at120.points!.find(p => p.k === 'Not a sell because')!.v).toBe('the price usually recovered afterwards');
      });

      it('reads a record with no per-window detail as its 60-day one', () => {
        expect(one(three).points!.find(p => p.k === 'Other windows')).toBeUndefined();
        const at20 = one(three, -10, plain('XYZ'), { riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, recordHorizonDays: 20 } });
        expect(at20.reasonTag).toBe('RISK 3/7 · WATCH');
      });
    });

    it('can be switched off', () => {
      expect(one(withRecord(null), -10, plain('XYZ'), { riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, requireRecord: false } }).direction).toBe('sell');
    });
  });
});

describe('a hold says which action it is waiting to become', () => {
  const lean = (input: Parameters<typeof computePositionActions>[0], symbol: string) => {
    const a = computePositionActions(input).actions.find(x => x.symbol === symbol)!;
    expect(a.direction).toBe('hold');
    expect(a.amountCAD).toBe(0);
    return a.pending;
  };

  it('a sell, for an exit under water or short of its condition', () => {
    expect(lean({ positions: sleeveOf([atGain('OSCR', 3000, -20)]), resolved: { OSCR: anchor('OSCR', { verdict: 'sell' }) } }, 'OSCR')).toBe('sell');
    expect(lean({
      positions: sleeveOf([atGain('BIOX', 3000, 3)]),
      resolved: { BIOX: plain('BIOX', { verdict: 'sell', exitCondition: { type: 'pnl', pnlPct: 25 } }) },
    }, 'BIOX')).toBe('sell');
  });

  it('a trim, for a band breach under water or an armed rung', () => {
    expect(lean({ positions: sleeveOf([atGain('NVDA', 19000, -5)]), resolved: { NVDA: anchor('NVDA') } }, 'NVDA')).toBe('trim');
    expect(lean({
      positions: sleeveOf([atGain('NVDA', 10000, 160)]), resolved: { NVDA: anchor('NVDA') },
      indicators: { NVDA: { momentum5: 4, macdBullish: true } },
    }, 'NVDA')).toBe('trim');
  });

  it('an add, for a position short of its band or mid-correction', () => {
    expect(lean({ positions: sleeveOf([atGain('TSLA', 1600, -10)]), resolved: { TSLA: anchor('TSLA') } }, 'TSLA')).toBe('add');
  });

  it('nothing, for a position that is simply in its band', () => {
    expect(lean({ positions: sleeveOf([pos('NVDA', 10000)]), resolved: { NVDA: anchor('NVDA') } }, 'NVDA')).toBeUndefined();
  });
});

describe('only a trigger that is close moves a hold into an action column', () => {
  const row = (input: Parameters<typeof computePositionActions>[0], symbol: string) =>
    computePositionActions(input).actions.find(x => x.symbol === symbol)!;
  const exitAt = (gainPct: number) => row({
    positions: sleeveOf([atGain('OSCR', 3000, gainPct)]), resolved: { OSCR: anchor('OSCR', { verdict: 'sell' }) },
  }, 'OSCR');

  it('an exit is close when breakeven is a short move away, and not when it is far', () => {
    expect(exitAt(-8)).toMatchObject({ pending: 'sell', near: true });     // needs +9%
    expect(exitAt(-64)).toMatchObject({ pending: 'sell', near: false });   // needs +178%
  });

  it('a profit-target exit is close within the same distance of its target', () => {
    const at = (gainPct: number) => row({
      positions: sleeveOf([atGain('BIOX', 3000, gainPct)]),
      resolved: { BIOX: plain('BIOX', { verdict: 'sell', exitCondition: { type: 'pnl', pnlPct: 25 } }) },
    }, 'BIOX');
    expect(at(15).near).toBe(true);      // +9% from the target
    expect(at(-20).near).toBe(false);    // +56%
  });

  it('a position merely short of its band leans to an add without being close', () => {
    const t = row({ positions: sleeveOf([atGain('TSLA', 1600, -10)]), resolved: { TSLA: anchor('TSLA') } }, 'TSLA');
    expect(t).toMatchObject({ pending: 'add', near: false });
  });

  it('a correction is close only once a tranche is released and waiting for a bounce', () => {
    const corr = (now: object) => ({
      TSLA: { correction: {
        eligible: true, thresholdPct: 20,
        history: { sufficientSpan: true, episodes: 6, medianLegs: 2, medianDepthPct: 38,
          byLow: [{ low: 1, count: 6, undercutPct: 30, forward60WinPct: 70, forward60MeanPct: 12, forward60Count: 6 }] },
        now: { inCorrection: true, drawdownPct: 32, maxDepthPct: 39, peakDate: '2026-03-02', legsDown: 1, ...now },
      } },
    });
    const base = { positions: sleeveOf([atGain('TSLA', 1600, -25)]), resolved: { TSLA: anchor('TSLA') } };
    const low = { date: '2026-07-29', price: 300, kind: 'lower' as const, confirmedDate: '2026-08-05', bouncePct: 4 };
    // Released, then turned down again: a bounce is all it needs
    expect(row({ ...base, indicators: corr({ phase: 'declining', confirmedLows: 1, lastLow: low }) as any }, 'TSLA'))
      .toMatchObject({ pending: 'add', near: true, reasonTag: 'T1/3 PAUSED' });
    // Still falling with no low at all: further off
    expect(row({ ...base, indicators: corr({ phase: 'declining', confirmedLows: 0, lastLow: null, newLegUnderway: true }) as any }, 'TSLA'))
      .toMatchObject({ pending: 'add', near: false });
  });
});

describe('the rest of the sleeve has a say in the size', () => {
  const turning = { momentum5: 2, momentum20: -16.8, macdBullish: true, rsi: 35, distanceFromMA20: '-4.3%' };
  // In band, so the add is a percent-of-position top-up: 10% of 10,000
  const inBand = (extra: object = {}) => ({
    positions: sleeveOf([atGain('AAA', 10000, -10), atGain('BBB', 10000, 5), atGain('CCC', 10000, 5)]),
    resolved: { AAA: anchor('AAA'), BBB: anchor('BBB'), CCC: anchor('CCC') },
    ...extra,
  });
  const add = (input: Parameters<typeof computePositionActions>[0]) =>
    computePositionActions(input).actions.find(a => a.symbol === 'AAA')!;
  const sized = (t: { points?: { k: string; v: string }[] }) => t.points!.filter(p => p.k === 'Sized').map(p => p.v);

  it('adds less of a name that moves more than the rest, and more of one that moves less', () => {
    const vols = (aaa: number) => ({ AAA: { ...turning, volatilityPct: aaa }, BBB: { volatilityPct: 2 }, CCC: { volatilityPct: 2 } });
    expect(add(inBand({ indicators: vols(2) })).amountCAD).toBeCloseTo(1000);
    const wild = add(inBand({ indicators: vols(5) }));
    expect(wild.amountCAD).toBeCloseTo(500);          // 2 / 5 = 0.4, floored at ×0.5
    expect(sized(wild)[0]).toContain('smaller (×0.50): it moves 5.0% a day against a sleeve median of 2.0%');
    expect(add(inBand({ indicators: vols(1) })).amountCAD).toBeCloseTo(1500);   // capped at ×1.5
  });

  it('leaves a gap-to-band size alone — the band already says how big', () => {
    const t = add({
      positions: sleeveOf([atGain('AAA', 1600, -10), atGain('BBB', 10000, 5)]),
      resolved: { AAA: anchor('AAA'), BBB: anchor('BBB') },
      indicators: { AAA: { ...turning, volatilityPct: 6 }, BBB: { volatilityPct: 1 } },
    });
    expect(t.amountCAD).toBeCloseTo(6400);
  });

  it('trims more of a wild name on a rule of thumb', () => {
    const hot = { aboveEma50Pct: 6, aboveEma200Pct: 18, momentum5: 2, macdBullish: true };
    const t = computePositionActions({
      positions: sleeveOf([atGain('AAA', 10000, 30), atGain('BBB', 10000, 5), atGain('CCC', 10000, 5)]),
      resolved: { AAA: anchor('AAA'), BBB: anchor('BBB'), CCC: anchor('CCC') },
      indicators: { AAA: { ...hot, volatilityPct: 3 }, BBB: { volatilityPct: 2 }, CCC: { volatilityPct: 2 } },
    }).actions.find(a => a.symbol === 'AAA')!;
    expect(t.amountCAD).toBeCloseTo(1500);            // 10% × (3 / 2)
    expect(sized(t)[0]).toContain('larger (×1.50)');
  });

  it('halves an add while the sector fund is bearish, and says so', () => {
    const market = {
      score: 10, label: 'Neutral', drawdownPct: 3, inCorrection: false, return20dPct: -1,
      bySector: { Tech: { etf: 'XLK', label: 'Bearish', drawdownPct: 16, return20dPct: -7, inCorrection: true } },
    };
    const t = add(inBand({ indicators: { AAA: turning }, market }));
    expect(t.amountCAD).toBeCloseTo(500);
    expect(sized(t)[0]).toBe('smaller (×0.5): Tech (XLK) is bearish, 16% off its high');
  });

  it('halves an add to a position whose correlated cluster is already large', () => {
    // AAA moves with BBB and CCC: 30% of the sleeve between them
    const peers = [{ symbol: 'BBB', r: 0.82 }, { symbol: 'CCC', r: 0.64 }, { symbol: 'ZZZ', r: 0.9 }];
    const t = add(inBand({ indicators: { AAA: { ...turning, peers } } }));
    expect(t.amountCAD).toBeCloseTo(500);
    // ZZZ is not held, so it is not part of the bet
    expect(sized(t)[0]).toBe('smaller (×0.5): it moves with BBB, CCC — together 30% of the sleeve, over the 30% line for one bet');
    // Below the correlation threshold it is not a cluster
    const loose = add(inBand({ indicators: { AAA: { ...turning, peers: [{ symbol: 'BBB', r: 0.4 }] } } }));
    expect(loose.amountCAD).toBeCloseTo(1000);
  });

  it('says when adds are crowding, and scales them back to a share of the sleeve', () => {
    const names = ['A1', 'A2', 'A3', 'A4', 'A5'];
    // Five subscale Anchors all turning up: 5 × $6,400 = 32% of the sleeve
    const board = computePositionActions({
      positions: sleeveOf(names.map((n, i) => atGain(n, 1600, -10 - i))),
      resolved: Object.fromEntries(names.map(n => [n, anchor(n)])),
      indicators: Object.fromEntries(names.map(n => [n, turning])),
      sectorOverrides: { Tech: { cap: 100 } },
    });
    const adds = board.actions.filter(a => a.direction === 'add');
    expect(adds).toHaveLength(5);
    expect(adds.reduce((s, a) => s + a.amountCAD, 0)).toBeCloseTo(10000);     // 10% of 100k
    const deepest = adds.find(a => a.symbol === 'A5')!;
    expect(deepest.points!.find(p => p.k === 'Crowded')!.v).toContain('one of 5 adds firing together (ranked 1)');
    expect(deepest.points!.find(p => p.k === 'Crowded')!.v).toContain('all scaled ×0.31 so they total 10% of the sleeve, not 32%');
    expect(deepest.points!.find(p => p.k === 'Add now')!.v).toContain('$2,000');
  });

  it('leaves a handful of adds alone', () => {
    const board = computePositionActions({
      positions: sleeveOf([atGain('A1', 1600, -10), atGain('A2', 1600, -12)]),
      resolved: { A1: anchor('A1'), A2: anchor('A2') },
      indicators: { A1: turning, A2: turning },
    });
    const a = board.actions.find(x => x.symbol === 'A1')!;
    expect(a.amountCAD).toBeCloseTo(6400);
    expect(a.points!.find(p => p.k === 'Crowded')).toBeUndefined();
  });
});

describe('insiders and Fibonacci are read alongside, not into, the signal', () => {
  const turning = { momentum5: 2, momentum20: -16.8, macdBullish: true, rsi: 35, distanceFromMA20: '-4.3%' };
  const subscale = { positions: sleeveOf([atGain('TSLA', 1600, -10)]), resolved: { TSLA: anchor('TSLA') } };

  it('shows both on a row weighing a buy, without changing its size', () => {
    const t = computePositionActions({
      ...subscale,
      indicators: { TSLA: {
        ...turning,
        insider: { sentiment: 'BUY', buyCount: 12, sellCount: 3 },
        fib: { label: '50% – 61.8%', signal: 'Golden Zone — key support level', holdingAbove: true, strength: 'strong' },
      } },
    }).actions.find(a => a.symbol === 'TSLA')!;
    expect(t.amountCAD).toBeCloseTo(6400);
    expect(t.points!.find(p => p.k === 'Insiders')!.v).toContain('net buyers over 90 days — 12 buys, 3 sales');
    expect(t.points!.find(p => p.k === 'Fibonacci')!.v).toBe('50% – 61.8% of its 6-month range — golden zone — key support level, and holding the level');
    // …and above the actionable line, which stays last
    expect(t.points![t.points!.length - 1].k).toBe('Add now');
  });

  it('counts insiders selling as a risk factor of its own kind', () => {
    // Trend broken, down 45% on cost, still falling — all price — plus insiders
    const history = { sufficientSpan: true, episodes: 5, medianLegs: 2, maxLegs: 3, medianDepthPct: 35, p90DepthPct: 50, byLow: [] };
    const ind = {
      riskRecord: BACKED, aboveEma50Pct: -8, aboveEma200Pct: -22, momentum20: -6,
      insider: { sentiment: 'SELL' as const, buyCount: 1, sellCount: 9 },
      correction: {
        eligible: true, thresholdPct: 15, history,
        now: { inCorrection: true, drawdownPct: 30, maxDepthPct: 30, peakDate: '2026-02-02', phase: 'declining' as const, legsDown: 2, newLegUnderway: true, confirmedLows: 1 },
      },
    };
    const row = (policy: object = {}) => computePositionActions({
      positions: sleeveOf([atGain('XYZ', 3000, -45)]), resolved: { XYZ: plain('XYZ') },
      indicators: { XYZ: ind as any }, policy: { neverSellAtALoss: false, ...policy },
    }).actions.find(a => a.symbol === 'XYZ')!;

    const t = row();
    // It is the factor that is more than price, so the sale can be proposed
    expect(t.reasonTag).toBe('RISK 4/7');
    expect(t.direction).toBe('sell');
    expect(t.points!.map(p => p.v)).toContain('insiders are net sellers — 9 sales against 1 buy in 90 days');
    // The record is still looked up by the two that can be replayed
    expect(t.points!.find(p => p.k === 'Its record')!.v).toContain('2+ of these agreed');
    // Switched off, three price readings are only a watch again
    expect(row({ riskExit: { ...DEFAULT_TRIM_POLICY.riskExit, insiderSelling: false } }).reasonTag).toBe('RISK 3/7 · WATCH');
  });
});

describe('a fall that has gone past being a correction', () => {
  const held = { positions: sleeveOf([atGain('PHRM', 1600, -40)]), resolved: { PHRM: anchor('PHRM') } };
  const low = { date: '2026-03-30', price: 35, kind: 'lower' as const, confirmedDate: '2026-05-01', bouncePct: 18 };
  const ind = (extra: object = {}, downtrend: object | null = { reasons: ['41 months since its high without recovering', '76% deep, with no record of it recovering from a fall like this'] }) => ({
    PHRM: {
      aboveEma200Pct: -22, aboveEma50Pct: -6,
      correction: {
        eligible: true, thresholdPct: 20, minDepthPct: 30,
        history: { sufficientSpan: true, episodes: 0, medianLegs: null, medianDepthPct: null, byLow: [] },
        now: {
          inCorrection: true, drawdownPct: 70, maxDepthPct: 76, peakDate: '2024-06-25',
          phase: 'rallying' as const, legsDown: 3, confirmedLows: 4, lastLow: low, downtrend,
        },
      },
      ...extra,
    },
  });
  const row = (indicators: any, policy: object = {}) =>
    computePositionActions({ ...held, indicators, policy }).actions.find(a => a.symbol === 'PHRM')!;

  it('releases nothing, however many lows it has confirmed', () => {
    const t = row(ind());
    expect(t.direction).toBe('hold');
    expect(t.reasonTag).toBe('DOWNTREND');
    expect(t.amountCAD).toBe(0);
    expect(t.points!.find(p => p.k === 'Not a correction')!.v).toContain('41 months since its high without recovering');
    expect(t.points!.find(p => p.k === 'Tranches')!.v).toContain('suspended');
  });

  it('leans to an add but is not close to one, so it stays in Hold', () => {
    expect(row(ind())).toMatchObject({ pending: 'add', near: false });
  });

  it('says what would bring it back, and that a bounce is not it', () => {
    const last = row(ind()).points!.slice(-1)[0];
    expect(last).toMatchObject({ k: 'Becomes an add when', key: true });
    expect(last.v).toContain('a close back above its 200-day EMA, or a base forming under it');
    expect(last.v).toContain('Another bounce is not enough');
  });

  it('comes back once it reclaims the 200 EMA, or bases under it', () => {
    expect(row(ind({ aboveEma200Pct: 1.5 })).reasonTag).toBe('TRANCHE 3/3');
    expect(row(ind({ basing: { eligible: true, basingNow: true } })).reasonTag).toBe('TRANCHE 3/3');
  });

  it('is an ordinary correction when the server does not call it one', () => {
    expect(row(ind({}, null)).reasonTag).toBe('TRANCHE 3/3');
  });

  it('can be switched off', () => {
    expect(row(ind(), { correction: { ...DEFAULT_TRIM_POLICY.correction, suspendInDowntrend: false } }).reasonTag).toBe('TRANCHE 3/3');
  });

  it('is not offered as a new entry either', () => {
    const entries = computeEntryCandidates({
      symbols: ['PHRM'], resolved: { PHRM: anchor('PHRM') }, sleeveValue: 100000,
      indicators: { PHRM: { ...ind().PHRM, momentum5: 3 } } as any,
    });
    expect(entries).toHaveLength(0);
  });
});

describe('the Enter column is a scored shortlist, not a screener', () => {
  const turning = { momentum5: 4, momentum20: -8, macdBullish: true, rsi: 40 };
  const market = (techLabel: string, extra: object = {}) => ({
    score: 20, label: 'Leaning bullish', drawdownPct: 3, inCorrection: false, return20dPct: 1,
    bySector: { Tech: { etf: 'XLK', label: techLabel, drawdownPct: 4, return20dPct: 2, inCorrection: false, ...extra } },
  });
  const run = (indicators: object, m: object | null = market('Bullish'), policy: object = {}) => computeEntryCandidates({
    symbols: Object.keys(indicators), resolved: {}, indicators: indicators as any, sleeveValue: 100000,
    sectors: Object.fromEntries(Object.keys(indicators).map(s => [s, 'Tech'])), market: m as any, policy,
  });

  it('lists a clean turn in a strong sector, and names every point', () => {
    const [e] = run({ GOOD: { ...turning, aboveEma200Pct: 3 } });
    // turning up 24 + long trend 10 + sector 14 + market 5 + momentum 6
    expect(e.score).toBe(59);
    expect(e.points!.filter(p => p.k === 'For').map(p => p.v)).toEqual([
      'turning up (+24)', 'long trend intact — above its 200-day (+10)',
      'Tech (XLK) is bullish (+14)', 'market is leaning bullish (+5)', 'turn confirmed by momentum (+6)',
    ]);
    expect(e.points!.find(p => p.key)).toMatchObject({ k: 'Enter now' });
    expect(e.amountCAD).toBeCloseTo(2000);          // a 2% starter
  });

  it('leaves out the same turn when the sector is against it', () => {
    // 24 + 10 - 8 + 5 + 6 = 37: under the bar
    expect(run({ SOSO: { ...turning, aboveEma200Pct: 3 } }, market('Bearish'))).toHaveLength(0);
  });

  it('takes points off for being stretched, and says so', () => {
    const [e] = run({ HOT: { ...turning, aboveEma200Pct: 3, extension: { eligible: true, percentile: 93 } } }, market('Bullish'), { entry: { ...DEFAULT_TRIM_POLICY.entry, minScore: 0 } });
    expect(e.score).toBe(44);
    expect(e.points!.find(p => p.k === 'Against')!.v).toContain('stretched');
  });

  it('rules out a name with two risk factors, whatever its setup', () => {
    // 22% under its 200 with the 50 beneath it, and sliding 18% in 20 days
    const broken = { ...turning, momentum20: -18, aboveEma50Pct: -8, aboveEma200Pct: -22 };
    expect(run({ BAD: broken }, market('Bullish'), { entry: { ...DEFAULT_TRIM_POLICY.entry, minScore: 0 } })).toHaveLength(0);
  });

  it('rules out a name whose dips have kept falling', () => {
    const failed = {
      ...turning, aboveEma200Pct: -3,
      reversion: { eligible: true, events: 10, forward60WinPct: 20, forward60MeanPct: -9, medianReclaimDays: 30, p90ReclaimDays: 90, below: true, belowByPct: 3, daysBelow: 5 },
    };
    expect(run({ TRAP: failed }, market('Bullish'), { entry: { ...DEFAULT_TRIM_POLICY.entry, minScore: 0 } })).toHaveLength(0);
  });

  it('halves the starter while the sector is in a correction', () => {
    const [e] = run({ GOOD: { ...turning, aboveEma200Pct: 3 } }, market('Neutral', { inCorrection: true }), { entry: { ...DEFAULT_TRIM_POLICY.entry, minScore: 0 } });
    expect(e.amountCAD).toBeCloseTo(1000);
    expect(e.points!.find(p => p.key)!.v).toContain('halved while Tech is weak');
  });

  it('marks down a correction entry once half the fall is already recovered', () => {
    const corr = (retracedPct: number) => ({
      ...turning, aboveEma200Pct: 3,
      correction: {
        eligible: true, thresholdPct: 20,
        history: { sufficientSpan: true, episodes: 6, medianLegs: 1, medianDepthPct: 40,
          byLow: [{ low: 1, count: 6, undercutPct: 30, forward60WinPct: 70, forward60MeanPct: 12, forward60Count: 6 }] },
        now: { inCorrection: true, drawdownPct: 18, maxDepthPct: 38, peakDate: '2025-12-16', retracedPct, phase: 'rallying' as const,
          legsDown: 1, confirmedLows: 1, lastLow: { date: '2026-07-29', price: 300, kind: 'lower' as const, confirmedDate: '2026-08-21', bouncePct: 20 } },
      },
    });
    const early = run({ TSLA: corr(20) })[0];
    const late = run({ TSLA: corr(54) })[0];
    expect(early.score! - late.score!).toBe(10);
    expect(late.points!.find(p => p.k === 'Against')!.v).toContain('54% of the fall already recovered');
  });

  it('keeps only the best, in order', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`S${i}`, { ...turning, aboveEma200Pct: 3, momentum5: 1 + i }]));
    const out = run(many);
    expect(out).toHaveLength(DEFAULT_TRIM_POLICY.entry.maxRows);
    expect(out[0].symbol).toBe('S29');
  });
});
