import {
  rebuyPayoff, rebuyVerdictOf, standingOf, governActions, scoreLive, recordKey, REBUY_PCT, AuditCell, AuditRow, TrackRecord, Proposal,
} from './boardReplay';
import { PositionAction } from './trimEngine';

describe('a trim, scored as the trade it is', () => {
  it('gains the buy-back distance when the price came back to it', () => {
    // Fell 12% inside the window and ended up 20%: the slice was bought back 5% cheaper
    expect(rebuyPayoff(20, -12)).toBe(REBUY_PCT);
    expect(rebuyPayoff(-20, -25)).toBe(REBUY_PCT);
  });
  it('is left with the move when the price never came back', () => {
    expect(rebuyPayoff(18, -2)).toBe(-18);   // sold, and it ran away
    expect(rebuyPayoff(-3, -4)).toBe(3);     // sold, and it drifted lower without reaching the bid
  });
  it('has no answer until the window has run', () => {
    expect(rebuyPayoff(null, -8)).toBeNull();
    expect(rebuyPayoff(5, null)).toBeNull();
  });
});

const cell = (edge: number | null, rebuy: number | null = null, weeks = 30): AuditCell => ({
  count: weeks * 3, rightPct: 50, meanPct: 0, edgePct: edge, weeks, halves: [edge, edge],
  rebuyPct: rebuy, rebuyEdgePct: rebuy, rebuyHalves: [rebuy, rebuy], filledPct: 40, dipPct: -6,
});
const row = (direction: 'trim' | 'add' | 'sell', c20: AuditCell, c60: AuditCell, kind = 'RAN HOT'): AuditRow => {
  const empty = cell(null, null, 0);
  return {
    direction, state: 'ask', kind, proposals: c60.count, assets: 20, followed: 0,
    at: { 20: { all: c20, followed: empty, ignored: empty }, 60: { all: c60, followed: empty, ignored: empty } },
  };
};

describe('standing', () => {
  it('lets a trim be proven by the buy-back when the price test says nothing', () => {
    const r = row('trim', cell(0.2, 3), cell(-0.4, 4));
    expect(rebuyVerdictOf(r)).toBe('worked');
    expect(standingOf(r)).toBe('proven');
  });
  it('holds the buy-back to the same bar: both horizons and both halves', () => {
    const oneHalf = { ...cell(0, 4), rebuyHalves: [9, -1] as [number, number] };
    expect(rebuyVerdictOf(row('trim', cell(0, 3), oneHalf))).toBe('mixed');
    expect(standingOf(row('trim', cell(0, 3), oneHalf))).toBe('unproven');
    expect(standingOf(row('trim', cell(0, 3, 4), cell(0, 9, 4)))).toBe('unproven');
  });
  it('is against a trim only when a test backfired and nothing speaks for it', () => {
    expect(standingOf(row('trim', cell(-3, -3), cell(-4, -4)))).toBe('against');
    expect(standingOf(row('trim', cell(-3, 3), cell(-4, 4)))).toBe('proven');
    expect(standingOf(row('trim', cell(0.5, 0.5), cell(0.5, 0.5)))).toBe('unproven');
  });
  it('judges an add on the price alone', () => {
    expect(rebuyVerdictOf(row('add', cell(3), cell(4)))).toBe('thin');
    expect(standingOf(row('add', cell(3), cell(4)))).toBe('proven');
    expect(standingOf(row('add', cell(-3), cell(-4)))).toBe('against');
    expect(standingOf(row('add', cell(0), cell(0.3)))).toBe('unproven');
  });
});

