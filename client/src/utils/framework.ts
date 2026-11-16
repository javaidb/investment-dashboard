import {
  POSITION_SEEDS,
  ROLE_TIERS,
  QUEUE_POLICY,
  PositionRole,
  LIMITS,
  LimitOverrides,
  PortfolioLimits,
  applyLimits,
} from '../data/portfolio-framework';
import { ExitCondition } from '../data/framework-overrides';
import { PositionOverride, OverrideMap } from '../data/framework-overrides';
import { persistSetting, notifyFrameworkChanged, FRAMEWORK_CHANGED_EVENT } from './userSettings';

/**
 * Position framework resolution — POSITION_SEEDS defaults with the user's
 * overrides applied on top.
 *
 * This logic previously existed as near-identical copies in Layout and
 * FrameworkAllocationView; keeping one implementation is what stops the sidebar
 * and the Targets tab disagreeing about a position's role (and therefore about
 * whether it is overweight).
 */
export const FRAMEWORK_OVERRIDES_KEY = 'portfolio-framework-positions-v2';

/** Your changes to the portfolio limits; everything not listed is the default. */
export const LIMITS_KEY = 'portfolio-framework-limits-v1';

export function loadLimitOverrides(): LimitOverrides {
  try { return JSON.parse(localStorage.getItem(LIMITS_KEY) ?? '{}') || {}; }
  catch { return {}; }
}

/** Change some limits. Merged into what is stored, put in force, and synced. */
export function saveLimits(patch: LimitOverrides): PortfolioLimits {
  const cur = loadLimitOverrides();
  const next: LimitOverrides = {
    ...cur, ...patch,
    ...(patch.core ? { core: { ...cur.core, ...patch.core } } : {}),
    ...(patch.growth ? { growth: { ...cur.growth, ...patch.growth } } : {}),
    ...(patch.cash ? { cash: { ...cur.cash, ...patch.cash } } : {}),
  };
  persistSetting(LIMITS_KEY, next);
  applyLimits(next);
  notifyFrameworkChanged();
  return LIMITS;
}

/** Back to the defaults. The cash balance is a fact, not a limit, and is kept. */
export function resetLimits(): PortfolioLimits {
  const { balanceCAD, asOf } = LIMITS.cash;
  const next: LimitOverrides = balanceCAD != null ? { cash: { balanceCAD, asOf } } : {};
  persistSetting(LIMITS_KEY, next);
  applyLimits(next);
  notifyFrameworkChanged();
  return LIMITS;
}

// In force from the first render, and again whenever settings arrive from the
// server or another view writes them. Registered at module load so it runs
// before any view re-reads the framework in response to the same event.
if (typeof window !== 'undefined') {
  applyLimits(loadLimitOverrides());
  window.addEventListener(FRAMEWORK_CHANGED_EVENT, () => { applyLimits(loadLimitOverrides()); });
}

export function loadFrameworkOverrides(): OverrideMap {
  try { return JSON.parse(localStorage.getItem(FRAMEWORK_OVERRIDES_KEY) ?? '{}'); }
  catch { return {}; }
}

/**
 * All mutation of the override record goes through these three.
 *
 * Every writer merges from a fresh localStorage read rather than from its own
 * React state: the Targets tab and PriceTargetsCard both write this record, and
 * merging from stale component state let one silently drop the other's write.
 * Each returns the new map so the caller can set state without re-reading.
 */
export function writeFrameworkOverride(symbol: string, patch: PositionOverride): OverrideMap {
  const all = loadFrameworkOverrides();
  const next = { ...all, [symbol]: { ...all[symbol], ...patch } };
  persistSetting(FRAMEWORK_OVERRIDES_KEY, next);
  notifyFrameworkChanged();
  return next;
}

export function clearFrameworkOverride(symbol: string): OverrideMap {
  const all = loadFrameworkOverrides();
  const next = { ...all };
  delete next[symbol];
  persistSetting(FRAMEWORK_OVERRIDES_KEY, next);
  notifyFrameworkChanged();
  return next;
}

export function clearAllFrameworkOverrides(): OverrideMap {
  persistSetting(FRAMEWORK_OVERRIDES_KEY, {});
  notifyFrameworkChanged();
  return {};
}

/**
 * A position after seed + override resolution.
 *
 * `role: null` means the review queue — a real state, distinct from `unassigned`
 * (never classified). Bands are resolved from the tier, never stored per symbol,
 * so a position can no longer contradict its own role.
 */
export interface ResolvedPosition {
  symbol: string;
  sector: string;
  role: PositionRole | null;
  floorPct?: number;
  capPct?: number;
  /** The most any one stock may be, whatever its own cap says. */
  ceilingPct?: number;
  buildTarget?: number;
  verdict?: 'sell' | 'decide';
  excludeFromSleeve?: boolean;
  roleSince?: string;
  reviewBy?: string;
  queueNote?: string;
  exitCondition?: ExitCondition;
}

