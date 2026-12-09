import React from 'react';
import { useQuery } from 'react-query';
import axios from 'axios';
import { SectorContext, MarketDial } from '../utils/trimEngine';

const mono = "'IBM Plex Mono', 'Courier New', monospace";

/** The `market` block of `GET /api/market/regime`. */
export interface MarketState {
  /** -100 (bearish) to +100 (bullish). */
  score: number;
  label: string;
  /** Percent below the S&P 500's one-year high. */
  drawdownPct: number;
  /** 10% or more off that high — the conventional line. */
  inCorrection: boolean;
  return20dPct: number | null;
  vs200Pct?: number | null;
  /** Consecutive closes under its 50-day average. */
  daysBelow50?: number;
  /** Share of the eleven sector funds above their own 50-day. */
  breadthPct?: number | null;
  /** Latest VIX close. */
  vix?: number | null;
  vixRecentHigh?: number | null;
  /** The same scale, read off the sector funds of what you actually hold. */
  yours?: {
    score: number; label: string; holdings: number;
    funds: { etf: string; count: number; score: number }[];
  } | null;
  bySector?: Record<string, SectorContext>;
  /** Rates, stress and breadth beside the trend: how many are against buying. */
  dial?: MarketDial | null;
}

/** One request shared by the sidebar and the action board, via the query key. */
export function useMarketState(): MarketState | null {
  const { data } = useQuery(
    'market-state',
    async () => (await axios.get('/api/market/regime')).data,
    { staleTime: 30 * 60 * 1000, cacheTime: 60 * 60 * 1000, retry: 1 },
  );
  return data?.success && data.market ? (data.market as MarketState) : null;
}

/** Red through grey to green, by where the reading sits. Muted — it is context. */
const toneOf = (score: number | null | undefined) => (score == null ? '#4a5568'
  : score >= 50 ? '#22c55e'
  : score >= 15 ? '#86efac'
  : score > -15 ? '#94a3b8'
  : score > -50 ? '#fca5a5' : '#ef4444');

const toPos = (score: number) => Math.max(0, Math.min(100, (score + 100) / 2));

// ── VIX ─────────────────────────────────────────────────────────────────────
// Its own line, on the VIX's own numbers (10 to 50, low on the left), banded:
// under 16 calm, 16–20 normal, 20–30 elevated, 30–40 fear, 40+ panic.
const VIX_MIN = 10;
const VIX_MAX = 50;
const VIX_BANDS: { upTo: number; color: string; label: string }[] = [
  { upTo: 16, color: '#22c55e', label: 'Calm' },
  { upTo: 20, color: '#a3e635', label: 'Normal' },
  { upTo: 30, color: '#eab308', label: 'Elevated' },
  { upTo: 40, color: '#ef4444', label: 'Fear' },
  { upTo: Infinity, color: '#b91c1c', label: 'Panic' },
];
const vixBand = (v: number) => VIX_BANDS.find(b => v < b.upTo)!;
// Piecewise: each band gets an equal fifth of the line, so the narrow calm and
// normal bands stay readable next to the wide fear ones.
const VIX_EDGES = [VIX_MIN, 16, 20, 30, 40, VIX_MAX];
const vixPos = (v: number) => {
  const x = Math.max(VIX_MIN, Math.min(VIX_MAX, v));
  const i = VIX_EDGES.findIndex((_, k) => k < VIX_EDGES.length - 1 && x < VIX_EDGES[k + 1]);
  const seg = i < 0 ? VIX_EDGES.length - 2 : i; // x === VIX_MAX
  const [lo, hi] = [VIX_EDGES[seg], VIX_EDGES[seg + 1]];
  return ((seg + (x - lo) / (hi - lo)) / (VIX_EDGES.length - 1)) * 100;
};
const VIX_TICKS = [16, 20, 30, 40];

