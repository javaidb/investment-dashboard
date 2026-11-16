import { scoreReplay, scoreLive, kindOfTag, verdictOf, UniverseBacktest, ReplaySnapshot, UniverseBatch } from './boardReplay';
import { DEFAULT_TRIM_POLICY } from './trimEngine';
import { ResolvedPosition } from './framework';
import { applyLimits } from '../data/portfolio-framework';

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

const anchor = (symbol: string): ResolvedPosition => ({ symbol, sector: 'Tech', role: 'Anchor', floorPct: 8, capPct: 15 });
const filler = { symbol: 'FILL', shares: 100, marketValue: 81000, totalCost: 81000, sector: 'Filler', type: 's' };

/** One week: NVDA at 19% of a 100k sleeve, over its 15% cap. */
const week = (date: string, nvdaForward: number | null, fillForward: number | null, sold = false): ReplaySnapshot => ({
  date,
  positions: [{ symbol: 'NVDA', shares: 100, marketValue: 19000, totalCost: 10000, sector: 'Tech', type: 's' }, filler],
  indicators: {}, recentTrims: {}, recentBuys: {}, market: null,
  forward: { NVDA: { 20: nvdaForward, 60: nvdaForward }, FILL: { 20: fillForward, 60: fillForward } },
  traded: { NVDA: { buy: false, sell: sold } },
});

describe('kindOfTag', () => {
  it('folds the numbers out, so one kind of proposal is one line', () => {
    expect(kindOfTag('TRANCHE 2/3')).toBe('TRANCHE');
    expect(kindOfTag('LOCK +100%')).toBe('LOCK');
    expect(kindOfTag('RISK 3/6 · WATCH')).toBe('RISK WATCH');
    expect(kindOfTag('RECLAIMING*')).toBe('RECLAIMING');
  });
});

describe('scoreReplay', () => {
  const run = (snaps: ReplaySnapshot[]) => scoreReplay(snaps, { NVDA: anchor('NVDA') }, {}, DEFAULT_TRIM_POLICY);

  it('counts a proposal that persists once, from its first week', () => {
    const a = run([week('2026-01-02', -10, 2), week('2026-01-09', -8, 1), week('2026-01-16', -5, 0)]);
    expect(a.proposals).toBe(1);
    expect(a.byKind[0]).toMatchObject({ direction: 'trim', state: 'ask', kind: 'OVER CAP', proposals: 1 });
  });

  it('calls a trim helped when the price then fell, and measures it against holding everything', () => {
    const a = run([week('2026-01-02', -10, 2)]);
    const c = a.byKind[0].at[20].all;
    expect(c).toMatchObject({ count: 1, rightPct: 100, meanPct: -10 });
    // Everything held averaged (-10 + 2) / 2 = -4; the trimmed name fell 6 points further
    expect(c.edgePct).toBeCloseTo(6);
  });

  it('calls it not helped when the price rose instead', () => {
    const c = run([week('2026-01-02', 12, 2)]).byKind[0].at[20].all;
    expect(c.rightPct).toBe(0);
    expect(c.edgePct).toBeCloseTo(-5);
  });

  it('counts the weeks behind a line and scores each half of the period on its own', () => {
    // Over the cap, back inside it for a week, then over again: two calls
    const inBand = { ...week('2026-01-09', 0, 0), positions: [{ symbol: 'NVDA', shares: 100, marketValue: 10000, totalCost: 10000, sector: 'Tech', type: 's' }, { ...filler, marketValue: 90000 }] };
    const a = run([week('2026-01-02', -10, 2), inBand, week('2026-01-16', 12, 2)]);
    const c = a.byKind.find(r => r.kind === 'OVER CAP')!.at[20].all;
    expect(c.count).toBe(2);
    expect(c.weeks).toBe(2);
    expect(c.halves[0]).toBeCloseTo(6);
    expect(c.halves[1]).toBeCloseTo(-5);
  });

  it('splits what you acted on from what you let pass, and leaves out what has no outcome yet', () => {
    const a = run([week('2026-01-02', -10, 2, true), week('2026-01-09', null, null)]);
    expect(a.byKind[0].followed).toBe(1);
    expect(a.byKind[0].at[20].followed.count).toBe(1);
    expect(a.byKind[0].at[20].ignored.count).toBe(0);
  });

  it('leaves exit verdicts out — they are hindsight', () => {
    const a = scoreReplay([week('2026-01-02', -10, 2)],
      { NVDA: { ...anchor('NVDA'), verdict: 'sell' } }, {}, DEFAULT_TRIM_POLICY);
    expect(a.byKind.find(r => r.kind === 'EXIT')).toBeUndefined();
  });
});

describe('verdictOf', () => {
  const cell = (weeks: number, edgePct: number | null, halves: [number | null, number | null] = [edgePct, edgePct]) =>
    ({ count: weeks * 3, rightPct: 60, meanPct: 1, edgePct, weeks, halves });
  const row = (short: ReturnType<typeof cell>, long: ReturnType<typeof cell>) => {
    const empty = cell(0, null);
    return { at: { 20: { all: short, followed: empty, ignored: empty }, 60: { all: long, followed: empty, ignored: empty } } };
  };
  it('puts a word on the result', () => {
    expect(verdictOf(row(cell(30, 3), cell(30, 6)))).toBe('worked');
    expect(verdictOf(row(cell(30, -3), cell(30, -6)))).toBe('backfired');
    expect(verdictOf(row(cell(30, 3), cell(30, 0.8)))).toBe('flat');
  });
  it('will not conclude anything from a handful of weeks, however many rows they fill', () => {
    expect(verdictOf(row(cell(4, 25), { ...cell(4, 25), count: 200 }))).toBe('thin');
    expect(verdictOf(undefined)).toBe('thin');
  });
  it('calls it mixed when the short horizon points the other way', () => {
    expect(verdictOf(row(cell(30, -1), cell(30, 6)))).toBe('mixed');
  });
  it('calls it mixed when only one half of the period carries the edge', () => {
    expect(verdictOf(row(cell(30, 3), cell(30, 6, [14, -2])))).toBe('mixed');
    expect(verdictOf(row(cell(30, 3), cell(30, 6, [6, null])))).toBe('mixed');
  });
});

