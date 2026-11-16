import React from 'react';
import {
  ComposedChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  ReferenceArea, ReferenceDot, ReferenceLine,
} from 'recharts';
import { CorrectionSwing, PastCorrection } from '../utils/trimEngine';

const mono = "'IBM Plex Mono', 'Courier New', monospace";
const C = {
  card: '#10141c', border: '#1e2535', text: '#e2e8f0', sub: '#94a3b8',
  dim: '#4a5568', dimmer: '#334155',
  accent: '#00d4aa', a2: '#4f8fff', warn: '#f59e0b',
  up: '#22c55e', down: '#ef4444', orange: '#fb923c',
};

const money = (v: number) =>
  `$${Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-CA') : v.toFixed(2)}`;

/** Rows off the shared spine built in PositionTrimChart — never fetched here. */
export interface PricePoint {
  date: string;
  close: number | null;
  ema50: number | null;
  ema200: number | null;
}

/** One day's fills on one side, already collapsed and sized by the parent. */
export interface TradeMark {
  date: string;
  action: 'buy' | 'sell';
  quantity: number;
  amountCAD: number;
  /** CAD price actually paid or received — what the dot sits at. */
  price: number;
  r: number;
}

interface Props {
  series: PricePoint[];
  /** Stretches where the position was not held, shaded so the gap reads. */
  notHeld?: { from: string; to: string }[];
  /** Buys and sells, drawn at the price they filled at. */
  trades?: TradeMark[];
  /** The correction it is in, if any: its peak, confirmed lows and lower highs. */
  swings?: CorrectionSwing[];
  /** Still unbroken — the close above it is what releases the last tranche. */
  breakLevel?: number | null;
  /** Corrections that have finished, drawn muted behind the live one. */
  past?: PastCorrection[];
}

const swingLabel = (s: CorrectionSwing) =>
  s.type === 'peak' ? 'peak' : s.type === 'high' ? 'LH' : s.leg != null ? `L${s.leg}` : 'HL';
const swingColor = (s: CorrectionSwing) =>
  s.type === 'peak' ? C.sub : s.type === 'high' ? C.orange : C.accent;

const PriceTooltip: React.FC<any> = ({ active, payload, label, trades = [], swings = [], pastSpans = [] }) => {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  const fills: TradeMark[] = trades.filter((t: TradeMark) => t.date === label);
  const swing: CorrectionSwing | undefined = swings.find((s: CorrectionSwing) => s.date === label);
  // Inside a finished correction: say so, and how it went
  const span = pastSpans.find((p: any) => label >= p.pc.peakDate && label <= p.pc.endDate);
  const pastSwing: CorrectionSwing | undefined = span?.pc.swings.find((s: CorrectionSwing) => s.date === label);
  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 4, padding: '7px 9px', fontFamily: mono, fontSize: 10 }}>
      <div style={{ color: C.sub, marginBottom: 4 }}>{label}</div>
      {p.close != null && <div style={{ color: C.text }}>close {money(p.close)}</div>}
      {p.ema50 != null && <div style={{ color: C.warn }}>EMA 50 {money(p.ema50)}</div>}
      {p.ema200 != null && <div style={{ color: C.a2 }}>EMA 200 {money(p.ema200)}</div>}
      {/* The dot says a trade happened; the numbers say how much */}
      {fills.map(t => (
        <div key={t.action} style={{ color: t.action === 'buy' ? C.up : C.down, marginTop: 3 }}>
          {t.action === 'buy' ? 'bought' : 'sold'} {t.quantity.toFixed(t.quantity < 10 ? 2 : 1)} @ {money(t.price)}
          {' · '}{money(t.amountCAD)}
        </div>
      ))}
      {span && (
        <div style={{ color: C.sub, marginTop: 3 }}>
          past correction: {span.pc.depthPct.toFixed(0)}% deep, {span.pc.legs} leg{span.pc.legs === 1 ? '' : 's'},
          {' '}{span.pc.endReason === 'recovered' ? `recovered by ${span.pc.endDate}` : `low held to ${span.pc.endDate}`}
          {label === span.pc.flaggedDate ? ' · first flagged here' : ''}
          {pastSwing ? ` · ${pastSwing.type === 'peak' ? 'peak' : pastSwing.type === 'high' ? 'lower high' : pastSwing.leg != null ? `leg ${pastSwing.leg} low` : 'higher low'}` : ''}
        </div>
      )}
      {/* A low is only a low from the day it was confirmed — so say which day */}
      {swing && (
        <div style={{ color: swingColor(swing), marginTop: 3 }}>
          {swing.type === 'peak' ? 'correction peak'
            : swing.type === 'high' ? 'lower high'
            : swing.leg != null ? `leg ${swing.leg} low` : 'higher low (retest held)'}
          {swing.confirmedDate ? ` · confirmed ${swing.confirmedDate}` : ''}
        </div>
      )}
    </div>
  );
};

