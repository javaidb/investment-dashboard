/**
 * Shapes for the user's stored framework deviations.
 *
 * These used to be declared inline inside FrameworkAllocationView, with
 * PriceTargetsCard writing the same record through an untyped `any`. One home
 * so the two writers cannot drift.
 */
import { PositionRole } from './portfolio-framework';

export interface ExitCondition {
  type: 'now' | 'pnl' | 'custom';
  pnlPct?: number;
  breakeven?: boolean;
  note?: string;
}

export interface PositionOverride {
  /** null moves the position into the review queue. */
  role?: PositionRole | null;
  /** ISO stamp, written whenever the role changes — drives the decision clock. */
  roleSince?: string;
  /** ISO date; also set when a position is parked in the queue. */
  reviewBy?: string | null;
  queueNote?: string | null;
  sector?: string;
  verdict?: 'sell' | 'decide' | null;
  buildTarget?: number | null;
  /** Per-position overrides of the tier's band. */
  capPct?: number | null;
  floorPct?: number | null;
  exitCondition?: ExitCondition | null;
}

export interface SectorOverride {
  cap?: number;
  exitSector?: boolean;
  reviewBy?: string;
}

export type OverrideMap = Record<string, PositionOverride>;