export function resolveFramework(
  symbol: string,
  overrides: OverrideMap,
): ResolvedPosition | null {
  const base = POSITION_SEEDS[symbol];
  const ov = overrides[symbol];
  if (!base && !ov) return null;

  // `role` in the override wins, including an explicit null (⇒ queue).
  const role: PositionRole | null =
    ov && 'role' in ov ? (ov.role ?? null) : (base?.role ?? null);

  const tier = role ? ROLE_TIERS[role] : null;
  const sector = ov?.sector ?? base?.sector ?? 'Unknown';

  // An override-only symbol with no role at all is unassigned, not queued —
  // it has never been classified, so there is nothing to resolve.
  if (!base && !ov?.role && !ov?.reviewBy && !ov?.verdict) return null;

  const resolved: ResolvedPosition = {
    symbol,
    sector,
    role,
    floorPct: ov?.floorPct ?? tier?.position.floor,
    capPct: ov?.capPct ?? tier?.position.cap,
    ceilingPct: role ? LIMITS.ceilingPct : undefined,
    buildTarget: 'buildTarget' in (ov ?? {})
      ? (ov!.buildTarget ?? undefined)
      : (ov?.role ? undefined : base?.buildTarget),
    verdict: 'verdict' in (ov ?? {}) ? (ov!.verdict ?? undefined) : base?.verdict,
    excludeFromSleeve: base?.excludeFromSleeve,
    roleSince: ov?.roleSince,
    reviewBy: (ov && 'reviewBy' in ov ? (ov.reviewBy ?? undefined) : base?.reviewBy),
    queueNote: (ov && 'queueNote' in ov ? (ov.queueNote ?? undefined) : base?.queueNote),
    // Override wins so a manual price target can still retarget an exit.
    exitCondition: (ov && 'exitCondition' in ov ? (ov.exitCondition ?? undefined) : base?.exitCondition),
  };
  return resolved;
}

/**
 * The sleeve — the denominator every position percentage is measured against.
 *
 * Lives here for the same reason `resolveFramework` does: the Targets tab and
 * the trim card both need it, and two copies of this reduction is two places
 * for them to disagree about whether a position is oversized.
 *
 * Crypto and `excludeFromSleeve` positions are out, so the parts reconcile to
 * the sleeve rather than to the whole book.
 */
export interface SleevePosition {
  symbol: string;
  shares: number;
  marketValue: number;
  type?: string;
}

/**
 * `shares > 0.001 && marketValue > 0`, not `shares > 0` — closed positions are
 * stored with `quantity: 1e-9` rather than 0 (see portfolio.js `processTrades`),
 * so the naive test keeps every position you have ever exited.
 */
export function isHeld(p: SleevePosition, showAll = false): boolean {
  return showAll ? (p.shares ?? 0) >= 0 : (p.shares > 0.001 && p.marketValue > 0);
}

export function sleeveMembers<T extends SleevePosition>(
  positions: T[],
  resolved: Record<string, ResolvedPosition>,
  showAll = false,
): T[] {
  // Keyed by symbol first: duplicate rows for one symbol must not double-count.
  const bySymbol: Record<string, T> = {};
  for (const p of positions) {
    if (isHeld(p, showAll) && p.type !== 'c') bySymbol[p.symbol] = p;
  }
  return Object.keys(bySymbol)
    .filter(sym => !resolved[sym]?.excludeFromSleeve)
    .map(sym => bySymbol[sym]);
}

export function sleeveValueOf(
  positions: SleevePosition[],
  resolved: Record<string, ResolvedPosition>,
  showAll = false,
): number {
  return sleeveMembers(positions, resolved, showAll)
    .reduce((sum, p) => sum + p.marketValue, 0);
}

/** Default review date for a position being parked in the queue. */
export function defaultReviewBy(from: Date = new Date()): string {
  const d = new Date(from.getTime() + QUEUE_POLICY.defaultReviewDays * 864e5);
  return d.toISOString().slice(0, 10);
}

/** Days a position has sat in its current tier; null when never stamped. */
export function daysInTier(roleSince?: string): number | null {
  if (!roleSince) return null;
  const t = Date.parse(roleSince);
  if (isNaN(t)) return null;
  return Math.floor((Date.now() - t) / 864e5);
}

export function isPastReview(reviewBy?: string): boolean {
  if (!reviewBy) return false;
  const t = Date.parse(reviewBy);
  return !isNaN(t) && t < Date.now();
}

/**
 * Where a position sits against its target, for the weight gauge.
 *
 * Handles open-ended bands: a cap with no floor (`0–cap`), and a floor with no
 * cap (`openAbove`, which the caller must scale for since Infinity is not
 * renderable). A buildTarget stays a point target with ±0.5 tolerance.
 */
export function weightBand(fw: ResolvedPosition): {
  lo: number; hi: number; label: string; openAbove?: boolean;
} {
  if (fw.buildTarget) {
    return { lo: fw.buildTarget - 0.5, hi: fw.buildTarget + 0.5, label: `${fw.buildTarget}%` };
  }
  const { floorPct, capPct } = fw;
  if (floorPct != null && capPct != null) {
    return { lo: floorPct, hi: capPct, label: `${floorPct}–${capPct}%` };
  }
  if (capPct != null) return { lo: 0, hi: capPct, label: `≤${capPct}%` };
  if (floorPct != null) return { lo: floorPct, hi: floorPct, label: `≥${floorPct}%`, openAbove: true };
  return { lo: 0, hi: 0, label: '—' };
}
