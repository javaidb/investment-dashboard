import {
  addOdds, computePositionActions, DEFAULT_TRIM_POLICY, TrimIndicators, TrimPolicy, TrimPosition, MarketContext,
} from './trimEngine';
import { ResolvedPosition } from './framework';
import { scoreLive } from './boardReplay';

const P = DEFAULT_TRIM_POLICY;

describe('the odds on an add', () => {
  it('has nothing to say without a price or a way to place a stop', () => {
    expect(addOdds(P, undefined)).toBeNull();
    expect(addOdds(P, { volatilityPct: 2 })).toBeNull();
    expect(addOdds(P, { closeCAD: 100 })).toBeNull();
  });

  it('stops three typical days below the price when there is no correction to lean on', () => {
    const o = addOdds(P, { closeCAD: 100, volatilityPct: 2, targetCAD: 120, targetSource: 'yours' })!;
    expect(o.stopCAD).toBeCloseTo(94);
    expect(o.riskPct).toBeCloseTo(6);
    expect(o.rewardPct).toBeCloseTo(20);
    expect(o.ratio).toBeCloseTo(20 / 6);
    expect(o.targetBasis).toBe('your target');
  });

  it("stops at the correction's low, and reaches for the nearer of the old high and the analyst target", () => {
    const correction = { eligible: true, now: { inCorrection: true, drawdownPct: 20, lowPrice: 90, peakPrice: 125 } } as TrimIndicators['correction'];
    const o = addOdds(P, { closeCAD: 100, volatilityPct: 2, correction, targetCAD: 140, targetSource: 'analyst' })!;
    expect(o.stopCAD).toBe(90);
    expect(o.stopBasis).toBe("the correction's low");
    expect(o.targetCAD).toBe(125);
    expect(o.targetBasis).toBe('its high before the correction');
    expect(o.ratio).toBeCloseTo(2.5);
  });

  it('never puts the stop inside one ordinary day of the price', () => {
    const correction = { eligible: true, now: { inCorrection: true, drawdownPct: 20, lowPrice: 99.5, peakPrice: 125 } } as TrimIndicators['correction'];
    const o = addOdds(P, { closeCAD: 100, volatilityPct: 2, correction })!;
    expect(o.stopCAD).toBeCloseTo(98);
  });

  it('gives a stop but no ratio when there is nothing to reach for', () => {
    const o = addOdds(P, { closeCAD: 100, volatilityPct: 2 })!;
    expect(o.stopCAD).toBeCloseTo(94);
    expect(o.ratio).toBeNull();
  });

  it('counts an add above your own target as negative reward', () => {
    const o = addOdds(P, { closeCAD: 100, volatilityPct: 2, targetCAD: 95, targetSource: 'yours' })!;
    expect(o.ratio).toBeLessThan(0);
  });
});

