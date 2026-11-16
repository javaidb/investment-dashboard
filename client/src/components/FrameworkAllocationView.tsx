import React, { useMemo, useState, useCallback, useEffect } from 'react';
import { ChevronDown, ChevronUp, X, SlidersHorizontal, Cpu, Heart, Zap, Landmark, ShoppingCart, Factory, Radio, Package, Globe, Bitcoin, Gem, Lock, LucideIcon, PieChart as PieIcon } from 'lucide-react';
import { PieChart, Pie, Cell, Tooltip } from 'recharts';
import {
  POSITION_SEEDS,
  SECTOR_POLICIES,
  ROLE_TIERS,
  QUEUE_POLICY,
  TOTAL_POSITION_CAP,
  SECTOR_ORDER,
  ROLE_ICONS,
  ROLE_ORDER,
  isFrameworkExcluded,
  minAnchorsNeeded,
  maxPositionsInTier,
  PositionRole,
  SectorPolicy,
} from '../data/portfolio-framework';
import {
  ExitCondition,
  PositionOverride,
  SectorOverride,
  OverrideMap,
} from '../data/framework-overrides';
import { ACCOUNTS, ACCOUNT_BY_KEY, accountKeysForSymbol } from '../data/accounts';
import { persistSetting } from '../utils/userSettings';
import {
  loadFrameworkOverrides,
  resolveFramework,
  writeFrameworkOverride,
  clearFrameworkOverride,
  clearAllFrameworkOverrides,
  defaultReviewBy,
  daysInTier,
  isPastReview,
  isHeld,
  sleeveMembers,
  sleeveValueOf,
  ResolvedPosition,
} from '../utils/framework';

// ── Dark palette ───────────────────────────────────────────────────────────
const D = {
  bg:     '#0a0c10',
  card:   '#10141c',
  inner:  '#141820',
  border: '#1e2535',
  text:   '#e2e8f0',
  sub:    '#94a3b8',
  dim:    '#4a5568',
  dimmer: '#2d3748',
  green:  '#10b981',
  red:    '#f43f5e',
  blue:   '#3b82f6',
  yellow: '#f59e0b',
  orange: '#fb923c',
  violet: '#8b5cf6',
  indigo: '#6366f1',
  mono:   "'IBM Plex Mono', 'Courier New', monospace",
} as const;

// ── Sector override management ────────────────────────────────────────────

const TARGETS_KEY = 'timing-user-targets';
function loadPriceTargets(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(TARGETS_KEY) ?? '{}'); }
  catch { return {}; }
}

const SECTOR_OV_KEY = 'portfolio-framework-sectors-v2';

function loadSectorOverrides(): Record<string, SectorOverride> {
  try { return JSON.parse(localStorage.getItem(SECTOR_OV_KEY) ?? '{}'); }
  catch { return {}; }
}

function getEffectiveSectorTarget(sector: string, ovs: Record<string, SectorOverride>): SectorPolicy | undefined {
  const base = SECTOR_POLICIES[sector];
  const ov = ovs[sector];
  if (!ov) return base;
  return {
    cap: ov.cap ?? base?.cap,
    exitSector: 'exitSector' in ov ? ov.exitSector : base?.exitSector,
    reviewBy: ov.reviewBy ?? base?.reviewBy,
    note: base?.note,
  };
}

// ── Position override management ──────────────────────────────────────────

function fmtExitLabel(ec?: ExitCondition | null): string {
  if (!ec || ec.type === 'now') return 'Exit NOW';
  if (ec.type === 'pnl') {
    if (ec.breakeven) return ec.pnlPct != null ? `Exit @ BE (${ec.pnlPct >= 0 ? '+' : ''}${ec.pnlPct.toFixed(1)}%)` : 'Exit @ BE';
    return ec.pnlPct != null ? `Exit @ ${ec.pnlPct >= 0 ? '+' : ''}${ec.pnlPct}% P&L` : 'Exit @ P&L%';
  }
  return ec.note ? `Exit when: ${ec.note}` : 'Exit (condition)';
}

