import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Activity, Layers, LineChart as LineChartIcon, RefreshCw, AlertTriangle } from 'lucide-react';
import {
  PieChart as RechartsPieChart,
  Pie,
  Cell,
  ResponsiveContainer,
  Tooltip,
  LineChart,
  Line,
  LabelList,
  XAxis,
  YAxis,
  CartesianGrid,
} from 'recharts';

// ─── Types ──────────────────────────────────────────────────────────────────

type Returns = Record<string, number | null>;
/** Consecutive windows per period key, oldest → newest. */
type Segments = Record<string, (number | null)[]>;

interface PeriodDef {
  key: string;
  label: string;
  days: number | null;
  bars?: number;
}

interface SegmentDef {
  key: string;
  label: string;
  unit: 'bar' | 'days';
  size: number;
  count: number;
}

interface Group {
  name: string;
  etf: string | null;
  etfReturns: Returns | null;
  etfSegments: Segments | null;
  etfAsOf: string | null;
  etfStale: boolean | null;
  myReturns: Returns;
  mySegments: Segments;
  myVsEtf: Returns | null;
  myVsEtfSegments: Segments | null;
  etfVsBenchmark: Returns | null;
  etfVsBenchmarkSegments: Segments | null;
  breadth: Returns;
  breadthSegments: Segments;
  symbols: string[];
  symbolsWithData: number;
  count: number;
  staleCount: number;
  parentSector?: string | null;
  isProxyBenchmark?: boolean;
}

interface SymbolEntry {
  symbol: string;
  name: string;
  sector: string;
  subsectors: string[];
  sectorEtf: string | null;
  isActive: boolean;
  asOf: string | null;
  ageDays: number | null;
  stale: boolean;
  hasData: boolean;
  returns: Returns;
  segments: Segments;
  vsBenchmark: Returns;
  vsBenchmarkSegments: Segments;
  vsSectorEtf: Returns | null;
  vsSectorEtfSegments: Segments | null;
}

interface SectorsResponse {
  success: boolean;
  asOf: string;
  periods: PeriodDef[];
  segments: SegmentDef[];
  benchmark: { symbol: string; asOf: string | null; stale: boolean; returns: Returns; segments: Segments } | null;
  sectors: Group[];
  subsectors: Group[];
  symbols: Record<string, SymbolEntry>;
  freshness: {
    totalSymbols: number;
    staleSymbols: number;
    staleEtfs: number;
    staleAfterDays: number;
    symbolList: string[];
  };
  autoRefreshStarted?: boolean;
}

interface RefreshJob {
  running: boolean;
  scope: string | null;
  total: number;
  done: number;
  updated: number;
  failed: number;
  errors: string[];
}

interface Position {
  symbol: string;
  shares: number;
  totalCost: number;
  marketValue: number;
  unrealizedPnL: number;
  realizedPnL: number;
}

// What the matrix cells show. Each is a different question about the same grid.
type Metric = 'etf' | 'mine' | 'etfVsSpy' | 'myVsEtf';

const METRICS: { id: Metric; label: string; hint: string }[] = [
  { id: 'etf',       label: 'Sector ETF',   hint: 'Raw return of the benchmark ETF for each sector' },
  { id: 'mine',      label: 'My Picks',     hint: 'Equal-weight return of the stocks you categorized into each sector' },
  { id: 'etfVsSpy',  label: 'ETF vs SPY',   hint: 'How much the sector ETF beat or trailed the S&P 500' },
  { id: 'myVsEtf',   label: 'Mine vs ETF',  hint: 'How much your picks beat or trailed their own sector ETF' },
];

const PALETTE = ['#3B82F6','#10B981','#F59E0B','#EF4444','#8B5CF6','#06B6D4','#F97316','#84CC16','#EC4899','#6366F1','#FBBF24','#a78bfa','#34D399','#F472B6'];

// ─── Formatting ─────────────────────────────────────────────────────────────

const MONO = "'IBM Plex Mono','Courier New',monospace";

const pct = (v: number | null | undefined, dec = 1) =>
  v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(dec)}%`;

const returnsFor = (g: Group, metric: Metric): Returns | null => {
  switch (metric) {
    case 'etf':      return g.etfReturns;
    case 'mine':     return g.myReturns;
    case 'etfVsSpy': return g.etfVsBenchmark;
    case 'myVsEtf':  return g.myVsEtf;
  }
};

const segmentsFor = (g: Group, metric: Metric): Segments | null => {
  switch (metric) {
    case 'etf':      return g.etfSegments;
    case 'mine':     return g.mySegments;
    case 'etfVsSpy': return g.etfVsBenchmarkSegments;
    case 'myVsEtf':  return g.myVsEtfSegments;
  }
};

// The API hands back segments oldest → newest; the grid shows them most-recent
// first so the current window sits nearest the row label. `displayOrder` maps a
// column position to its index in the API array.
const segmentTicks = ['now', '−1', '−2'];
const displayOrder = (count: number) => Array.from({ length: count }, (_, d) => count - 1 - d);

const segmentUnitWord = (seg: SegmentDef) =>
  seg.unit === 'bar' ? 'trading days' : seg.size === 7 ? 'weeks' : 'months';

/**
 * Split cells get a third of a normal column, so they drop the % sign and fall
 * back to whole numbers once a move runs into three digits. Exact values live
 * in the cell tooltip.
 */
const segFmt = (v: number | null | undefined) => {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v >= 0 ? '+' : ''}${Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1)}`;
};

const segmentWindowLabel = (seg: SegmentDef, i: number) => {
  const word = seg.unit === 'bar' ? 'day' : seg.size === 7 ? 'week' : 'month';
  const back = seg.count - 1 - i;
  return back === 0 ? `latest ${word}` : `${back} ${word}${back > 1 ? 's' : ''} back`;
};

/**
 * Diverging red→green wash. Intensity is scaled per column, because a ±4%
 * week and a ±120% year would otherwise render as the same flat colour.
 */
const heatStyle = (v: number | null | undefined, maxAbs: number): React.CSSProperties => {
  if (v == null || !Number.isFinite(v)) return { color: '#2a3445' };
  const t = maxAbs > 0 ? Math.min(1, Math.abs(v) / maxAbs) : 0;
  const alpha = 0.08 + t * 0.42;
  return {
    backgroundColor: v >= 0 ? `rgba(16,185,129,${alpha})` : `rgba(239,68,68,${alpha})`,
    color: v >= 0 ? '#6ee7b7' : '#fca5a5',
    fontWeight: 700,
  };
};

const sectionHeading: React.CSSProperties = {
  fontFamily: MONO,
  fontSize: '11px',
  fontWeight: 700,
  color: '#94a3b8',
  letterSpacing: '0.12em',
  textTransform: 'uppercase',
  display: 'flex',
  alignItems: 'center',
  gap: '8px',
  margin: '0 0 12px',
};

const card: React.CSSProperties = {
  backgroundColor: '#10141c',
  border: '1px solid #1e2535',
  borderRadius: '8px',
};