const VixGauge: React.FC<{ vix: number; recentHigh: number | null | undefined }> = ({ vix, recentHigh }) => {
  const band = vixBand(vix);
  // Hard stops, so each band reads as its own zone rather than a blend
  let prev = VIX_MIN;
  const stops = VIX_BANDS.map(b => {
    const from = vixPos(prev), to = vixPos(Math.min(b.upTo, VIX_MAX));
    prev = Math.min(b.upTo, VIX_MAX);
    return `${b.color} ${from}%, ${b.color} ${to}%`;
  }).join(', ');
  const showHigh = recentHigh != null && recentHigh - vix >= 0.5;

  return (
    <div
      title={`VIX ${vix.toFixed(1)}: ${band.label.toLowerCase()}.`
        + (recentHigh != null ? ` Ten-day high ${recentHigh.toFixed(1)}.` : '')
        + ' Bands: under 16 calm, 16–20 normal, 20–30 elevated, 30–40 fear, 40+ panic.'}
      style={{ marginTop: 12 }}
    >
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
        fontFamily: mono, fontSize: 11, fontWeight: 700, letterSpacing: '0.14em',
        color: '#4a5568', textTransform: 'uppercase', marginBottom: 10,
      }}>
        <span>VIX</span>
        <span style={{ letterSpacing: '0.08em', color: band.color, whiteSpace: 'nowrap' }}>
          {vix.toFixed(1)} · {band.label}
        </span>
      </div>
      <div style={{ position: 'relative', height: 12 }}>
        <div style={{
          position: 'absolute', left: 0, right: 0, top: 5, height: 2, borderRadius: 1,
          background: `linear-gradient(to right, ${stops})`, opacity: 0.6,
        }} />
        {VIX_TICKS.map(t => (
          <div key={t} style={{ position: 'absolute', left: `${vixPos(t)}%`, top: 3, width: 1, height: 6, background: '#334155' }} />
        ))}
        {/* ten-day high: a ring, like "your sectors" above */}
        {showHigh && (
          <div style={{
            position: 'absolute', top: 2, left: `calc(${vixPos(recentHigh!)}% - 4px)`,
            width: 8, height: 8, borderRadius: '50%', boxSizing: 'border-box',
            background: '#10141c', border: `1.5px solid ${vixBand(recentHigh!).color}`,
          }} />
        )}
        <div style={{
          position: 'absolute', top: 1, left: `calc(${vixPos(vix)}% - 5px)`,
          width: 10, height: 10, borderRadius: '50%', boxSizing: 'border-box',
          background: band.color, border: '2px solid #10141c', transition: 'left 0.3s',
        }} />
      </div>
      <div style={{ position: 'relative', height: 12, marginTop: 4, fontFamily: mono, fontSize: 9, color: '#4a5568' }}>
        {VIX_TICKS.map(t => (
          <span key={t} style={{ position: 'absolute', left: `${vixPos(t)}%`, transform: 'translateX(-50%)' }}>{t}</span>
        ))}
      </div>
      {showHigh && (
        <div style={{ marginTop: 4, fontFamily: mono, fontSize: 10, letterSpacing: '0.04em', color: '#94a3b8', whiteSpace: 'nowrap' }}>
          <span style={{ color: vixBand(recentHigh!).color }}>○</span> ten-day high · {recentHigh!.toFixed(1)}
        </div>
      )}
    </div>
  );
};
const signed = (v: number, d = 1) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;

/**
 * Where the market stands, as dots on a line.
 *
 * Deliberately not a number and not a colour: bearish on the left, bullish on
 * the right, and a grey dot somewhere between. It is context for every other
 * signal in the app, not a signal of its own — so it should be readable in a
 * glance and impossible to mistake for an instruction.
 *
 * Two dots, because "the market" and "your market" can be far apart: a
 * rotation out of one sector leaves the index near its high while a book
 * concentrated in that sector is in a correction. The solid dot is the S&P 500;
 * the ring is the sector funds of what you hold.
 */