describe('the record governing the board', () => {
  const action = (symbol: string, direction: 'trim' | 'add', reasonTag: string, trigger?: string): PositionAction => ({
    symbol, direction, reasonTag, label: `${symbol} ${reasonTag}`, amountCAD: 1000, shares: 5, currentPct: 8,
    suppressed: false, points: [{ k: 'Signal', v: 'x', key: true }],
    ...(trigger ? { trim: { trigger } } : {}),
  } as unknown as PositionAction);
  const rec = (r: AuditRow): [string, TrackRecord] => [recordKey(r), { row: r, source: 'universe', stale: false }];
  const records = new Map([
    rec(row('add', cell(-3), cell(-4), 'TRANCHE')),
    rec(row('add', cell(3), cell(4), 'TURNING UP')),
    rec(row('trim', cell(0), cell(0.2), 'RAN HOT')),
    rec(row('trim', cell(-3, -3), cell(-4, -4), 'SECTOR CAP')),
  ]);
  const board = [
    action('AAA', 'add', 'TRANCHE 2/3'),
    action('BBB', 'add', 'TURNING UP'),
    action('CCC', 'trim', 'RAN HOT', 'extended'),
    action('DDD', 'trim', 'SECTOR CAP', 'sector-cap'),
    action('EEE', 'trim', 'ABOVE TREND', 'above-trend'),
  ];
  const by = (list: PositionAction[]) => Object.fromEntries(list.map(a => [a.symbol, a]));

  it('withdraws an instruction whose record is against it, and says what it was', () => {
    const g = by(governActions(board, records, { enabled: true, strict: false }));
    expect(g.AAA.direction).toBe('hold');
    expect(g.AAA.governed).toMatchObject({ standing: 'against', from: 'add' });
    expect(g.AAA.label).toContain('Not proposed (add): this kind of suggestion has done worse than doing nothing');
    expect(g.AAA.points![0]).toMatchObject({ k: 'Not proposed', key: true });
  });

  it('leaves the proven and the merely unproven standing, each stamped', () => {
    const g = by(governActions(board, records, { enabled: true, strict: false }));
    expect(g.BBB).toMatchObject({ direction: 'add', governed: { standing: 'proven' } });
    expect(g.CCC).toMatchObject({ direction: 'trim', governed: { standing: 'unproven' } });
    expect(g.EEE).toMatchObject({ direction: 'trim', governed: { standing: 'unproven' } });
    expect(g.EEE.governed!.note).toContain('never backtested');
  });

  it('never holds back a rule that carries out your own plan, whatever its record', () => {
    const g = by(governActions(board, records, { enabled: true, strict: true }));
    expect(g.DDD).toMatchObject({ direction: 'trim', governed: { standing: 'declared' } });
  });

  it('in strict mode proposes only what is proven', () => {
    const g = by(governActions(board, records, { enabled: true, strict: true }));
    expect(g.BBB.direction).toBe('add');
    expect(g.CCC.direction).toBe('hold');
    expect(g.EEE.direction).toBe('hold');
    expect(g.CCC.label).toContain('only proven suggestions are being proposed');
  });

  it('changes nothing when switched off', () => {
    expect(governActions(board, records, { enabled: false, strict: true })).toBe(board);
  });
});

describe('the live record and days nothing was logged', () => {
  const p = (date: string, symbol: string, afterGap: boolean): Proposal & { peers?: any[] } => ({
    date, symbol, direction: 'trim', state: 'ask', kind: 'RAN HOT', followed: false,
    moves: { 20: -4, 60: -6 }, lows: { 20: -7, 60: -9 }, baseline: { 20: 0, 60: 0 }, afterGap,
    peers: [{ moves: { 20: 2, 60: 3 }, lows: { 20: -1, 60: -2 } }, { moves: { 20: 4, 60: 5 }, lows: { 20: -2, 60: -3 } }],
  });
  it('leaves out a suggestion first seen after a gap, and scores the buy-back against the day’s holdings', () => {
    const a = scoreLive([p('2026-01-05', 'A', false), p('2026-01-20', 'B', true)]);
    expect(a.proposals).toBe(1);
    const c = a.byKind[0].at[60].all;
    // Reached the bid: +5. On the two holdings that day it was never reached: -3 and -5, typical -4.
    expect(c.rebuyPct).toBe(5);
    expect(c.rebuyEdgePct).toBeCloseTo(9);
    expect(c.filledPct).toBe(100);
    expect(c.dipPct).toBe(-9);
  });
});