const thBase: React.CSSProperties = {
  padding: '10px 12px',
  fontSize: '10px',
  fontWeight: 700,
  color: '#4a5568',
  fontFamily: MONO,
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
  whiteSpace: 'nowrap',
};

const EtfBadge: React.FC<{ etf: string | null; proxy?: boolean }> = ({ etf, proxy }) =>
  etf ? (
    <span
      title={proxy ? `${etf} is a broad-sector stand-in — no clean thematic fund exists here` : undefined}
      style={{
        fontSize: '10px',
        fontWeight: 700,
        padding: '2px 7px',
        borderRadius: '4px',
        fontFamily: MONO,
        background: proxy ? 'rgba(148,163,184,0.10)' : 'rgba(59,130,246,0.12)',
        color: proxy ? '#94a3b8' : '#60a5fa',
        border: `1px solid ${proxy ? 'rgba(148,163,184,0.25)' : 'rgba(59,130,246,0.25)'}`,
        whiteSpace: 'nowrap',
      }}
    >
      {etf}{proxy ? '*' : ''}
    </span>
  ) : (
    <span style={{ color: '#2a3445', fontSize: '11px' }}>—</span>
  );

const ToggleGroup = <T extends string>({ value, options, onChange }: {
  value: T;
  options: { id: T; label: string; hint?: string }[];
  onChange: (v: T) => void;
}) => (
  <div style={{ display: 'flex', gap: '3px', backgroundColor: '#0d1117', border: '1px solid #1e2535', borderRadius: '6px', padding: '3px' }}>
    {options.map(o => (
      <button
        key={o.id}
        onClick={() => onChange(o.id)}
        title={o.hint}
        style={{
          padding: '5px 11px',
          borderRadius: '4px',
          fontSize: '11px',
          fontWeight: value === o.id ? 700 : 500,
          fontFamily: MONO,
          cursor: 'pointer',
          transition: 'all 0.15s ease',
          backgroundColor: value === o.id ? 'rgba(59,130,246,0.14)' : 'transparent',
          color: value === o.id ? '#60a5fa' : '#64748b',
          border: value === o.id ? '1px solid rgba(59,130,246,0.28)' : '1px solid transparent',
          boxShadow: 'none',
          whiteSpace: 'nowrap',
        }}
      >
        {o.label}
      </button>
    ))}
  </div>
);

// ─── Performance matrix ─────────────────────────────────────────────────────

