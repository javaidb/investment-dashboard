import { pnlTicks } from './PositionTrimChart';

/**
 * 0 is the one value on a P&L axis that must always be labelled — everything
 * above it is profit and everything below is loss. Recharts' default ticks fit
 * the data range and routinely skip it.
 */
describe('pnlTicks', () => {
  const hasZero = (t: number[]) => t.some(v => Math.abs(v) < 1e-9);

  it('labels 0 when the position has only ever been in profit', () => {
    const t = pnlTicks(0, 111);
    expect(hasZero(t)).toBe(true);
    expect(t[0]).toBe(0);
  });

  it('labels 0 when the position has only ever been under water', () => {
    const t = pnlTicks(-73, 0);
    expect(hasZero(t)).toBe(true);
    expect(t[t.length - 1]).toBe(0);
  });

  it('puts 0 between the losses and the gains', () => {
    const t = pnlTicks(-24, 46);
    expect(hasZero(t)).toBe(true);
    expect(t.some(v => v < 0)).toBe(true);
    expect(t.some(v => v > 0)).toBe(true);
  });

  it('steps in round increments anchored at 0', () => {
    expect(pnlTicks(-24, 46)).toEqual([-20, 0, 20, 40]);
    expect(pnlTicks(-9, 120)).toEqual([0, 25, 50, 75, 100]);
  });

  it('survives a flat position with no range at all', () => {
    const t = pnlTicks(0, 0);
    expect(hasZero(t)).toBe(true);
  });

  it('covers the whole domain it is given', () => {
    for (const [lo, hi] of [[-73, 5], [-2, 3], [0, 500], [-150, 150]]) {
      const t = pnlTicks(lo, hi);
      expect(hasZero(t)).toBe(true);
      expect(t).toEqual([...t].sort((a, b) => a - b));
    }
  });
});