const LOCKS_KEY = 'portfolio-framework-locks';
function loadLocks(): Set<string> {
  try {
    const arr = JSON.parse(localStorage.getItem(LOCKS_KEY) ?? '[]');
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}

// ── Types ─────────────────────────────────────────────────────────────────

interface SlimPosition {
  symbol: string;
  shares: number;
  marketValue: number;
  totalCost: number;
  sector?: string;
  type?: string;
  realizedPnL?: number;
  currentPrice?: number;
  averagePrice?: number;
}

type PositionStatus = 'on-target' | 'subscale' | 'oversized' | 'building' | 'trimming' | 'not-held' | 'sell' | 'decide' | 'queued' | 'unassigned';

interface PositionData {
  symbol: string;
  sector: string;
  marketValue: number;
  currentPct: number;
  isExcluded: boolean;
  fw: ResolvedPosition | null;
  status: PositionStatus;
}

interface Props {
  positions: SlimPosition[];
  symbolSubsectors?: Record<string, string[]>;
  symbolMomentum5?: Record<string, number>;
  symbolMomentum20?: Record<string, number>;
  /** Net shares per account per symbol, from /api/portfolio/account-breakdown. */
  symbolAccountShares?: Record<string, Record<string, number>>;
  showAll?: boolean;
}

/**
 * Which registered/non-registered accounts hold a position. Colours are the
 * sidebar's account tag colours so the same asset reads the same everywhere.
 */
const AccountDots: React.FC<{ accounts?: string[] }> = ({ accounts }) => {
  if (!accounts || accounts.length === 0) return null;
  return (
    <span
      style={{ display: 'inline-flex', gap: 2, flexShrink: 0, alignItems: 'center' }}
      title={accounts.join(' · ')}
    >
      {accounts.map(key => {
        const acct = ACCOUNT_BY_KEY[key];
        if (!acct) return null;
        return (
          <span
            key={key}
            aria-label={acct.label}
            style={{
              width: 7, height: 7, borderRadius: 1.5,
              background: acct.accent,
              // Non-Reg is near-white; a hairline keeps it from glowing on dark cards
              border: `1px solid ${acct.border}`,
              display: 'inline-block',
            }}
          />
        );
      })}
    </span>
  );
};

// ── Helpers ───────────────────────────────────────────────────────────────

/**
 * Precedence matters. `buildTarget` stays ahead of the cap check because it is
 * explicit user intent rather than a rule-derived bound. The floor check comes
 * last and only fires where a floor exists — under the two-tier model that is
 * Anchors always and Speculatives at the subscale threshold, never the queue.
 */
function getPositionStatus(currentPct: number, fw: ResolvedPosition | null, held: boolean): PositionStatus {
  if (!fw) return held ? 'unassigned' : 'not-held';
  if (fw.verdict === 'sell') return held ? 'sell' : 'not-held';
  if (fw.verdict === 'decide') return held ? 'decide' : 'not-held';
  if (!held) return 'not-held';
  if (fw.role === null) return 'queued';
  if (fw.buildTarget) {
    if (currentPct < fw.buildTarget) return 'building';
    if (currentPct > fw.buildTarget) return 'trimming';
    return 'on-target';
  }
  if (fw.capPct != null && currentPct > fw.capPct + 1) return 'oversized';
  if (fw.floorPct != null && currentPct < fw.floorPct - 0.5) return 'subscale';
  return 'on-target';
}

// ── Constants ─────────────────────────────────────────────────────────────

const STATUS_BADGE: Record<PositionStatus, { label: string; style: React.CSSProperties }> = {
  // "In band", not "On target": there is no target to be on — a floor and a cap
  // bound a region, and the middle of that region means nothing in particular.
  'on-target':  { label: 'In band',    style: { background: '#0a2a1a', color: D.green,  border: '1px solid #1a4a2a' } },
  'building':   { label: 'Building',   style: { background: '#1a1500', color: D.yellow, border: '1px solid #2a2500' } },
  'oversized':  { label: 'Oversized',  style: { background: '#2a0a0a', color: D.red,    border: '1px solid #4a1a1a' } },
  // "Subscale" not "Undersized": the action is size up or exit, never just buy more.
  'subscale':   { label: 'Subscale',   style: { background: '#1a1500', color: '#eab308',border: '1px solid #2a2500' } },
  'not-held':   { label: 'Not held',   style: { background: D.inner,   color: D.dim,    border: `1px solid ${D.border}` } },
  'trimming':   { label: 'Trimming',   style: { background: '#2a1000', color: D.orange, border: '1px solid #4a2000' } },
  'sell':       { label: 'Exit',       style: { background: '#2a0a0a', color: D.red,    border: '1px solid #4a1a1a' } },
  'decide':     { label: 'Decide',     style: { background: '#1a0a2a', color: D.violet, border: '1px solid #2a1a4a' } },
  'queued':     { label: 'Review',     style: { background: '#12161f', color: D.sub,    border: `1px solid ${D.border}` } },
  'unassigned': { label: 'Unassigned', style: { background: D.inner,   color: D.dimmer, border: `1px solid ${D.border}` } },
};

const ROLE_BADGE_STYLE: Record<PositionRole, React.CSSProperties> = {
  Anchor:      { background: '#0a0a2a', color: D.indigo, border: '1px solid #1a1a4a' },
  Speculative: { background: '#1a1500', color: D.yellow, border: '1px solid #2a2500' },
};

/** Queue sorts between the two tiers: not an anchor, not a deliberate bet. */
const QUEUE_RANK = 1.5;
const rankOf = (fw: ResolvedPosition | null) =>
  !fw ? 3 : fw.role === null ? QUEUE_RANK : ROLE_ORDER[fw.role];

/** Row glyph — handles both the queue (no role) and never-classified (no fw). */
const roleGlyph = (fw: ResolvedPosition | null): { icon: string; color: string } => {
  if (!fw) return { icon: '○', color: D.dimmer };
  if (fw.role === null) return { icon: QUEUE_POLICY.icon, color: QUEUE_POLICY.color };
  return { icon: ROLE_ICONS[fw.role], color: ROLE_TIERS[fw.role].color };
};

/** The band label for a resolved position, e.g. "≤3%", "8–15%", "→6%". */
const bandLabel = (fw: ResolvedPosition | null): string => {
  if (!fw || fw.verdict === 'sell') return '—';
  if (fw.buildTarget) return `→ ${fw.buildTarget}%`;
  if (fw.role === null) return 'queued';
  const { floorPct, capPct } = fw;
  if (floorPct != null && capPct != null) return `${floorPct}–${capPct}%`;
  if (capPct != null) return `≤${capPct}%`;
  if (floorPct != null) return `≥${floorPct}%`;
  return '—';
};

const SECTOR_ICONS: Record<string, LucideIcon> = {
  'Tech':               Cpu,
  'Healthcare':         Heart,
  'Energy':             Zap,
  'Financial Services': Landmark,
  'Consumer Cyclical':  ShoppingCart,
  'Industrials':        Factory,
  'Telecommunications': Radio,
  'Materials':          Package,
  'Broad Market':       Globe,
  'Cryptocurrency':     Bitcoin,
  'Commodities':        Gem,
};

const SECTOR_COLORS: Record<string, string> = {
  'Tech':               '#6366f1',
  'Healthcare':         '#ec4899',
  'Energy':             '#f97316',
  'Financial Services': '#22c55e',
  'Consumer Cyclical':  '#a855f7',
  'Industrials':        '#78716c',
  'Telecommunications': '#06b6d4',
  'Materials':          '#d97706',
  'Broad Market':       '#14b8a6',
  'Cryptocurrency':     '#eab308',
  'Commodities':        '#94a3b8',
};

const MODAL_VERDICTS = [
  { value: null,              label: 'Keep',   color: '#22c55e' },
  { value: 'sell' as const,   label: 'Exit',   color: '#ef4444' },
  { value: 'decide' as const, label: 'Decide', color: '#8b5cf6' },
];

// ── Static Asset Allocation Bar ───────────────────────────────────────────

const StaticAssetBar: React.FC<{
  positions: { symbol: string; shares?: number; marketValue: number; sector?: string; type?: string }[];
  colors: Record<string, string>;
  sectorOrder: string[];
}> = ({ positions, colors, sectorOrder }) => {
  // Same exclusion as the sleeve, so this bar's percentages share a denominator
  // with every other number on the page rather than quietly using its own.
  const held = positions.filter(p =>
    (p.shares ?? 0) >= 0.001 && p.marketValue > 0 && !isFrameworkExcluded(p.symbol, p.type));
  const total = held.reduce((s, p) => s + p.marketValue, 0) || 1;

  const sorted = [...held].sort((a, b) => {
    const ai = sectorOrder.indexOf(a.sector ?? '');
    const bi = sectorOrder.indexOf(b.sector ?? '');
    if (ai !== bi) return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    return b.marketValue - a.marketValue;
  });

  return (
    <div style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 10, padding: '14px 16px', marginBottom: 16 }}>
      <p style={{ fontFamily: D.mono, fontSize: 11, fontWeight: 700, color: D.sub, letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 10 }}>
        Actual Asset Allocation
      </p>
      <div style={{ position: 'relative', height: 40, display: 'flex', borderRadius: 6, overflow: 'hidden', userSelect: 'none' }}>
        {sorted.map((p, i) => {
          const widthPct = (p.marketValue / total) * 100;
          const hex = colors[p.sector ?? ''] ?? '#6b7280';
          const r = parseInt(hex.slice(1, 3), 16);
          const g = parseInt(hex.slice(3, 5), 16);
          const b = parseInt(hex.slice(5, 7), 16);
          return (
            <div
              key={p.symbol}
              title={`${p.symbol} — ${widthPct.toFixed(1)}%`}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: `${widthPct}%`,
                background: `rgba(${r}, ${g}, ${b}, 0.1)`,
                border: `1px solid rgba(${r}, ${g}, ${b}, 0.35)`,
                borderRadius: i === 0 ? '6px 0 0 6px' : i === sorted.length - 1 ? '0 6px 6px 0' : undefined,
                overflow: 'hidden',
              }}
            >
              <div style={{ width: '100%', overflow: 'hidden', textAlign: 'center', padding: '0 4px', lineHeight: 1.3 }}>
                <div style={{ color: hex, fontSize: 10, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.symbol}</div>
                <div style={{ color: hex, fontSize: 10, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.8 }}>{widthPct.toFixed(1)}%</div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ── Sector Allocation Bar (actual vs cap) ─────────────────────────────────

/**
 * Was a draggable bar whose widths were each sector's target max, renormalised
 * to fill the row — a number corresponding to nothing in the portfolio. Under
 * ceilings that is meaningless (ceilings are not a partition, and dragging one
 * down should not push a neighbour up), and the drag handler additionally
 * back-derived each sector's min from the old min/max ratio, silently rewriting
 * minimums that were never touched.
 *
 * Now: width = actual share of sleeve, so the widths genuinely sum to 100.
 * Caps are edited in the sector modal.
 */
const SectorAllocationBar: React.FC<{
  sectors: string[];
  sectorData: Record<string, { sectorPct: number }>;
  getTarget: (s: string) => SectorPolicy | undefined;
  colors: Record<string, string>;
}> = ({ sectors, sectorData, getTarget, colors }) => {
  const rows = sectors
    .map(s => ({ sector: s, pct: sectorData[s]?.sectorPct ?? 0, cap: getTarget(s)?.cap }))
    .filter(r => r.pct > 0.05);
  const total = rows.reduce((sum, r) => sum + r.pct, 0) || 100;

  return (
    <div style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 10, padding: '14px 16px', marginBottom: 16 }}>
      <p style={{ fontFamily: D.mono, fontSize: 11, fontWeight: 700, color: D.sub, letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 10 }}>
        Sector Allocation vs Cap
      </p>
      <div style={{ position: 'relative', height: 40, display: 'flex', borderRadius: 6, overflow: 'hidden', userSelect: 'none' }}>
        {rows.map((r, i) => {
          const widthPct = (r.pct / total) * 100;
          const over = r.cap != null && r.pct > r.cap;
          // Sector colour always wins, matching StaticAssetBar — a breach is shown
          // additively (red underline + ⚠) so the sector stays identifiable.
          const hex = colors[r.sector] ?? '#6b7280';
          const cr = parseInt(hex.slice(1, 3), 16);
          const cg = parseInt(hex.slice(3, 5), 16);
          const cb = parseInt(hex.slice(5, 7), 16);
          return (
            <div
              key={r.sector}
              title={`${r.sector} — ${r.pct.toFixed(1)}%${r.cap != null ? ` of ${r.cap}% cap${over ? ' (over)' : ''}` : ' (no cap set)'}`}
              style={{
                position: 'relative',
                display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
                width: `${widthPct}%`,
                background: `rgba(${cr}, ${cg}, ${cb}, 0.1)`,
                border: `1px solid rgba(${cr}, ${cg}, ${cb}, 0.35)`,
                borderRadius: i === 0 ? '6px 0 0 6px' : i === rows.length - 1 ? '0 6px 6px 0' : undefined,
              }}
            >
              <div style={{ width: '100%', overflow: 'hidden', textAlign: 'center', padding: '0 4px', lineHeight: 1.3 }}>
                <div style={{ color: hex, fontSize: 10, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.sector}</div>
                <div style={{ color: hex, fontSize: 10, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.8 }}>
                  {over && <span style={{ color: D.red, marginRight: 2 }}>⚠</span>}
                  {r.pct.toFixed(1)}{r.cap != null ? ` / ${r.cap}` : ''}%
                </div>
              </div>
              {over && (
                <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 3, background: D.red }} />
              )}
            </div>
          );
        })}
      </div>
      <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginTop: 8 }}>
        Width is actual share of sleeve. A red underline marks a sector over its cap; edit caps on the sector card.
      </p>
    </div>
  );
};

// ── Component ─────────────────────────────────────────────────────────────

const SUBSECTOR_COLORS: Record<string, string> = {
  'AI': '#6366F1', 'Semiconductors': '#3B82F6', 'Cloud & SaaS': '#0EA5E9',
  'Cybersecurity': '#06B6D4', 'Quantum Computing': '#8B5CF6', 'Social Media': '#EC4899',
  'Search & Advertising': '#F59E0B', 'Consumer Electronics': '#10B981',
  'Bitcoin': '#F97316', 'Altcoins': '#FBBF24', 'Defense': '#475569',
  'Electric Vehicles': '#22C55E', 'Aerospace': '#94A3B8', 'Oil & Gas': '#92400E',
  'Natural Gas': '#D97706', 'Pipelines': '#78716C', 'Uranium': '#84CC16',
  'Nuclear Power': '#A3E635', 'Pharmaceuticals': '#EF4444', 'Biotech': '#F43F5E',
  'Medical Devices': '#F87171', 'Health Insurance': '#FB7185', 'Telehealth': '#FDA4AF',
  'Fintech': '#A78BFA', 'Payments': '#7C3AED', 'Banks': '#5B21B6',
  'Insurance': '#4C1D95', 'Asset Management': '#6D28D9', 'Fixed Income': '#64748B',
  'Gold': '#CA8A04', 'Silver': '#CBD5E1', 'Battery Materials': '#4ADE80',
  'Mining': '#166534', 'E-Commerce': '#34D399', 'Gaming': '#2DD4BF',
  'Industrial Equipment': '#FB923C', 'Clean Technology': '#059669',
  'Data Centers': '#67E8F9', 'Space': '#818CF8', 'Robotics / Automation': '#C084FC',
  'Streaming / Media': '#F9A8D4',
};
const SUB_FALLBACK = ['#E879F9','#FCD34D','#6EE7B7','#93C5FD','#FCA5A1','#A5B4FC'];
function subColor(name: string, idx: number) {
  return SUBSECTOR_COLORS[name] ?? SUB_FALLBACK[idx % SUB_FALLBACK.length];
}