const PerfMatrix: React.FC<{
  groups: Group[];
  periods: PeriodDef[];
  segmentDefs: SegmentDef[];
  metric: Metric;
  sortPeriod: string;
  onSortPeriod: (key: string) => void;
  symbols: Record<string, SymbolEntry>;
  expanded: string | null;
  onExpand: (name: string | null) => void;
  labelHeader: string;
}> = ({ groups, periods, segmentDefs, metric, sortPeriod, onSortPeriod, symbols, expanded, onExpand, labelHeader }) => {
  const segByKey = useMemo(() => {
    const m: Record<string, SegmentDef> = {};
    for (const s of segmentDefs) m[s.key] = s;
    return m;
  }, [segmentDefs]);

  // Per-column intensity anchor, ignoring the top/bottom outlier so one runaway
  // name doesn't wash the whole column out to a single flat shade. A split
  // group shares one anchor across its three windows so the strip reads as a
  // trajectory rather than three unrelated shades.
  const columnScale = useMemo(() => {
    const anchor = (values: number[]) => {
      const sortedVals = values.map(Math.abs).sort((a, b) => a - b);
      return sortedVals.length
        ? sortedVals[Math.floor(sortedVals.length * 0.9)] || sortedVals[sortedVals.length - 1]
        : 1;
    };
    const scale: Record<string, number> = {};
    for (const p of periods) {
      const seg = segByKey[p.key];
      const values = seg
        ? groups.flatMap(g => segmentsFor(g, metric)?.[p.key] ?? [])
        : groups.map(g => returnsFor(g, metric)?.[p.key]);
      scale[p.key] = anchor(values.filter((v): v is number => v != null && Number.isFinite(v)));
    }
    return scale;
  }, [groups, periods, metric, segByKey]);

  // Sorting a split group uses its most recent window, which is by definition
  // that period's trailing return — so one lookup covers both column types.
  const sorted = useMemo(() => {
    return [...groups].sort((a, b) => {
      const av = returnsFor(a, metric)?.[sortPeriod];
      const bv = returnsFor(b, metric)?.[sortPeriod];
      return (bv ?? -Infinity) - (av ?? -Infinity);
    });
  }, [groups, metric, sortPeriod]);

  const groupBorder = '2px solid #1e2535';

  // Split periods occupy `count` cells each; the rest one apiece, plus
  // name / ETF / breadth / names
  const totalColumns = useMemo(
    () => 4 + periods.reduce((n, p) => n + (segByKey[p.key]?.count ?? 1), 0),
    [periods, segByKey]
  );

  return (
    <div style={{ ...card, overflow: 'hidden' }}>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
          <thead>
            <tr>
              <th rowSpan={2} style={{ ...thBase, textAlign: 'left', minWidth: '170px' }}>{labelHeader}</th>
              <th rowSpan={2} style={{ ...thBase, textAlign: 'left', padding: '10px 8px' }}>ETF</th>
              {periods.map(p => {
                const seg = segByKey[p.key];
                const active = sortPeriod === p.key;
                return (
                  <th
                    key={p.key}
                    colSpan={seg ? seg.count : 1}
                    rowSpan={seg ? 1 : 2}
                    onClick={() => onSortPeriod(p.key)}
                    title={seg
                      ? `${seg.count} consecutive ${segmentUnitWord(seg)}, most recent first — the "now" window is the trailing ${p.label}. Click to sort by it.`
                      : `Sort by ${p.label}`}
                    style={{
                      ...thBase,
                      textAlign: 'center',
                      cursor: 'pointer',
                      userSelect: 'none',
                      borderLeft: groupBorder,
                      paddingBottom: seg ? '3px' : undefined,
                      color: active ? '#60a5fa' : '#4a5568',
                    }}
                  >
                    {p.label}{active ? ' ↓' : ''}
                  </th>
                );
              })}
              <th rowSpan={2} style={{ ...thBase, textAlign: 'center', borderLeft: groupBorder }} title="Share of your names in this group that are up over the sorted period">
                Breadth
              </th>
              <th rowSpan={2} style={{ ...thBase, textAlign: 'center' }}>Names</th>
            </tr>
            <tr style={{ borderBottom: '1px solid #1e2535' }}>
              {periods.filter(p => segByKey[p.key]).flatMap(p => {
                const seg = segByKey[p.key];
                return displayOrder(seg.count).map((srcIdx, d) => (
                  <th
                    key={`${p.key}-${d}`}
                    title={segmentWindowLabel(seg, srcIdx)}
                    style={{
                      ...thBase,
                      padding: '0 1px 8px',
                      fontSize: '9px',
                      letterSpacing: 0,
                      textAlign: 'center',
                      color: d === 0 ? '#64748b' : '#3d4a5f',
                      borderLeft: d === 0 ? groupBorder : undefined,
                    }}
                  >
                    {segmentTicks[d] ?? d}
                  </th>
                ));
              })}
            </tr>
          </thead>
          <tbody>
            {sorted.map((g, i) => {
              const values = returnsFor(g, metric);
              const segments = segmentsFor(g, metric);
              const isOpen = expanded === g.name;
              return (
                <React.Fragment key={g.name}>
                  <tr
                    onClick={() => onExpand(isOpen ? null : g.name)}
                    style={{
                      borderBottom: '1px solid #131720',
                      cursor: 'pointer',
                      backgroundColor: isOpen ? 'rgba(59,130,246,0.06)' : 'transparent',
                    }}
                  >
                    <td style={{ padding: '9px 12px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ width: 9, height: 9, borderRadius: 3, backgroundColor: PALETTE[i % PALETTE.length], flexShrink: 0 }} />
                        <span style={{ fontWeight: 600, color: '#cbd5e1', whiteSpace: 'nowrap' }}>{g.name}</span>
                        {g.parentSector && (
                          <span style={{ fontSize: '10px', color: '#3d4a5f', fontFamily: MONO, whiteSpace: 'nowrap' }}>{g.parentSector}</span>
                        )}
                        {g.staleCount > 0 && (
                          <span title={`${g.staleCount} of ${g.count} names have stale prices and are excluded`} style={{ fontSize: '10px', color: '#a16207', fontFamily: MONO }}>
                            ⚠{g.staleCount}
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={{ padding: '9px 8px' }}>
                      <EtfBadge etf={g.etf} proxy={g.isProxyBenchmark} />
                    </td>
                    {periods.flatMap(p => {
                      const seg = segByKey[p.key];
                      if (!seg) {
                        return [(
                          <td
                            key={p.key}
                            style={{
                              padding: '9px 6px',
                              textAlign: 'center',
                              fontFamily: MONO,
                              fontSize: '11.5px',
                              minWidth: '58px',
                              borderLeft: groupBorder,
                              ...heatStyle(values?.[p.key], columnScale[p.key]),
                            }}
                          >
                            {pct(values?.[p.key])}
                          </td>
                        )];
                      }
                      const strip = segments?.[p.key] ?? [];
                      return displayOrder(seg.count).map((srcIdx, d) => (
                        <td
                          key={`${p.key}-${d}`}
                          title={`${g.name} · ${p.label} ${segmentWindowLabel(seg, srcIdx)}: ${pct(strip[srcIdx], 2)}`}
                          style={{
                            padding: '9px 1px',
                            textAlign: 'center',
                            fontFamily: MONO,
                            fontSize: '8.5px',
                            minWidth: '24px',
                            borderLeft: d === 0 ? groupBorder : '1px solid rgba(13,17,23,0.6)',
                            ...heatStyle(strip[srcIdx], columnScale[p.key]),
                          }}
                        >
                          {segFmt(strip[srcIdx])}
                        </td>
                      ));
                    })}
                    <td style={{ padding: '9px 10px', textAlign: 'center', fontFamily: MONO, fontSize: '12px', color: '#64748b', borderLeft: groupBorder }}>
                      {g.breadth?.[sortPeriod] != null ? `${Math.round(g.breadth[sortPeriod] as number)}%` : '—'}
                    </td>
                    <td style={{ padding: '9px 10px', textAlign: 'center', fontFamily: MONO, fontSize: '12px', color: '#64748b' }}>
                      {g.symbolsWithData}/{g.count}
                    </td>
                  </tr>

                  {isOpen && (
                    <tr>
                      <td colSpan={totalColumns} style={{ padding: 0, backgroundColor: '#0d1117', borderBottom: '1px solid #1e2535' }}>
                        <MemberTable
                          symbols={g.symbols.map(s => symbols[s]).filter(Boolean)}
                          periods={periods}
                          etf={g.etf}
                          etfReturns={g.etfReturns}
                          sortPeriod={sortPeriod}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/** Drill-down rows shown when a matrix row is expanded. */
const MemberTable: React.FC<{
  symbols: SymbolEntry[];
  periods: PeriodDef[];
  etf: string | null;
  etfReturns: Returns | null;
  sortPeriod: string;
}> = ({ symbols, periods, etf, etfReturns, sortPeriod }) => {
  const sorted = [...symbols].sort((a, b) => (b.returns?.[sortPeriod] ?? -Infinity) - (a.returns?.[sortPeriod] ?? -Infinity));

  return (
    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
      <tbody>
        {etfReturns && (
          <tr style={{ borderBottom: '1px solid #1e2535' }}>
            <td style={{ padding: '7px 12px 7px 32px', color: '#60a5fa', fontWeight: 700, fontFamily: MONO, minWidth: '170px' }}>
              {etf} <span style={{ color: '#3d4a5f', fontWeight: 400 }}>benchmark</span>
            </td>
            <td style={{ padding: '7px 12px', color: '#3d4a5f', fontSize: '11px' }}>—</td>
            {periods.map(p => (
              <td key={p.key} style={{ padding: '7px 10px', textAlign: 'center', fontFamily: MONO, color: '#60a5fa', fontWeight: 700 }}>
                {pct(etfReturns[p.key])}
              </td>
            ))}
            <td colSpan={2} />
          </tr>
        )}
        {sorted.map(s => (
          <tr key={s.symbol} style={{ borderBottom: '1px solid #131720' }}>
            <td style={{ padding: '7px 12px 7px 32px', minWidth: '170px' }}>
              <span style={{ fontWeight: 700, color: s.isActive ? '#e2e8f0' : '#64748b', fontFamily: MONO }}>{s.symbol}</span>
              {s.isActive && (
                <span title="Currently held" style={{ marginLeft: '6px', display: 'inline-block', width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#34d399' }} />
              )}
              {s.stale && (
                <span title={`Price data is ${s.ageDays ?? '?'} days old — returns suppressed`} style={{ marginLeft: '6px', fontSize: '10px', color: '#a16207', fontFamily: MONO }}>stale</span>
              )}
            </td>
            <td style={{ padding: '7px 12px', color: '#4a5568', fontSize: '11px', maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {s.name}
            </td>
            {periods.map(p => {
              const v = s.returns?.[p.key];
              const vs = etfReturns?.[p.key] != null && v != null ? v - (etfReturns[p.key] as number) : null;
              return (
                <td
                  key={p.key}
                  title={vs != null ? `${pct(vs)} vs ${etf}` : undefined}
                  style={{
                    padding: '7px 10px',
                    textAlign: 'center',
                    fontFamily: MONO,
                    color: v == null ? '#2a3445' : v >= 0 ? '#34d399' : '#f87171',
                  }}
                >
                  {pct(v)}
                </td>
              );
            })}
            <td colSpan={2} />
          </tr>
        ))}
      </tbody>
    </table>
  );
};

// ─── Rotation chart ─────────────────────────────────────────────────────────

/**
 * Rank-over-time "bump" chart: each line is one sector, plotted by its rank
 * from the longest lookback to the shortest. A line climbing to the top of the
 * chart is a group taking leadership; falling lines are rolling over.
 */
const RotationChart: React.FC<{ groups: Group[]; periods: PeriodDef[]; metric: Metric }> = ({ groups, periods, metric }) => {
  const [hovered, setHovered] = useState<string | null>(null);

  // Oldest window on the left so the eye reads left-to-right as time passing
  const ordered = useMemo(() => {
    const wanted = ['1y', '6m', '3m', '1m', '1w'];
    return wanted.map(k => periods.find(p => p.key === k)).filter((p): p is PeriodDef => !!p);
  }, [periods]);

  const { data, names } = useMemo(() => {
    const eligible = groups.filter(g => ordered.some(p => returnsFor(g, metric)?.[p.key] != null));
    const rows = ordered.map(p => {
      const ranked = [...eligible]
        .filter(g => returnsFor(g, metric)?.[p.key] != null)
        .sort((a, b) => (returnsFor(b, metric)![p.key] as number) - (returnsFor(a, metric)![p.key] as number));
      const row: Record<string, any> = { period: p.label };
      ranked.forEach((g, i) => { row[g.name] = i + 1; });
      return row;
    });
    return { data: rows, names: eligible.map(g => g.name) };
  }, [groups, ordered, metric]);

  // Each line is labelled at its own final point rather than in a legend, so a
  // name sits level with the rank it ends on. A group that drops out of the
  // ranking early gets labelled where its line actually stops.
  const lastIndexByName = useMemo(() => {
    const last: Record<string, number> = {};
    for (const name of names) {
      last[name] = -1;
      data.forEach((row, i) => { if (row[name] != null) last[name] = i; });
    }
    return last;
  }, [data, names]);

  // Reserve enough gutter for the longest label; roughly 6px per mono char
  const labelGutter = useMemo(() => {
    const longest = names.reduce((max, n) => Math.max(max, n.length), 0);
    return Math.min(210, Math.max(110, 34 + longest * 6.1));
  }, [names]);

  // ~19px of vertical room per rank keeps adjacent labels from colliding
  const chartHeight = Math.max(300, names.length * 19 + 60);

  if (names.length === 0) {
    return (
      <div style={{ ...card, padding: '32px', textAlign: 'center', color: '#4a5568', fontSize: '13px' }}>
        Not enough price history to rank these groups yet.
      </div>
    );
  }

  return (
    <div style={{ ...card, padding: '16px' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: '10px', gap: '12px', flexWrap: 'wrap' }}>
        <p style={{ margin: 0, fontSize: '11px', color: '#64748b', fontFamily: MONO }}>
          Rank by {METRICS.find(m => m.id === metric)?.label} · #1 at the top · left to right is long lookback → short
        </p>
        {hovered && (
          <span style={{ fontSize: '11px', fontFamily: MONO, color: '#e2e8f0', fontWeight: 700 }}>{hovered}</span>
        )}
      </div>
      <ResponsiveContainer width="100%" height={chartHeight}>
        <LineChart data={data} margin={{ top: 8, right: labelGutter, bottom: 4, left: 8 }}>
          <CartesianGrid stroke="#1e2535" strokeDasharray="2 4" vertical={false} />
          <XAxis dataKey="period" tick={{ fill: '#64748b', fontSize: 11, fontFamily: MONO }} axisLine={{ stroke: '#1e2535' }} tickLine={false} />
          <YAxis
            reversed
            domain={[1, names.length]}
            allowDecimals={false}
            tick={{ fill: '#4a5568', fontSize: 10, fontFamily: MONO }}
            axisLine={false}
            tickLine={false}
            width={28}
          />
          <Tooltip
            content={({ active, payload, label }: any) => {
              if (!active || !payload?.length) return null;
              const rows = [...payload].sort((a, b) => a.value - b.value);
              return (
                <div style={{ background: '#10141c', border: '1px solid #1e2535', borderRadius: '8px', padding: '8px 12px', fontSize: '11px', fontFamily: MONO, maxHeight: '340px', overflow: 'hidden' }}>
                  <div style={{ color: '#94a3b8', fontWeight: 700, marginBottom: '4px' }}>{label} ranking</div>
                  {rows.map((r: any) => (
                    <div key={r.dataKey} style={{ color: r.stroke, whiteSpace: 'nowrap' }}>
                      #{r.value} {r.dataKey}
                    </div>
                  ))}
                </div>
              );
            }}
          />
          {names.map((name, i) => {
            const color = PALETTE[i % PALETTE.length];
            const dimmed = hovered !== null && hovered !== name;
            const lastIdx = lastIndexByName[name];
            return (
              <Line
                key={name}
                type="monotone"
                dataKey={name}
                stroke={color}
                strokeWidth={hovered === name ? 3 : 1.75}
                strokeOpacity={dimmed ? 0.15 : 1}
                dot={{ r: hovered === name ? 4 : 2.5, strokeWidth: 0, fillOpacity: dimmed ? 0.15 : 1 }}
                activeDot={{ r: 5 }}
                connectNulls
                isAnimationActive={false}
                onMouseEnter={() => setHovered(name)}
                onMouseLeave={() => setHovered(null)}
              >
                <LabelList
                  dataKey={name}
                  content={(props: any) => {
                    const { x, y, index } = props;
                    if (index !== lastIdx || x == null || y == null) return null;
                    return (
                      <g
                        onMouseEnter={() => setHovered(name)}
                        onMouseLeave={() => setHovered(null)}
                        style={{ cursor: 'default' }}
                        opacity={dimmed ? 0.25 : 1}
                      >
                        <rect x={Number(x) + 9} y={Number(y) - 4} width={8} height={8} rx={2} fill={color} />
                        <text
                          x={Number(x) + 22}
                          y={Number(y)}
                          dominantBaseline="middle"
                          fill={hovered === name ? '#e2e8f0' : '#94a3b8'}
                          fontSize={10.5}
                          fontFamily={MONO}
                          fontWeight={hovered === name ? 700 : 400}
                        >
                          {name}
                        </text>
                      </g>
                    );
                  }}
                />
              </Line>
            );
          })}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
};

// ─── Subsector allocation panel (ported from Insights → Diversification) ────

interface SubsectorPerf {
  subsector: string;
  totalValue: number;
  totalCost: number;
  portfolioPct: number;
  pnlPct: number;
  totalPnL: number;
  momentum5: number | null;
  momentum20: number | null;
  positionCount: number;
  symbols: string[];
}

const SUBSECTOR_COLORS: Record<string, string> = {
  'AI': '#6366F1', 'Semiconductors': '#3B82F6', 'Cloud & SaaS': '#0EA5E9', 'Cybersecurity': '#06B6D4',
  'Quantum Computing': '#8B5CF6', 'Social Media': '#EC4899', 'Search & Advertising': '#F59E0B',
  'Consumer Electronics': '#10B981', 'Bitcoin': '#F97316', 'Altcoins': '#FBBF24', 'Defense': '#475569',
  'Electric Vehicles': '#22C55E', 'Aerospace': '#94A3B8', 'Oil & Gas': '#92400E', 'Natural Gas': '#D97706',
  'Pipelines': '#78716C', 'Uranium': '#84CC16', 'Nuclear Power': '#A3E635', 'Pharmaceuticals': '#EF4444',
  'Biotech': '#F43F5E', 'Medical Devices': '#F87171', 'Health Insurance': '#FB7185', 'Telehealth': '#FDA4AF',
  'Fintech': '#A78BFA', 'Payments': '#7C3AED', 'Banks': '#5B21B6', 'Insurance': '#4C1D95',
  'Asset Management': '#6D28D9', 'Fixed Income': '#64748B', 'Gold': '#CA8A04', 'Silver': '#CBD5E1',
  'Battery Materials': '#4ADE80', 'Mining': '#166534', 'E-Commerce': '#34D399', 'Gaming': '#2DD4BF',
  'Industrial Equipment': '#FB923C', 'Clean Technology': '#059669', 'Data Centers': '#67E8F9',
  'Space': '#818CF8', 'Robotics / Automation': '#C084FC', 'Streaming / Media': '#F9A8D4',
};
const FALLBACK_PALETTE = ['#E879F9', '#FCD34D', '#6EE7B7', '#93C5FD', '#FCA5A1', '#A5B4FC'];
const subColor = (name: string, idx: number) => SUBSECTOR_COLORS[name] ?? FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length];

const SubsectorAllocationPanel: React.FC<{
  positions: Position[];
  symbolSubsectors: Record<string, string[]>;
  momentum20: Record<string, number>;
  momentum5: Record<string, number>;
  loadingMomentum: boolean;
}> = ({ positions, symbolSubsectors, momentum20, momentum5, loadingMomentum }) => {
  const [sort, setSort] = useState<{ col: string; dir: 'asc' | 'desc' }>({ col: 'totalValue', dir: 'desc' });

  const { sorted, pieData } = useMemo(() => {
    const posMap: Record<string, Position> = {};
    for (const p of positions) posMap[p.symbol] = p;

    // Allocation % is measured against currently-held value only
    const totalPortfolioValue = positions
      .filter(p => p.shares > 0.001)
      .reduce((sum, p) => sum + p.marketValue, 0);

    const acc: Record<string, { totalValue: number; totalCost: number; totalPnL: number; momSum: number; momCount: number; mom5Sum: number; mom5Count: number; symbols: Set<string> }> = {};

    for (const sym of Object.keys(symbolSubsectors)) {
      const subs = symbolSubsectors[sym] || [];
      if (subs.length === 0) continue;
      const pos = posMap[sym];
      const totalPnL = (pos?.unrealizedPnL ?? 0) + (pos?.realizedPnL ?? 0);

      for (const sub of subs) {
        if (!acc[sub]) acc[sub] = { totalValue: 0, totalCost: 0, totalPnL: 0, momSum: 0, momCount: 0, mom5Sum: 0, mom5Count: 0, symbols: new Set() };
        const e = acc[sub];
        // A name in N subsectors contributes 1/N of its dollars to each, so
        // the allocation slices still sum to the portfolio
        const w = 1 / subs.length;
        e.totalValue += (pos?.marketValue ?? 0) * w;
        e.totalCost += (pos?.totalCost ?? 0) * w;
        e.totalPnL += totalPnL * w;
        e.symbols.add(sym);
        if (momentum20[sym] != null) { e.momSum += momentum20[sym]; e.momCount++; }
        if (momentum5[sym] != null) { e.mom5Sum += momentum5[sym]; e.mom5Count++; }
      }
    }

    const base: SubsectorPerf[] = Object.entries(acc).map(([sub, d]) => ({
      subsector: sub,
      totalValue: d.totalValue,
      totalCost: d.totalCost,
      portfolioPct: totalPortfolioValue > 0 ? (d.totalValue / totalPortfolioValue) * 100 : 0,
      pnlPct: d.totalCost > 0 ? (d.totalPnL / d.totalCost) * 100 : 0,
      totalPnL: d.totalPnL,
      momentum5: d.mom5Count > 0 ? d.mom5Sum / d.mom5Count : null,
      momentum20: d.momCount > 0 ? d.momSum / d.momCount : null,
      positionCount: d.symbols.size,
      symbols: Array.from(d.symbols).sort(),
    }));

    const { col, dir } = sort;
    const sortedRows = [...base].sort((a, b) => {
      if (col === 'subsector') {
        return dir === 'asc' ? a.subsector.localeCompare(b.subsector) : b.subsector.localeCompare(a.subsector);
      }
      const av = (a as any)[col] ?? -Infinity;
      const bv = (b as any)[col] ?? -Infinity;
      return dir === 'asc' ? av - bv : bv - av;
    });

    const pie = [...base]
      .sort((a, b) => b.totalValue - a.totalValue)
      .filter(s => s.totalValue > 0)
      .map((s, i) => ({ name: s.subsector, value: Math.round(s.totalValue), color: subColor(s.subsector, i) }));

    return { sorted: sortedRows, pieData: pie };
  }, [positions, symbolSubsectors, momentum20, momentum5, sort]);

  if (sorted.length === 0) return null;

  const SortTh = ({ label, colKey, right = true }: { label: string; colKey: string; right?: boolean }) => {
    const active = sort.col === colKey;
    return (
      <th
        style={{ ...thBase, padding: '12px 16px', cursor: 'pointer', userSelect: 'none', textAlign: right ? 'right' : 'left' }}
        onClick={() => setSort(prev => ({ col: colKey, dir: prev.col === colKey && prev.dir === 'desc' ? 'asc' : 'desc' }))}
      >
        {label}{active ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ' ↕'}
      </th>
    );
  };

  return (
    <div>
      <h2 style={sectionHeading}>
        <Activity style={{ color: '#64748b' }} size={16} />
        Subsector Allocation &amp; Momentum
        {loadingMomentum && <span style={{ fontSize: '11px', fontWeight: 400, color: '#4a5568', marginLeft: '12px', textTransform: 'none', letterSpacing: 0 }}>Loading momentum…</span>}
      </h2>
      <div style={{ ...card, display: 'flex', flexWrap: 'wrap' }}>
        <div style={{ width: '340px', flexShrink: 0, padding: '16px', borderRight: '1px solid #1e2535', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
          <p style={{ ...thBase, padding: 0, color: '#64748b', marginBottom: '8px' }}>Allocation by Subsector</p>
          <ResponsiveContainer width="100%" height={280}>
            <RechartsPieChart>
              <Pie data={pieData} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={110} innerRadius={50}>
                {pieData.map((entry, i) => <Cell key={`${entry.name}-${i}`} fill={entry.color} />)}
              </Pie>
              <Tooltip formatter={(value: number) => [`$${value.toLocaleString()}`, 'Value']} />
            </RechartsPieChart>
          </ResponsiveContainer>
        </div>
        <div style={{ flex: 1, minWidth: '520px', overflow: 'auto', maxHeight: '420px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
            <thead style={{ background: '#10141c', position: 'sticky', top: 0, zIndex: 10 }}>
              <tr>
                <SortTh label="Subsector" colKey="subsector" right={false} />
                <SortTh label="Alloc %" colKey="portfolioPct" />
                <SortTh label="5d Mom" colKey="momentum5" />
                <SortTh label="20d Mom" colKey="momentum20" />
                <SortTh label="P&L %" colKey="pnlPct" />
                <SortTh label="P&L $" colKey="totalPnL" />
                <th style={{ ...thBase, padding: '12px 16px', textAlign: 'left' }}>Holdings</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((s, i) => (
                <tr key={s.subsector} style={{ borderTop: '1px solid #1e2535' }}>
                  <td style={{ padding: '10px 16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <div style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: subColor(s.subsector, i), flexShrink: 0 }} />
                      <span style={{ fontWeight: 500, color: '#cbd5e1', whiteSpace: 'nowrap' }}>{s.subsector}</span>
                    </div>
                  </td>
                  <td style={{ padding: '10px 16px', textAlign: 'right', color: '#94a3b8' }}>{s.portfolioPct.toFixed(1)}%</td>
                  {(['momentum5', 'momentum20'] as const).map(key => (
                    <td key={key} style={{ padding: '10px 16px', textAlign: 'right' }}>
                      {s[key] != null
                        ? <span style={{ fontWeight: 700, color: (s[key] as number) >= 0 ? '#34d399' : '#f87171' }}>{pct(s[key])}</span>
                        : <span style={{ color: '#2a3445' }}>—</span>}
                    </td>
                  ))}
                  <td style={{ padding: '10px 16px', textAlign: 'right' }}>
                    <span style={{ fontWeight: 700, color: s.pnlPct >= 0 ? '#34d399' : '#f87171' }}>{pct(s.pnlPct)}</span>
                  </td>
                  <td style={{ padding: '10px 16px', textAlign: 'right' }}>
                    <span style={{ fontWeight: 700, color: s.totalPnL >= 0 ? '#34d399' : '#f87171' }}>
                      {s.totalPnL >= 0 ? '+' : ''}${Math.round(s.totalPnL).toLocaleString()}
                    </span>
                  </td>
                  <td style={{ padding: '10px 16px', minWidth: 120 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
                      {s.symbols.map(sym => (
                        <span key={sym} style={{ background: 'rgba(30,37,53,0.6)', border: '1px solid #1e2535', borderRadius: 4, padding: '1px 5px', whiteSpace: 'nowrap', color: '#94a3b8', fontSize: '11px' }}>
                          {sym}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

// ─── Stock-level table ──────────────────────────────────────────────────────

const StocksTable: React.FC<{
  symbols: Record<string, SymbolEntry>;
  periods: PeriodDef[];
  benchmarkSymbol: string;
}> = ({ symbols, periods, benchmarkSymbol }) => {
  const [basis, setBasis] = useState<'raw' | 'vsSpy' | 'vsEtf'>('raw');
  const [activeOnly, setActiveOnly] = useState(false);
  const [sectorFilter, setSectorFilter] = useState<string>('all');
  const [sortPeriod, setSortPeriod] = useState('3m');

  const all = useMemo(() => Object.values(symbols), [symbols]);
  const sectorOptions = useMemo(
    () => ['all', ...Array.from(new Set(all.map(s => s.sector))).sort()],
    [all]
  );

  const valuesOf = useCallback((s: SymbolEntry): Returns | null => (
    basis === 'raw' ? s.returns : basis === 'vsSpy' ? s.vsBenchmark : s.vsSectorEtf
  ), [basis]);

  const rows = useMemo(() => {
    return all
      .filter(s => s.hasData && !s.stale)
      .filter(s => !activeOnly || s.isActive)
      .filter(s => sectorFilter === 'all' || s.sector === sectorFilter)
      .sort((a, b) => (valuesOf(b)?.[sortPeriod] ?? -Infinity) - (valuesOf(a)?.[sortPeriod] ?? -Infinity));
  }, [all, activeOnly, sectorFilter, sortPeriod, valuesOf]);

  return (
    <div>
      <h2 style={sectionHeading}>
        <LineChartIcon style={{ color: '#64748b' }} size={16} />
        Categorized Stocks
        <span style={{ fontSize: '11px', fontWeight: 400, color: '#4a5568', textTransform: 'none', letterSpacing: 0 }}>
          {rows.length} names
        </span>
      </h2>

      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '10px' }}>
        <ToggleGroup
          value={basis}
          onChange={setBasis}
          options={[
            { id: 'raw', label: 'Raw return' },
            { id: 'vsSpy', label: `vs ${benchmarkSymbol}` },
            { id: 'vsEtf', label: 'vs Sector ETF' },
          ]}
        />
        <select
          value={sectorFilter}
          onChange={e => setSectorFilter(e.target.value)}
          style={{
            padding: '6px 10px', borderRadius: '6px', backgroundColor: '#0d1117',
            border: '1px solid #1e2535', color: '#94a3b8', fontSize: '12px', fontFamily: MONO, cursor: 'pointer',
          }}
        >
          {sectorOptions.map(s => <option key={s} value={s}>{s === 'all' ? 'All sectors' : s}</option>)}
        </select>
        <button
          onClick={() => setActiveOnly(v => !v)}
          style={{
            display: 'flex', alignItems: 'center', gap: '6px', padding: '5px 12px', borderRadius: '20px',
            border: `1.5px solid ${activeOnly ? '#60a5fa' : '#1e2535'}`,
            backgroundColor: activeOnly ? 'rgba(59,130,246,0.12)' : '#10141c',
            color: activeOnly ? '#60a5fa' : '#64748b',
            fontSize: '12px', fontWeight: 600, cursor: 'pointer', boxShadow: 'none', whiteSpace: 'nowrap',
          }}
        >
          <span style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: activeOnly ? '#60a5fa' : '#1e2535' }} />
          {activeOnly ? 'Held only' : 'All categorized'}
        </button>
      </div>

      <div style={{ ...card, overflow: 'hidden' }}>
        <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: '620px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
            <thead style={{ background: '#10141c', position: 'sticky', top: 0, zIndex: 10 }}>
              <tr style={{ borderBottom: '1px solid #1e2535' }}>
                <th style={{ ...thBase, background: '#10141c', textAlign: 'left' }}>Symbol</th>
                <th style={{ ...thBase, background: '#10141c', textAlign: 'left' }}>Sector</th>
                <th style={{ ...thBase, background: '#10141c', textAlign: 'left' }}>ETF</th>
                {periods.map(p => (
                  <th
                    key={p.key}
                    onClick={() => setSortPeriod(p.key)}
                    style={{ ...thBase, background: '#10141c', textAlign: 'center', cursor: 'pointer', userSelect: 'none', color: sortPeriod === p.key ? '#60a5fa' : '#4a5568' }}
                  >
                    {p.label}{sortPeriod === p.key ? ' ↓' : ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((s, i) => {
                const values = valuesOf(s);
                return (
                  <tr key={s.symbol} style={{ backgroundColor: i % 2 === 0 ? '#10141c' : 'rgba(30,37,53,0.4)', borderBottom: '1px solid #131720' }}>
                    <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>
                      <span style={{ fontWeight: 700, color: s.isActive ? '#e2e8f0' : '#94a3b8', fontFamily: MONO }}>{s.symbol}</span>
                      {s.isActive && (
                        <span title="Currently held" style={{ marginLeft: '6px', display: 'inline-block', width: '6px', height: '6px', borderRadius: '50%', backgroundColor: '#34d399' }} />
                      )}
                    </td>
                    <td style={{ padding: '8px 12px', color: '#64748b', fontSize: '12px', whiteSpace: 'nowrap' }}>{s.sector}</td>
                    <td style={{ padding: '8px 12px' }}><EtfBadge etf={s.sectorEtf} /></td>
                    {periods.map(p => {
                      const v = values?.[p.key];
                      return (
                        <td
                          key={p.key}
                          style={{
                            padding: '8px 10px', textAlign: 'center', fontFamily: MONO, fontSize: '12px',
                            color: v == null ? '#2a3445' : v >= 0 ? '#34d399' : '#f87171', fontWeight: 700,
                          }}
                        >
                          {pct(v)}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={periods.length + 3} style={{ padding: '24px', textAlign: 'center', color: '#4a5568', fontSize: '13px' }}>
                    {basis === 'vsEtf'
                      ? 'No names in this filter have a sector ETF to compare against.'
                      : 'No categorized names match this filter.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

// ─── Page ───────────────────────────────────────────────────────────────────

type Tab = 'sectors' | 'subsectors' | 'stocks';

const Market: React.FC = () => {
  const [data, setData] = useState<SectorsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('sectors');
  const [metric, setMetric] = useState<Metric>('etf');
  const [sortPeriod, setSortPeriod] = useState('3m');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showRotation, setShowRotation] = useState(true);
  const [job, setJob] = useState<RefreshJob | null>(null);

  // Allocation panel data — only fetched once the Subsectors tab is opened,
  // since the momentum call fans out over every categorized symbol
  const [positions, setPositions] = useState<Position[]>([]);
  const [symbolSubsectors, setSymbolSubsectors] = useState<Record<string, string[]>>({});
  const [momentum20, setMomentum20] = useState<Record<string, number>>({});
  const [momentum5, setMomentum5] = useState<Record<string, number>>({});
  const [loadingMomentum, setLoadingMomentum] = useState(false);
  const [allocationLoaded, setAllocationLoaded] = useState(false);

  const fetchSectors = useCallback(async (bustCache = false) => {
    try {
      setError(null);
      const res = await fetch(`/api/market/sectors${bustCache ? '?refresh=1' : ''}`);
      const json: SectorsResponse = await res.json();
      if (!json.success) throw new Error((json as any).error || 'Failed to load sector data');
      setData(json);
    } catch (e: any) {
      setError(e.message || 'Failed to load sector data');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { fetchSectors(); }, [fetchSectors]);

  // Poll while a top-up is running, then rebuild once it lands
  useEffect(() => {
    if (!job?.running) return;
    const id = setInterval(async () => {
      try {
        const res = await fetch('/api/market/sectors/refresh');
        const json = await res.json();
        setJob(json.job);
        if (!json.job.running) {
          clearInterval(id);
          fetchSectors(true);
        }
      } catch {
        clearInterval(id);
      }
    }, 2000);
    return () => clearInterval(id);
  }, [job?.running, fetchSectors]);

  // The endpoint self-heals stale benchmark ETFs in the background on first
  // load — pick that job up so the UI shows progress rather than sitting on
  // a half-empty grid
  useEffect(() => {
    if (data?.autoRefreshStarted && !job?.running) {
      fetch('/api/market/sectors/refresh')
        .then(r => r.json())
        .then(j => setJob(j.job))
        .catch(() => {});
    }
  }, [data?.autoRefreshStarted]); // eslint-disable-line react-hooks/exhaustive-deps

  const startRefresh = async () => {
    try {
      const res = await fetch('/api/market/sectors/refresh', { method: 'POST' });
      const json = await res.json();
      setJob(json.job?.running ? json.job : { ...json.job, running: true });
    } catch {
      setError('Could not start the price refresh');
    }
  };

  const loadAllocationData = useCallback(async () => {
    if (allocationLoaded) return;
    setAllocationLoaded(true);
    try {
      const [insightsRes, cacheRes] = await Promise.all([
        fetch('/api/portfolio/insights'),
        fetch('/api/portfolio/cache/data'),
      ]);

      if (insightsRes.ok) {
        const insights = await insightsRes.json();
        setPositions(insights.positions || []);
      }

      if (!cacheRes.ok) return;
      const cacheJson = await cacheRes.json();
      const map: Record<string, string[]> = {};
      for (const [sym, entry] of Object.entries(cacheJson.cache as Record<string, any>)) {
        const sub = entry.subsector;
        if (Array.isArray(sub) && sub.length > 0) map[sym] = sub;
        else if (typeof sub === 'string' && sub) map[sym] = [sub];
      }
      setSymbolSubsectors(map);

      const symbols = Object.keys(map);
      if (symbols.length === 0) return;
      setLoadingMomentum(true);
      const momRes = await fetch('/api/rebalancing-recommendations/all-active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          holdings: symbols.map(symbol => ({ symbol, currentInvestment: 0, unrealizedPnL: 0, realizedPnL: 0 })),
        }),
      });
      if (momRes.ok) {
        const momJson = await momRes.json();
        const m20: Record<string, number> = {};
        const m5: Record<string, number> = {};
        for (const rec of momJson.recommendations || []) {
          if (rec.indicators?.momentum20 != null) m20[rec.symbol] = rec.indicators.momentum20;
          if (rec.indicators?.momentum5 != null) m5[rec.symbol] = rec.indicators.momentum5;
        }
        setMomentum20(m20);
        setMomentum5(m5);
      }
    } catch (e) {
      console.error('Error loading subsector allocation data:', e);
    } finally {
      setLoadingMomentum(false);
    }
  }, [allocationLoaded]);

  useEffect(() => {
    if (tab === 'subsectors') loadAllocationData();
  }, [tab, loadAllocationData]);

  const groups = tab === 'subsectors' ? data?.subsectors ?? [] : data?.sectors ?? [];
  const periods = data?.periods ?? [];
  const segmentDefs = data?.segments ?? [];

  useEffect(() => { setExpanded(null); }, [tab, metric]);

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
        <div style={{ textAlign: 'center' }}>
          <div className="loading-spinner" />
          <p style={{ marginTop: '16px', color: '#64748b' }}>Loading sector performance…</p>
        </div>
      </div>
    );
  }

  const freshness = data?.freshness;
  const hasStale = !!freshness && (freshness.staleSymbols > 0 || freshness.staleEtfs > 0);

  return (
    <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* Header */}
      <div>
        <div style={{ fontFamily: MONO, fontSize: '12px', fontWeight: 700, color: '#94a3b8', letterSpacing: '0.12em', textTransform: 'uppercase' }}>
          Market
        </div>
        <p style={{ fontSize: '11px', color: '#4a5568', fontFamily: MONO, margin: '3px 0 12px' }}>
          Sector and subsector performance across time periods — benchmark ETFs measured against the stocks you categorized
        </p>

        <div style={{ display: 'flex', gap: '4px', backgroundColor: '#10141c', border: '1px solid #1e2535', borderRadius: '6px', padding: '4px', width: 'fit-content' }}>
          {([
            { id: 'sectors',    label: 'Sectors',    icon: '🌐', desc: 'GICS sectors vs their SPDR ETFs' },
            { id: 'subsectors', label: 'Subsectors', icon: '🔬', desc: 'Your themes vs thematic ETFs, plus allocation and momentum' },
            { id: 'stocks',     label: 'Stocks',     icon: '📊', desc: 'Every categorized name, raw or relative' },
          ] as const).map(t => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              title={t.desc}
              style={{
                padding: '8px 16px', borderRadius: '8px', fontSize: '13px',
                fontWeight: tab === t.id ? 700 : 500, cursor: 'pointer', transition: 'all 0.15s ease',
                backgroundColor: tab === t.id ? 'rgba(59,130,246,0.12)' : 'transparent',
                color: tab === t.id ? '#60a5fa' : '#64748b',
                border: tab === t.id ? '1px solid rgba(59,130,246,0.25)' : '1px solid transparent',
                boxShadow: 'none', display: 'flex', alignItems: 'center', gap: '6px',
              }}
            >
              <span>{t.icon}</span>
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div style={{ ...card, borderLeft: '3px solid #ef4444', padding: '12px 16px', color: '#fca5a5', fontSize: '13px' }}>
          {error}
        </div>
      )}

      {/* Freshness / refresh bar */}
      {(hasStale || job?.running) && (
        <div style={{
          ...card,
          borderLeft: `3px solid ${job?.running ? '#3b82f6' : '#f59e0b'}`,
          padding: '12px 16px',
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', flexWrap: 'wrap',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            {job?.running
              ? <RefreshCw size={16} className="animate-spin" style={{ color: '#60a5fa' }} />
              : <AlertTriangle size={16} style={{ color: '#f59e0b' }} />}
            <div>
              <p style={{ margin: 0, fontSize: '13px', color: '#cbd5e1' }}>
                {job?.running
                  ? `Topping up prices — ${job.done} of ${job.total} symbols${job.scope === 'benchmarks' ? ' (benchmark ETFs)' : ''}`
                  : `${freshness!.staleSymbols} of ${freshness!.totalSymbols} categorized stocks${freshness!.staleEtfs > 0 ? ` and ${freshness!.staleEtfs} benchmark ETFs` : ''} have prices older than ${freshness!.staleAfterDays} days`}
              </p>
              <p style={{ margin: '2px 0 0', fontSize: '11px', color: '#4a5568', fontFamily: MONO }}>
                {job?.running
                  ? 'The grid refreshes automatically when this finishes'
                  : 'Their returns are suppressed rather than measured to a stale bar'}
              </p>
            </div>
          </div>
          {!job?.running && (
            <button
              onClick={startRefresh}
              style={{
                display: 'flex', alignItems: 'center', gap: '6px', padding: '7px 14px', borderRadius: '6px',
                border: '1px solid rgba(59,130,246,0.3)', backgroundColor: 'rgba(59,130,246,0.12)',
                color: '#60a5fa', fontSize: '12px', fontWeight: 600, fontFamily: MONO, cursor: 'pointer',
                boxShadow: 'none', whiteSpace: 'nowrap',
              }}
            >
              <RefreshCw size={13} />
              Refresh prices
            </button>
          )}
        </div>
      )}

      {/* Matrix controls */}
      {tab !== 'stocks' && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <ToggleGroup value={metric} onChange={setMetric} options={METRICS} />
            <span style={{ fontSize: '11px', color: '#4a5568', fontFamily: MONO }}>
              {METRICS.find(m => m.id === metric)?.hint}
            </span>
          </div>

          <div>
            <h2 style={sectionHeading}>
              <Layers style={{ color: '#64748b' }} size={16} />
              {tab === 'subsectors' ? 'Subsector' : 'Sector'} Performance Matrix
              <span style={{ fontSize: '11px', fontWeight: 400, color: '#4a5568', textTransform: 'none', letterSpacing: 0 }}>
                click a row to expand · click a period to sort
              </span>
            </h2>
            <PerfMatrix
              groups={groups}
              periods={periods}
              segmentDefs={segmentDefs}
              metric={metric}
              sortPeriod={sortPeriod}
              onSortPeriod={setSortPeriod}
              symbols={data?.symbols ?? {}}
              expanded={expanded}
              onExpand={setExpanded}
              labelHeader={tab === 'subsectors' ? 'Subsector' : 'Sector'}
            />
            <p style={{ margin: '8px 2px 0', fontSize: '11px', color: '#3d4a5f', fontFamily: MONO, lineHeight: 1.6 }}>
              1D / 1W / 1M are split into three back-to-back windows, most recent first (now, −1, −2), so you see the trajectory rather than just the endpoint.
              The &ldquo;now&rdquo; window is that period&apos;s trailing return, and sorting a split group sorts on it. Split cells omit the % sign to fit; hover for exact figures.
              <br />
              Returns are price-only, in each asset&apos;s listing currency. ETF marked * is a broad-sector stand-in, not a true thematic fund.
              {data?.benchmark?.asOf && ` · Prices as of ${data.benchmark.asOf}`}
            </p>
          </div>

          <div>
            <h2 style={{ ...sectionHeading, justifyContent: 'space-between' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Activity style={{ color: '#64748b' }} size={16} />
                Rotation — who is taking leadership
              </span>
              <button
                onClick={() => setShowRotation(v => !v)}
                style={{
                  fontSize: '11px', fontFamily: MONO, color: '#64748b', background: 'transparent',
                  border: '1px solid #1e2535', borderRadius: '5px', padding: '3px 9px', cursor: 'pointer',
                  boxShadow: 'none', textTransform: 'none', letterSpacing: 0,
                }}
              >
                {showRotation ? 'Hide' : 'Show'}
              </button>
            </h2>
            {showRotation && <RotationChart groups={groups} periods={periods} metric={metric} />}
          </div>
        </>
      )}

      {/* Subsector allocation + momentum (ported from Insights → Diversification) */}
      {tab === 'subsectors' && (
        <SubsectorAllocationPanel
          positions={positions}
          symbolSubsectors={symbolSubsectors}
          momentum20={momentum20}
          momentum5={momentum5}
          loadingMomentum={loadingMomentum}
        />
      )}

      {tab === 'stocks' && data && (
        <StocksTable
          symbols={data.symbols}
          periods={periods}
          benchmarkSymbol={data.benchmark?.symbol || 'SPY'}
        />
      )}
    </div>
  );
};

export default Market;
