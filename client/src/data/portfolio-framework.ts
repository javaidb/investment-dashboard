/**
 * Portfolio framework — two tiers and a review queue.
 *
 * The previous model had three tiers (Anchor / Supporting / Speculative) with
 * symmetric min–max bands at both the position and sleeve level. Three problems
 * killed it:
 *
 *  1. Neither budget closed. Sector targets summed to 54–80% and role sleeve
 *     targets to 70–105%, against a sleeve that is 100% by construction. No
 *     allocation satisfied the framework and none violated it.
 *  2. Unconditional minimums force ownership. A sleeve floor on Speculative
 *     compels holding speculatives in a period with no good speculative ideas.
 *  3. Supporting was defined by exclusion, so it accumulated — 16 names, the
 *     largest tier, holding both megacap cash generators and crypto proxies.
 *
 * Two constraint kinds, kept carefully distinct:
 *
 *   Unconditional minimums (sleeve floors) force ownership — only Anchor has one.
 *   Conditional minimums (position floors: *if* held, hold enough to matter)
 *     enforce meaningfulness — every tier has one. Without them a dollar ceiling
 *     caps dollars but not fragmentation, and twelve 1.2% positions are
 *     "compliant" while being collectively pointless.
 *   Maximums belong on risk, and on attention.
 */

export type PositionRole = 'Anchor' | 'Speculative';

/** `undefined` means unconstrained on that side — must stay distinct from 0. */
export interface Bound {
  floor?: number;
  cap?: number;
}

export interface RoleTier {
  label: string;
  icon: string;
  color: string;
  bg: string;
  /** % of the equity sleeve, per position. */
  position: Bound;
  /** % of the equity sleeve, aggregated across the tier. */
  sleeve: Bound;
  /**
   * The two position bounds answer different questions and should not share the
   * word "target" — a target implies converging on the middle of the range,
   * which is exactly wrong. The floor is a conviction test ("is this big enough
   * to be worth owning?"); the cap is a risk limit ("how much am I willing to
   * lose here?"). "Target" is reserved for buildTarget and price targets.
   */
  floorLabel: string;
  capLabel: string;
}

/**
 * The portfolio's limits, as defaults you can override.
 *
 * The shape is core-and-satellite: about 70% in core holdings, about 20% in
 * growth holdings, and 5–15% kept in cash. The two tiers carry it — Anchor is
 * the core tier and Speculative is the growth tier.
 *
 *   A position      1–5% of the sleeve in either tier, and never past
 *                   `ceilingPct` whatever its own cap says.
 *   Core (Anchor)   at least `core.sleeveFloor` of the sleeve between them.
 *   Growth (Spec.)  at most `growth.sleeveCap` between them.
 *   A sector        at most `sectorCapPct`, where you have set no cap of
 *                   your own for it.
 *   Holdings        `minPositions`–`maxPositions` names.
 *   Cash            `cash.minPct`–`cash.maxPct` of sleeve plus cash. The
 *                   balance is typed in: nothing in the app knows it.
 *
 * These are starting points, not rules of nature. Each can be changed from the
 * Targets tab (Rules → Sizing), a single position can still carry its own
 * floor, cap or build target, and a single sector its own cap.
 */
export interface PortfolioLimits {
  core: { floor: number; cap: number; sleeveFloor: number };
  growth: { floor: number; cap: number; sleeveCap: number };
  ceilingPct: number;
  /** null: no default — only sectors you have capped are capped. */
  sectorCapPct: number | null;
  minPositions: number;
  maxPositions: number;
  cash: { minPct: number; maxPct: number; balanceCAD: number | null; asOf: string | null };
}

export const DEFAULT_LIMITS: PortfolioLimits = {
  core: { floor: 1, cap: 5, sleeveFloor: 70 },
  growth: { floor: 1, cap: 5, sleeveCap: 20 },
  ceilingPct: 8,
  sectorCapPct: 25,
  minPositions: 15,
  maxPositions: 25,
  cash: { minPct: 5, maxPct: 15, balanceCAD: null, asOf: null },
};

/** The limits in force: the defaults with your overrides applied. Read, never assign. */
export const LIMITS: PortfolioLimits = JSON.parse(JSON.stringify(DEFAULT_LIMITS));

