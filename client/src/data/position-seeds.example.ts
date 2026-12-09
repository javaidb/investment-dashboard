// Example template — copy to position-seeds.ts and replace with your own positions.
// position-seeds.ts is gitignored and will not be committed.
//
// Each entry seeds a position's sector and role. Overrides you make in the app
// are stored separately and take precedence; these are the defaults.
import type { PositionSeed } from './portfolio-framework';

/** Coins kept out of the tier framework (crypto proxy equities stay in). */
export const FRAMEWORK_EXCLUDED_SYMBOLS = new Set<string>(['BTC', 'ETH']);

export const POSITION_SEEDS: Record<string, PositionSeed> = {
  // An Anchor you are still building toward a target weight (%)
  AAPL:       { sector: 'Tech', role: 'Anchor', buildTarget: 8 },

  // A speculative position with a sell verdict and a P&L exit
  ABC:        { sector: 'Healthcare', role: 'Speculative', verdict: 'sell', exitCondition: { type: 'pnl', pnlPct: 20, breakeven: true } },

  // In the review queue: no role yet, decide by the reviewBy date
  'VFV.TO':   { sector: 'Broad Market', reviewBy: '2026-01-31', queueNote: 'not scoreable (etf)', excludeFromSleeve: true },
};