describe('odds, money flow and the dial on the action board', () => {
  const fw: ResolvedPosition = { symbol: 'ACME', sector: 'Tech', role: 'Anchor', floorPct: 2, capPct: 20 };
  const filler: TrimPosition = { symbol: 'FILL', shares: 100, marketValue: 90000, totalCost: 90000, sector: 'Filler', type: 's' };
  const held: TrimPosition = { symbol: 'ACME', shares: 100, marketValue: 10000, totalCost: 9000, sector: 'Tech', type: 's' };
  // Turning up off a low: the reversal add
  const turning: TrimIndicators = { rsi: 38, momentum5: 6, momentum20: -9, macdBullish: true, distanceFromMA50: '-8%', bollingerB: 0.3, aboveEma50Pct: -6, aboveEma200Pct: 4 };
  const run = (ind: TrimIndicators, policy: Partial<TrimPolicy> = {}, market: MarketContext | null = null) =>
    computePositionActions({
      positions: [held, filler], resolved: { ACME: fw }, indicators: { ACME: { ...turning, ...ind } }, market,
      policy: { ...P, ...policy },
    }).actions.find(a => a.symbol === 'ACME')!;
  const base = run({});

  it('starts from a real add', () => {
    expect(base.direction).toBe('add');
    expect(base.amountCAD).toBeGreaterThan(0);
  });

  it('states the odds on an add that clears the bar, and leaves its size alone', () => {
    const a = run({ closeCAD: 100, volatilityPct: 2, targetCAD: 120, targetSource: 'yours' });
    expect(a.amountCAD).toBe(base.amountCAD);
    expect(a.add?.odds?.ratio).toBeCloseTo(20 / 6);
    expect(a.points!.find(p => p.k === 'Odds')!.v).toBe('stop C$94.00 (-6%, 3× its typical daily move) · target C$120 (+20%, your target) · 3.3 to 1');
  });

  it('holds back an add under two to one, with the reason on the row', () => {
    const a = run({ closeCAD: 100, volatilityPct: 2, targetCAD: 105, targetSource: 'yours' });
    expect(a.amountCAD).toBe(0);
    expect(a.reasonTag).toBe('POOR ODDS');
    expect(a.label).toContain('the odds are 0.8 to 1, under the 2 to 1 it needs');
  });

  it('refuses nothing when there is no target, or when the rule is off', () => {
    expect(run({ closeCAD: 100, volatilityPct: 2 }).amountCAD).toBe(base.amountCAD);
    const off = { odds: { ...P.odds, enabled: false } };
    expect(run({ closeCAD: 100, volatilityPct: 2, targetCAD: 105, targetSource: 'yours' }, off).amountCAD).toBe(base.amountCAD);
  });

  it('caps the add at what a stop-out is allowed to cost', () => {
    // 0.05% of a 100k sleeve is $50; a 6% stop makes that an $833 add
    const a = run({ closeCAD: 100, volatilityPct: 2 }, { odds: { ...P.odds, riskPct: 0.05 } });
    expect(a.amountCAD).toBeCloseTo(50 / 0.06, 0);
    expect(a.add?.adjustments?.join(' ')).toContain('a stop-out at C$94.00 costs 0.05% of the sleeve');
  });

  it('does not call it a turn while money is flowing out', () => {
    const on = { volume: { enabled: true, minMoneyFlow: 0 } };
    expect(run({ cmf: 0.12 }, on).reasonTag).toBe(base.reasonTag);
    expect(run({ cmf: null }, on).reasonTag).toBe(base.reasonTag);
    expect(run({ cmf: -0.15 }, on).reasonTag).not.toBe(base.reasonTag);
    // Off unless switched on: the backtest did not support it
    expect(run({ cmf: -0.15 }).reasonTag).toBe(base.reasonTag);
  });

  it('leaves adds alone in risk-off conditions until the rule is switched on', () => {
    const market: MarketContext = {
      score: -30, label: 'Leaning bearish', drawdownPct: 6, inCorrection: false, return20dPct: -3,
      dial: { riskOff: true, count: 2, known: 4, of: 4, factors: ['trend — the S&P 500 is 2.0% under its 200-day', 'stress — the VIX is at 28'] },
    };
    expect(run({}, {}, market).amountCAD).toBe(base.amountCAD);
    const on = run({}, { marketDial: { ...P.marketDial, enabled: true } }, market);
    expect(on.amountCAD).toBeCloseTo(base.amountCAD * 0.5);
    expect(on.add?.adjustments?.join(' ')).toContain('conditions are risk-off');
    // …and the bar for the odds rises to three to one
    const tight = run({ closeCAD: 100, volatilityPct: 2, targetCAD: 115, targetSource: 'yours' }, { marketDial: { ...P.marketDial, enabled: true } }, market);
    expect(tight.reasonTag).toBe('POOR ODDS');
    expect(tight.label).toContain('under the 3 to 1 it needs in risk-off conditions');
  });
});

describe('the audit, split by market conditions', () => {
  const p = (date: string, symbol: string, move: number, riskOff: boolean | null) => ({
    date, symbol, direction: 'add' as const, state: 'ask' as const, kind: 'TURNING UP', followed: false,
    moves: { 20: move, 60: move }, baseline: { 20: 0, 60: 0 }, riskOff,
  });
  it('scores adds made in risk-off conditions apart from the rest, and leaves unknown days out of both', () => {
    const a = scoreLive([p('2026-01-05', 'A', -8, true), p('2026-01-12', 'B', -4, true), p('2026-01-19', 'C', 6, false), p('2026-01-26', 'D', 3, null)]);
    const split = a.addsByRegime![60];
    expect(split.riskOff).toMatchObject({ count: 2, weeks: 2 });
    expect(split.riskOff.edgePct).toBeCloseTo(-6);
    expect(split.calm).toMatchObject({ count: 1 });
    expect(split.calm.edgePct).toBeCloseTo(6);
    expect(a.byKind[0].at[60].riskOff!.count).toBe(2);
  });
});