const FrameworkAllocationView: React.FC<Props> = ({ positions, symbolSubsectors = {}, symbolMomentum5 = {}, symbolMomentum20 = {}, symbolAccountShares = {}, showAll = false }) => {
  const [tableOpen,       setTableOpen]       = useState(false);
  const [editSymbol,      setEditSymbol]       = useState<string | null>(null);
  const [editSectorName,  setEditSectorName]   = useState<string | null>(null);
  const [overrides,       setOverrides]        = useState<OverrideMap>(() => loadFrameworkOverrides());
  const [sectorOverrides, setSectorOverrides]  = useState<Record<string, SectorOverride>>(loadSectorOverrides);
  const [locks,           setLocks]           = useState<Set<string>>(loadLocks);
  const [view,            setView]            = useState<'allocation' | 'pnl' | 'buys'>('allocation');
  const [pieOpenSector,   setPieOpenSector]   = useState<string | null>(null);

  useEffect(() => {
    const handler = () => setOverrides(loadFrameworkOverrides());
    window.addEventListener('investment-dashboard:targets-wrote-framework', handler);
    return () => window.removeEventListener('investment-dashboard:targets-wrote-framework', handler);
  }, []);

  const applySectorOverride = useCallback((sector: string, ov: Partial<SectorOverride>) => {
    setSectorOverrides(prev => {
      const next = { ...prev, [sector]: { ...prev[sector], ...ov } };
      persistSetting(SECTOR_OV_KEY, next);
      return next;
    });
  }, []);

  const getEffTarget = useCallback((sector: string) =>
    getEffectiveSectorTarget(sector, sectorOverrides), [sectorOverrides]);

  // Writes go through utils/framework so PriceTargetsCard and this view can
  // never clobber each other; the price-target side effects stay here because
  // they need the position's cost basis.
  const dropPriceTarget = useCallback((symbol: string) => {
    const targets = loadPriceTargets();
    if (!(symbol in targets)) return;
    const rest = { ...targets };
    delete rest[symbol];
    persistSetting(TARGETS_KEY, rest);
    window.dispatchEvent(new CustomEvent('investment-dashboard:framework-wrote-targets'));
  }, []);

  const applyOverride = useCallback((symbol: string, change: PositionOverride) => {
    const pos = positions.find(p => p.symbol === symbol);
    const prevOv = loadFrameworkOverrides()[symbol] as PositionOverride | undefined;
    const next = writeFrameworkOverride(symbol, change) as OverrideMap;
    setOverrides(next);

    const newOv = next[symbol];
    const ec = newOv?.exitCondition;
    const hadSellPnl = prevOv?.verdict === 'sell' && prevOv?.exitCondition?.type === 'pnl' && prevOv?.exitCondition?.pnlPct != null;
    const hasExitPnl = newOv?.verdict === 'sell' && ec?.type === 'pnl';

    if (hasExitPnl) {
      const avgPrice = pos?.averagePrice;
      if (avgPrice && avgPrice > 0) {
        let pnlPct = ec!.pnlPct;
        if (ec!.breakeven && (pos!.totalCost ?? 0) > 0) {
          pnlPct = -((pos!.realizedPnL ?? 0) / pos!.totalCost) * 100;
        }
        if (pnlPct != null && !isNaN(pnlPct)) {
          const impliedPrice = avgPrice * (1 + pnlPct / 100);
          const targets = loadPriceTargets();
          persistSetting(TARGETS_KEY, { ...targets, [symbol]: impliedPrice });
          window.dispatchEvent(new CustomEvent('investment-dashboard:framework-wrote-targets'));
        }
      }
    } else if (hadSellPnl && !hasExitPnl) {
      dropPriceTarget(symbol);
    }
  }, [positions, dropPriceTarget]);

  const clearOverride = useCallback((symbol: string) => {
    const prevOv = loadFrameworkOverrides()[symbol] as PositionOverride | undefined;
    setOverrides(clearFrameworkOverride(symbol) as OverrideMap);
    if (prevOv?.verdict === 'sell') dropPriceTarget(symbol);
  }, [dropPriceTarget]);

  const toggleLock = useCallback((symbol: string) => {
    setLocks(prev => {
      const next = new Set(prev);
      if (next.has(symbol)) next.delete(symbol); else next.add(symbol);
      persistSetting(LOCKS_KEY, Array.from(next));
      return next;
    });
  }, []);

  const resetAll = useCallback(() => {
    setOverrides(clearAllFrameworkOverrides() as OverrideMap);
  }, []);

  const effectiveRoles = useMemo<Record<string, ResolvedPosition>>(() => {
    const result: Record<string, ResolvedPosition> = {};
    // Seeded symbols first, then override-only ones; resolveFramework returns
    // null for an override that was never classified, which is what drops it.
    const symbols = Object.keys(POSITION_SEEDS).concat(Object.keys(overrides));
    for (const sym of symbols) {
      if (result[sym]) continue;
      if (isFrameworkExcluded(sym)) continue;   // crypto coins, temporarily out of scope
      const fw = resolveFramework(sym, overrides);
      if (fw) result[sym] = fw;
    }
    return result;
  }, [overrides]);

  const { sleeveValue, accountSplit, unattributed, sectorData, orderedSectors, roleSummary, keepCount, exitCount, unassignedCount, reviewDueCount } = useMemo(() => {
    const heldBySymbol: Record<string, SlimPosition> = {};
    for (const p of positions) {
      if (isHeld(p, showAll) && p.type !== 'c') heldBySymbol[p.symbol] = p;
    }

    // Shared with the trim card so the two can never disagree about the denominator
    const inSleeve = sleeveMembers(Object.values(heldBySymbol), effectiveRoles, showAll).map(p => p.symbol);

    const sleeveValue = sleeveValueOf(Object.values(heldBySymbol), effectiveRoles, showAll);

    // Sleeve value split by account, over exactly the sleeve set — so index funds
    // (recurring, never in `positions`), crypto and excluded ETFs are all out, and
    // the parts reconcile to sleeveValue rather than to the whole book.
    const accountSplit: Record<string, number> = {};
    for (const a of ACCOUNTS) accountSplit[a.key] = 0;
    let unattributed = 0;
    for (const sym of inSleeve) {
      const mv = heldBySymbol[sym].marketValue;
      const dist = symbolAccountShares[sym];
      const totalShares = dist
        ? ACCOUNTS.reduce((t, a) => t + Math.max(0, dist[a.key] ?? 0), 0)
        : 0;
      if (!dist || totalShares <= 0) { unattributed += mv; continue; }
      for (const a of ACCOUNTS) {
        accountSplit[a.key] += mv * (Math.max(0, dist[a.key] ?? 0) / totalShares);
      }
    }

    const buildPD = (sym: string): PositionData => {
      const p   = heldBySymbol[sym];
      const fw  = effectiveRoles[sym] ?? null;
      const isExcluded = p.type === 'c' || !!fw?.excludeFromSleeve;
      const currentPct = !isExcluded && sleeveValue > 0 ? (p.marketValue / sleeveValue) * 100 : 0;
      const sector = overrides[sym]?.sector ?? p.sector ?? fw?.sector ?? 'Unknown';
      return { symbol: sym, sector, marketValue: p.marketValue, currentPct, isExcluded, fw, status: getPositionStatus(currentPct, fw, true) };
    };

    const positionDataHeld = Object.keys(heldBySymbol).map(buildPD);

    const extraSectors = Array.from(new Set(positionDataHeld.map(p => p.sector))).filter(s => !SECTOR_ORDER.includes(s)).sort();
    const orderedSectors = [...SECTOR_ORDER, ...extraSectors];

    const sectorData: Record<string, { positions: PositionData[]; sectorPct: number }> = {};
    for (const sector of orderedSectors) {
      const sPs = positionDataHeld
        .filter(p => p.sector === sector)
        .sort((a, b) => {
          const aU = a.status === 'unassigned', bU = b.status === 'unassigned';
          if (aU !== bU) return aU ? 1 : -1;
          const aE = a.status === 'sell' || a.status === 'decide';
          const bE = b.status === 'sell' || b.status === 'decide';
          if (aE !== bE) return aE ? 1 : -1;
          return rankOf(a.fw) - rankOf(b.fw);
        });
      const sectorPct = sPs.filter(p => !p.isExcluded && p.status !== 'unassigned').reduce((sum, p) => sum + p.currentPct, 0);
      sectorData[sector] = { positions: sPs, sectorPct };
    }

    // Queue is tracked alongside the two tiers but is deliberately not one.
    const roleSummary: Record<PositionRole | 'queue' | 'exiting', { count: number; pct: number; value: number }> = {
      Anchor:      { count: 0, pct: 0, value: 0 },
      Speculative: { count: 0, pct: 0, value: 0 },
      queue:       { count: 0, pct: 0, value: 0 },
      exiting:     { count: 0, pct: 0, value: 0 },
    };
    for (const p of positionDataHeld) {
      if (!p.fw || p.isExcluded) continue;
      const exiting = p.status === 'sell' || p.status === 'decide';
      const bucket = exiting ? 'exiting' : (p.fw.role ?? 'queue');
      roleSummary[bucket].count++;
      roleSummary[bucket].pct += p.currentPct;
      roleSummary[bucket].value += p.marketValue;
    }

    const keepCount       = positionDataHeld.filter(p => p.status !== 'sell' && p.status !== 'decide' && p.status !== 'unassigned').length;
    const exitCount       = positionDataHeld.filter(p => p.status === 'sell' || p.status === 'decide').length;
    const unassignedCount = positionDataHeld.filter(p => p.status === 'unassigned').length;
    const reviewDueCount  = positionDataHeld.filter(p => p.status === 'queued' && isPastReview(p.fw?.reviewBy)).length;

    return { sleeveValue, accountSplit, unattributed, sectorData, orderedSectors, roleSummary, keepCount, exitCount, unassignedCount, reviewDueCount };
  }, [positions, effectiveRoles, overrides, showAll, symbolAccountShares]);

  const allPositionsForTable = useMemo(() => {
    const heldBySymbol: Record<string, SlimPosition> = {};
    for (const p of positions) {
      if ((showAll ? (p.shares ?? 0) >= 0 : (p.shares > 0.001 && p.marketValue > 0)) && p.type !== 'c') heldBySymbol[p.symbol] = p;
    }
    const sv = Object.keys(heldBySymbol)
      .filter(sym => heldBySymbol[sym].type !== 'c' && !effectiveRoles[sym]?.excludeFromSleeve)
      .reduce((sum, sym) => sum + heldBySymbol[sym].marketValue, 0);

    const fromFramework = Object.entries(effectiveRoles).map(([sym, fw]) => {
      const held = sym in heldBySymbol;
      const p    = held ? heldBySymbol[sym] : null;
      const isExcluded  = p?.type === 'c' || !!fw.excludeFromSleeve;
      const currentPct  = held && !isExcluded && sv > 0 ? (p!.marketValue / sv) * 100 : 0;
      const sector = overrides[sym]?.sector ?? p?.sector ?? fw.sector;
      return { symbol: sym, sector, marketValue: p?.marketValue ?? 0, currentPct, isExcluded, fw: fw as ResolvedPosition | null, status: getPositionStatus(currentPct, fw, held) };
    });

    const unassigned = Object.keys(heldBySymbol)
      .filter(sym => !(sym in effectiveRoles))
      .map(sym => {
        const p = heldBySymbol[sym];
        const isExcluded = p.type === 'c';
        const currentPct = !isExcluded && sv > 0 ? (p.marketValue / sv) * 100 : 0;
        const sector = overrides[sym]?.sector ?? p.sector ?? 'Unknown';
        return { symbol: sym, sector, marketValue: p.marketValue, currentPct, isExcluded, fw: null as ResolvedPosition | null, status: 'unassigned' as PositionStatus };
      });

    return [...fromFramework, ...unassigned].sort((a, b) => {
      const aU = a.status === 'unassigned', bU = b.status === 'unassigned';
      if (aU !== bU) return aU ? 1 : -1;
      const aE = a.fw?.verdict === 'sell' || a.fw?.verdict === 'decide';
      const bE = b.fw?.verdict === 'sell' || b.fw?.verdict === 'decide';
      if (aE !== bE) return aE ? 1 : -1;
      if (a.sector !== b.sector) {
        const ai = SECTOR_ORDER.indexOf(a.sector), bi = SECTOR_ORDER.indexOf(b.sector);
        if (ai === -1 && bi === -1) return a.sector.localeCompare(b.sector);
        return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
      }
      return rankOf(a.fw) - rankOf(b.fw);
    });
  }, [positions, effectiveRoles, overrides, showAll]);

  const rawBySymbol = useMemo(() => {
    const m: Record<string, SlimPosition> = {};
    for (const p of positions) m[p.symbol] = p;
    return m;
  }, [positions]);

  const hasOverrides  = Object.keys(overrides).length > 0;
  const editFw        = editSymbol ? (effectiveRoles[editSymbol] ?? null) : null;
  const editSector    = editSymbol
    ? (overrides[editSymbol]?.sector ?? positions.find(p => p.symbol === editSymbol)?.sector ?? editFw?.sector ?? 'Unknown')
    : null;

  const symbolAccounts = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const [sym, dist] of Object.entries(symbolAccountShares)) {
      const keys = accountKeysForSymbol(dist);
      if (keys.length) map[sym] = keys;
    }
    return map;
  }, [symbolAccountShares]);

  const fmtPct = (n: number) => `${n.toFixed(1)}%`;
  const fmtCAD = (n: number) => `$${Math.round(n).toLocaleString()}`;

  /** What the sleeve becomes once the sell/decide queue is actually sold. */
  const postExitSleeve = sleeveValue - roleSummary.exiting.value;

  const renderSectorCard = (sector: string) => {
    const entry = sectorData[sector];
    const sPs = entry?.positions ?? [];
    const sectorPct = entry?.sectorPct ?? 0;

    const target    = getEffTarget(sector);
    const isExitSector = !!target?.exitSector;
    const hasTarget    = target?.cap != null && !isExitSector;

    const isFrameworkSector = sector in SECTOR_POLICIES;
    if (!isFrameworkSector && sPs.length === 0) return null;

    const sectorDollar = sPs.filter(p => !p.isExcluded).reduce((s, p) => s + p.marketValue, 0);

    // The old check summed position minimums against the sector max; position
    // minimums no longer exist, and what binds now (anchor count vs sleeve floor)
    // is portfolio-level, so it lives on the Anchor stat card instead.
    const SectorIcon   = SECTOR_ICONS[sector] ?? null;
    const sectorColor  = SECTOR_COLORS[sector];

    // Zone bar: green up to the cap, red beyond it. No "below minimum" zone.
    const cap       = target?.cap ?? 0;
    const barMax    = hasTarget ? Math.max(cap, sectorPct, 0.01) : Math.max(sectorPct, 0.01);
    const greenPct  = hasTarget ? (cap / barMax) * 100 : 0;
    const overPct   = hasTarget && sectorPct > cap ? ((sectorPct - cap) / barMax) * 100 : 0;
    const overColor = '#b45309';
    const blueFill  = Math.min((sectorPct / barMax) * 100, 100);

    const subsectorTotals: Record<string, { value: number; symbols: string[] }> = {};
    for (const p of sPs) {
      if (p.isExcluded || p.marketValue <= 0) continue;
      const subs = symbolSubsectors[p.symbol] ?? [];
      const bucket = subs.length === 0 ? ['Other'] : subs;
      for (const sub of bucket) {
        if (!subsectorTotals[sub]) subsectorTotals[sub] = { value: 0, symbols: [] };
        subsectorTotals[sub].value += p.marketValue / bucket.length;
        if (!subsectorTotals[sub].symbols.includes(p.symbol)) subsectorTotals[sub].symbols.push(p.symbol);
      }
    }
    const subsectorSlices = Object.entries(subsectorTotals)
      .filter(([, d]) => d.value > 0)
      .sort((a, b) => b[1].value - a[1].value)
      .map(([name, d], idx) => ({ name, value: d.value, symbols: d.symbols, color: subColor(name, idx) }));
    const pieOpen = pieOpenSector === sector;

    return (
      <div
        key={sector}
        style={{
          background: isExitSector ? '#1a0a0a' : D.card,
          border: `2px solid ${isExitSector ? '#4a1a1a' : (sectorColor ? sectorColor + '66' : D.border)}`,
          borderRadius: 10,
          padding: 14,
        }}
      >
        {/* Card header */}
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 8 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 13, color: isExitSector ? D.red : D.text }}>
              {SectorIcon && <SectorIcon size={13} style={{ flexShrink: 0, opacity: 0.8 }} />}
              {sector}
            </div>
            {hasTarget && (
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.sub, marginTop: 2 }}>
                Cap ≤{target!.cap}%
                {target?.reviewBy && <span style={{ marginLeft: 4, color: D.dim }}>· review {target.reviewBy}</span>}
              </p>
            )}
            {!hasTarget && !isExitSector && (
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginTop: 2 }}>No cap set</p>
            )}
            {isExitSector && <p style={{ fontFamily: D.mono, fontSize: 10, color: D.red, marginTop: 2 }}>Exit zone</p>}
            {hasTarget && sectorPct > target!.cap! && (
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.yellow, marginTop: 2 }}>
                ⚠ {sectorPct.toFixed(1)}% over {target!.cap}% cap
              </p>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
            {subsectorSlices.length > 0 && (
              <button
                onClick={e => { e.stopPropagation(); setPieOpenSector(prev => prev === sector ? null : sector); }}
                title="Show subsector breakdown"
                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4, borderRadius: 4, color: pieOpen ? D.indigo : D.dimmer }}
              >
                <PieIcon size={13} />
              </button>
            )}
            <button
              onClick={e => { e.stopPropagation(); setEditSectorName(sector); }}
              title="Edit sector targets"
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4, borderRadius: 4, color: D.dimmer }}
            >
              <SlidersHorizontal size={13} />
            </button>
          </div>
        </div>

        {/* Subsector pie breakdown */}
        {pieOpen && subsectorSlices.length > 0 && (
          <div style={{ marginBottom: 12, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, borderTop: `1px dashed ${D.border}`, paddingTop: 12 }}>
            <PieChart width={140} height={140}>
              <Pie data={subsectorSlices} cx={65} cy={65} innerRadius={35} outerRadius={65} dataKey="value" stroke="none">
                {subsectorSlices.map((s, i) => <Cell key={i} fill={s.color} />)}
              </Pie>
              <Tooltip
                content={({ payload }) => {
                  if (!payload?.length) return null;
                  const s = payload[0].payload as typeof subsectorSlices[0];
                  const total = subsectorSlices.reduce((sum, x) => sum + x.value, 0);
                  return (
                    <div style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 6, padding: '8px 10px', fontSize: 11, maxWidth: 160 }}>
                      <div style={{ fontWeight: 700, marginBottom: 4, color: s.color, fontFamily: D.mono }}>{s.name}</div>
                      <div style={{ color: D.dim, fontFamily: D.mono, marginBottom: 4 }}>{((s.value / total) * 100).toFixed(0)}% of sector</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 2 }}>
                        {s.symbols.map(sym => (
                          <span key={sym} style={{ background: D.inner, color: D.sub, borderRadius: 3, padding: '1px 4px', fontFamily: D.mono, fontSize: 10 }}>{sym}</span>
                        ))}
                      </div>
                    </div>
                  );
                }}
              />
            </PieChart>
            <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 3 }}>
              {subsectorSlices.map((s, i) => {
                const total = subsectorSlices.reduce((sum, x) => sum + x.value, 0);
                return (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 11 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, backgroundColor: s.color }} />
                      <span style={{ color: D.sub, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: D.mono, fontSize: 10 }}>{s.name}</span>
                    </div>
                    <span style={{ color: D.dim, flexShrink: 0, marginLeft: 4, fontFamily: D.mono, fontSize: 10 }}>{((s.value / total) * 100).toFixed(0)}%</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Allocation bars */}
        {hasTarget && (
          <div style={{ marginBottom: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ fontFamily: D.mono, fontSize: 20, fontWeight: 700, color: D.text }}>{fmtPct(sectorPct)}</span>
              <span style={{ fontFamily: D.mono, fontSize: 11, color: D.dim }}>{fmtCAD(sectorDollar)}</span>
            </div>
            {/* Blue actual bar */}
            <div style={{ height: 5, borderRadius: 3, background: D.inner, overflow: 'hidden', marginBottom: 3 }}>
              <div style={{ height: '100%', borderRadius: 3, width: `${blueFill}%`, background: D.blue, transition: 'width 0.3s' }} />
            </div>
            {/* Zone bar */}
            <div style={{ height: 8, borderRadius: 3, overflow: 'hidden', display: 'flex' }}>
              <div style={{ width: `${greenPct}%`, background: '#14532d', flexShrink: 0 }} />
              {overPct > 0 && <div style={{ width: `${overPct}%`, background: overColor, flexShrink: 0 }} />}
            </div>
            {/* Tick labels */}
            <div style={{ position: 'relative', height: 14, marginTop: 2 }}>
              <span style={{ position: 'absolute', fontFamily: D.mono, fontSize: 9, color: D.dim, transform: 'translateX(-50%)', left: `${greenPct}%` }}>{target!.cap}%</span>
            </div>
          </div>
        )}

        {/* Position rows */}
        {view === 'buys' ? (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
            <thead>
              <tr>
                <th style={{ fontFamily: D.mono, fontSize: 9, color: D.sub, fontWeight: 600, textAlign: 'left', paddingBottom: 4 }} />
                {['Cur', 'Avg', '5d', '20d'].map(h => (
                  <th key={h} style={{ fontFamily: D.mono, fontSize: 9, color: D.sub, fontWeight: 600, textAlign: 'right', paddingBottom: 4, paddingLeft: 8, textTransform: 'uppercase', letterSpacing: '0.08em' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sPs.map((p, i) => {
                const isExit         = p.status === 'sell' || p.status === 'decide';
                const isUnassigned   = p.status === 'unassigned';
                const prev           = i > 0 ? sPs[i - 1] : null;
                const prevExit       = prev && (prev.status === 'sell' || prev.status === 'decide');
                const prevUnassigned = prev?.status === 'unassigned';
                const showDivider    = ((isExit && !prevExit) || (isUnassigned && !prevUnassigned)) && i > 0;
                const raw            = rawBySymbol[p.symbol];
                const cur            = raw?.currentPrice;
                const avg            = raw?.averagePrice;
                const mom5           = symbolMomentum5[p.symbol];
                const mom20          = symbolMomentum20[p.symbol];
                const curColor       = cur == null || avg == null ? D.dim : cur < avg ? D.green : cur <= avg * 1.10 ? D.yellow : D.dim;
                const fmtPrice       = (n: number | undefined) => n == null ? '—' : `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
                const fmtMom         = (n: number | undefined) => n == null ? '—' : `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`;
                const momColor       = (n: number | undefined) => n == null ? D.dimmer : n > 5 ? D.blue : n > 0 ? D.green : D.red;
                return (
                  <React.Fragment key={p.symbol}>
                    {showDivider && (
                      <tr><td colSpan={5} style={{ padding: '2px 0' }}><div style={{ borderTop: `1px dashed ${D.border}` }} /></td></tr>
                    )}
                    <tr
                      onClick={() => setEditSymbol(p.symbol)}
                      title="Click to assign role, sector, or verdict"
                      style={{ cursor: 'pointer', opacity: isUnassigned ? 0.5 : 1, background: locks.has(p.symbol) ? 'rgba(245,158,11,0.05)' : 'transparent' }}
                    >
                      <td style={{ padding: '3px 6px 3px 0' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <span style={{ flexShrink: 0, color: roleGlyph(p.fw).color }}>{roleGlyph(p.fw).icon}</span>
                          <span style={{ fontWeight: 600, color: isUnassigned ? D.dim : D.text, fontFamily: D.mono, fontSize: 11 }}>{p.symbol}</span>
                          {locks.has(p.symbol) && <Lock size={9} style={{ color: '#f59e0b', flexShrink: 0 }} />}
                        </div>
                      </td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: curColor }}>{fmtPrice(cur)}</td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: avg == null ? D.dimmer : D.dim }}>{fmtPrice(avg)}</td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: momColor(mom5) }}>{fmtMom(mom5)}</td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: momColor(mom20) }}>{fmtMom(mom20)}</td>
                    </tr>
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        ) : view === 'pnl' ? (
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11 }}>
            <thead>
              <tr>
                <th style={{ fontFamily: D.mono, fontSize: 9, color: D.sub, fontWeight: 600, textAlign: 'left', paddingBottom: 4 }} />
                {['Unrlzd', '%', 'BE%', 'Rld'].map((h, i) => (
                  <th key={h} style={{ fontFamily: D.mono, fontSize: 9, color: i === 2 ? D.indigo : D.sub, fontWeight: 600, textAlign: 'right', paddingBottom: 4, paddingLeft: 8, textTransform: 'uppercase', letterSpacing: '0.08em' }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sPs.map((p, i) => {
                const isExit         = p.status === 'sell' || p.status === 'decide';
                const isUnassigned   = p.status === 'unassigned';
                const prev           = i > 0 ? sPs[i - 1] : null;
                const prevExit       = prev && (prev.status === 'sell' || prev.status === 'decide');
                const prevUnassigned = prev?.status === 'unassigned';
                const showDivider    = ((isExit && !prevExit) || (isUnassigned && !prevUnassigned)) && i > 0;
                const raw            = rawBySymbol[p.symbol];
                const unrlzd         = raw ? raw.marketValue - raw.totalCost : 0;
                const rld            = raw ? (raw.realizedPnL ?? 0) : 0;
                const unrlzdPct      = raw && raw.totalCost > 0 ? (unrlzd / raw.totalCost) * 100 : 0;
                const bePct          = raw && raw.totalCost > 0 ? -(rld / raw.totalCost) * 100 : 0;
                const beDiff         = unrlzdPct - bePct;
                const uPos           = unrlzd >= 0;
                const rPos           = rld >= 0;
                const beColor        = rld === 0 ? D.dimmer : beDiff > 15 ? D.blue : beDiff > 5 ? D.green : beDiff >= -5 ? D.yellow : D.red;
                return (
                  <React.Fragment key={p.symbol}>
                    {showDivider && (
                      <tr><td colSpan={5} style={{ padding: '2px 0' }}><div style={{ borderTop: `1px dashed ${D.border}` }} /></td></tr>
                    )}
                    <tr onClick={() => setEditSymbol(p.symbol)} title="Click to assign role, sector, or verdict" style={{ cursor: 'pointer', opacity: isUnassigned ? 0.5 : 1, background: locks.has(p.symbol) ? 'rgba(245,158,11,0.05)' : 'transparent' }}>
                      <td style={{ padding: '3px 6px 3px 0' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <span style={{ flexShrink: 0, color: roleGlyph(p.fw).color }}>{roleGlyph(p.fw).icon}</span>
                          <span style={{ fontWeight: 600, color: isUnassigned ? D.dim : D.text, fontFamily: D.mono, fontSize: 11 }}>{p.symbol}</span>
                          {locks.has(p.symbol) && <Lock size={9} style={{ color: '#f59e0b', flexShrink: 0 }} />}
                        </div>
                      </td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: unrlzd > 500 ? D.blue : uPos ? D.green : D.red }}>
                        {uPos ? '+' : ''}{fmtCAD(unrlzd)}
                      </td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: unrlzdPct > 50 ? D.blue : uPos ? D.green : D.red }}>
                        {uPos ? '+' : ''}{unrlzdPct.toFixed(1)}%
                      </td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: beColor }}>
                        {rld === 0 ? '0%' : `${bePct >= 0 ? '+' : ''}${bePct.toFixed(1)}%`}
                      </td>
                      <td style={{ padding: '3px 0 3px 8px', textAlign: 'right', fontFamily: D.mono, whiteSpace: 'nowrap', color: rld === 0 ? D.dimmer : rPos ? D.green : D.red }}>
                        {rld === 0 ? '$0' : `${rPos ? '+' : ''}${fmtCAD(rld)}`}
                      </td>
                    </tr>
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {sPs.map((p, i) => {
              const isExit         = p.status === 'sell' || p.status === 'decide';
              const isUnassigned   = p.status === 'unassigned';
              const prev           = i > 0 ? sPs[i - 1] : null;
              const prevExit       = prev && (prev.status === 'sell' || prev.status === 'decide');
              const prevUnassigned = prev?.status === 'unassigned';
              const showDivider    = ((isExit && !prevExit) || (isUnassigned && !prevUnassigned)) && i > 0;
              return (
                <React.Fragment key={p.symbol}>
                  {showDivider && <div style={{ borderTop: `1px dashed ${D.border}`, margin: '3px 0' }} />}
                  <button
                    onClick={() => setEditSymbol(p.symbol)}
                    title="Click to assign role, sector, or verdict"
                    style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderRadius: 4, padding: '3px 4px', margin: '0 -4px', border: 'none', cursor: 'pointer', background: locks.has(p.symbol) ? 'rgba(245,158,11,0.05)' : 'none', textAlign: 'left', opacity: isUnassigned ? 0.5 : 1 }}
                    onMouseEnter={e => { e.currentTarget.style.background = D.inner; }}
                    onMouseLeave={e => { e.currentTarget.style.background = locks.has(p.symbol) ? 'rgba(245,158,11,0.05)' : 'none'; }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                      <span style={{ fontSize: 11, flexShrink: 0, color: roleGlyph(p.fw).color }}>{roleGlyph(p.fw).icon}</span>
                      <span style={{ fontWeight: 600, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: isUnassigned ? D.dim : D.text, fontFamily: D.mono }}>{p.symbol}</span>
                      <AccountDots accounts={symbolAccounts[p.symbol]} />
                      {locks.has(p.symbol) && <Lock size={9} style={{ color: '#f59e0b', flexShrink: 0 }} />}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <span style={{ fontFamily: D.mono, fontSize: 10, color: D.dim }}>
                        <span style={{ color: D.dimmer }}>({fmtCAD(p.marketValue)})</span>
                        {!p.isExcluded && <> {fmtPct(p.currentPct)}</>}
                      </span>
                      <span style={{ fontFamily: D.mono, fontSize: 10, padding: '2px 6px', borderRadius: 3, fontWeight: 600, ...STATUS_BADGE[p.status].style }}>
                        {p.status === 'sell'
                          ? fmtExitLabel(p.fw?.exitCondition)
                          : (p.status === 'building' || p.status === 'trimming') && p.fw?.buildTarget
                            ? `${STATUS_BADGE[p.status].label} → ${p.fw.buildTarget}%`
                            : STATUS_BADGE[p.status].label}
                      </span>
                    </div>
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const editSectorTarget = editSectorName ? getEffTarget(editSectorName) : null;

  const commitSectorCap = useCallback((sector: string, capStr: string) => {
    const cap = parseFloat(capStr);
    if (isNaN(cap) || cap < 0) return;
    const ov: SectorOverride = { cap };
    if (cap > 0) ov.exitSector = false;
    applySectorOverride(sector, ov);
  }, [applySectorOverride]);

  // ── input style helper ─────────────────────────────────────────────────
  const inputSt: React.CSSProperties = {
    width: '100%', padding: '8px 12px', background: D.inner, border: `1px solid ${D.border}`,
    borderRadius: 6, color: D.text, fontFamily: D.mono, fontSize: 12, outline: 'none', boxSizing: 'border-box',
  };

  return (
    <div>
      {/* View toggle + reset */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, background: D.inner, borderRadius: 8, padding: 3, border: `1px solid ${D.border}` }}>
          {(['allocation', 'pnl', 'buys'] as const).map(v => (
            <button
              key={v}
              onClick={() => setView(v)}
              style={{
                padding: '5px 14px', borderRadius: 5, border: 'none', cursor: 'pointer',
                fontFamily: D.mono, fontSize: 11, fontWeight: 600, transition: 'all 0.15s',
                background: view === v ? D.card : 'transparent',
                color: view === v ? D.text : D.dim,
                boxShadow: view === v ? `0 1px 3px rgba(0,0,0,0.4)` : 'none',
              }}
            >
              {v === 'allocation' ? 'Allocation' : v === 'pnl' ? 'P&L' : 'Buys'}
            </button>
          ))}
        </div>
        {hasOverrides && (
          <button onClick={resetAll} style={{ background: 'none', border: 'none', fontFamily: D.mono, fontSize: 11, color: D.dim, cursor: 'pointer' }}
            onMouseEnter={e => { e.currentTarget.style.color = D.red; }}
            onMouseLeave={e => { e.currentTarget.style.color = D.dim; }}
          >
            Reset all customizations
          </button>
        )}
      </div>

      {/* A. Overview stat cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 10, marginBottom: 16 }}>
        {(['Anchor', 'Speculative'] as PositionRole[]).map(role => {
          const { count, pct, value } = roleSummary[role];
          const tier = ROLE_TIERS[role];
          const { floor, cap } = tier.sleeve;
          // The gap to the binding constraint, in dollars — the number that says
          // how much actually has to move, which a percentage never does.
          const targetPct = floor ?? cap;
          const gapDollars = targetPct != null ? (targetPct / 100) * sleeveValue - value : 0;
          // Exiting positions sit in the denominator, so today's percentage is
          // measured against capital already earmarked to leave. This is where
          // the tier lands once those sales clear.
          const postPct = postExitSleeve > 0 ? (value / postExitSleeve) * 100 : 0;
          const postBreach = (floor != null && postPct < floor) || (cap != null && postPct > cap);
          const breach = (floor != null && pct < floor) || (cap != null && pct > cap);
          const maxCount = maxPositionsInTier(role);
          const minCount = role === 'Anchor' ? minAnchorsNeeded() : null;
          const countBreach = (maxCount != null && count > maxCount) || (minCount != null && count > 0 && count < minCount);
          return (
            <div key={role} style={{ background: D.inner, border: `1px solid ${breach ? '#4a2a1a' : D.border}`, borderRadius: 8, padding: '12px 14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                <span style={{ color: tier.color, fontSize: 16 }}>{tier.icon}</span>
                <span style={{ fontFamily: D.mono, fontWeight: 700, color: D.sub, fontSize: 11 }}>{role}s</span>
              </div>
              <p style={{ fontFamily: D.mono, fontSize: 22, fontWeight: 700, color: countBreach ? D.yellow : D.text, margin: 0 }}>
                {count}
                {(maxCount != null || minCount != null) && (
                  <span style={{ fontSize: 11, fontWeight: 400, color: D.dimmer, marginLeft: 6 }}>
                    {minCount != null ? `min ${minCount}` : `max ${maxCount}`}
                  </span>
                )}
              </p>
              <p style={{ fontFamily: D.mono, fontSize: 13, fontWeight: 700, color: tier.color, marginTop: 4 }}>
                {fmtCAD(value)}
                <span style={{ fontSize: 11, fontWeight: 400, color: breach ? D.yellow : D.dim, marginLeft: 6 }}>
                  {fmtPct(pct)}
                </span>
              </p>
              <p style={{ fontFamily: D.mono, fontSize: 10, color: breach ? D.yellow : D.dimmer, marginTop: 3 }}>
                {floor != null ? `Floor ≥${floor}%` : cap != null ? `Ceiling ≤${cap}%` : 'No sleeve target'}
                {targetPct != null && ` = ${fmtCAD((targetPct / 100) * sleeveValue)}`}
                {breach && ' ⚠'}
              </p>
              {breach && targetPct != null && (
                <p style={{ fontFamily: D.mono, fontSize: 10, color: D.yellow, marginTop: 1 }}>
                  {gapDollars > 0 ? `${fmtCAD(gapDollars)} to buy` : `${fmtCAD(-gapDollars)} to trim`}
                </p>
              )}
              {roleSummary.exiting.value > 0 && (
                <p style={{ fontFamily: D.mono, fontSize: 10, color: postBreach ? D.dimmer : D.green, marginTop: 1 }}>
                  after exits {fmtPct(postPct)}{!postBreach && ' ✓'}
                </p>
              )}
              {/* Two named bounds rather than one range: the floor is a conviction
                  test, the cap is a risk limit, and "8–15%" hid that difference. */}
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dimmer, marginTop: 3 }}>
                {tier.floorLabel} {tier.position.floor}% · {fmtCAD((tier.position.floor! / 100) * sleeveValue)}
              </p>
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dimmer, marginTop: 1 }}>
                {tier.capLabel} {tier.position.cap}% · {fmtCAD((tier.position.cap! / 100) * sleeveValue)}
              </p>
            </div>
          );
        })}
        <div style={{ background: D.inner, border: `1px solid ${roleSummary.queue.pct > QUEUE_POLICY.sleeveCap ? '#4a2a1a' : D.border}`, borderRadius: 8, padding: '12px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <span style={{ color: QUEUE_POLICY.color, fontSize: 16 }}>{QUEUE_POLICY.icon}</span>
            <span style={{ fontFamily: D.mono, fontWeight: 700, color: D.sub, fontSize: 11 }}>Review Queue</span>
          </div>
          <p style={{ fontFamily: D.mono, fontSize: 22, fontWeight: 700, color: D.text, margin: 0 }}>{roleSummary.queue.count}</p>
          <p style={{ fontFamily: D.mono, fontSize: 13, fontWeight: 700, color: QUEUE_POLICY.color, marginTop: 4 }}>
            {fmtCAD(roleSummary.queue.value)}
            <span style={{ fontSize: 11, fontWeight: 400, color: roleSummary.queue.pct > QUEUE_POLICY.sleeveCap ? D.yellow : D.dim, marginLeft: 6 }}>
              {fmtPct(roleSummary.queue.pct)}
            </span>
          </p>
          <p style={{ fontFamily: D.mono, fontSize: 10, color: roleSummary.queue.pct > QUEUE_POLICY.sleeveCap ? D.yellow : D.dimmer, marginTop: 3 }}>
            Cap ≤{QUEUE_POLICY.sleeveCap}% = {fmtCAD((QUEUE_POLICY.sleeveCap / 100) * sleeveValue)}
          </p>
          <p style={{ fontFamily: D.mono, fontSize: 10, color: reviewDueCount > 0 ? D.yellow : D.dimmer, marginTop: 2 }}>
            {reviewDueCount > 0 ? `${reviewDueCount} past review date` : 'none past review'}
          </p>
          <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dimmer, marginTop: 1 }}>Not a tier — decide or exit</p>
        </div>
        {/* Exiting — not a tier either, but capital that is doing nothing for the
            framework while it sits there. It is inside the sleeve denominator,
            so without this card it is simply missing from the page. */}
        <div style={{ background: '#150a0a', border: `1px solid ${roleSummary.exiting.value > 0 ? '#3a1515' : D.border}`, borderRadius: 8, padding: '12px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <span style={{ color: D.red, fontSize: 16 }}>✕</span>
            <span style={{ fontFamily: D.mono, fontWeight: 700, color: D.sub, fontSize: 11 }}>Exiting</span>
          </div>
          <p style={{ fontFamily: D.mono, fontSize: 22, fontWeight: 700, color: D.text, margin: 0 }}>{roleSummary.exiting.count}</p>
          <p style={{ fontFamily: D.mono, fontSize: 13, fontWeight: 700, color: D.red, marginTop: 4 }}>
            {fmtCAD(roleSummary.exiting.value)}
            <span style={{ fontSize: 11, fontWeight: 400, color: D.dim, marginLeft: 6 }}>
              {fmtPct(roleSummary.exiting.pct)}
            </span>
          </p>
          <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dimmer, marginTop: 3 }}>Tied up in unwanted names</p>
          <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dimmer, marginTop: 1 }}>
            Frees sleeve to {fmtCAD(postExitSleeve)}
          </p>
        </div>
        <div style={{ background: D.inner, border: `1px solid ${D.border}`, borderRadius: 8, padding: '12px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <span style={{ color: D.dim, fontSize: 16 }}>◻</span>
            <span style={{ fontFamily: D.mono, fontWeight: 700, color: D.sub, fontSize: 11 }}>Sleeve Total</span>
          </div>
          <p style={{ fontFamily: D.mono, fontSize: 22, fontWeight: 700, color: D.text, margin: 0 }}>{fmtCAD(sleeveValue)}</p>
          <p style={{ fontFamily: D.mono, fontSize: 11, color: D.dim, marginTop: 3 }}>
            {keepCount} kept · {exitCount} to exit{unassignedCount > 0 ? ` · ${unassignedCount} unassigned` : ''}
          </p>
          {/* Scale reference — every band on this page is a percentage, and a
              percentage means nothing until you know what one is worth. */}
          <div style={{ display: 'flex', gap: 10, marginTop: 6, paddingTop: 6, borderTop: `1px dashed ${D.border}` }}>
            {[1, 5, 10].map(n => (
              <div key={n}>
                <div style={{ fontFamily: D.mono, fontSize: 9, color: D.dimmer, letterSpacing: '0.08em' }}>{n}%</div>
                <div style={{ fontFamily: D.mono, fontSize: 11, fontWeight: 600, color: D.sub }}>
                  {fmtCAD((n / 100) * sleeveValue)}
                </div>
              </div>
            ))}
          </div>
          <p style={{ fontFamily: D.mono, fontSize: 10, color: keepCount > TOTAL_POSITION_CAP ? D.yellow : D.dimmer, marginTop: 2 }}>
            {keepCount} positions · cap {TOTAL_POSITION_CAP}{keepCount > TOTAL_POSITION_CAP ? ' ⚠' : ''}
          </p>

          {/* Sleeve by account — the same position set the framework governs, so
              index funds and crypto are excluded and the parts sum to the sleeve. */}
          {sleeveValue > 0 && (
            <div style={{ marginTop: 6, paddingTop: 6, borderTop: `1px dashed ${D.border}` }}>
              <div style={{ fontFamily: D.mono, fontSize: 9, color: D.dimmer, letterSpacing: '0.1em', marginBottom: 5 }}>
                BY ACCOUNT
              </div>
              <div style={{ display: 'flex', height: 5, borderRadius: 3, overflow: 'hidden', marginBottom: 6 }}>
                {ACCOUNTS.filter(a => accountSplit[a.key] > 0).map(a => (
                  <div
                    key={a.key}
                    title={`${a.label} — ${fmtCAD(accountSplit[a.key])}`}
                    style={{ width: `${(accountSplit[a.key] / sleeveValue) * 100}%`, background: a.accent }}
                  />
                ))}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '3px 8px' }}>
                {ACCOUNTS.filter(a => accountSplit[a.key] > 0).map(a => (
                  <div key={a.key} style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                    <span style={{ width: 6, height: 6, borderRadius: 1.5, background: a.accent, border: `1px solid ${a.border}`, flexShrink: 0 }} />
                    <span style={{ fontFamily: D.mono, fontSize: 10, color: D.sub, flexShrink: 0 }}>{a.label}</span>
                    <span style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginLeft: 'auto', whiteSpace: 'nowrap' }}>
                      {fmtCAD(accountSplit[a.key])}
                    </span>
                  </div>
                ))}
                {unattributed > 0.5 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span style={{ width: 6, height: 6, borderRadius: 1.5, background: D.dimmer, flexShrink: 0 }} />
                    <span style={{ fontFamily: D.mono, fontSize: 10, color: D.dim }}>Unknown</span>
                    <span style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginLeft: 'auto' }}>{fmtCAD(unattributed)}</span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* B. Sector Cards Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 10, marginBottom: 16 }}>
        {orderedSectors.map(s => renderSectorCard(s))}
      </div>

      {/* C. Sector allocation vs cap */}
      <SectorAllocationBar
        sectors={orderedSectors}
        sectorData={sectorData}
        getTarget={getEffTarget}
        colors={SECTOR_COLORS}
      />

      {/* C2. Static actual asset allocation bar */}
      <StaticAssetBar
        positions={positions}
        colors={SECTOR_COLORS}
        sectorOrder={orderedSectors}
      />

      {/* D. Position Sizing Table */}
      <div style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 8, overflow: 'hidden' }}>
        <button
          style={{ width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px', border: 'none', background: 'none', cursor: 'pointer' }}
          onMouseEnter={e => { e.currentTarget.style.background = D.inner; }}
          onMouseLeave={e => { e.currentTarget.style.background = 'none'; }}
          onClick={() => setTableOpen(o => !o)}
        >
          <span style={{ fontFamily: D.mono, fontWeight: 700, color: D.sub, fontSize: 12 }}>Position Sizing Compliance</span>
          {tableOpen ? <ChevronUp size={15} style={{ color: D.dim }} /> : <ChevronDown size={15} style={{ color: D.dim }} />}
        </button>

        {tableOpen && (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ minWidth: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead style={{ background: D.inner, borderTop: `1px solid ${D.border}` }}>
                <tr>
                  {['Symbol', 'Sector', 'Role', 'Current %', 'Current $', 'Target Range', 'Status'].map((h, i) => (
                    <th key={h} style={{ padding: '8px 14px', fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.sub, letterSpacing: '0.1em', textTransform: 'uppercase', textAlign: i >= 3 && i <= 5 ? 'right' : 'left' }}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {allPositionsForTable.map((p, i) => {
                  const isExit = p.fw?.verdict === 'sell' || p.fw?.verdict === 'decide';
                  const isUnassigned = p.status === 'unassigned';
                  const prev = i > 0 ? allPositionsForTable[i - 1] : null;
                  const prevExit = prev?.fw?.verdict === 'sell' || prev?.fw?.verdict === 'decide';
                  const prevUnassigned = prev?.status === 'unassigned';
                  return (
                    <React.Fragment key={p.symbol}>
                      {isExit && !prevExit && !prevUnassigned && (
                        <tr><td colSpan={7} style={{ padding: '6px 14px', background: '#1a0a0a', fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.red, letterSpacing: '0.1em', textTransform: 'uppercase' }}>Exit / Decide</td></tr>
                      )}
                      {isUnassigned && !prevUnassigned && (
                        <tr><td colSpan={7} style={{ padding: '6px 14px', background: D.inner, fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.sub, letterSpacing: '0.1em', textTransform: 'uppercase' }}>Unassigned — click to classify</td></tr>
                      )}
                      <tr
                        style={{ cursor: 'pointer', background: isExit ? '#150808' : isUnassigned ? D.inner + '80' : 'transparent', borderTop: `1px solid ${D.border}` }}
                        onMouseEnter={e => { e.currentTarget.style.background = D.inner; }}
                        onMouseLeave={e => { e.currentTarget.style.background = isExit ? '#150808' : isUnassigned ? D.inner + '80' : 'transparent'; }}
                        onClick={() => setEditSymbol(p.symbol)}
                      >
                        <td style={{ padding: '8px 14px', fontFamily: D.mono, fontWeight: 700, color: isUnassigned ? D.dim : D.text }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            {p.symbol}
                            <AccountDots accounts={symbolAccounts[p.symbol]} />
                            {locks.has(p.symbol) && <Lock size={9} style={{ color: '#f59e0b', flexShrink: 0 }} />}
                            {overrides[p.symbol] && (
                              <span
                                title="Differs from the committed seed in portfolio-framework.ts"
                                style={{ width: 6, height: 6, borderRadius: '50%', background: D.indigo, flexShrink: 0 }}
                              />
                            )}
                          </div>
                        </td>
                        <td style={{ padding: '8px 14px', fontFamily: D.mono, color: D.dim, fontSize: 11 }}>{p.sector}</td>
                        <td style={{ padding: '8px 14px' }}>
                          {p.fw && p.fw.role
                            ? <span style={{ fontFamily: D.mono, fontSize: 10, padding: '2px 7px', borderRadius: 3, fontWeight: 700, ...ROLE_BADGE_STYLE[p.fw.role] }}>{ROLE_ICONS[p.fw.role]} {p.fw.role}</span>
                            : p.fw
                              ? <span style={{ fontFamily: D.mono, fontSize: 10, padding: '2px 7px', borderRadius: 3, fontWeight: 700, background: QUEUE_POLICY.bg, color: QUEUE_POLICY.color, border: `1px solid ${D.border}` }}>{QUEUE_POLICY.icon} Review</span>
                              : <span style={{ color: D.dimmer, fontFamily: D.mono, fontSize: 11 }}>—</span>
                          }
                        </td>
                        <td style={{ padding: '8px 14px', textAlign: 'right', fontFamily: D.mono, color: D.sub }}>
                          {p.marketValue > 0 && !p.isExcluded ? fmtPct(p.currentPct) : '—'}
                        </td>
                        <td style={{ padding: '8px 14px', textAlign: 'right', fontFamily: D.mono, color: D.dim }}>
                          {p.marketValue > 0 ? fmtCAD(p.marketValue) : '—'}
                        </td>
                        <td style={{ padding: '8px 14px', textAlign: 'right', fontFamily: D.mono, color: D.dim, fontSize: 11 }}>
                          {bandLabel(p.fw)}
                        </td>
                        <td style={{ padding: '8px 14px' }}>
                          <span style={{ fontFamily: D.mono, fontSize: 10, padding: '2px 7px', borderRadius: 3, fontWeight: 600, ...STATUS_BADGE[p.status].style }}>
                            {p.status === 'building' && p.fw?.buildTarget ? `Building → ${p.fw.buildTarget}%` : STATUS_BADGE[p.status].label}
                          </span>
                        </td>
                      </tr>
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* E. Position edit modal */}
      {editSymbol && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)' }} onClick={() => setEditSymbol(null)}>
          <div style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 14, padding: 24, width: 320, maxWidth: '90vw', boxShadow: '0 20px 60px rgba(0,0,0,0.6)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 20 }}>
              <div>
                <p style={{ fontFamily: D.mono, fontWeight: 700, color: D.text, fontSize: 15, margin: 0 }}>{editSymbol}</p>
                <p style={{ fontFamily: D.mono, fontSize: 11, color: D.dim, marginTop: 3 }}>{editSector}{editFw ? ` · ${editFw.role}` : ' · Unassigned'}</p>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {overrides[editSymbol] && (
                  <button onClick={() => clearOverride(editSymbol)} style={{ background: 'none', border: 'none', fontFamily: D.mono, fontSize: 11, color: D.dim, cursor: 'pointer', padding: '4px 8px', borderRadius: 4 }}
                    onMouseEnter={e => { e.currentTarget.style.color = D.red; }}
                    onMouseLeave={e => { e.currentTarget.style.color = D.dim; }}
                  >Reset</button>
                )}
                <button onClick={() => setEditSymbol(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4, color: D.dim }}><X size={15} /></button>
              </div>
            </div>

            {/* Lock toggle */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px', marginBottom: 20, borderRadius: 8, border: `1px solid ${locks.has(editSymbol) ? 'rgba(245,158,11,0.35)' : D.border}`, background: locks.has(editSymbol) ? 'rgba(245,158,11,0.07)' : D.inner }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: D.mono, fontSize: 12, fontWeight: 700, color: locks.has(editSymbol) ? '#f59e0b' : D.sub }}>
                  <Lock size={12} />
                  Hold — Do Not Sell
                </div>
                <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginTop: 3 }}>Locks verdict; marks as long-term hold</p>
              </div>
              <button
                onClick={() => toggleLock(editSymbol)}
                style={{ position: 'relative', display: 'inline-flex', height: 20, width: 36, borderRadius: 10, border: 'none', cursor: 'pointer', background: locks.has(editSymbol) ? '#f59e0b' : D.dimmer, flexShrink: 0, transition: 'background 0.2s' }}
              >
                <span style={{ position: 'absolute', width: 14, height: 14, borderRadius: '50%', background: '#fff', top: 3, left: locks.has(editSymbol) ? 19 : 3, transition: 'left 0.2s' }} />
              </button>
            </div>

            <div style={{ marginBottom: 20 }}>
              <p style={{ fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.dim, letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 8 }}>Role</p>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                {(['Anchor', 'Speculative'] as PositionRole[]).map(role => {
                  const tier = ROLE_TIERS[role];
                  const selected = editFw?.role === role;
                  return (
                    <button
                      key={role}
                      onClick={() => applyOverride(editSymbol, { role, roleSince: new Date().toISOString(), reviewBy: null })}
                      style={{
                        padding: '8px 4px', borderRadius: 8, fontFamily: D.mono, fontSize: 11, fontWeight: 700, cursor: 'pointer', border: `2px solid ${selected ? tier.color : D.border}`,
                        background: selected ? tier.color + '22' : D.inner, color: selected ? tier.color : D.sub, transition: 'all 0.15s',
                      }}
                    >
                      <div style={{ fontSize: 16, marginBottom: 3 }}>{tier.icon}</div>
                      <div>{tier.label}</div>
                    </button>
                  );
                })}
                {/* The queue is a real destination, not the absence of a choice */}
                <button
                  onClick={() => applyOverride(editSymbol, { role: null, roleSince: new Date().toISOString(), reviewBy: defaultReviewBy() })}
                  title="Park this position with a decision date"
                  style={{
                    padding: '8px 4px', borderRadius: 8, fontFamily: D.mono, fontSize: 11, fontWeight: 700, cursor: 'pointer',
                    border: `2px solid ${editFw && editFw.role === null ? QUEUE_POLICY.color : D.border}`,
                    background: editFw && editFw.role === null ? QUEUE_POLICY.bg : D.inner,
                    color: editFw && editFw.role === null ? QUEUE_POLICY.color : D.sub, transition: 'all 0.15s',
                  }}
                >
                  <div style={{ fontSize: 16, marginBottom: 3 }}>{QUEUE_POLICY.icon}</div>
                  <div>Review</div>
                </button>
              </div>
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginTop: 8 }}>
                {!editFw
                  ? 'Select a role to assign a target range'
                  : editFw.role === null
                    ? `In review queue${editFw.reviewBy ? ` · decide by ${editFw.reviewBy}` : ''}`
                    : `Target: ${bandLabel(editFw)} of sleeve`}
              </p>
              {editFw && daysInTier(editFw.roleSince) != null && (
                <p style={{ fontFamily: D.mono, fontSize: 10, color: isPastReview(editFw.reviewBy) ? D.yellow : D.dimmer, marginTop: 3 }}>
                  {editFw.role === null ? 'Queued' : `In ${editFw.role}`} for {daysInTier(editFw.roleSince)}d
                  {isPastReview(editFw.reviewBy) && ' · review overdue'}
                </p>
              )}
            </div>

            <div style={{ marginBottom: 20 }}>
              <p style={{ fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.dim, letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 8 }}>Sector</p>
              <select value={editSector ?? ''} onChange={e => applyOverride(editSymbol, { sector: e.target.value })}
                style={{ ...inputSt }}>
                {SECTOR_ORDER.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>

            <div style={{ marginBottom: 20 }}>
              <p style={{ fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.dim, letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 8 }}>Build Target %</p>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  type="number" min="0" max="100" step="0.5"
                  placeholder="e.g. 8"
                  defaultValue={editFw?.buildTarget ?? overrides[editSymbol!]?.buildTarget ?? ''}
                  key={editSymbol}
                  onChange={e => { const v = e.target.value; applyOverride(editSymbol!, { buildTarget: v === '' ? null : parseFloat(v) }); }}
                  style={{ ...inputSt, flex: 1 }}
                />
                {(editFw?.buildTarget != null || overrides[editSymbol!]?.buildTarget != null) && (
                  <button onClick={() => applyOverride(editSymbol!, { buildTarget: null })}
                    style={{ background: 'none', border: 'none', fontFamily: D.mono, fontSize: 11, color: D.dim, cursor: 'pointer', whiteSpace: 'nowrap' }}>Clear</button>
                )}
              </div>
              <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginTop: 4 }}>Building if below · Trimming if above</p>
            </div>

            {editFw && (
              <div style={{ opacity: locks.has(editSymbol) ? 0.4 : 1, pointerEvents: locks.has(editSymbol) ? 'none' : 'auto' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                  <p style={{ fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.dim, letterSpacing: '0.12em', textTransform: 'uppercase', margin: 0 }}>Verdict</p>
                  {locks.has(editSymbol) && <span style={{ fontFamily: D.mono, fontSize: 9, color: '#f59e0b' }}>— unlock to change</span>}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                  {MODAL_VERDICTS.map(({ value, label, color }) => {
                    const selected = (editFw.verdict ?? null) === value;
                    return (
                      <button key={label} onClick={() => applyOverride(editSymbol, { verdict: value })}
                        style={{
                          padding: '8px 4px', borderRadius: 8, fontFamily: D.mono, fontSize: 11, fontWeight: 700, cursor: 'pointer',
                          border: `2px solid ${selected ? color : D.border}`,
                          background: selected ? color + '22' : D.inner, color: selected ? color : D.sub, transition: 'all 0.15s',
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                {editFw.verdict === 'sell' && (() => {
                  const ec = overrides[editSymbol!]?.exitCondition;
                  const ecType = ec?.type ?? 'now';
                  return (
                    <div style={{ marginTop: 12, padding: '10px 12px', background: '#1a0808', border: '1px solid #3a1a1a', borderRadius: 8 }}>
                      <p style={{ fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.red, marginBottom: 8 }}>Exit condition</p>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6, marginBottom: 8 }}>
                        {(['now', 'pnl', 'custom'] as const).map(type => (
                          <button
                            key={type}
                            onClick={() => applyOverride(editSymbol!, { exitCondition: { type, pnlPct: ec?.pnlPct, note: ec?.note } })}
                            style={{
                              padding: '5px 4px', borderRadius: 6, fontFamily: D.mono, fontSize: 10, fontWeight: 700, cursor: 'pointer', border: `1px solid ${ecType === type ? D.red : '#3a1a1a'}`,
                              background: ecType === type ? '#3a0808' : '#140808', color: ecType === type ? D.red : D.dim,
                            }}
                          >
                            {type === 'now' ? 'Now' : type === 'pnl' ? 'P&L %' : 'Custom'}
                          </button>
                        ))}
                      </div>
                      {ecType === 'pnl' && (() => {
                        const pos = positions.find(p => p.symbol === editSymbol);
                        const computedBEpct = pos && pos.totalCost > 0
                          ? parseFloat((-(pos.realizedPnL ?? 0) / pos.totalCost * 100).toFixed(1))
                          : 0;
                        const beOn = !!ec?.breakeven;
                        return (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <span style={{ fontFamily: D.mono, fontSize: 10, color: D.red, whiteSpace: 'nowrap' }}>P&L %</span>
                              <input
                                type="number" step="5" placeholder="-20"
                                key={editSymbol + '-pnlPct'}
                                defaultValue={ec?.pnlPct ?? ''}
                                disabled={beOn}
                                onBlur={e => applyOverride(editSymbol!, { exitCondition: { ...ec, type: 'pnl', pnlPct: parseFloat(e.target.value) || 0 } })}
                                style={{ flex: 1, minWidth: 0, padding: '5px 8px', background: D.bg, border: '1px solid #3a1a1a', borderRadius: 5, color: D.text, fontFamily: D.mono, fontSize: 11, outline: 'none', opacity: beOn ? 0.4 : 1 }}
                              />
                              <span style={{ fontFamily: D.mono, fontSize: 10, color: D.red }}>%</span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                              <div>
                                <span style={{ fontFamily: D.mono, fontSize: 10, color: D.red }}>Breakeven</span>
                                {beOn && <span style={{ marginLeft: 6, fontFamily: D.mono, fontSize: 10, color: D.dim }}>{computedBEpct >= 0 ? '+' : ''}{computedBEpct}%</span>}
                              </div>
                              <button
                                onClick={() => applyOverride(editSymbol!, { exitCondition: { ...ec, type: 'pnl', breakeven: !beOn, pnlPct: !beOn ? computedBEpct : ec?.pnlPct } })}
                                style={{ position: 'relative', display: 'inline-flex', height: 18, width: 32, borderRadius: 9, border: 'none', cursor: 'pointer', background: beOn ? D.red : D.dimmer, transition: 'background 0.2s' }}
                              >
                                <span style={{ position: 'absolute', width: 13, height: 13, borderRadius: '50%', background: '#fff', top: 2.5, left: beOn ? 16 : 2, transition: 'left 0.2s' }} />
                              </button>
                            </div>
                          </div>
                        );
                      })()}
                      {ecType === 'custom' && (
                        <input
                          type="text" placeholder="e.g. breaks below 200d MA"
                          key={editSymbol + '-note'}
                          defaultValue={ec?.note ?? ''}
                          onBlur={e => applyOverride(editSymbol!, { exitCondition: { type: 'custom', pnlPct: ec?.pnlPct, note: e.target.value } })}
                          style={{ width: '100%', padding: '5px 8px', background: D.bg, border: '1px solid #3a1a1a', borderRadius: 5, color: D.text, fontFamily: D.mono, fontSize: 11, outline: 'none', boxSizing: 'border-box' }}
                        />
                      )}
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </div>
      )}

      {/* F. Sector settings modal */}
      {editSectorName && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)' }} onClick={() => setEditSectorName(null)}>
          <div style={{ background: D.card, border: `1px solid ${D.border}`, borderRadius: 14, padding: 24, width: 320, maxWidth: '90vw', boxShadow: '0 20px 60px rgba(0,0,0,0.6)' }} onClick={e => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 20 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {(() => { const Icon = SECTOR_ICONS[editSectorName]; return Icon ? <Icon size={15} style={{ color: SECTOR_COLORS[editSectorName] }} /> : null; })()}
                <p style={{ fontFamily: D.mono, fontWeight: 700, color: D.text, fontSize: 14, margin: 0 }}>{editSectorName}</p>
              </div>
              <button onClick={() => setEditSectorName(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 4, color: D.dim }}><X size={15} /></button>
            </div>

            {(() => {
              const t = editSectorTarget;
              let capRef = String(t?.cap ?? '');
              return (
                <div style={{ marginBottom: 20 }}>
                  <p style={{ fontFamily: D.mono, fontSize: 10, fontWeight: 700, color: D.dim, letterSpacing: '0.12em', textTransform: 'uppercase', marginBottom: 4 }}>Cap (%)</p>
                  <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dimmer, marginBottom: 12 }}>
                    Ceiling only — no minimum, so you are never forced to own a sector. Applies when you leave the field.
                  </p>
                  <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, display: 'block', marginBottom: 4 }}>Max % of sleeve</label>
                      <input key={`${editSectorName}-cap`} type="number" min="0" max="100" step="0.5" defaultValue={t?.cap ?? ''}
                        placeholder="no cap"
                        onChange={e => { capRef = e.target.value; }}
                        onBlur={() => commitSectorCap(editSectorName!, capRef)}
                        style={{ ...inputSt }} />
                    </div>
                    <div style={{ flex: 1 }}>
                      <label style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, display: 'block', marginBottom: 4 }}>Review by</label>
                      <input key={`${editSectorName}-review`} type="date" defaultValue={t?.reviewBy ?? ''}
                        onBlur={e => applySectorOverride(editSectorName!, { reviewBy: e.target.value || undefined })}
                        style={{ ...inputSt }} />
                    </div>
                  </div>
                </div>
              );
            })()}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 20 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div>
                  <p style={{ fontFamily: D.mono, fontSize: 12, fontWeight: 600, color: D.text, margin: 0 }}>Exit Zone</p>
                  <p style={{ fontFamily: D.mono, fontSize: 10, color: D.dim, marginTop: 2 }}>No new capital; wind down all positions</p>
                </div>
                <button
                  onClick={() => applySectorOverride(editSectorName, { exitSector: !editSectorTarget?.exitSector })}
                  style={{ position: 'relative', display: 'inline-flex', height: 20, width: 36, borderRadius: 10, border: 'none', cursor: 'pointer', background: editSectorTarget?.exitSector ? D.red : D.dimmer, flexShrink: 0, transition: 'background 0.2s' }}
                >
                  <span style={{ position: 'absolute', width: 14, height: 14, borderRadius: '50%', background: '#fff', top: 3, left: editSectorTarget?.exitSector ? 19 : 3, transition: 'left 0.2s' }} />
                </button>
              </div>

              {/* "Intentional Overweight" is gone: a permanent flag that recolours a
                  breach silences the signal instead of correcting the target. If a
                  sector really belongs at 35%, the cap says 35% and carries a review date. */}
            </div>

            <button
              onClick={() => setEditSectorName(null)}
              style={{ width: '100%', padding: '10px', border: `1px solid ${D.border}`, borderRadius: 8, background: D.inner, color: D.sub, fontFamily: D.mono, fontSize: 12, cursor: 'pointer' }}
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default FrameworkAllocationView;