export const ROLE_TIERS: Record<PositionRole, RoleTier> = {
  // The core tier
  Anchor: {
    label: 'Anchor', icon: '⚓', color: '#818cf8', bg: 'rgba(99,102,241,0.15)',
    position: { floor: DEFAULT_LIMITS.core.floor, cap: DEFAULT_LIMITS.core.cap },
    sleeve:   { floor: DEFAULT_LIMITS.core.sleeveFloor },
    floorLabel: 'Min meaningful',
    capLabel:   'Max concentration',
  },
  // The growth tier
  Speculative: {
    label: 'Speculative', icon: '●', color: '#fbbf24', bg: 'rgba(245,158,11,0.15)',
    position: { floor: DEFAULT_LIMITS.growth.floor, cap: DEFAULT_LIMITS.growth.cap },
    sleeve:   { cap: DEFAULT_LIMITS.growth.sleeveCap },
    floorLabel: 'Min meaningful',
    capLabel:   'Max loss budget',
  },
};

/** One level of nesting is all the limits have. */
export type LimitOverrides = { [K in keyof PortfolioLimits]?: PortfolioLimits[K] extends object ? Partial<PortfolioLimits[K]> : PortfolioLimits[K] };

/**
 * Put a set of overrides in force. The tiers and the position cap are the
 * same objects every view already reads, so they are updated in place rather
 * than every reader being taught a second source.
 */
export function applyLimits(overrides: LimitOverrides = {}): PortfolioLimits {
  const d = DEFAULT_LIMITS;
  Object.assign(LIMITS, {
    ...d, ...overrides,
    core: { ...d.core, ...overrides.core },
    growth: { ...d.growth, ...overrides.growth },
    cash: { ...d.cash, ...overrides.cash },
  });
  ROLE_TIERS.Anchor.position = { floor: LIMITS.core.floor, cap: LIMITS.core.cap };
  ROLE_TIERS.Anchor.sleeve = { floor: LIMITS.core.sleeveFloor };
  ROLE_TIERS.Speculative.position = { floor: LIMITS.growth.floor, cap: LIMITS.growth.cap };
  ROLE_TIERS.Speculative.sleeve = { cap: LIMITS.growth.sleeveCap };
  TOTAL_POSITION_CAP = LIMITS.maxPositions;
  return LIMITS;
}

/**
 * Not a tier — a dated waiting room. Capped so it cannot quietly become the
 * new Supporting; if it is full you must resolve something before parking more.
 */
export const QUEUE_POLICY = {
  label: 'Review', icon: '⏱', color: '#94a3b8', bg: 'rgba(148,163,184,0.12)',
  sleeveCap: 15,
  defaultReviewDays: 90,
};

/**
 * Attention is global, not per-tier: the real cap on a personal portfolio.
 * Follows `LIMITS.maxPositions`; reassigned by `applyLimits`.
 */
export let TOTAL_POSITION_CAP = DEFAULT_LIMITS.maxPositions;

/**
 * Temporarily out of scope for framework targets and price targets.
 *
 * Crypto coins are still held and still counted in portfolio totals elsewhere —
 * they are simply not being managed against the tier framework right now.
 * Nothing is deleted: the seed entries below stay intact, so reversing this is
 * a matter of emptying the set and dropping the `type === 'c'` clause.
 *
 * Crypto-proxy EQUITIES ([redacted], [redacted]) are deliberately not excluded — they trade
 * on the same terms as any other stock, so the framework still applies to them.
 */
export const FRAMEWORK_EXCLUDED_SYMBOLS = new Set<string>([]);

export function isFrameworkExcluded(symbol: string, type?: string): boolean {
  return type === 'c' || FRAMEWORK_EXCLUDED_SYMBOLS.has(symbol);
}

export const ROLE_ORDER: Record<PositionRole, number> = { Anchor: 0, Speculative: 1 };

export const ROLE_ICONS: Record<PositionRole, string> = {
  Anchor: ROLE_TIERS.Anchor.icon,
  Speculative: ROLE_TIERS.Speculative.icon,
};

