import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import { BarChart2, Play, RefreshCw, AlertTriangle, CheckCircle, Clock, XCircle, Info, X, TrendingUp, TrendingDown, Minus, Filter, Layers, BarChart, AlertCircle } from 'lucide-react';

const mono = "'IBM Plex Mono', 'Courier New', monospace";

// ── Types ────────────────────────────────────────────────────────────────────

interface HorizonResult {
  n: number;
  n_baseline: number;
  insufficient_data: boolean;
  mean_signal: number | null;
  mean_baseline: number | null;
  excess_return: number | null;
  p_value: number | null;
  q_value: number | null;
  cohens_d: number | null;
  ci_lower: number | null;
  ci_upper: number | null;
  significant: boolean;
}

interface Scorecard {
  signal_id: string;
  description: string;
  category: string;
  asset_class: string;
  regime: string;
  horizons: { [key: string]: HorizonResult | null };
}

interface Metadata {
  generated_at: string;
  elapsed_seconds: number;
  n_tickers: { us_equity: number; canadian: number; crypto: number };
  survivorship_bias_warning: boolean;
  data_source: string;
  horizons_days: number[];
  fdr_method: string;
  fdr_threshold: number;
  min_events_per_cell: number;
}

interface ScorecardsResponse {
  metadata: Metadata;
  scorecards: Scorecard[];
  filters: { asset_class: string; regime: string };
}

interface Status {
  state: 'idle' | 'running' | 'complete' | 'error';
  progress: number;
  total: number;
  current_ticker: string | null;
  started_at: number | null;
  finished_at: number | null;
  elapsed_seconds: number | null;
  error: string | null;
}

interface Health {
  status: string;
  has_scorecards: boolean;
  generated_at: string | null;
  n_tickers: { us_equity: number; canadian: number; crypto: number } | null;
}

// ── Constants ────────────────────────────────────────────────────────────────

const HORIZONS = ['5d', '10d', '20d', '60d'];
const HORIZON_LABELS: Record<string, string> = {
  '5d': '5-day', '10d': '10-day', '20d': '20-day', '60d': '60-day',
};
const ASSET_CLASSES = ['all', 'us_equity', 'canadian', 'crypto'];
const ASSET_CLASS_LABELS: Record<string, string> = {
  all: 'All', us_equity: 'US Equity', canadian: 'Canadian', crypto: 'Crypto',
};
const REGIMES = ['ALL', 'BULL', 'BEAR', 'RECOVERING', 'CORRECTING'];
const CATEGORY_ORDER = ['momentum', 'volume', 'trend', 'composite'];
const CATEGORY_COLORS: Record<string, string> = {
  momentum: '#f59e0b',
  volume: '#4f8fff',
  trend: '#00d4aa',
  composite: '#a78bfa',
};

// ── Cell rendering ───────────────────────────────────────────────────────────

function cellBg(result: HorizonResult | null | undefined): string {
  if (!result || result.insufficient_data) return 'rgba(255,255,255,0.02)';
  if (result.excess_return === null) return 'rgba(255,255,255,0.02)';
  const ex = result.excess_return;
  const sig = result.significant;
  if (sig) {
    if (ex > 0) return 'rgba(34,197,94,0.14)';
    return 'rgba(239,68,68,0.14)';
  }
  if (ex > 0) return 'rgba(34,197,94,0.05)';
  if (ex < 0) return 'rgba(239,68,68,0.05)';
  return 'rgba(255,255,255,0.02)';
}

function cellColor(result: HorizonResult | null | undefined): string {
  if (!result || result.insufficient_data || result.excess_return === null) return '#4a5568';
  const ex = result.excess_return;
  const sig = result.significant;
  if (sig) return ex > 0 ? '#4ade80' : '#f87171';
  return ex > 0 ? '#86efac' : (ex < 0 ? '#fca5a5' : '#94a3b8');
}

function fmt(v: number | null, decimals = 2): string {
  if (v === null || v === undefined) return '—';
  return (v >= 0 ? '+' : '') + v.toFixed(decimals) + '%';
}

function fmtN(n: number | null): string {
  if (n === null || n === undefined) return '—';
  return n.toLocaleString();
}

function SigBadge({ result }: { result: HorizonResult | null | undefined }) {
  if (!result || result.insufficient_data || result.q_value === null) return null;
  if (result.significant) {
    return (
      <span style={{ fontSize: '9px', color: '#4ade80', fontWeight: 700, letterSpacing: '0.05em' }}>
        ★
      </span>
    );
  }
  return (
    <span style={{ fontSize: '9px', color: '#4a5568' }}>·</span>
  );
}

function HorizonCell({ result, selected }: { result: HorizonResult | null | undefined; selected: boolean }) {
  const bg = cellBg(result);
  const color = cellColor(result);
  const borderColor = result?.significant ? (
    result.excess_return! > 0 ? 'rgba(34,197,94,0.4)' : 'rgba(239,68,68,0.4)'
  ) : '#1e2535';

  return (
    <td style={{
      padding: '6px 8px',
      textAlign: 'center',
      background: bg,
      border: `1px solid ${selected ? '#00d4aa40' : '#1e2535'}`,
      verticalAlign: 'top',
      minWidth: '90px',
    }}>
      {!result || result.insufficient_data ? (
        <span style={{ fontFamily: mono, fontSize: '10px', color: '#2a3445' }}>
          {result ? `N=${result.n}<15` : '—'}
        </span>
      ) : result.excess_return === null ? (
        <span style={{ fontFamily: mono, fontSize: '10px', color: '#2a3445' }}>—</span>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '3px' }}>
            <span style={{ fontFamily: mono, fontSize: '13px', fontWeight: 700, color }}>
              {fmt(result.excess_return)}
            </span>
            <SigBadge result={result} />
          </div>
          <div style={{ fontFamily: mono, fontSize: '9px', color: '#4a5568', marginTop: '2px' }}>
            N={fmtN(result.n)}
            {result.q_value !== null && (
              <span style={{ marginLeft: '4px', color: result.significant ? '#4ade80' : '#4a5568' }}>
                q={result.q_value.toFixed(2)}
              </span>
            )}
          </div>
          {result.cohens_d !== null && (() => {
            const d = result.cohens_d!;
            const dColor = d >= 0.5 ? '#f87171' : d >= 0.35 ? '#4ade80' : d >= 0.2 ? '#f59e0b' : '#4a5568';
            return (
              <div style={{
                display: 'inline-block', marginTop: '4px',
                fontFamily: mono, fontSize: '10px', fontWeight: 700,
                padding: '1px 5px', borderRadius: '3px',
                color: dColor,
                background: `${dColor}18`,
                border: `1px solid ${dColor}35`,
              }}>
                d={d.toFixed(2)}
              </div>
            );
          })()}
        </>
      )}
    </td>
  );
}