/**
 * Price against its own trend, with the value of the stake underneath.
 *
 * The EMAs come from the server already in CAD and already seeded off the full
 * price history — which predates ownership. Computing them from the P&L
 * records instead would mean a 200-day average built from however many days
 * you happened to have held the thing.
 */
const PositionPriceChart: React.FC<Props> = ({ series, notHeld = [], trades = [], swings = [], breakLevel, past = [] }) => {
  // The x axis is categorical, so a swing dated before the window has nowhere
  // to sit — it is dropped rather than pinned to the left edge at a wrong date.
  const onChart = new Set(series.map(s => s.date));
  const visibleSwings = swings.filter(s => onChart.has(s.date));
  const lastHigh = [...swings].reverse().find(s => s.type === 'high');

  /**
   * Finished corrections that overlap the window, each clipped to it.
   *
   * The axis is categorical, so a span needs two dates that are actually
   * plotted: the first bar at or after its peak and the last at or before its
   * end. A correction that began before the window still shows — from the left
   * edge — because "it was already in one" is the useful thing to see there.
   */
  const first = series[0]?.date ?? '';
  const last = series[series.length - 1]?.date ?? '';
  const pastSpans = past
    .filter(pc => pc.endDate >= first && pc.peakDate <= last)
    .map(pc => {
      const from = series.find(s => s.date >= pc.peakDate)?.date ?? first;
      let to = last;
      for (let i = series.length - 1; i >= 0; i--) if (series[i].date <= pc.endDate) { to = series[i].date; break; }
      return { pc, from, to, flagged: onChart.has(pc.flaggedDate) ? pc.flaggedDate : null };
    })
    .filter(sp => sp.from < sp.to);
  const pastSwings = pastSpans.flatMap(sp => sp.pc.swings.filter(s => onChart.has(s.date)));
  // Fill prices count toward the domain: a buy below every plotted close — the
  // usual case for a position bought before the window — would otherwise be
  // clipped to the axis edge and drawn at a price you never paid.
  const prices = series.flatMap(s =>
    [s.close, s.ema50, s.ema200].filter((v): v is number => v != null))
    .concat(trades.map(t => t.price));
  const hasEma200 = series.some(s => s.ema200 != null);

  if (series.length === 0) {
    return <div style={{ fontFamily: mono, fontSize: 11, color: C.dim, padding: 20 }}>No price history.</div>;
  }

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      {/* A missing line should say why rather than just not be there */}
      {!hasEma200 && (
        <div style={{
          position: 'absolute', top: 4, left: 52, zIndex: 1,
          fontFamily: mono, fontSize: 9, color: C.dimmer, pointerEvents: 'none',
        }}>
          under 200 days of price history — no EMA 200
        </div>
      )}
      <ResponsiveContainer width="100%" height="100%">
      <ComposedChart data={series} margin={{ top: 8, right: 8, bottom: 4, left: 4 }}>
        <CartesianGrid stroke={C.border} strokeDasharray="2 4" vertical={false} />
        <XAxis
          dataKey="date" tick={{ fill: C.sub, fontSize: 11, fontFamily: mono }}
          stroke={C.border} minTickGap={48}
          tickFormatter={(d: string) => d.slice(2, 7)}
        />
        {/* Empty left gutter, same width as the P&L chart's labelled axis, so
            the two plot areas line up and every label sits on an outside edge. */}
        <YAxis yAxisId="blank" orientation="left" tick={false} axisLine={false} width={50} />
        {/* Price is not anchored at zero: this axis is about the trend, and a
            zero baseline would flatten every move that matters. */}
        <YAxis
          yAxisId="price" orientation="right"
          domain={prices.length ? [
            (Math.min(...prices) * 0.97),
            (Math.max(...prices) * 1.03),
          ] : [0, 1]}
          tick={{ fill: C.text, fontSize: 11, fontFamily: mono }} stroke={C.border}
          tickFormatter={(v: number) => (v >= 1000 ? `${Math.round(v / 1000)}k` : v.toFixed(0))}
          width={46}
        />
        <Tooltip content={<PriceTooltip trades={trades} swings={visibleSwings} pastSpans={pastSpans} />} />

        {/* Price keeps moving whether or not you own it — the shading is what
            makes a flat market value here read as "out", not as a data hole */}
        {notHeld.map(sp => (
          <ReferenceArea
            key={sp.from} yAxisId="price" x1={sp.from} x2={sp.to}
            fill="#334155" fillOpacity={0.16} stroke="none"
            label={{ value: 'not held', fill: C.dim, fontSize: 9, fontFamily: mono }}
          />
        ))}

        {/* Finished corrections: a faint band from peak to recovery, labelled
            with how deep it went. Behind everything, so it reads as history. */}
        {pastSpans.map(sp => (
          <ReferenceArea
            key={`past-${sp.pc.peakDate}`} yAxisId="price" x1={sp.from} x2={sp.to}
            fill={C.accent} fillOpacity={0.05} stroke={C.accent} strokeOpacity={0.18} strokeDasharray="2 4"
            label={{ value: `-${sp.pc.depthPct.toFixed(0)}%`, position: 'insideTop', fill: C.dim, fontSize: 9, fontWeight: 700, fontFamily: mono }}
          />
        ))}
        {/* The day it would first have been flagged */}
        {pastSpans.filter(sp => sp.flagged).map(sp => (
          <ReferenceLine
            key={`flag-${sp.pc.peakDate}`} yAxisId="price" x={sp.flagged as string}
            stroke={C.accent} strokeOpacity={0.35} strokeDasharray="2 3"
          />
        ))}

        <Line
          yAxisId="price" type="monotone" dataKey="close"
          stroke={C.text} strokeWidth={1.6} dot={false} connectNulls
          isAnimationActive={false} name="Close"
        />
        <Line
          yAxisId="price" type="monotone" dataKey="ema50"
          stroke={C.warn} strokeWidth={1.6} dot={false} connectNulls
          isAnimationActive={false} name="EMA 50"
        />
        <Line
          yAxisId="price" type="monotone" dataKey="ema200"
          stroke={C.a2} strokeWidth={1.6} strokeDasharray="6 3" dot={false} connectNulls
          isAnimationActive={false} name="EMA 200"
        />

        {/* The level a close above releases the last tranche at. Runs from the
            lower high that set it to today, so it reads as "still overhead". */}
        {breakLevel != null && lastHigh && series.length > 0 && (
          <ReferenceLine
            yAxisId="price"
            segment={[
              { x: onChart.has(lastHigh.date) ? lastHigh.date : series[0].date, y: breakLevel },
              { x: series[series.length - 1].date, y: breakLevel },
            ]}
            stroke={C.orange} strokeWidth={1.2} strokeDasharray="3 3"
            label={{ value: `break ${money(breakLevel)}`, position: 'insideTopRight', fill: C.orange, fontSize: 9, fontWeight: 700, fontFamily: mono }}
          />
        )}

        {/* Past corrections' swings: the same rings, smaller and dimmer, so the
            live correction is still the one the eye lands on */}
        {pastSwings.map(s => (
          <ReferenceDot
            key={`past-${s.type}-${s.date}`}
            yAxisId="price" x={s.date} y={s.price} r={3}
            fill={C.card} stroke={swingColor(s)} strokeWidth={1.5} strokeOpacity={0.55}
            label={{
              value: swingLabel(s), position: s.type === 'low' ? 'bottom' : 'top',
              fill: swingColor(s), fillOpacity: 0.6, fontSize: 8, fontFamily: mono,
            }}
          />
        ))}

        {/* The correction's swings: hollow rings, so they never read as fills.
            Lows are labelled underneath and highs above, clear of the line. */}
        {visibleSwings.map(s => (
          <ReferenceDot
            key={`${s.type}-${s.date}`}
            yAxisId="price" x={s.date} y={s.price} r={4.5}
            fill={C.card} stroke={swingColor(s)} strokeWidth={2}
            label={{
              value: swingLabel(s), position: s.type === 'low' ? 'bottom' : 'top',
              fill: swingColor(s), fontSize: 9, fontWeight: 700, fontFamily: mono,
            }}
          />
        ))}

        {/* Your fills, at the price they filled at. Drawn last so they sit above
            the lines, and outlined in the card colour so a dot on top of the
            close line still reads as a dot rather than a bulge in the line. */}
        {trades.map(t => (
          <ReferenceDot
            key={`${t.date}-${t.action}`}
            yAxisId="price" x={t.date} y={t.price} r={t.r}
            fill={t.action === 'buy' ? C.up : C.down}
            fillOpacity={0.85}
            stroke={C.card} strokeWidth={1.25}
          />
        ))}
      </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
};

export default PositionPriceChart;