/**
 * Anchor admission rule ("R2"), the criterion that makes Anchor earned rather
 * than asserted: no `fail` on balanceSheet or fcfConversion, and a pass rate of
 * at least 50% across the scored checks in /api/quality/batch.
 *
 * It generated the Anchor assignments in POSITION_SEEDS below and was applied to
 * incumbents too — which is why [redacted] and [redacted] are no longer Anchors. Evaluating
 * it live against the quality endpoint is a later phase; recorded here so the
 * provenance of those assignments is not lost.
 */
export const ANCHOR_GATE = {
  mustNotFail: ['balanceSheet', 'fcfConversion'] as const,
  minPassRate: 0.5,
};

export interface SectorPolicy {
  /** Ceiling only. No minimum: never be forced to own a sector. */
  cap?: number;
  exitSector?: boolean;
  /** ISO date — the honest replacement for a permanent "intentional overweight" flag. */
  reviewBy?: string;
  note?: string;
}

/**
 * Hand-set caps, none above the 25% default for a single sector. They do not
 * need to sum to 100: ceilings are not a partition. A sector with no cap here
 * and none of your own gets `LIMITS.sectorCapPct`.
 */
export const SECTOR_POLICIES: Record<string, SectorPolicy> = {
  'Tech':               { cap: 25 },
  'Healthcare':         { cap: 20 },
  'Energy':             { cap: 15 },
  'Broad Market':       { cap: 9 },
  'Consumer Cyclical':  { cap: 8 },
  'Industrials':        { cap: 7 },
  'Telecommunications': { cap: 7 },
  'Financial Services': { cap: 6 },
  'Cryptocurrency':     { cap: 4 },
  'Materials':          { note: 'no cap set — only exiting positions remain' },
  'Commodities':        { note: 'no cap set — [redacted] arrived here without a policy' },
};

export const SECTOR_ORDER = [
  'Tech', 'Healthcare', 'Energy', 'Financial Services', 'Consumer Cyclical',
  'Industrials', 'Telecommunications', 'Materials', 'Broad Market',
  'Cryptocurrency', 'Commodities',
];

/**
 * Seed roles. No per-position bands here — those come from the tier, so a
 * symbol can no longer contradict its own role (the old file had [redacted] at 5–7%
 * inside an 8–12% Anchor tier, and the resolver silently discarded it anyway).
 *
 * `role: undefined` + a `reviewBy` date means the review queue.
 *
 * Regenerated from the live override record: 34 of the previous 43 roles had
 * been overridden, so the old file described a portfolio that no longer existed.
 * Five stale overrides for unheld positions were dropped ([redacted], [redacted], [redacted],
 * [redacted], [redacted]) and two duplicate tickers merged ([redacted]→[redacted], [redacted]→[redacted]).
 */
export interface SeedExitCondition {
  type: 'now' | 'pnl' | 'custom';
  pnlPct?: number;
  breakeven?: boolean;
  note?: string;
}

export interface PositionSeed {
  sector: string;
  /** undefined ⇒ in the review queue; `reviewBy` should then be set. */
  role?: PositionRole;
  reviewBy?: string;
  queueNote?: string;
  buildTarget?: number;
  verdict?: 'sell' | 'decide';
  /**
   * How the exit is triggered. Lives in the seed rather than the override
   * record on purpose: it is stable intent, like `verdict`, and keeping it in
   * code means it cannot be lost to a stale browser tab overwriting settings.
   */
  exitCondition?: SeedExitCondition;
  /** ETFs kept out of the individual-stock sleeve calculation. */
  excludeFromSleeve?: boolean;
}

export const POSITION_SEEDS: Record<string, PositionSeed> = {
};

/**
 * How many Anchors the sleeve floor and the position cap jointly require.
 * With a 55% floor and a 15% position cap that is 4 — below which the floor is
 * unreachable no matter how the names are sized.
 */
export function minAnchorsNeeded(): number {
  const { floor } = ROLE_TIERS.Anchor.sleeve;
  const { cap } = ROLE_TIERS.Anchor.position;
  if (!floor || !cap) return 0;
  return Math.ceil(floor / cap);
}

/** Upper bound on tier membership implied by the sleeve cap and position floor. */
export function maxPositionsInTier(role: PositionRole): number | null {
  const { cap } = ROLE_TIERS[role].sleeve;
  const { floor } = ROLE_TIERS[role].position;
  if (!cap || !floor) return null;
  return Math.floor(cap / floor);
}