// ── How-to-read infographic modal ────────────────────────────────────────────

function HowToReadModal({ onClose }: { onClose: () => void }) {
  // Close on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onClose]);

  const Section = ({ icon, title, color, children }: { icon: React.ReactNode; title: string; color: string; children: React.ReactNode }) => (
    <div style={{ marginBottom: '28px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
        <div style={{ color, flexShrink: 0 }}>{icon}</div>
        <span style={{ fontFamily: mono, fontSize: '12px', fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase' as const, color }}>{title}</span>
      </div>
      {children}
    </div>
  );

  const Pill = ({ label, bg, color, border }: { label: string; bg: string; color: string; border: string }) => (
    <span style={{ fontFamily: mono, fontSize: '10px', fontWeight: 700, padding: '2px 8px', borderRadius: '3px', background: bg, color, border: `1px solid ${border}`, whiteSpace: 'nowrap' as const }}>{label}</span>
  );

  // Mini demo scorecard cell
  const DemoCell = ({ excess, sig, n, d, label }: { excess: string; sig: boolean; n: number; d: string; label: string }) => {
    const pos = excess.startsWith('+');
    const bg = sig ? (pos ? 'rgba(34,197,94,0.14)' : 'rgba(239,68,68,0.14)') : (pos ? 'rgba(34,197,94,0.05)' : 'rgba(239,68,68,0.05)');
    const color = sig ? (pos ? '#4ade80' : '#f87171') : (pos ? '#86efac' : '#fca5a5');
    return (
      <div style={{ display: 'flex', flexDirection: 'column' as const, gap: '2px' }}>
        <div style={{ fontSize: '9px', fontFamily: mono, color: '#4a5568', textAlign: 'center' as const, marginBottom: '3px' }}>{label}</div>
        <div style={{ background: bg, border: `1px solid ${color}40`, borderRadius: '4px', padding: '8px 12px', textAlign: 'center' as const, minWidth: '80px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px' }}>
            <span style={{ fontFamily: mono, fontSize: '14px', fontWeight: 700, color }}>{excess}</span>
            {sig && <span style={{ fontSize: '11px', color: '#4ade80' }}>★</span>}
          </div>
          <div style={{ fontFamily: mono, fontSize: '9px', color: '#4a5568', marginTop: '2px' }}>N={n} · d={d}</div>
        </div>
      </div>
    );
  };

  const Row = ({ label, desc, verdict, verdictColor }: { label: string; desc: string; verdict: string; verdictColor: string }) => (
    <tr style={{ borderBottom: '1px solid #1e2535' }}>
      <td style={{ padding: '7px 10px', fontFamily: mono, fontSize: '11px', color: '#94a3b8', whiteSpace: 'nowrap' as const }}>{label}</td>
      <td style={{ padding: '7px 10px', fontFamily: mono, fontSize: '11px', color: '#64748b' }}>{desc}</td>
      <td style={{ padding: '7px 10px', fontFamily: mono, fontSize: '11px', fontWeight: 700, color: verdictColor, whiteSpace: 'nowrap' as const }}>{verdict}</td>
    </tr>
  );

  return (
    <div
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 1000,
        background: 'rgba(0,0,0,0.72)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        backdropFilter: 'blur(3px)',
      }}
    >
      <div style={{
        background: '#0d111a',
        border: '1px solid #2a3445',
        borderRadius: '10px',
        width: 'min(900px, 96vw)',
        maxHeight: '90vh',
        overflowY: 'auto',
        padding: '32px 36px',
        position: 'relative',
        boxShadow: '0 24px 80px rgba(0,0,0,0.7)',
      }}>

        {/* Close */}
        <button onClick={onClose} style={{
          position: 'absolute', top: '18px', right: '18px',
          background: 'none', border: 'none', cursor: 'pointer', color: '#4a5568', padding: '4px',
        }}>
          <X style={{ width: 20, height: 20 }} />
        </button>

        {/* Title */}
        <div style={{ marginBottom: '28px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '6px' }}>
            <BarChart2 style={{ color: '#a78bfa', width: 22, height: 22 }} />
            <span style={{ fontFamily: mono, fontSize: '17px', fontWeight: 700, letterSpacing: '0.1em', color: '#e2e8f0', textTransform: 'uppercase' as const }}>
              How to Read the Scorecard
            </span>
          </div>
          <p style={{ fontFamily: mono, fontSize: '12px', color: '#64748b', margin: 0, lineHeight: 1.6 }}>
            Each cell answers: <em style={{ color: '#94a3b8' }}>"When this signal fired historically, did the stock outperform a random day — and by how much?"</em>
          </p>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '32px' }}>

          {/* LEFT COLUMN */}
          <div>

            {/* ── 1. Reading a cell ── */}
            <Section icon={<BarChart style={{ width: 16, height: 16 }} />} title="What's in each cell" color="#00d4aa">
              {/* Demo cells */}
              <div style={{ display: 'flex', gap: '10px', marginBottom: '16px', flexWrap: 'wrap' as const }}>
                <DemoCell excess="+1.4%" sig={true}  n={187} d="0.31" label="★ Significant" />
                <DemoCell excess="+0.6%" sig={false} n={312} d="0.08" label="Not significant" />
                <DemoCell excess="-0.9%" sig={true}  n={94}  d="0.24" label="★ Sig. negative" />
                <DemoCell excess="+0.3%" sig={false} n={8}   d="0.11" label="N < 15 → gray" />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column' as const, gap: '8px' }}>
                {[
                  { dot: '#00d4aa', label: 'Excess return', body: 'Signal avg return − baseline avg return over the horizon. The only number that matters.' },
                  { dot: '#4ade80', label: '★ star', body: 'Survived Benjamini-Hochberg FDR correction (q < 0.10). An unstarred positive number is likely noise.' },
                  { dot: '#94a3b8', label: 'N', body: 'How many times the signal fired. Cells with N < 15 are grayed out — too few events to say anything.' },
                  { dot: '#a78bfa', label: "Cohen's d", body: 'Effect size. Tells you if the edge is practically meaningful after accounting for spread.' },
                ].map(({ dot, label, body }) => (
                  <div key={label} style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                    <div style={{ width: '7px', height: '7px', borderRadius: '50%', background: dot, marginTop: '5px', flexShrink: 0 }} />
                    <div>
                      <span style={{ fontFamily: mono, fontSize: '11px', fontWeight: 700, color: '#cbd5e1' }}>{label} — </span>
                      <span style={{ fontFamily: mono, fontSize: '11px', color: '#64748b' }}>{body}</span>
                    </div>
                  </div>
                ))}
              </div>
            </Section>

            {/* ── 2. Effect size ── */}
            <Section icon={<TrendingUp style={{ width: 16, height: 16 }} />} title="Effect size guide (Cohen's d)" color="#f59e0b">
              <div style={{ display: 'flex', flexDirection: 'column' as const, gap: '6px' }}>
                {[
                  { range: 'd < 0.20', label: 'Negligible', color: '#4a5568', bg: 'rgba(74,85,104,0.12)', body: 'Even if starred, too small to clear real transaction costs.' },
                  { range: 'd 0.20–0.35', label: 'Small but real', color: '#f59e0b', bg: 'rgba(245,158,11,0.10)', body: 'Worth keeping if robust across regimes.' },
                  { range: 'd 0.35–0.50', label: 'Meaningful', color: '#22c55e', bg: 'rgba(34,197,94,0.10)', body: 'Strong signal with practical edge.' },
                  { range: 'd > 0.50', label: 'Large — be skeptical', color: '#f87171', bg: 'rgba(239,68,68,0.10)', body: 'Double-check for data issues; may be overfitting.' },
                ].map(({ range, label, color, bg, body }) => (
                  <div key={range} style={{ display: 'flex', gap: '10px', alignItems: 'center', background: bg, borderRadius: '4px', padding: '7px 10px' }}>
                    <div style={{ fontFamily: mono, fontSize: '10px', fontWeight: 700, color, minWidth: '90px' }}>{range}</div>
                    <div>
                      <span style={{ fontFamily: mono, fontSize: '11px', fontWeight: 700, color }}>{label} — </span>
                      <span style={{ fontFamily: mono, fontSize: '11px', color: '#64748b' }}>{body}</span>
                    </div>
                  </div>
                ))}
              </div>
            </Section>

            {/* ── 3. Multiple comparisons warning ── */}
            <Section icon={<AlertCircle style={{ width: 16, height: 16 }} />} title="Why the ★ matters so much" color="#f87171">
              <div style={{
                background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.2)',
                borderRadius: '6px', padding: '12px 14px', fontFamily: mono, fontSize: '11px', color: '#94a3b8', lineHeight: 1.7,
              }}>
                With 17 signals × 4 horizons × 5 regimes = <span style={{ color: '#f87171', fontWeight: 700 }}>340 tests</span>, random chance produces ~<span style={{ color: '#f87171', fontWeight: 700 }}>17 "significant" results</span> at p&lt;0.05 even if no signal works at all. The BH correction controls the false discovery rate — a starred result means the expected share of false positives in the whole starred set stays below 10%.
                <div style={{ marginTop: '8px', color: '#6b7280' }}>
                  Rule of thumb: only trust cells with both <span style={{ color: '#4ade80' }}>★</span> and <span style={{ color: '#a78bfa' }}>d &gt; 0.20</span>.
                </div>
              </div>
            </Section>

          </div>

          {/* RIGHT COLUMN */}
          <div>

            {/* ── 4. Regime filter ── */}
            <Section icon={<Filter style={{ width: 16, height: 16 }} />} title="Regime filter — most important lever" color="#22c55e">
              <div style={{ fontFamily: mono, fontSize: '11px', color: '#64748b', lineHeight: 1.7, marginBottom: '12px' }}>
                A signal flat in <Pill label="ALL" bg="rgba(148,163,184,0.1)" color="#94a3b8" border="rgba(148,163,184,0.25)" /> may be strongly positive in <Pill label="BULL" bg="rgba(34,197,94,0.1)" color="#22c55e" border="rgba(34,197,94,0.3)" /> and strongly negative in <Pill label="BEAR" bg="rgba(239,68,68,0.1)" color="#ef4444" border="rgba(239,68,68,0.3)" /> — they cancel in the aggregate. Always check each regime separately.
              </div>
              <div style={{ background: '#0a0c10', border: '1px solid #1e2535', borderRadius: '6px', padding: '12px 14px', marginBottom: '10px' }}>
                <div style={{ fontFamily: mono, fontSize: '10px', color: '#4a5568', marginBottom: '8px', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Regime definitions (SPY)</div>
                {[
                  { pill: 'BULL',        color: '#22c55e', rule: 'SPY > SMA50 > SMA200' },
                  { pill: 'BEAR',        color: '#ef4444', rule: 'SPY < SMA50 < SMA200' },
                  { pill: 'RECOVERING',  color: '#f59e0b', rule: 'SPY < SMA50, but > SMA200' },
                  { pill: 'CORRECTING',  color: '#ca8a04', rule: 'SPY > SMA50, SMA50 < SMA200' },
                ].map(({ pill, color, rule }) => (
                  <div key={pill} style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '5px' }}>
                    <Pill label={pill} bg={`${color}18`} color={color} border={`${color}40`} />
                    <span style={{ fontFamily: mono, fontSize: '10px', color: '#4a5568' }}>{rule}</span>
                  </div>
                ))}
              </div>
              <div style={{ fontFamily: mono, fontSize: '11px', color: '#64748b', lineHeight: 1.6 }}>
                If a signal flips sign between regimes, the dashboard should only use it when the current regime matches its profitable condition.
              </div>
            </Section>

            {/* ── 5. Horizon axis ── */}
            <Section icon={<Layers style={{ width: 16, height: 16 }} />} title="Horizon — what timing it implies" color="#4f8fff">
              <div style={{ display: 'flex', flexDirection: 'column' as const, gap: '6px', marginBottom: '10px' }}>
                {[
                  { h: '5-day', color: '#94a3b8', body: 'Short-term momentum. Noise-heavy, but useful for entries.' },
                  { h: '10-day', color: '#94a3b8', body: 'Two-week effect. Confirms short-term isn\'t reverting.' },
                  { h: '20-day', color: '#00d4aa', body: 'One-month — the most reliable read. Primary focus.' },
                  { h: '60-day', color: '#4f8fff', body: 'Quarterly horizon. Slow catalysts, fundamental thesis.' },
                ].map(({ h, color, body }) => (
                  <div key={h} style={{ display: 'flex', gap: '10px', alignItems: 'flex-start' }}>
                    <span style={{ fontFamily: mono, fontSize: '10px', fontWeight: 700, color, minWidth: '52px' }}>{h}</span>
                    <span style={{ fontFamily: mono, fontSize: '11px', color: '#64748b' }}>{body}</span>
                  </div>
                ))}
              </div>
              <div style={{ background: 'rgba(79,143,255,0.07)', border: '1px solid rgba(79,143,255,0.2)', borderRadius: '5px', padding: '9px 12px', fontFamily: mono, fontSize: '11px', color: '#64748b' }}>
                Big 5-day edge but flat 60-day → short-term momentum, not a thesis.<br />
                Flat 5-day but big 60-day → slow catalyst, size up early and hold.
              </div>
            </Section>

            {/* ── 6. Practical read table ── */}
            <Section icon={<CheckCircle style={{ width: 16, height: 16 }} />} title="Practical decision table" color="#a78bfa">
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11px' }}>
                <thead>
                  <tr style={{ background: '#141820' }}>
                    <th style={{ fontFamily: mono, padding: '6px 10px', textAlign: 'left' as const, color: '#4a5568', fontSize: '9px', letterSpacing: '0.1em', textTransform: 'uppercase' as const, border: '1px solid #1e2535' }}>What you see</th>
                    <th style={{ fontFamily: mono, padding: '6px 10px', textAlign: 'left' as const, color: '#4a5568', fontSize: '9px', letterSpacing: '0.1em', textTransform: 'uppercase' as const, border: '1px solid #1e2535' }}>What it means</th>
                    <th style={{ fontFamily: mono, padding: '6px 10px', textAlign: 'left' as const, color: '#4a5568', fontSize: '9px', letterSpacing: '0.1em', textTransform: 'uppercase' as const, border: '1px solid #1e2535' }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  <Row label="★ green, d>0.20, N>50" desc="Real historical edge" verdict="Keep in model" verdictColor="#4ade80" />
                  <Row label="★ green, d<0.10" desc="Stat. real, too small for costs" verdict="Ignore" verdictColor="#4a5568" />
                  <Row label="Positive, no ★" desc="Noise — expected from chance alone" verdict="Ignore" verdictColor="#4a5568" />
                  <Row label="Flips sign by regime" desc="Regime-dependent signal" verdict="Gate on regime" verdictColor="#f59e0b" />
                  <Row label="Strong ALL, weak by regime" desc="Diversified across regimes" verdict="Keep as-is" verdictColor="#4ade80" />
                  <Row label="Composite < its components" desc="Combination destroys edge" verdict="Simplify" verdictColor="#f87171" />
                  <Row label="Gray cells everywhere" desc="Signal fires too rarely" verdict="Not validatable" verdictColor="#64748b" />
                </tbody>
              </table>
            </Section>

          </div>
        </div>

        {/* ── Survivorship bias footer ── */}
        <div style={{
          display: 'flex', gap: '10px', alignItems: 'flex-start',
          background: 'rgba(245,158,11,0.07)', border: '1px solid rgba(245,158,11,0.2)',
          borderRadius: '6px', padding: '12px 16px', marginTop: '4px',
        }}>
          <AlertTriangle style={{ width: 14, height: 14, color: '#f59e0b', flexShrink: 0, marginTop: '2px' }} />
          <div style={{ fontFamily: mono, fontSize: '11px', color: '#92400e', lineHeight: 1.6 }}>
            <strong style={{ color: '#f59e0b' }}>Survivorship bias is always present.</strong>{' '}
            The cache only contains currently tracked tickers — delisted companies that blew up are excluded. All results are optimistically biased. A signal that looks weak here is probably weaker in reality. A signal that looks strong is probably moderate. Use the scorecards to <em>rank and eliminate</em>, not to project absolute returns.
          </div>
        </div>

      </div>
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

interface MarketRegime {
  regime: 'BULL' | 'BEAR' | 'RECOVERING' | 'CORRECTING' | 'UNKNOWN';
  regimeColor: string;
  currentSpy: number;
  spy50: number | null;
  spy200: number | null;
  spyYTD: number | null;
  vix: number | null;
  vixLevel: string;
}

const REGIME_COLORS: Record<string, string> = {
  BULL: '#059669', BEAR: '#dc2626', RECOVERING: '#d97706', CORRECTING: '#ca8a04', UNKNOWN: '#9ca3af',
};
const VIX_LABELS: Record<string, { label: string; color: string }> = {
  LOW_FEAR: { label: 'Low fear', color: '#4ade80' },
  NORMAL: { label: 'Normal', color: '#94a3b8' },
  ELEVATED: { label: 'Elevated', color: '#f59e0b' },
  HIGH_FEAR: { label: 'High fear', color: '#f87171' },
};

/** True when a horizon result is "seriously worth considering" per the decision table. */
function isSerious(result: HorizonResult | null | undefined): boolean {
  if (!result || result.insufficient_data) return false;
  return (
    result.significant === true &&
    (result.excess_return ?? 0) > 0 &&
    (result.cohens_d ?? 0) > 0.20 &&
    result.n >= 50
  );
}

export default function Research() {
  const [health, setHealth] = useState<Health | null>(null);
  const [serverUp, setServerUp] = useState<boolean | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [data, setData] = useState<ScorecardsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [assetClass, setAssetClass] = useState('all');
  const [regime, setRegime] = useState('ALL');
  const [selectedHorizon, setSelectedHorizon] = useState('20d');
  const [tooltip, setTooltip] = useState<{ sc: Scorecard; h: string } | null>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [marketRegime, setMarketRegime] = useState<MarketRegime | null>(null);
  const [regimeLockedToLive, setRegimeLockedToLive] = useState(true);
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(
    new Set(CATEGORY_ORDER)
  );

  // Fetch live market regime
  useEffect(() => {
    axios.get('/api/market/regime', { timeout: 8000 })
      .then(res => {
        if (res.data?.success !== false && res.data?.regime) {
          setMarketRegime(res.data);
        }
      })
      .catch(() => {});
  }, []);

  // Auto-sync regime filter to live regime when locked
  useEffect(() => {
    if (regimeLockedToLive && marketRegime?.regime && marketRegime.regime !== 'UNKNOWN') {
      setRegime(marketRegime.regime);
    }
  }, [marketRegime, regimeLockedToLive]);

  // Check server health
  const checkHealth = useCallback(async () => {
    try {
      const res = await axios.get('/api/research/health', { timeout: 3000 });
      setHealth(res.data);
      setServerUp(true);
    } catch {
      setServerUp(false);
      setHealth(null);
    }
  }, []);

  // Poll status while running
  const pollStatus = useCallback(async () => {
    try {
      const res = await axios.get('/api/research/status', { timeout: 3000 });
      setStatus(res.data);
      return res.data.state;
    } catch {
      return null;
    }
  }, []);

  // Load scorecards
  const loadScorecards = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get('/api/research/scorecards', {
        params: { asset_class: assetClass, regime },
        timeout: 15000,
      });
      setData(res.data);
    } catch (err: any) {
      if (err.response?.status !== 404) console.error(err);
    } finally {
      setLoading(false);
    }
  }, [assetClass, regime]);

  // Trigger analysis
  const runAnalysis = useCallback(async () => {
    try {
      await axios.post('/api/research/run', {}, { timeout: 5000 });
      setStatus(prev => prev ? { ...prev, state: 'running', progress: 0 } : null);
    } catch (err: any) {
      if (err.response?.status !== 409) console.error(err);
    }
  }, []);

  // Initial health check + scorecards load
  useEffect(() => {
    checkHealth();
  }, [checkHealth]);

  useEffect(() => {
    if (serverUp) {
      pollStatus();
      loadScorecards();
    }
  }, [serverUp, pollStatus, loadScorecards]);

  // Reload scorecards when filters change
  useEffect(() => {
    if (serverUp && health?.has_scorecards) loadScorecards();
  }, [assetClass, regime, serverUp, health?.has_scorecards, loadScorecards]);

  // Poll while running
  useEffect(() => {
    if (status?.state !== 'running') return;
    const id = setInterval(async () => {
      const state = await pollStatus();
      if (state === 'complete') {
        clearInterval(id);
        checkHealth();
        loadScorecards();
      } else if (state === 'error') {
        clearInterval(id);
      }
    }, 2000);
    return () => clearInterval(id);
  }, [status?.state, pollStatus, checkHealth, loadScorecards]);

  // Group scorecards by category (only regime=ALL for table view)
  const grouped = React.useMemo(() => {
    if (!data?.scorecards) return {};
    const cards = data.scorecards.filter(c => c.regime === regime && c.asset_class === (assetClass === 'all' ? 'us_equity' : assetClass));
    const g: Record<string, Scorecard[]> = {};
    for (const card of cards) {
      g[card.category] = g[card.category] || [];
      g[card.category].push(card);
    }
    return g;
  }, [data, regime, assetClass]);

  // Scorecards for other asset classes when "all" selected
  const getCardForSignal = (signal_id: string, cls: string): Scorecard | undefined =>
    data?.scorecards.find(c => c.signal_id === signal_id && c.asset_class === cls && c.regime === regime);

  // ── Server offline state ────────────────────────────────────────────────
  if (serverUp === false) {
    return (
      <div style={{ padding: '32px', fontFamily: mono, color: '#cbd5e1', maxWidth: '700px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '24px' }}>
          <BarChart2 style={{ color: '#a78bfa', width: 28, height: 28 }} />
          <span style={{ fontSize: '20px', fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase' }}>
            Research
          </span>
        </div>

        <div style={{
          background: '#141820', border: '1px solid #1e2535', borderRadius: '8px',
          padding: '28px', display: 'flex', flexDirection: 'column', gap: '16px',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', color: '#f87171' }}>
            <XCircle style={{ width: 20, height: 20 }} />
            <span style={{ fontSize: '14px', fontWeight: 700 }}>Python research server not running</span>
          </div>
          <p style={{ color: '#94a3b8', fontSize: '13px', lineHeight: 1.6, margin: 0 }}>
            The signal validation engine is a Python service that reads the historical cache
            and runs event-study analysis. Start it in a separate terminal:
          </p>
          <div style={{
            background: '#0a0c10', border: '1px solid #2a3445', borderRadius: '6px',
            padding: '16px', display: 'flex', flexDirection: 'column', gap: '6px',
          }}>
            {[
              '# First time only — install dependencies',
              'npm run research:install',
              '',
              '# Start the research server (keep this terminal open)',
              'npm run research',
            ].map((line, i) => (
              <div key={i} style={{
                fontFamily: mono, fontSize: '13px',
                color: line.startsWith('#') ? '#4a5568' : line === '' ? 'transparent' : '#00d4aa',
              }}>
                {line || ' '}
              </div>
            ))}
          </div>
          <div style={{ color: '#64748b', fontSize: '11px' }}>
            The server runs on port 5001. Reload this page once it's up.
          </div>
          <button
            onClick={checkHealth}
            style={{
              alignSelf: 'flex-start',
              fontFamily: mono, fontSize: '12px', fontWeight: 700,
              padding: '8px 18px', borderRadius: '4px', cursor: 'pointer',
              background: 'rgba(167,139,250,0.12)', color: '#a78bfa',
              border: '1px solid rgba(167,139,250,0.35)',
            }}
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  // ── Progress bar ────────────────────────────────────────────────────────
  const progressPct = status?.total ? Math.min((status.progress / status.total) * 100, 99) : 0;

  // ── Main layout ─────────────────────────────────────────────────────────
  return (
    <div style={{ padding: '20px 24px', fontFamily: mono, color: '#cbd5e1', height: '100%', overflowY: 'auto' }}>

      {/* ── Header ── */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <BarChart2 style={{ color: '#a78bfa', width: 24, height: 24 }} />
          <span style={{ fontSize: '16px', fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase' as const, color: '#e2e8f0' }}>
            Signal Research
          </span>
          {health?.generated_at && (
            <span style={{ fontSize: '10px', color: '#4a5568', letterSpacing: '0.06em' }}>
              last run {new Date(health.generated_at).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' })}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          {/* Status chip */}
          {status?.state === 'running' ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#f59e0b' }}>
              <RefreshCw style={{ width: 13, height: 13 }} className="spin" />
              <span style={{ fontSize: '11px' }}>
                {status.current_ticker || 'Running…'}
                {status.total > 0 && ` (${status.progress}/${status.total})`}
              </span>
            </div>
          ) : status?.state === 'error' ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#f87171', fontSize: '11px' }}>
              <XCircle style={{ width: 13, height: 13 }} />
              Error
            </div>
          ) : health?.has_scorecards ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#4ade80', fontSize: '11px' }}>
              <CheckCircle style={{ width: 13, height: 13 }} />
              Ready
            </div>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#94a3b8', fontSize: '11px' }}>
              <Clock style={{ width: 13, height: 13 }} />
              No data yet
            </div>
          )}

          <button
            onClick={runAnalysis}
            disabled={status?.state === 'running'}
            style={{
              display: 'flex', alignItems: 'center', gap: '6px',
              fontFamily: mono, fontSize: '12px', fontWeight: 700,
              padding: '7px 16px', borderRadius: '4px', cursor: status?.state === 'running' ? 'not-allowed' : 'pointer',
              background: status?.state === 'running' ? 'rgba(167,139,250,0.06)' : 'rgba(167,139,250,0.14)',
              color: status?.state === 'running' ? '#6b7280' : '#a78bfa',
              border: `1px solid ${status?.state === 'running' ? 'rgba(167,139,250,0.15)' : 'rgba(167,139,250,0.40)'}`,
              transition: 'all 0.15s',
            }}
          >
            <Play style={{ width: 12, height: 12 }} />
            {health?.has_scorecards ? 'Re-run Analysis' : 'Run Analysis'}
          </button>

          <button
            onClick={() => setShowGuide(true)}
            title="How to read the scorecard"
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              width: '32px', height: '32px', borderRadius: '4px', cursor: 'pointer',
              background: 'rgba(167,139,250,0.08)', color: '#6b7280',
              border: '1px solid rgba(167,139,250,0.20)',
              fontFamily: mono, fontSize: '14px', fontWeight: 700,
              transition: 'all 0.15s',
            }}
            onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.color = '#a78bfa'; (e.currentTarget as HTMLButtonElement).style.borderColor = 'rgba(167,139,250,0.50)'; }}
            onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.color = '#6b7280'; (e.currentTarget as HTMLButtonElement).style.borderColor = 'rgba(167,139,250,0.20)'; }}
          >
            ?
          </button>
        </div>
      </div>

      {/* ── Guide modal ── */}
      {showGuide && <HowToReadModal onClose={() => setShowGuide(false)} />}

      {/* ── Live regime banner ── */}
      {marketRegime && marketRegime.regime !== 'UNKNOWN' && (() => {
        const rc = REGIME_COLORS[marketRegime.regime] ?? '#94a3b8';
        const vixInfo = VIX_LABELS[marketRegime.vixLevel] ?? { label: marketRegime.vixLevel, color: '#94a3b8' };
        return (
          <div style={{
            display: 'flex', alignItems: 'center', gap: '0',
            background: `${rc}0d`, border: `1px solid ${rc}35`,
            borderRadius: '6px', marginBottom: '16px', overflow: 'hidden',
          }}>
            {/* Colored left stripe */}
            <div style={{ width: '4px', alignSelf: 'stretch', background: rc, flexShrink: 0 }} />

            <div style={{ flex: 1, display: 'flex', alignItems: 'center', flexWrap: 'wrap' as const, gap: '6px', padding: '10px 14px' }}>
              {/* Label */}
              <span style={{ fontFamily: mono, fontSize: '10px', fontWeight: 700, letterSpacing: '0.12em', color: '#4a5568', textTransform: 'uppercase' as const, marginRight: '4px' }}>
                Current Market
              </span>

              {/* Regime chip */}
              <span style={{
                fontFamily: mono, fontSize: '12px', fontWeight: 700,
                padding: '3px 10px', borderRadius: '3px',
                background: `${rc}20`, color: rc, border: `1px solid ${rc}50`,
                letterSpacing: '0.08em',
              }}>
                {marketRegime.regime}
              </span>

              {/* SPY context */}
              <span style={{ fontFamily: mono, fontSize: '11px', color: '#64748b' }}>
                SPY ${marketRegime.currentSpy?.toFixed(2)}
                {marketRegime.spy50 && <span> · 50MA ${marketRegime.spy50.toFixed(2)}</span>}
                {marketRegime.spy200 && <span> · 200MA ${marketRegime.spy200.toFixed(2)}</span>}
                {marketRegime.spyYTD != null && (
                  <span style={{ marginLeft: '6px', color: marketRegime.spyYTD >= 0 ? '#4ade80' : '#f87171', fontWeight: 700 }}>
                    YTD {marketRegime.spyYTD >= 0 ? '+' : ''}{marketRegime.spyYTD.toFixed(1)}%
                  </span>
                )}
              </span>

              {/* VIX */}
              {marketRegime.vix != null && (
                <span style={{ fontFamily: mono, fontSize: '11px', color: '#4a5568' }}>
                  · VIX <span style={{ color: vixInfo.color, fontWeight: 700 }}>{marketRegime.vix.toFixed(1)}</span>
                  <span style={{ color: vixInfo.color, marginLeft: '4px', fontSize: '10px' }}>({vixInfo.label})</span>
                </span>
              )}

              {/* Research note */}
              <span style={{ fontFamily: mono, fontSize: '11px', color: '#374151', marginLeft: '4px' }}>
                · Showing signals tested in <span style={{ color: rc, fontWeight: 700 }}>{marketRegime.regime}</span> environments.
                Yellow rows = signals to consider seriously right now.
              </span>
            </div>

            {/* Toggle: lock to live vs manual */}
            <button
              onClick={() => setRegimeLockedToLive(v => !v)}
              title={regimeLockedToLive ? 'Auto-synced to live regime — click to set manually' : 'Click to sync back to live regime'}
              style={{
                fontFamily: mono, fontSize: '10px', fontWeight: 700,
                padding: '6px 12px', margin: '8px 10px',
                borderRadius: '3px', cursor: 'pointer', flexShrink: 0,
                background: regimeLockedToLive ? `${rc}18` : 'rgba(74,85,104,0.15)',
                color: regimeLockedToLive ? rc : '#4a5568',
                border: regimeLockedToLive ? `1px solid ${rc}40` : '1px solid rgba(74,85,104,0.3)',
                transition: 'all 0.15s',
              }}
            >
              {regimeLockedToLive ? '⬤ LIVE' : '○ MANUAL'}
            </button>
          </div>
        );
      })()}

      {/* ── Progress bar (visible while running) ── */}
      {status?.state === 'running' && (
        <div style={{ marginBottom: '16px', background: '#141820', border: '1px solid #1e2535', borderRadius: '6px', padding: '10px 14px' }}>
          <div style={{ fontSize: '11px', color: '#94a3b8', marginBottom: '6px' }}>
            {status.current_ticker || 'Loading data…'}
          </div>
          <div style={{ height: '4px', background: '#1e2535', borderRadius: '2px', overflow: 'hidden' }}>
            <div style={{
              height: '100%', width: `${progressPct}%`,
              background: 'linear-gradient(90deg, #a78bfa, #00d4aa)',
              transition: 'width 0.4s ease', borderRadius: '2px',
            }} />
          </div>
        </div>
      )}

      {/* ── Survivorship bias warning ── */}
      {data?.metadata?.survivorship_bias_warning && (
        <div style={{
          display: 'flex', alignItems: 'flex-start', gap: '8px', marginBottom: '16px',
          background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.25)',
          borderRadius: '6px', padding: '10px 14px',
        }}>
          <AlertTriangle style={{ width: 14, height: 14, color: '#f59e0b', flexShrink: 0, marginTop: '1px' }} />
          <div style={{ fontSize: '11px', color: '#d97706', lineHeight: 1.5 }}>
            <strong>Survivorship bias:</strong> Analysis covers only currently tracked tickers.
            Delisted companies are excluded — results may be optimistically biased.
            {data.metadata.n_tickers && (
              <span style={{ color: '#92400e', marginLeft: '6px' }}>
                ({Object.entries(data.metadata.n_tickers).map(([k, v]) => `${v} ${k.replace('_', ' ')}`).join(', ')})
              </span>
            )}
          </div>
        </div>
      )}

      {/* ── Filter controls ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '20px', marginBottom: '18px', flexWrap: 'wrap' as const }}>
        {/* Asset class */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span style={{ fontSize: '10px', color: '#4a5568', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Asset Class</span>
          <div style={{ display: 'flex', gap: '4px' }}>
            {ASSET_CLASSES.map(cls => (
              <button key={cls} onClick={() => setAssetClass(cls)}
                style={{
                  fontFamily: mono, fontSize: '11px', fontWeight: 700,
                  padding: '4px 10px', borderRadius: '3px', cursor: 'pointer',
                  background: assetClass === cls ? 'rgba(167,139,250,0.18)' : 'transparent',
                  color: assetClass === cls ? '#a78bfa' : '#64748b',
                  border: assetClass === cls ? '1px solid rgba(167,139,250,0.40)' : '1px solid transparent',
                  transition: 'all 0.12s',
                }}>
                {ASSET_CLASS_LABELS[cls]}
              </button>
            ))}
          </div>
        </div>

        {/* Regime */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span style={{ fontSize: '10px', color: '#4a5568', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Regime</span>
          <div style={{ display: 'flex', gap: '4px' }}>
            {REGIMES.map(r => {
              const rColors: Record<string, string> = { ALL: '#94a3b8', BULL: '#22c55e', BEAR: '#ef4444', RECOVERING: '#f59e0b', CORRECTING: '#ca8a04' };
              const active = regime === r;
              return (
                <button key={r} onClick={() => setRegime(r)}
                  style={{
                    fontFamily: mono, fontSize: '11px', fontWeight: 700,
                    padding: '4px 10px', borderRadius: '3px', cursor: 'pointer',
                    background: active ? `${rColors[r]}18` : 'transparent',
                    color: active ? rColors[r] : '#4a5568',
                    border: active ? `1px solid ${rColors[r]}50` : '1px solid transparent',
                    transition: 'all 0.12s',
                  }}>
                  {r}
                </button>
              );
            })}
          </div>
        </div>

        {/* Horizon focus */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <span style={{ fontSize: '10px', color: '#4a5568', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Focus</span>
          <div style={{ display: 'flex', gap: '4px' }}>
            {HORIZONS.map(h => (
              <button key={h} onClick={() => setSelectedHorizon(h)}
                style={{
                  fontFamily: mono, fontSize: '11px', fontWeight: 700,
                  padding: '4px 10px', borderRadius: '3px', cursor: 'pointer',
                  background: selectedHorizon === h ? 'rgba(0,212,170,0.14)' : 'transparent',
                  color: selectedHorizon === h ? '#00d4aa' : '#64748b',
                  border: selectedHorizon === h ? '1px solid rgba(0,212,170,0.40)' : '1px solid transparent',
                  transition: 'all 0.12s',
                }}>
                {HORIZON_LABELS[h]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* ── No data state ── */}
      {!loading && (!data || data.scorecards.length === 0) && serverUp && (
        <div style={{
          background: '#141820', border: '1px solid #1e2535', borderRadius: '8px',
          padding: '48px', textAlign: 'center', color: '#4a5568',
        }}>
          <BarChart2 style={{ width: 40, height: 40, margin: '0 auto 16px', opacity: 0.3 }} />
          <div style={{ fontSize: '14px', marginBottom: '8px', color: '#64748b' }}>
            No analysis data yet
          </div>
          <div style={{ fontSize: '12px', color: '#374151', marginBottom: '24px' }}>
            Click "Run Analysis" to compute signal scorecards across your universe.
            <br />First run takes 5–15 minutes depending on your cached history.
          </div>
          <button onClick={runAnalysis}
            style={{
              fontFamily: mono, fontSize: '13px', fontWeight: 700,
              padding: '10px 24px', borderRadius: '4px', cursor: 'pointer',
              background: 'rgba(167,139,250,0.14)', color: '#a78bfa',
              border: '1px solid rgba(167,139,250,0.40)',
            }}>
            <Play style={{ width: 13, height: 13, display: 'inline', marginRight: '6px' }} />
            Run Analysis
          </button>
        </div>
      )}

      {/* ── Scorecard table ── */}
      {data && data.scorecards.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {CATEGORY_ORDER.filter(cat => grouped[cat]?.length).map(category => {
            const cards = grouped[category] || [];
            const expanded = expandedCategories.has(category);
            const catColor = CATEGORY_COLORS[category];

            return (
              <div key={category} style={{ background: '#141820', border: '1px solid #1e2535', borderRadius: '6px', overflow: 'hidden' }}>
                {/* Category header */}
                <button
                  onClick={() => setExpandedCategories(prev => {
                    const next = new Set(prev);
                    if (next.has(category)) next.delete(category); else next.add(category);
                    return next;
                  })}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: '10px 16px', background: 'none', border: 'none', cursor: 'pointer',
                    borderBottom: expanded ? '1px solid #1e2535' : 'none',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{
                      fontSize: '9px', fontFamily: mono, fontWeight: 700, letterSpacing: '0.14em',
                      textTransform: 'uppercase' as const, padding: '2px 8px', borderRadius: '2px',
                      background: `${catColor}18`, color: catColor, border: `1px solid ${catColor}40`,
                    }}>
                      {category}
                    </span>
                    <span style={{ fontFamily: mono, fontSize: '11px', color: '#4a5568' }}>
                      {cards.length} signal{cards.length !== 1 ? 's' : ''}
                    </span>
                  </div>
                  <span style={{ fontFamily: mono, fontSize: '12px', color: '#2a3445' }}>
                    {expanded ? '▲' : '▼'}
                  </span>
                </button>

                {expanded && (
                  <div style={{ overflowX: 'auto' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                      <thead>
                        <tr style={{ background: '#10141c' }}>
                          <th style={{ fontFamily: mono, fontSize: '10px', fontWeight: 700, letterSpacing: '0.08em', color: '#4a5568', padding: '8px 14px', textAlign: 'left', border: '1px solid #1e2535', minWidth: '220px', textTransform: 'uppercase' as const }}>
                            Signal
                          </th>
                          {HORIZONS.map(h => (
                            <th key={h} style={{
                              fontFamily: mono, fontSize: '10px', fontWeight: 700, letterSpacing: '0.08em',
                              padding: '8px', textAlign: 'center', border: '1px solid #1e2535',
                              color: h === selectedHorizon ? '#00d4aa' : '#4a5568',
                              background: h === selectedHorizon ? 'rgba(0,212,170,0.06)' : '#10141c',
                              textTransform: 'uppercase' as const,
                            }}>
                              {HORIZON_LABELS[h]}
                              {h === selectedHorizon && <span style={{ display: 'block', fontSize: '8px', color: '#00d4aa40', letterSpacing: 0 }}>focus</span>}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {cards.map(sc => {
                          const focusResult = sc.horizons[selectedHorizon];
                          const serious = isSerious(focusResult);
                          return (
                          <tr key={sc.signal_id}
                            style={{
                              borderBottom: '1px solid #1e2535',
                              background: serious ? 'rgba(234,179,8,0.055)' : undefined,
                              outline: serious ? '1px solid rgba(234,179,8,0.25)' : undefined,
                            }}
                            onMouseEnter={() => setTooltip({ sc, h: selectedHorizon })}
                            onMouseLeave={() => setTooltip(null)}>
                            {/* Signal label */}
                            <td style={{
                              padding: '8px 14px', border: '1px solid #1e2535',
                              background: serious ? 'rgba(234,179,8,0.08)' : '#10141c',
                              borderLeft: serious ? '3px solid #eab308' : '1px solid #1e2535',
                            }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                                {serious && (
                                  <span title="Consider seriously — ★ significant, d>0.20, N≥50" style={{
                                    fontFamily: mono, fontSize: '9px', fontWeight: 700,
                                    padding: '1px 5px', borderRadius: '2px',
                                    background: 'rgba(234,179,8,0.18)', color: '#eab308',
                                    border: '1px solid rgba(234,179,8,0.40)', flexShrink: 0,
                                    letterSpacing: '0.06em',
                                  }}>
                                    ↑ ACT
                                  </span>
                                )}
                                <div style={{ fontFamily: mono, fontSize: '12px', fontWeight: 700, color: serious ? '#fde68a' : '#cbd5e1' }}>
                                  {sc.description}
                                </div>
                              </div>
                              <div style={{ fontFamily: mono, fontSize: '9px', color: '#374151', marginTop: '2px', letterSpacing: '0.06em' }}>
                                {sc.signal_id.replace(/_/g, ' ')}
                              </div>
                            </td>
                            {HORIZONS.map(h => (
                              <HorizonCell key={h} result={sc.horizons[h] ?? undefined} selected={h === selectedHorizon} />
                            ))}
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}

          {/* Legend */}
          <div style={{
            background: '#10141c', border: '1px solid #1e2535', borderRadius: '6px',
            padding: '12px 16px', display: 'flex', alignItems: 'center', gap: '24px', flexWrap: 'wrap' as const,
          }}>
            <span style={{ fontSize: '9px', color: '#4a5568', fontWeight: 700, letterSpacing: '0.12em', textTransform: 'uppercase' as const }}>Legend</span>

            {[
              { bg: 'rgba(34,197,94,0.14)', color: '#4ade80', label: 'Significant positive excess return (q<0.10)' },
              { bg: 'rgba(239,68,68,0.14)', color: '#f87171', label: 'Significant negative (q<0.10)' },
              { bg: 'rgba(34,197,94,0.05)', color: '#86efac', label: 'Positive, not significant' },
              { bg: 'rgba(255,255,255,0.02)', color: '#4a5568', label: 'Insufficient data (N<15)' },
            ].map(({ bg, color, label }) => (
              <div key={label} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <div style={{ width: '14px', height: '14px', background: bg, border: `1px solid ${color}40`, borderRadius: '2px' }} />
                <span style={{ fontSize: '10px', color: '#64748b' }}>{label}</span>
              </div>
            ))}

            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <span style={{ fontSize: '12px', color: '#4ade80', fontWeight: 700 }}>★</span>
              <span style={{ fontSize: '10px', color: '#64748b' }}>BH FDR q &lt; 0.10</span>
            </div>

            <div style={{ marginLeft: 'auto', fontSize: '10px', color: '#374151' }}>
              Excess return = mean signal return − mean baseline return
              <span style={{ color: '#2a3445', marginLeft: '8px' }}>·</span>
              <span style={{ marginLeft: '8px' }}>BH: {data.metadata.fdr_method}</span>
            </div>
          </div>

          {/* Tooltip panel (selected row detail) */}
          {tooltip && (() => {
            const result = tooltip.sc.horizons[tooltip.h];
            if (!result || result.insufficient_data) return null;
            return (
              <div style={{
                background: '#141820', border: '1px solid #2a3445', borderRadius: '8px',
                padding: '16px', display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '12px',
              }}>
                <div>
                  <div style={{ fontSize: '10px', color: '#4a5568', marginBottom: '4px', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Signal</div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: '#e2e8f0' }}>{tooltip.sc.description}</div>
                  <div style={{ fontSize: '10px', color: '#64748b', marginTop: '2px' }}>{HORIZON_LABELS[tooltip.h]} horizon</div>
                </div>
                <div>
                  <div style={{ fontSize: '10px', color: '#4a5568', marginBottom: '4px', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Returns</div>
                  <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                    Signal avg: <span style={{ color: '#e2e8f0', fontWeight: 700 }}>{fmt(result.mean_signal)}</span>
                  </div>
                  <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                    Baseline avg: <span style={{ color: '#e2e8f0' }}>{fmt(result.mean_baseline)}</span>
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 700, marginTop: '4px', color: cellColor(result) }}>
                    Excess: {fmt(result.excess_return)}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '10px', color: '#4a5568', marginBottom: '4px', letterSpacing: '0.1em', textTransform: 'uppercase' as const }}>Statistics</div>
                  <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                    N events: <span style={{ color: '#e2e8f0', fontWeight: 700 }}>{fmtN(result.n)}</span>
                    <span style={{ color: '#374151' }}> / {fmtN(result.n_baseline)} baseline</span>
                  </div>
                  {result.p_value !== null && (
                    <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                      p={result.p_value.toFixed(3)}
                      {result.q_value !== null && <span style={{ marginLeft: '6px' }}>q={result.q_value.toFixed(3)}</span>}
                    </div>
                  )}
                  {result.cohens_d !== null && (
                    <div style={{ fontSize: '12px', color: '#94a3b8' }}>
                      Cohen's d={result.cohens_d.toFixed(3)}
                    </div>
                  )}
                  {result.ci_lower !== null && result.ci_upper !== null && (
                    <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                      95% CI [{result.ci_lower.toFixed(2)}%, {result.ci_upper.toFixed(2)}%]
                    </div>
                  )}
                  {result.significant && (
                    <div style={{ fontSize: '10px', color: '#4ade80', marginTop: '4px', fontWeight: 700 }}>
                      ★ Significant after BH FDR correction
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
        </div>
      )}

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
        .spin { animation: spin 1s linear infinite; }
      `}</style>
    </div>
  );
}
