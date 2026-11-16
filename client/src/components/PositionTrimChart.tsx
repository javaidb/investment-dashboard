import React, { useMemo, useState } from 'react';
import { useQuery } from 'react-query';
import axios from 'axios';
import {
  ComposedChart, Line, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, ReferenceDot, ReferenceArea,
} from 'recharts';
import { PositionAction, RecentTrim, CorrectionStats, PastCorrection } from '../utils/trimEngine';
import PositionPriceChart from './PositionPriceChart';

const mono = "'IBM Plex Mono', 'Courier New', monospace";
const C = {
  card: '#10141c', inner: '#141820',
  border: '#1e2535', text: '#e2e8f0', sub: '#94a3b8', dim: '#4a5568', dimmer: '#334155',
  accent: '#00d4aa', a2: '#4f8fff',
  up: '#22c55e', down: '#ef4444', warn: '#f59e0b', orange: '#fb923c',
  // Total P&L: its own hue so it reads as a third thing rather than a faded
  // version of one of the two series that drive a trade.
  violet: '#a78bfa',
};

const money = (v: number) => `$${Math.round(v).toLocaleString('en-CA')}`;
const signed = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(0)}%`;

interface DailyRecord {
  date: string;
  shares: number;
  costBasis: number;
  marketValue: number;
  unrealizedPnL: number;
  realizedPnL: number;
  totalPnL: number;
  closePrice: number;
}

/**
 * Two panes, one header. Split so neither chart grew the section.
 *
 * `minHeight` is required, not cosmetic: ResponsiveContainer measures its
 * parent, and a flex child with `minHeight: 0` in an auto-height column
 * measures zero, so both charts render as a 17px sliver.
 */
const CHART_PAIR: React.CSSProperties = {
  display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, flex: 1, minHeight: 240,
};

/**
 * Ticks stepping outward from zero, so the flat line is always labelled.
 *
 * Recharts' default ticks are chosen to fit the data range and routinely skip
 * 0 — which is the one value on a P&L axis that has to be readable, since
 * everything above it is profit and everything below is loss. Steps are round
 * multiples anchored at 0, so 0 falls on a tick by construction whenever the
 * domain spans it (and the domain always does — see `lo`/`hi` below).
 */
export function pnlTicks(lo: number, hi: number, target = 6): number[] {
  const span = Math.max(hi - lo, 1);
  const rough = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= rough) ?? 10 * mag;
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
    const r = Math.round(v * 100) / 100;
    // `Math.ceil(-0.36) * 25` is -0, which would label the breakeven tick "-0%"
    ticks.push(r === 0 ? 0 : r);
  }
  if (!ticks.some(t => Math.abs(t) < 1e-9)) ticks.push(0);
  return ticks.sort((a, b) => a - b);
}

/** A ladder rung projected onto the P&L axis. */
export interface ChartRung {
  atGainPct: number;
  trimPct: number;
  /** Already booked — drawn faint, since it will not fire again. */
  taken: boolean;
  /** The one that is currently open and armed. */
  actionable: boolean;
}

interface Props {
  action: PositionAction;
  rungs: ChartRung[];
  recentTrim?: RecentTrim;
  /** Only offered for trims — the simulator models sells, not buys. */
  onApply?: (a: PositionAction) => void;
}

/** Drawn, not typed — a dash character is not a legible stand-in for a line. */
const Swatch: React.FC<{ kind: 'area' | 'line' | 'dash' | 'dot' | 'faint' | 'ring'; color: string }> = ({ kind, color }) => (
  <svg width="22" height="12" style={{ flexShrink: 0, marginTop: 1 }} aria-hidden>
    {kind === 'area' && <>
      <rect x="0" y="6" width="22" height="6" fill={color} fillOpacity={0.25} />
      <line x1="0" y1="6" x2="22" y2="6" stroke={color} strokeWidth="2.4" />
    </>}
    {kind === 'line' && <line x1="0" y1="6" x2="22" y2="6" stroke={color} strokeWidth="2.4" />}
    {kind === 'dash' && <line x1="0" y1="6" x2="22" y2="6" stroke={color} strokeWidth="2.4" strokeDasharray="5 3" />}
    {kind === 'faint' && <line x1="0" y1="6" x2="22" y2="6" stroke={color} strokeWidth="1.8" strokeOpacity={0.9} strokeDasharray="2 3" />}
    {kind === 'dot' && <circle cx="11" cy="6" r="4" fill={color} />}
    {kind === 'ring' && <circle cx="11" cy="6" r="3.5" fill="none" stroke={color} strokeWidth="2" />}
  </svg>
);

const LegendItem: React.FC<{
  swatch: React.ReactNode; name: string; note: string; dim?: boolean;
}> = ({ swatch, name, note, dim }) => (
  <span style={{ display: 'flex', gap: 7, alignItems: 'flex-start' }}>
    {swatch}
    <span style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <span style={{ fontFamily: mono, fontSize: 10, fontWeight: 700, color: dim ? C.dim : C.text, letterSpacing: '0.02em' }}>
        {name}
      </span>
      <span style={{ fontFamily: mono, fontSize: 9, color: C.dim }}>{note}</span>
    </span>
  </span>
);

const Stat: React.FC<{ label: string; value: string; color?: string }> = ({ label, value, color }) => (
  <div>
    <div style={{ fontFamily: mono, fontSize: 9, letterSpacing: '0.1em', color: C.dim, textTransform: 'uppercase' }}>{label}</div>
    <div style={{ fontFamily: mono, fontSize: 15, fontWeight: 700, color: color ?? C.text, marginTop: 3 }}>{value}</div>
  </div>
);

const ChartTooltip: React.FC<any> = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  const line = (v: number | null) => (v == null ? C.dim : v >= 0 ? C.up : C.down);
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, padding: '7px 9px', fontFamily: mono, fontSize: 10 }}>
      <div style={{ color: C.sub, marginBottom: 4 }}>{label}</div>
      <div style={{ color: line(p.totalPct) }}>
        total {p.totalPct == null ? '—' : signed(p.totalPct)} · {money(p.totalPnL)}
      </div>
      <div style={{ color: C.warn }}>
        unrealized {p.unrealPct == null ? '—' : signed(p.unrealPct)} · {money(p.unrealizedPnL)}
      </div>
      {p.realizedPnL !== 0 && <div style={{ color: C.dim }}>booked {money(p.realizedPnL)}</div>}
      <div style={{ color: C.a2 }}>{p.shares.toFixed(p.shares < 10 ? 2 : 1)} shares</div>
      <div style={{ color: C.dim }}>close {money(p.closePrice)}</div>
    </div>
  );
};

/**
 * One position's history, with the trim threshold drawn on it.
 *
 * P&L since first purchase on the left axis, share count on the right, and the
 * ladder rungs as horizontal lines — so "when do I trim, and by how much" is a
 * line the P&L curve either has or has not crossed, rather than a number in a
 * table. Rungs already booked are drawn faint: they will not fire again.
 */
/**
 * Two kinds of window, which is why ACTIVE is named differently from the others.
 *
 * 3M and 1Y are fixed lookbacks from the latest bar — the same span for every
 * position, so two holdings can be compared against each other. ACTIVE starts at
 * your first purchase instead, so its span is however long you have owned the
 * thing: the whole story of the hold, including anything exited and re-entered.
 */
type Range = '1M' | '3M' | '1Y' | '3Y' | 'ACTIVE';
const RANGE_DAYS: Record<Exclude<Range, 'ACTIVE'>, number> = {
  '1M': 31, '3M': 91, '1Y': 365, '3Y': 1095,
};
const RANGE_LABEL: Record<Range, string> = {
  '1M': '1M', '3M': '3M', '1Y': '1Y', '3Y': '3Y', 'ACTIVE': 'SINCE ACTIVE',
};
const RANGES = ['1M', '3M', '1Y', '3Y', 'ACTIVE'] as const;

const PositionTrimChart: React.FC<Props> = ({ action, rungs, recentTrim, onApply }) => {
  const { symbol } = action;
  // Nothing owned, so the P&L pane has nothing to say — the price pane is the
  // whole chart, and a missing P&L record is the expected state, not an error.
  const isEntry = action.direction === 'enter';
  // Three years by default: long enough to cover a full cycle of the position
  // rather than the current regime alone, and the same span on every row so two
  // holdings are comparable. Shorter windows are a click away.
  const [range, setRange] = useState<Range>('3Y');

  const { data, isLoading, isError } = useQuery(
    ['pnl-symbol', symbol],
    async () => (await axios.get(`/api/pnl/symbol/${encodeURIComponent(symbol)}`)).data,
    { staleTime: 5 * 60 * 1000, retry: 1 },
  );

  /**
   * Two P&L lines, because the rungs and the headline measure different things.
   * `totalPct` includes gains already banked; the ladder arms off `unrealPct`
   * alone (booking a gain is what retires a rung). Drawing only the total would
   * put the threshold lines in different units from the curve they gate.
   */
  const { data: priceData } = useQuery(
    ['price-series', symbol, data?.assetInfo?.type ?? 's'],
    async () => (await axios.get(`/api/pnl/price-series/${encodeURIComponent(symbol)}`, {
      params: { type: data?.assetInfo?.type ?? 's' },
    })).data,
    /*
     * Not gated on the P&L query. An entry candidate has never been held, so it
     * has no P&L record and that request 404s — waiting on it would leave the
     * one chart that matters for an entry, the price and its trend lines,
     * permanently blank. The type defaults to 's' and the key includes it, so
     * a held position still refetches once its real type arrives.
     */
    { staleTime: 15 * 60 * 1000, retry: 1 },
  );

  // Your actual fills, for the price pane — where you bought and sold against
  // the trend you were buying and selling into.
  const { data: tradesData } = useQuery(
    ['pnl-symbol-trades', symbol],
    async () => (await axios.get(`/api/pnl/symbol/${encodeURIComponent(symbol)}/trades`)).data,
    { staleTime: 5 * 60 * 1000, retry: 1 },
  );

  /**
   * One spine for both charts, built from price dates rather than P&L records.
   *
   * P&L cannot predate the purchase, but the price can — and clipping to the
   * holding period left a two-week-old position with twelve bars, which is
   * useless for judging where it sits against a 200-day average. So the market
   * data sets the timeline and the position data merges onto it; days before
   * you owned it get zero shares and null P&L, which the "not held" shading
   * already explains.
   *
   * Days after the last P&L record carry the last known position forward and
   * re-price it at that day's close — the cache is only rebuilt when you run
   * "Calculate / Update P&L", and treating an uncalculated day as zero shares
   * drew a live position falling off a cliff into "not held".
   */
  const series = useMemo(() => {
    const records: DailyRecord[] = [...(data?.dailyRecords ?? [])].sort((a, b) => (a.date < b.date ? -1 : 1));
    const byDate = new Map(records.map(r => [r.date, r]));
    const prices: { date: string; close: number; ema50: number | null; ema200: number | null }[] =
      priceData?.series ?? [];

    const seen: Record<string, true> = {};
    for (const p of prices) seen[p.date] = true;
    for (const r of records) seen[r.date] = true;
    const dates = Object.keys(seen).sort();
    if (dates.length === 0) return [];

    const last = dates[dates.length - 1];
    const firstHeld = records.length > 0 ? records[0].date : dates[0];
    // A fixed lookback is the only way a fresh position gets any trend context
    // at all — anchoring to the purchase date leaves a two-week hold with twelve
    // bars. ACTIVE anchors there deliberately, for the shape of the hold itself.
    const from = range === 'ACTIVE'
      ? firstHeld
      : new Date(Date.parse(`${last}T00:00:00Z`) - RANGE_DAYS[range] * 864e5).toISOString().slice(0, 10);

    const priceByDate = new Map(prices.map(p => [p.date, p]));
    const lastRecord = records.length > 0 ? records[records.length - 1] : null;

    /**
     * Re-price the last known position at a later day's close.
     *
     * Both sides are already CAD — the P&L cache stores converted values and
     * `/price-series` converts before it returns — so no rate is applied here.
     * Only valid while no trade has happened since; a trade would change the
     * share count and the cost basis, and neither is knowable from price alone.
     */
    const carryForward = (close: number | null): DailyRecord | null => {
      if (!lastRecord || close == null || lastRecord.shares < 1e-9) return null;
      const marketValue = lastRecord.shares * close;
      const unrealizedPnL = marketValue - lastRecord.costBasis;
      return {
        ...lastRecord,
        marketValue,
        unrealizedPnL,
        totalPnL: unrealizedPnL + lastRecord.realizedPnL,
        closePrice: close,
      };
    };

    return dates.filter(d => d >= from).map(d => {
      const px = priceByDate.get(d);
      // Past the last calculated day, hold the position and mark to market. A
      // stale P&L cache is a gap in the calculation, not a position that closed.
      const carried = lastRecord != null && d > lastRecord.date;
      const r = byDate.get(d) ?? (carried ? carryForward(px?.close ?? null) : undefined);
      return {
        date: d,
        carried: carried && !!r,
        shares: r?.shares ?? 0,
        unrealizedPnL: r?.unrealizedPnL ?? 0,
        totalPnL: r?.totalPnL ?? 0,
        realizedPnL: r?.realizedPnL ?? 0,
        totalPct: r && r.costBasis > 0 ? (r.totalPnL / r.costBasis) * 100 : null,
        unrealPct: r && r.costBasis > 0 ? (r.unrealizedPnL / r.costBasis) * 100 : null,
        marketValue: r?.marketValue ?? 0,
        closePrice: r?.closePrice ?? px?.close ?? 0,
        close: px?.close ?? null,
        ema50: px?.ema50 ?? null,
        ema200: px?.ema200 ?? null,
      };
    });
  }, [data, priceData, range]);

  /** Contiguous stretches where the position was closed, for shading. */
  const notHeld = useMemo(() => {
    // An entry candidate was never held, so shading the whole chart grey would
    // dim the only thing on it while saying something already obvious.
    if (isEntry) return [];
    const spans: { from: string; to: string }[] = [];
    let start: string | null = null;
    for (const s of series) {
      const flat = s.shares < 1e-9;
      if (flat && start === null) start = s.date;
      if (!flat && start !== null) { spans.push({ from: start, to: s.date }); start = null; }
    }
    if (start !== null) spans.push({ from: start, to: series[series.length - 1].date });
    // One bar of float dust is not a gap worth drawing
    return spans.filter(sp => sp.from !== sp.to);
  }, [series]);

  /**
   * Your fills, placed on the price line at the price you actually paid or got.
   *
   * Three things keep this from turning into confetti — some positions have 60+
   * trades, and weekly DCA would otherwise bury the price line under dots:
   *
   *  - Same day and same side collapse into one fill, weighted by amount. Two
   *    buys an hour apart are one decision, and the broker splitting them across
   *    fills is not information worth a second dot.
   *  - Only fills inside the visible window are drawn, and only on dates the
   *    chart actually plots — a trade on a non-trading day snaps to nothing.
   *  - Past MAX_MARKS the smallest are dropped, so a long history shows the
   *    trades that moved the position rather than every $50 top-up.
   *
   * Price comes from totalCAD / quantity rather than the trade's own `price`,
   * which is in the trade's currency — the axis is CAD, so a USD fill drawn at
   * its USD price would sit visibly off the line it is supposed to touch.
   */
  const tradeMarks = useMemo(() => {
    const trades: any[] = tradesData?.trades ?? [];
    if (trades.length === 0 || series.length === 0) return [];

    const onChart = new Set(series.map(s => s.date));
    const grouped = new Map<string, {
      date: string; action: 'buy' | 'sell'; quantity: number; amountCAD: number;
    }>();

    for (const t of trades) {
      const date = String(t.date).slice(0, 10);
      if (!onChart.has(date)) continue;
      const action = t.action === 'sell' ? 'sell' : 'buy';
      const amountCAD = Math.abs(Number(t.totalCAD ?? t.total ?? 0));
      const quantity = Math.abs(Number(t.quantity ?? 0));
      if (!(amountCAD > 0) || !(quantity > 0)) continue;

      const key = `${date}|${action}`;
      const prev = grouped.get(key);
      if (prev) {
        prev.quantity += quantity;
        prev.amountCAD += amountCAD;
      } else {
        grouped.set(key, { date, action, quantity, amountCAD });
      }
    }

    const MAX_MARKS = 24;
    const marks = Array.from(grouped.values())
      .sort((a, b) => b.amountCAD - a.amountCAD)
      .slice(0, MAX_MARKS);

    // Radius by amount, relative to the largest fill on screen. sqrt so the dot
    // scales by area rather than width — a 4x trade should look 4x, not 16x.
    const largest = Math.max(...marks.map(m => m.amountCAD), 1);
    return marks.map(m => ({
      ...m,
      price: m.amountCAD / m.quantity,
      r: 2.5 + 3.5 * Math.sqrt(m.amountCAD / largest),
    }));
  }, [tradesData, series]);

  // Sells you actually made, placed on the shares line — a sell is a change in
  // share count, so that is the curve it belongs on and the step down under
  // each marker is the same event.
  const sellMarks = useMemo(() => {
    if (!recentTrim?.events?.length || series.length === 0) return [];
    const byDate = new Map(series.map(s => [s.date, s]));
    return recentTrim.events
      .map(e => ({ ...e, point: byDate.get(e.date) }))
      .filter((e): e is typeof e & { point: NonNullable<typeof e.point> } => !!e.point);
  }, [recentTrim, series]);

  const maxShares = series.reduce((m, s) => Math.max(m, s.shares), 0);
  // Only the unrealized line scales this axis. Total P&L rides a hidden axis of
  // its own: it is context, and letting it stretch the axis the rungs live on
  // would move the thresholds for a number nothing here acts on.
  const pnlValues = series.map(s => s.unrealPct).filter((v): v is number => v != null);
  const totalValues = series.map(s => s.totalPnL).filter((v): v is number => v != null);
  const totalDomain: [number, number] = [
    Math.min(0, ...totalValues) * 1.1,
    Math.max(0, ...totalValues, 1) * 1.1,
  ];
  const rungValues = rungs.filter(r => !r.taken).map(r => r.atGainPct);
  // 0 is always inside the domain: it is the line separating profit from loss,
  // so it must be on the axis even for a position that has never been under it.
  const lo = Math.min(0, ...pnlValues);
  // Keep the next rung on screen even when the curve is nowhere near it yet,
  // but do not let a distant +200% rung flatten the actual history.
  const nextRung = rungValues.length > 0 ? Math.min(...rungValues) : null;
  const hi = Math.max(0, ...pnlValues, nextRung ?? 0, 5);
  const ticks = useMemo(() => pnlTicks(lo * 1.08, hi * 1.08), [lo, hi]);
  const domain: [number, number] = [ticks[0], ticks[ticks.length - 1]];

  /**
   * The correction this symbol is in, from the same response as the prices.
   *
   * Read here rather than passed down from the board so the swings are computed
   * off exactly the series being drawn — a ring can never sit off the line.
   */
  const correction: CorrectionStats['now'] | null =
    priceData?.correction?.eligible && priceData.correction.now?.inCorrection
      ? priceData.correction.now : null;
  const swings = correction?.swings ?? [];
  // Corrections that have already finished: what the model would have marked
  // at the time, on a name that shows nothing today because it recovered
  const pastCorrections: PastCorrection[] = priceData?.correction?.eligible ? (priceData.correction.past ?? []) : [];
  // Only while it is still overhead: once broken it is no longer a level
  const breakLevel = correction?.lastLowerHigh && !correction.brokeLowerHigh
    ? correction.lastLowerHigh.price : null;

  const latest = series.length > 0 ? series[series.length - 1] : null;
  const dir = action.direction;
  const accent = dir === 'sell' ? C.down : dir === 'trim' ? C.warn
    : dir === 'add' ? C.up : dir === 'enter' ? C.a2 : C.dim;
  // Waiting on a trigger: tinted by where it is headed, dashed like its row
  const lean = action.pending;
  const leanColor = lean === 'sell' ? C.down : lean === 'trim' ? C.warn : lean === 'add' ? C.up : null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* header: what to do, in one line */}
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 4 }}>
        <span style={{ fontFamily: mono, fontSize: 17, fontWeight: 700, color: C.text, letterSpacing: '0.02em' }}>{symbol}</span>
        <span style={{ fontFamily: mono, fontSize: 10, color: C.dim }}>{action.sector}</span>
        {dir !== 'hold' && (
          <span style={{ fontFamily: mono, fontSize: 11, fontWeight: 700, color: accent }}>
            {dir === 'sell' ? 'SELL' : dir === 'trim' ? 'TRIM' : dir === 'enter' ? 'ENTER' : 'ADD'}
            {action.amountCAD > 0 ? ` ${money(action.amountCAD)}` : ''}
            {/* An entry has no share count until you pick a size */}
            {!isEntry && ` · ${Math.abs(action.shares).toFixed(Math.abs(action.shares) < 10 ? 2 : 1)} sh`}
          </span>
        )}
        {action.suppressed && (
          <span style={{ fontFamily: mono, fontSize: 9, color: C.warn }}>
            {action.direction === 'add'
              ? `held back — added ${action.lastBuyDaysAgo ?? '?'}d ago`
              : `held back — trimmed ${recentTrim?.daysAgo ?? '?'}d ago`}
          </span>
        )}
        <span style={{ display: 'flex', gap: 6, alignItems: 'center', marginLeft: 'auto' }}>
          <span style={{ display: 'flex', border: `1px solid ${C.border}`, borderRadius: 3, overflow: 'hidden' }}>
            {RANGES.map(r => (
              <button
                key={r}
                onClick={() => setRange(r)}
                title={r === 'ACTIVE' ? 'From your first purchase' : `Last ${r} from the latest close`}
                style={{
                  fontFamily: mono, fontSize: 9, fontWeight: range === r ? 700 : 400,
                  letterSpacing: '0.06em', padding: '3px 9px', cursor: 'pointer', border: 'none',
                  color: range === r ? C.text : C.dim,
                  background: range === r ? 'rgba(148,163,184,0.16)' : 'transparent',
                  whiteSpace: 'nowrap',
                }}
              >
                {RANGE_LABEL[r]}
              </button>
            ))}
          </span>
          {onApply && (dir === 'trim' || dir === 'sell') && (
            <button
              onClick={() => onApply(action)}
              style={{ fontFamily: mono, fontSize: 9, fontWeight: 700, letterSpacing: '0.06em', color: C.accent, background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 3, padding: '3px 8px', cursor: 'pointer' }}
            >
              APPLY TO SIMULATOR
            </button>
          )}
        </span>
      </div>
      {/* The argument, spelled out — the row chip is the abbreviation of this */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        background: dir === 'hold' ? 'transparent' : `${accent}14`,
        border: leanColor
          ? `1px dashed ${leanColor}66`
          : `1px solid ${dir === 'hold' ? C.border : `${accent}44`}`,
        borderRadius: 4, padding: '6px 9px', marginBottom: 12,
      }}>
        <span style={{
          fontFamily: mono, fontSize: 9, fontWeight: 700, letterSpacing: '0.08em',
          color: leanColor ?? (dir === 'hold' ? C.dim : accent), whiteSpace: 'nowrap',
        }}>
          {lean ? `${action.near ? 'CLOSE TO' : 'LEANS'} ${lean.toUpperCase()} · ` : ''}{action.reasonTag}
        </span>
        {/* Separate facts when the row has them — a correction's state is six
            things, and one sentence made you parse all six to find the one you
            wanted. The last line is always the actionable one. */}
        {action.points?.length ? (
          <div style={{ flexBasis: '100%', display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 12, rowGap: 3 }}>
            {action.points.map((pt, i) => {
              // Coloured by what the line is about, not by the row: a hold can
              // carry both "becomes an add" and "becomes a trim".
              const tone = !pt.key ? C.text
                : /sell/i.test(pt.k) ? C.down
                : /trim/i.test(pt.k) ? C.warn
                : /add|enter/i.test(pt.k) ? (dir === 'enter' ? C.a2 : C.up)
                : C.sub;
              // One rule above the first actionable line, separating fact from call
              const ruled = !!pt.key && !action.points![i - 1]?.key;
              const edge: React.CSSProperties = {
                paddingTop: ruled ? 5 : 0, marginTop: ruled ? 3 : 0,
                borderTop: ruled ? `1px solid ${C.border}` : 'none',
              };
              return (
                <React.Fragment key={i}>
                  <span style={{
                    ...edge, fontFamily: mono, fontSize: 9, letterSpacing: '0.08em', textTransform: 'uppercase',
                    color: pt.key ? tone : C.dim, fontWeight: pt.key ? 700 : 400, whiteSpace: 'nowrap', lineHeight: '16px',
                  }}>
                    {pt.key ? '▸ ' : '· '}{pt.k}
                  </span>
                  <span style={{ ...edge, fontFamily: mono, fontSize: 11, color: tone, fontWeight: pt.key ? 700 : 400 }}>
                    {pt.v}
                  </span>
                </React.Fragment>
              );
            })}
          </div>
        ) : (
          <span style={{ fontFamily: mono, fontSize: 11, color: C.text }}>{action.label}</span>
        )}
      </div>

      <div style={{ display: 'flex', gap: 22, marginBottom: 10, flexWrap: 'wrap' }}>
        <Stat label="Position" value={money(action.currentValueCAD)} />
        <Stat label="Sleeve" value={`${action.currentPct.toFixed(1)}%`} />
        <Stat
          label="Unrealized %"
          value={action.unrealizedPnLPct == null ? '—' : signed(action.unrealizedPnLPct)}
          color={action.unrealizedPnLPct == null ? C.dim : action.unrealizedPnLPct >= 0 ? C.up : C.down}
        />
        {/* Dollars, and greyed: it is the running story, not the trigger */}
        <Stat
          label="Total P&L $"
          value={latest?.totalPnL == null ? '—' : money(latest.totalPnL)}
          color={C.violet}
        />
        {recentTrim && (
          <Stat label="Booked this hold" value={
            recentTrim.epoch.maxRealizedGainPct == null ? '—' : `max ${signed(recentTrim.epoch.maxRealizedGainPct)}`
          } />
        )}
      </div>

      <div style={CHART_PAIR}>
        {isLoading && !isEntry && <div style={{ fontFamily: mono, fontSize: 11, color: C.dim, padding: 20 }}>Loading {symbol} history…</div>}
        {/* Never held means no P&L by definition — not a missing cache */}
        {isError && !isEntry && <div style={{ fontFamily: mono, fontSize: 11, color: C.dim, padding: 20 }}>No P&L history cached for {symbol}. Run “Calculate / Update PnL”.</div>}
        {!isLoading && !isError && series.length === 0 && (
          <div style={{ fontFamily: mono, fontSize: 11, color: C.dim, padding: 20 }}>No records for {symbol}.</div>
        )}
        {series.length > 0 && (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={series} margin={{ top: 8, right: 46, bottom: 4, left: 4 }}>
              <defs>
                <linearGradient id="pnlFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={C.accent} stopOpacity={0.28} />
                  <stop offset="100%" stopColor={C.accent} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke={C.border} strokeDasharray="2 4" vertical={false} />
              <XAxis
                dataKey="date" tick={{ fill: C.sub, fontSize: 11, fontFamily: mono }}
                stroke={C.border} minTickGap={48}
                tickFormatter={(d: string) => d.slice(2, 7)}
              />
              <YAxis
                yAxisId="pnl" domain={domain} ticks={ticks}
                tick={{ fill: C.accent, fontSize: 11, fontFamily: mono }} stroke={C.border}
                tickFormatter={(v: number) => `${v === 0 ? '0' : v.toFixed(0)}%`} width={50}
              />
              <YAxis
                yAxisId="shares" orientation="right" domain={[0, Math.ceil(maxShares * 1.6)]}
                tick={{ fill: C.a2, fontSize: 11, fontFamily: mono }} stroke={C.border} width={44}
              />
              {/* Total P&L $ gets no axis: it is context, and an axis would
                  invite reading a trade off it */}
              <YAxis yAxisId="total" hide domain={totalDomain} />
              <Tooltip content={<ChartTooltip />} />

              {/* You owned none of it here — the P&L and share lines are absent
                  by fact, not by a gap in the data */}
              {notHeld.map(sp => (
                <ReferenceArea
                  key={sp.from} yAxisId="pnl" x1={sp.from} x2={sp.to}
                  fill={C.dimmer} fillOpacity={0.16} stroke="none"
                  label={{ value: 'not held', fill: C.dim, fontSize: 9, fontFamily: mono }}
                />
              ))}

              {/* Breakeven: the one line on this axis that always has to be visible */}
              <ReferenceLine
                yAxisId="pnl" y={0} stroke={C.sub} strokeWidth={1.25}
                label={{ value: 'breakeven', position: 'insideBottomLeft', fill: C.sub, fontSize: 10, fontFamily: mono }}
              />

              {/* The answer to "when, and by how much" — a line to cross. */}
              {rungs.map(r => (
                <ReferenceLine
                  key={r.atGainPct}
                  yAxisId="pnl"
                  y={r.atGainPct}
                  stroke={r.taken ? C.dimmer : r.actionable ? C.down : C.warn}
                  strokeDasharray={r.actionable ? undefined : '4 4'}
                  strokeWidth={r.actionable ? 2 : 1}
                  label={{
                    value: r.taken
                      ? `+${r.atGainPct}% booked`
                      : `+${r.atGainPct}% → trim ${r.trimPct}% (${money(action.currentValueCAD * r.trimPct / 100)})`,
                    position: 'insideTopLeft',
                    fill: r.taken ? C.dimmer : r.actionable ? C.down : C.warn,
                    fontSize: 10,
                    fontWeight: 700,
                    fontFamily: mono,
                  }}
                />
              ))}

              {/* Context only — thin, grey, on its own hidden axis, drawn first
                  so it sits behind the two series that actually drive a trade */}
              {/* isAnimationActive={false} is load-bearing, not a preference:
                  recharts animates a line in by overwriting strokeDasharray with
                  "0px, <length>px" and, on a dashed series, never restores it —
                  a zero-length dash draws nothing, so the line is invisible. */}
              <Line
                yAxisId="total" type="monotone" dataKey="totalPnL"
                stroke={C.violet} strokeWidth={1.6} strokeOpacity={0.9} strokeDasharray="2 3"
                dot={false} connectNulls={false} isAnimationActive={false} name="Total P&L $"
              />

              {/* Actioned on: the rungs are drawn against this line */}
              <Area
                yAxisId="pnl" type="monotone" dataKey="unrealPct"
                stroke={C.accent} strokeWidth={2.2} fill="url(#pnlFill)" dot={false}
                connectNulls={false} isAnimationActive={false} name="Unrealized P&L %"
              />
              {/* Actioned on: a trim is a change to this */}
              <Line
                yAxisId="shares" type="stepAfter" dataKey="shares"
                stroke={C.a2} strokeWidth={2} strokeDasharray="5 3" dot={false}
                isAnimationActive={false} name="Shares"
              />

              {/* Without an axis the grey line has no scale, so its latest value
                  is written on its own end point. Enough to read the shape and
                  where it landed; not enough to invite trading off it. */}
              {latest?.totalPnL != null && (
                <ReferenceDot
                  yAxisId="total" x={latest.date} y={latest.totalPnL}
                  r={3} fill={C.violet} stroke={C.card} strokeWidth={1}
                  label={{
                    value: `total ${money(latest.totalPnL)}`,
                    position: 'left',
                    fill: C.violet,
                    fontSize: 10,
                    fontWeight: 700,
                    fontFamily: mono,
                  }}
                />
              )}

              {/* Sells you made, sitting on the share line they stepped down */}
              {sellMarks.map(m => (
                <ReferenceDot
                  key={m.date}
                  yAxisId="shares" x={m.date} y={m.point.shares}
                  r={m.pctOfPosition >= 25 ? 5 : m.pctOfPosition >= 10 ? 4 : 3}
                  fill={C.orange} stroke={C.card} strokeWidth={1.25}
                  label={m.pctOfPosition >= 10 ? {
                    value: `sold ${m.pctOfPosition.toFixed(0)}%`,
                    position: 'top',
                    fill: C.orange,
                    fontSize: 10,
                    fontWeight: 700,
                    fontFamily: mono,
                  } : undefined}
                />
              ))}
            </ComposedChart>
          </ResponsiveContainer>
        )}

        {series.length > 0 && (
          <PositionPriceChart series={series} notHeld={notHeld} trades={tradeMarks} swings={swings} breakLevel={breakLevel} past={pastCorrections} />
        )}
      </div>

      {/* Legend mirrors the split: what each pane is showing, under it */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <LegendItem swatch={<Swatch kind="area" color={C.accent} />} name="Unrealized P&L %" note="left axis — what the rungs measure" />
          <LegendItem swatch={<Swatch kind="dash" color={C.a2} />} name="Shares held" note="right axis — what a trim changes" />
          {sellMarks.length > 0 && (
            <LegendItem swatch={<Swatch kind="dot" color={C.orange} />} name="A sell you made" note="dot size = share of position sold" />
          )}
          {rungs.some(r => !r.taken) && (
            <LegendItem swatch={<Swatch kind="line" color={C.down} />} name="Trim threshold" note="cross it and the rung fires" />
          )}
          <LegendItem swatch={<Swatch kind="faint" color={C.violet} />} name="Total P&L $" note="realized + unrealized — context, not a trigger" />
        </div>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <LegendItem swatch={<Swatch kind="line" color={C.text} />} name="Close" note="CAD, right axis" />
          <LegendItem swatch={<Swatch kind="line" color={C.warn} />} name="EMA 50" note="the near trend" />
          <LegendItem swatch={<Swatch kind="dash" color={C.a2} />} name="EMA 200" note="the long trend" />
          {tradeMarks.some(t => t.action === 'buy') && (
            <LegendItem swatch={<Swatch kind="dot" color={C.up} />} name="Your buys" note="at the price you paid · size = $" />
          )}
          {tradeMarks.some(t => t.action === 'sell') && (
            <LegendItem swatch={<Swatch kind="dot" color={C.down} />} name="Your sells" note="at the price you got · size = $" />
          )}
          {swings.some(s => s.type === 'low') && (
            <LegendItem swatch={<Swatch kind="ring" color={C.accent} />} name="Confirmed low" note="L1, L2… a leg down · HL a retest that held" />
          )}
          {pastCorrections.some(pc => series.some(s => s.date >= pc.peakDate && s.date <= pc.endDate)) && (
            <LegendItem swatch={<Swatch kind="ring" color={C.dim} />} name="Past correction" note="shaded · what would have been marked then, with how deep it went" />
          )}
          {swings.some(s => s.type === 'high') && (
            <LegendItem swatch={<Swatch kind="ring" color={C.orange} />} name="Lower high" note="LH · a close above the last one releases the final tranche" />
          )}
        </div>
      </div>
      <div style={{ fontFamily: mono, fontSize: 9, color: C.dimmer, marginTop: 6 }}>
        close-of-day — today's live price is not in either series. EMAs run off full price history, so they are correct from the first day you held it.
      </div>
    </div>
  );
};

export default PositionTrimChart;