describe('scoreLive', () => {
  const p = (date: string, symbol: string, move: number, followed = false) => ({
    date, symbol, direction: 'add' as const, state: 'ask' as const, kind: 'TURNING UP', followed,
    moves: { 20: move, 60: move }, baseline: { 20: 1, 60: 1 },
  });
  it('scores the daily record like the backtests, counting a week of days as one week', () => {
    // Monday to Wednesday of one week, then the following Monday
    const a = scoreLive([p('2026-01-05', 'A', 6), p('2026-01-06', 'B', 4, true), p('2026-01-07', 'C', -2), p('2026-01-12', 'D', 9)]);
    const row = a.byKind[0];
    expect(row).toMatchObject({ direction: 'add', kind: 'TURNING UP', proposals: 4, assets: 4, followed: 1 });
    const c = row.at[60].all;
    expect(c.count).toBe(4);
    expect(c.weeks).toBe(2);
    expect(c.rightPct).toBe(75);
    // Gaps over the typical holding: 5, 3, -3, 8 — the middle is 4
    expect(c.edgePct).toBeCloseTo(4);
    expect(verdictOf(row)).toBe('thin');
  });
});

describe('UniverseBacktest', () => {
  // A hot name: overbought on three counts, and up on the year
  const hot = { rsi: 81, momentum5: 15, distanceFromMA50: '23%', bollingerB: 1.1 };
  const quiet = {};
  const row = (date: string, ind: object, f: number | null) => ({ date, close: 130, cost: 100, ind: ind as any, f: { 20: f, 60: f } });
  const batch = (bySymbol: UniverseBatch['bySymbol']): UniverseBatch => ({
    dates: ['2026-01-02', '2026-01-09', '2026-01-16'],
    market: {},
    bySymbol,
  });

  it('scores a signal on any asset, against the typical asset over the same days', () => {
    const bt = new UniverseBacktest(DEFAULT_TRIM_POLICY, {});
    bt.add(batch({
      HOT: [row('2026-01-02', hot, -10)],
      A: [row('2026-01-02', quiet, 2)],
      B: [row('2026-01-02', quiet, 5)],
    }));
    const r = bt.result();
    expect(r.assets).toBe(3);
    const trim = r.byKind.find(k => k.kind === 'RAN HOT')!;
    expect(trim).toMatchObject({ direction: 'trim', proposals: 1, assets: 1 });
    // The typical asset of the three moved +2 (the median); the trimmed one fell 12 further
    expect(trim.at[20].all).toMatchObject({ count: 1, rightPct: 100, meanPct: -10 });
    expect(trim.at[20].all.edgePct).toBeCloseTo(12);
  });

  it('counts a signal that persists once per asset, and settles the average across batches', () => {
    const bt = new UniverseBacktest(DEFAULT_TRIM_POLICY, {});
    bt.add(batch({ HOT: [row('2026-01-02', hot, -10), row('2026-01-09', hot, -8), row('2026-01-16', hot, -6)] }));
    // The asset that makes up the average arrives in a later batch
    bt.add(batch({ A: [row('2026-01-02', quiet, 20)] }));
    const trim = bt.result().byKind.find(k => k.kind === 'RAN HOT')!;
    expect(trim.proposals).toBe(1);
    // Average on that date is (-10 + 20) / 2 = 5; the trimmed one was 15 below it
    expect(trim.at[20].all.edgePct).toBeCloseTo(15);
  });

  it('never fires the rules about size — there is no real position to size', () => {
    const bt = new UniverseBacktest(DEFAULT_TRIM_POLICY, { HOT: 'Tech' });
    bt.add(batch({ HOT: [row('2026-01-02', hot, -10)] }));
    const kinds = bt.result().byKind.map(k => k.kind);
    expect(kinds).not.toContain('OVER CAP');
    expect(kinds).not.toContain('SECTOR CAP');
  });
});

describe('the comparison is with the typical asset, not the mean', () => {
  it('is not thrown by one asset that triples', () => {
    const hot = { rsi: 81, momentum5: 15, distanceFromMA50: '23%', bollingerB: 1.1 };
    const r = (ind: object, f: number) => ({ date: '2026-01-02', close: 130, cost: 100, ind: ind as any, f: { 20: f, 60: f } });
    const bt = new UniverseBacktest(DEFAULT_TRIM_POLICY, {});
    bt.add({ dates: ['2026-01-02'], market: {}, bySymbol: {
      HOT: [r(hot, 3)], A: [r({}, 2)], B: [r({}, 1)], C: [r({}, 0)], MOON: [r({}, 200)],
    } });
    // Mean of the five is 41%, which would make trimming a +3% name look
    // 38 points right. The typical asset did +2%, so the trim was 1 point wrong.
    expect(bt.result().byKind.find(k => k.kind === 'RAN HOT')!.at[20].all.edgePct).toBeCloseTo(-1);
  });
});