const MarketStateGauge: React.FC = () => {
  const market = useMarketState();
  const yours = market?.yours ?? null;

  const title = market
    ? [
        `S&P 500: ${market.label} (${market.score >= 0 ? '+' : ''}${market.score} on a -100 to +100 scale).`,
        `${market.drawdownPct.toFixed(1)}% below its one-year high`
          + (market.return20dPct != null ? `, ${signed(market.return20dPct)} over 20 days` : '')
          + (market.daysBelow50 ? `, ${market.daysBelow50} closes under its 50-day` : '') + '.',
        market.breadthPct != null ? `${Math.round(market.breadthPct)}% of sector funds are above their 50-day.` : '',
        market.vixRecentHigh != null ? `VIX ten-day high ${market.vixRecentHigh.toFixed(1)}.` : '',
        yours
          ? `Your sectors: ${yours.label} (${yours.score >= 0 ? '+' : ''}${yours.score}), from ${yours.holdings} holdings — `
            + yours.funds.slice(0, 4).map(f => `${f.etf} ×${f.count}`).join(', ') + '.'
          : '',
        'Weights: trend 35, last 20 days 20, distance from high 15, breadth 15, VIX 15.',
      ].filter(Boolean).join(' ')
    : 'Market state not loaded yet';

  return (
    <div title={title} style={{ padding: '10px 16px 11px', borderBottom: '1px solid #1e2535', flexShrink: 0 }}>
      <div style={{
        display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
        fontFamily: mono, fontSize: 11, fontWeight: 700, letterSpacing: '0.14em',
        color: '#4a5568', textTransform: 'uppercase', marginBottom: 10,
      }}>
        <span>Market</span>
        <span style={{ fontWeight: 700, letterSpacing: '0.08em', color: toneOf(market?.score), whiteSpace: 'nowrap' }}>
          {market ? market.label : '—'}
        </span>
      </div>
      <div style={{ position: 'relative', height: 12 }}>
        {/* the line */}
        <div style={{
          position: 'absolute', left: 0, right: 0, top: 5, height: 2, borderRadius: 1,
          background: 'linear-gradient(to right, rgba(239,68,68,0.55), #1e2535 42%, #1e2535 58%, rgba(34,197,94,0.55))',
        }} />
        {/* the midpoint, so "neutral" is a place rather than a guess */}
        <div style={{ position: 'absolute', left: '50%', top: 2, width: 1, height: 8, background: '#334155' }} />
        {/* your sectors: a ring, drawn first so the market dot sits on top */}
        {yours && (
          <div style={{
            position: 'absolute', top: 2, left: `calc(${toPos(yours.score)}% - 4px)`,
            width: 8, height: 8, borderRadius: '50%', boxSizing: 'border-box',
            background: '#10141c', border: `1.5px solid ${toneOf(yours.score)}`, transition: 'left 0.3s',
          }} />
        )}
        {/* the market */}
        <div style={{
          position: 'absolute', top: 1, left: `calc(${toPos(market?.score ?? 0)}% - 5px)`,
          width: 10, height: 10, borderRadius: '50%', boxSizing: 'border-box',
          background: toneOf(market?.score), border: '2px solid #10141c',
          transition: 'left 0.3s',
        }} />
      </div>
      <div style={{
        display: 'flex', justifyContent: 'space-between', marginTop: 5,
        fontFamily: mono, fontSize: 10, letterSpacing: '0.1em', textTransform: 'uppercase',
      }}>
        <span style={{ color: 'rgba(239,68,68,0.75)' }}>Bearish</span>
        <span style={{ color: 'rgba(34,197,94,0.75)' }}>Bullish</span>
      </div>
      {yours && (
        <div style={{
          display: 'flex', flexDirection: 'column', gap: 3, marginTop: 8,
          fontFamily: mono, fontSize: 10, letterSpacing: '0.04em', color: '#94a3b8', whiteSpace: 'nowrap',
        }}>
          <span><span style={{ color: toneOf(market?.score) }}>●</span> S&amp;P 500 · <span style={{ color: toneOf(market?.score) }}>{market!.label.toLowerCase()}</span></span>
          <span><span style={{ color: toneOf(yours.score) }}>○</span> your sectors · <span style={{ color: toneOf(yours.score) }}>{yours.label.toLowerCase()}</span></span>
        </div>
      )}
      {market?.vix != null && <VixGauge vix={market.vix} recentHigh={market.vixRecentHigh} />}
    </div>
  );
};

export default MarketStateGauge;
