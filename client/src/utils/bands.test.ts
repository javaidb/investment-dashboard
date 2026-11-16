import { computePositionActions, computeTrimCandidates, DEFAULT_TRIM_POLICY, TrimIndicators, TrimPolicy, TrimPosition } from './trimEngine';
import { ResolvedPosition } from './framework';
import { applyLimits } from '../data/portfolio-framework';

// The rest of the sleeve sits in one made-up sector here; the 25% default for
// a sector with no cap of its own is covered in limits.test.ts
applyLimits({ sectorCapPct: null });

/** The shipped default: a band sets how much, never whether. */
const P = DEFAULT_TRIM_POLICY;
const DECIDE: Partial<TrimPolicy> = { bands: { ...P.bands, decide: true } };

const anchor = (symbol: string, extra: Partial<ResolvedPosition> = {}): ResolvedPosition =>
  ({ symbol, sector: 'Tech', role: 'Anchor', floorPct: 8, capPct: 15, ...extra });
const pos = (symbol: string, marketValue: number, totalCost = marketValue * 0.8, sector = 'Tech'): TrimPosition =>
  ({ symbol, shares: 100, marketValue, totalCost, sector, type: 's' });
const filler = pos('FILL', 80000, 80000, 'Filler');
// Overbought on three counts: the "ran hot" trim
const hot: TrimIndicators = { rsi: 81, momentum5: 15, distanceFromMA50: '23%', bollingerB: 1.1 };
// Turning up off a low: the reversal add
const turning: TrimIndicators = { rsi: 38, momentum5: 6, momentum20: -9, macdBullish: true, distanceFromMA50: '-8%', bollingerB: 0.3, aboveEma50Pct: -6, aboveEma200Pct: 4 };

const board = (held: TrimPosition, fw: ResolvedPosition, ind: TrimIndicators | undefined, policy: Partial<TrimPolicy> = {}) =>
  computePositionActions({
    positions: [held, filler], resolved: { [held.symbol]: fw },
    indicators: ind ? { [held.symbol]: ind } : {}, policy: { ...P, ...policy },
  });
const rowOf = (b: ReturnType<typeof board>, symbol: string) => b.actions.find(a => a.symbol === symbol)!;

describe('over a band', () => {
  // 20% of a 100k sleeve against a 15% cap: $5,000 over
  const big = pos('NVDA', 20000);

  it('is not a trim on its own — it is a hold that says it is over', () => {
    const b = board(big, anchor('NVDA'), undefined);
    const r = rowOf(b, 'NVDA');
    expect(r.direction).toBe('hold');
    expect(r.amountCAD).toBe(0);
    expect(r.reasonTag).toBe('OVER CAP');
    expect(r.label).toContain('a size, not a reason to sell');
    expect(b.trim.candidates).toHaveLength(0);
    expect(b.trim.overBand).toMatchObject([{ symbol: 'NVDA', trigger: 'oversized', excessCAD: 5000 }]);
  });

  it('sizes the trim when something else asks for one', () => {
    const r = rowOf(board(big, anchor('NVDA'), hot), 'NVDA');
    expect(r.direction).toBe('trim');
    // Named for the reason, sized by the band
    expect(r.reasonTag).toBe('RAN HOT');
    expect(r.amountCAD).toBeCloseTo(5000);
    expect(r.trim?.sizedBy).toBe('oversized');
    expect(r.trim?.reasons.join(' | ')).toContain('(sets the size, not the decision)');
  });

  it('is a trim by itself again when bands are allowed to decide', () => {
    const r = rowOf(board(big, anchor('NVDA'), undefined, DECIDE), 'NVDA');
    expect(r.direction).toBe('trim');
    expect(r.reasonTag).toBe('OVER CAP');
    expect(r.amountCAD).toBeCloseTo(5000);
  });

  it('treats a sector over its cap the same way', () => {
    const run = (policy: Partial<TrimPolicy> = {}) => computeTrimCandidates({
      positions: [pos('AAA', 12000), pos('BBB', 12000), pos('FILL', 76000, 76000, 'Filler')],
      resolved: { AAA: anchor('AAA', { floorPct: 2, capPct: 20 }), BBB: anchor('BBB', { floorPct: 2, capPct: 20 }) },
      sectorOverrides: { Tech: { cap: 20 } },
      policy: { ...P, ...policy },
    });
    const off = run();
    expect(off.candidates).toHaveLength(0);
    expect(off.overBand.map(o => o.trigger)).toEqual(['sector-cap', 'sector-cap']);
    expect(run(DECIDE).candidates.map(c => c.trigger)).toEqual(['sector-cap', 'sector-cap']);
  });
});

describe('under a band', () => {
  // 5% against an 8% floor, in profit, and running hot
  const small = pos('ADP', 5000, 3000);
  const fill95 = pos('FILL', 95000, 95000, 'Filler');
  const run = (policy: Partial<TrimPolicy> = {}) => computePositionActions({
    positions: [small, fill95], resolved: { ADP: anchor('ADP') }, indicators: { ADP: hot }, policy: { ...P, ...policy },
  }).actions.find(a => a.symbol === 'ADP')!;

  it('no longer vetoes a chart-based trim — it halves it', () => {
    const protectedRow = run(DECIDE);
    expect(protectedRow.direction).not.toBe('trim');

    const r = run();
    expect(r.direction).toBe('trim');
    expect(r.reasonTag).toBe('RAN HOT');
    const full = run({ bands: { decide: false, offBandScale: 1 } });
    expect(r.amountCAD).toBeCloseTo(full.amountCAD * 0.5);
    expect(r.trim?.reasons.join(' | ')).toContain('smaller (×0.5): it is under its band');
  });
});

describe('at its cap', () => {
  // 16% against a 15% cap, with a real add signal
  const full = pos('TSM', 16000, 15000);
  const fill84 = pos('FILL', 84000, 84000, 'Filler');
  const run = (policy: Partial<TrimPolicy> = {}) => computePositionActions({
    positions: [full, fill84], resolved: { TSM: anchor('TSM') }, indicators: { TSM: turning }, policy: { ...P, ...policy },
  }).actions.find(a => a.symbol === 'TSM')!;

  it('no longer silences an add that has a signal — it halves it', () => {
    const r = run();
    expect(r.direction).toBe('add');
    // A 10% top-up of $16,000, halved
    expect(r.amountCAD).toBeCloseTo(16000 * (P.reversal.addPct / 100) * 0.5);
    expect(r.add?.adjustments?.join(' ')).toContain('already 16.0% of the sleeve against its 15% cap');
  });

  it('gets no size when bands are allowed to decide', () => {
    expect(run(DECIDE).amountCAD).toBe(0);
  });
});
