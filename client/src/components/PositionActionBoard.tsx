import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useQuery } from 'react-query';
import axios from 'axios';
import { POSITION_SEEDS, isFrameworkExcluded, LIMITS } from '../data/portfolio-framework';
import { SectorOverride } from '../data/framework-overrides';
import { persistSetting, SYNCED_KEYS, FRAMEWORK_CHANGED_EVENT } from '../utils/userSettings';
import { loadFrameworkOverrides, resolveFramework, ResolvedPosition } from '../utils/framework';
import PositionTrimChart, { ChartRung } from './PositionTrimChart';
import { useMarketState } from './MarketStateGauge';
import RulesPanel from './RulesPanel';
import {
  scoreReplay, scoreLive, UniverseBacktest, verdictOf, rebuyVerdictOf, standingOf, standingNote, governActions,
  recordKeyOf, TrackRecord, trackRecords, SavedBacktest, SavedBacktests, savedBacktestsKey, policyKeyOf, Standing, REBUY_PCT, ReplayAudit, ReplaySnapshot, AuditRow, AuditCell, Verdict,
  MIN_WEEKS, FLAT_EDGE_PTS,
} from '../utils/boardReplay';
import { readFundamentals } from '../utils/fundamentals';
import {
  computePositionActions,
  computeEntryCandidates,
  loadTrimPolicy as loadPolicy,
  TRIM_POLICY_KEY as POLICY_KEY,
  TrimPolicy,
  TrimPosition,
  TrimIndicators,
  PositionAction,
  RecentTrim,
  RecentBuy,
  NEAR_MOVE_PCT,
} from '../utils/trimEngine';

const mono = "'IBM Plex Mono', 'Courier New', monospace";
const C = {
  card: '#10141c', inner: '#141820',
  border: '#1e2535', text: '#e2e8f0', sub: '#94a3b8', dim: '#4a5568', dimmer: '#334155',
  accent: '#00d4aa', a2: '#4f8fff',
  up: '#22c55e', down: '#ef4444', warn: '#f59e0b', orange: '#fb923c',
};

/**
 * Floor for the chart pane, and therefore for the lists beside it.
 *
 * Shared rather than written twice: the lists are sized off the row the chart
 * establishes, so if these two drift apart the lists either crop early or
 * overhang the chart — which is the bug this replaced.
 */
const CHART_MIN_HEIGHT = 420;
const SECTORS_KEY = 'portfolio-framework-sectors-v2';

/** Price targets you set on the card above this one — CAD, per symbol. */
function loadUserTargets(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem('timing-user-targets') ?? '{}'); }
  catch { return {}; }
}

function loadSectorOverrides(): Record<string, SectorOverride> {
  try { return JSON.parse(localStorage.getItem(SECTORS_KEY) ?? '{}'); }
  catch { return {}; }
}

const money = (v: number) => `$${Math.round(v).toLocaleString('en-CA')}`;

/**
 * Two lines per row rather than five columns. Three lists have to sit side by
 * side, so each gets roughly a third of the pane — symbol on top, the P&L it is
 * sorted by and the amount underneath. Sleeve % and the reason move into the
 * hover title; they are detail, and the chart shows them on selection anyway.
 */

/**
 * Row colour is the whole message: red take some off, green put some in, grey
 * nothing to do. A trim already acted on keeps its red but loses its fill —
 * still a trim, just not asking again.
 */
/**
 * Red is reserved for closing a position outright. Taking something off one you
 * are keeping is amber — a smaller act, and it should not read like an exit.
 */
const DIRECTION_STYLE: Record<PositionAction['direction'], { rgb: string; color: string; edge: string }> = {
  sell: { rgb: '239,68,68', color: '#fecaca', edge: C.down },
  trim: { rgb: '245,158,11', color: '#fde68a', edge: C.warn },
  add: { rgb: '34,197,94', color: '#bbf7d0', edge: C.up },
  hold: { rgb: '148,163,184', color: C.dim, edge: C.border },
  // Its own hue, not a shade of add: buying more of something you hold and
  // opening a position you do not are different decisions with different risk.
  enter: { rgb: '79,143,255', color: '#bfdbfe', edge: C.a2 },
};

/**
 * The column a row sits in: where it is headed, but only once the trigger is
 * close. A hold that merely leans one way stays in Hold — otherwise most of the
 * book lands in Add and the column stops being a shortlist.
 */
const columnOf = (a: PositionAction): PositionAction['direction'] =>
  (a.pending && a.near ? a.pending : a.direction);

const ROW_STYLE = (a: PositionAction, selected: boolean): React.CSSProperties => {
  const s = DIRECTION_STYLE[a.direction];
  const base: React.CSSProperties = {
    display: 'flex', flexDirection: 'column', gap: 1, alignItems: 'stretch',
    padding: '4px 6px', cursor: 'pointer', textAlign: 'left', width: '100%',
    border: 'none', borderLeft: '3px solid transparent', borderRadius: 3,
    fontFamily: mono, transition: 'background 0.1s', marginBottom: 2,
  };
  /**
   * Waiting on a trigger: in the column it is headed for, in that column's
   * colour, but dashed and unfilled. The same treatment as an exit add, for
   * the same reason — it has to be findable where the action will happen
   * without reading as something to do today. A filled row asks; a dashed one
   * is only watching.
   */
  // Leaning one way but not close: an ordinary hold row, with only its edge
  // saying which way. Enough to scan the Hold column by colour.
  if (a.pending && !a.near) {
    const p = DIRECTION_STYLE[a.pending];
    return {
      ...base,
      background: selected ? `rgba(${s.rgb},0.14)` : 'transparent',
      borderLeft: `3px dotted ${p.edge}88`,
      color: s.color,
    };
  }
  if (a.pending) {
    const p = DIRECTION_STYLE[a.pending];
    return {
      ...base,
      background: selected ? `rgba(${p.rgb},0.13)` : 'transparent',
      border: `1px dashed ${p.edge}55`,
      borderLeft: `3px dashed ${p.edge}aa`,
      color: `${p.edge}dd`,
    };
  }
  if (a.direction === 'hold') {
    return {
      ...base,
      background: selected ? `rgba(${s.rgb},0.14)` : 'transparent',
      borderLeftColor: s.edge,
      color: s.color,
    };
  }
  // An add on a position marked for exit is outlined rather than filled: it
  // buys a faster way out, not a bigger holding, and must not read the same as
  // building something you intend to keep. Still dims once acted on — the two
  // treatments are independent, so an exit add you already made shows both.
  if (a.add?.onExit) {
    return {
      ...base,
      background: selected ? `rgba(${s.rgb},0.14)` : 'transparent',
      border: `1px dashed ${a.suppressed ? `${s.edge}44` : `${s.edge}77`}`,
      borderLeft: `3px dashed ${a.suppressed ? `${s.edge}55` : s.edge}`,
      color: a.suppressed ? `${s.edge}cc` : s.color,
      opacity: a.suppressed ? 0.75 : 1,
    };
  }
  return {
    ...base,
    background: a.suppressed
      ? (selected ? `rgba(${s.rgb},0.10)` : 'transparent')
      : (selected ? `rgba(${s.rgb},0.24)` : `rgba(${s.rgb},0.11)`),
    borderLeftColor: a.suppressed ? `${s.edge}55` : s.edge,
    color: a.suppressed ? `${s.edge}cc` : s.color,
    opacity: a.suppressed ? 0.75 : 1,
  };
};

const STANDING: Record<Standing | 'declared', { label: string; color: string }> = {
  proven: { label: 'Proven', color: C.up },
  against: { label: 'Record against it', color: C.down },
  unproven: { label: 'Unproven', color: C.sub },
  declared: { label: 'Your plan', color: C.a2 },
};

const Row: React.FC<{ a: PositionAction; selected: boolean; onClick: () => void; record?: TrackRecord }> = ({ a, selected, onClick, record }) => {
  const pnl = a.unrealizedPnLPct;
  const standing = a.governed?.standing ?? (record ? standingOf(record.row) : null);
  // Hollow when there is no record at all, or too few weeks to have one
  const hollow = standing === 'unproven' && (!record || verdictOf(record.row) === 'thin');
  const detail = [
    a.label,
    `${a.currentPct.toFixed(1)}% of sleeve`,
    a.suppressed
      ? (a.direction === 'add'
        ? `already added ${a.lastBuyDaysAgo ?? '?'}d ago`
        : `already trimmed ${a.lastTrimDaysAgo ?? '?'}d ago`)
      : null,
  ].filter(Boolean).join(' · ');
  return (
    <button onClick={onClick} title={`${a.symbol} — ${detail}${standing ? `\nTrack record: ${a.governed?.note ?? standingNote(record, standing)}` : ''}`} style={ROW_STYLE(a, selected)}>
      <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 4 }}>
        <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.02em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {a.symbol}
        </span>
        {/* the sort key, so the ordering is legible rather than implied */}
        {/* An entry has no P&L; what it is ranked on is its score */}
        {a.direction === 'enter' && a.score != null ? (
          <span title="Entry score out of 100" style={{ fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap', color: a.score >= 75 ? C.up : C.a2 }}>
            {a.score}
          </span>
        ) : (
          <span style={{ fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap', color: pnl == null ? C.dimmer : pnl >= 0 ? C.up : C.down }}>
            {pnl == null ? '—' : `${pnl >= 0 ? '+' : ''}${pnl.toFixed(0)}%`}
          </span>
        )}
      </span>
      <span style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 4 }}>
        {/* WHY, on the row. "Exit" and "up 50%, lock some in" are not the same
            instruction and must not both render as an anonymous red box. */}
        <span style={{ display: 'flex', alignItems: 'center', gap: 3, minWidth: 0 }}>
          <span style={{
            fontSize: 8, fontWeight: 700, letterSpacing: '0.04em', whiteSpace: 'nowrap',
            overflow: 'hidden', textOverflow: 'ellipsis',
            padding: '0 3px', borderRadius: 2,
            background: 'rgba(255,255,255,0.09)',
            opacity: a.suppressed ? 0.7 : 1,
          }}>
            {a.governed?.from ? '✕ ' : ''}{a.reasonTag}{a.add?.onExit ? '*' : ''}
          </span>
          {/* Whether this kind of suggestion has a record behind it. Filled when
              the audit reached a verdict, hollow when there were too few weeks
              to say, absent when it has never been backtested. */}
          {standing && (
            <span
              aria-label={STANDING[standing].label}
              style={{
                flex: 'none', width: 6, height: 6, borderRadius: 3, boxSizing: 'border-box',
                background: hollow ? 'transparent' : STANDING[standing].color,
                border: hollow ? `1px solid ${C.sub}` : 'none',
                opacity: record?.stale ? 0.45 : 1,
              }}
            />
          )}
        </span>
        <span style={{ fontSize: 9, opacity: 0.9, whiteSpace: 'nowrap' }}>
          {a.direction === 'hold' ? `${a.currentPct.toFixed(1)}%` : money(a.amountCAD)}
          {/* Small enough that it may not be worth the trade — shown, not hidden */}
          {a.trim?.capReason === 'below-min-trade' && (
            <span title="below the minimum trade size" style={{ opacity: 0.6 }}>*</span>
          )}
        </span>
      </span>
    </button>
  );
};

const GroupHeader: React.FC<{
  color: string; label: string; count: number; total?: number; sub?: string; totalNote?: string;
}> = ({ color, label, count, total, sub, totalNote }) => (
  <div style={{
    fontFamily: mono, letterSpacing: '0.1em', textTransform: 'uppercase',
    padding: '0 6px 5px', borderBottom: `2px solid ${color}`, marginBottom: 5,
  }}>
    <div style={{ fontSize: 9, fontWeight: 700, color }}>
      ■ {label} · {count}
    </div>
    <div style={{ fontSize: 8, color: C.dim, marginTop: 2, minHeight: 10 }}>
      {total != null && total > 0 ? money(total) : ''}
      {sub && <span> {sub}</span>}
      {totalNote && <span style={{ color: C.dimmer }}> {totalNote}</span>}
    </div>
  </div>
);

/**
 * Does each kind of suggestion tend to be right?
 *
 * Three views of the same question, most general first:
 *
 *  - Across every tracked asset: each suggestion, backtested on a few hundred
 *    stocks and funds over two years. The broad answer.
 *  - On your holdings: the same, on what you actually held, with what you did.
 *  - Live record: what the board really showed you, from the day it started
 *    keeping one. The only view with nothing assumed, and the slowest to fill.
 *
 * The earlier version of this table printed an "edge" in points, coloured,
 * with no word for what it meant. Each row now carries a verdict in words, and
 * the two numbers behind it are labelled as what they are.
 */
interface UniverseRun {
  status: 'idle' | 'running' | 'done' | 'error';
  done: number;
  total: number;
  result: ReplayAudit | null;
  stale: boolean;
  /** The day the result was computed; it is kept across reloads. */
  ranAt: string | null;
}

/**
 * The last result of each backtest, kept in the browser and on the server.
 *
 * The backtest across every asset takes minutes, and its verdicts are shown on
 * the board's rows — which would otherwise be blank until the audit had been
 * opened and left to finish, every time the page loaded. Stored with the rules
 * it ran under, so a result from older rules can be marked as such. The server
 * needs them too: its board (phone alerts and cards) holds back the same rows.
 */
function loadBacktests(portfolioId: string): SavedBacktests {
  try { return JSON.parse(localStorage.getItem(savedBacktestsKey(portfolioId)) ?? '{}') || {}; } catch { return {}; }
}
function saveBacktest(portfolioId: string, which: 'universe' | 'holdings', result: ReplayAudit, policyKey: string) {
  try {
    const entry: SavedBacktest = { result, policyKey, ranAt: new Date().toLocaleDateString('en-CA') };
    const all = { ...loadBacktests(portfolioId), [which]: entry };
    const key = savedBacktestsKey(portfolioId);
    if ((SYNCED_KEYS as readonly string[]).includes(key)) persistSetting(key, all);
    else localStorage.setItem(key, JSON.stringify(all));
  } catch { /* storage full or blocked: the result still shows for this visit */ }
}

const VERDICT: Record<Verdict, { label: string; color: string; note: string }> = {
  worked: { label: 'Worked', color: C.up, note: 'Beat the typical asset at 20 and at 60 days, and in both halves of the period on their own.' },
  backfired: { label: 'Backfired', color: C.down, note: 'Did worse than the typical asset at 20 and at 60 days, and in both halves of the period. You would have done better ignoring it.' },
  mixed: { label: 'Mixed', color: C.warn, note: 'There is a 60-day edge, but 20 days points the other way, or only one half of the period carries it. Not a record to lean on.' },
  flat: { label: 'No clear effect', color: C.sub, note: `Within ${FLAT_EDGE_PTS} points of the typical asset — nothing to conclude.` },
  thin: { label: 'Too few to say', color: C.dim, note: `Outcomes from fewer than ${MIN_WEEKS} separate weeks.` },
};

const BacktestTable: React.FC<{ rows: AuditRow[]; acted?: boolean }> = ({ rows, acted }) => {
  const cell: React.CSSProperties = { padding: '6px 10px', fontFamily: mono, fontSize: 11, color: C.text, whiteSpace: 'nowrap', verticalAlign: 'top' };
  const head: React.CSSProperties = { ...cell, fontSize: 10, letterSpacing: '0.06em', color: C.dim, textAlign: 'left', fontWeight: 700 };
  const After: React.FC<{ s?: AuditCell }> = ({ s }) => {
    if (!s || s.count === 0 || s.rightPct == null) return <td style={{ ...cell, color: C.dim }}>no outcomes yet</td>;
    const e = s.edgePct;
    const thin = s.weeks < MIN_WEEKS;
    const tone = thin || e == null || Math.abs(e) < FLAT_EDGE_PTS ? C.sub : e > 0 ? C.up : C.down;
    const half = (v: number | null) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}`);
    return (
      <td style={cell} title={`Edge in the earlier half of the period ${half(s.halves[0])}, in the later half ${half(s.halves[1])}`}>
        <div>right {s.rightPct.toFixed(0)}% of {s.count} · {s.weeks} wk</div>
        <div style={{ color: tone, fontWeight: 700 }}>
          {e == null ? '—' : `${Math.abs(e).toFixed(1)}% ${e >= 0 ? 'better' : 'worse'} than typical`}
        </div>
      </td>
    );
  };
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th style={head}>Suggestion</th>
            <th style={head}>Times</th>
            <th style={head}>Assets</th>
            <th style={head}>Standing</th>
            <th style={head}>After 20 days</th>
            <th style={head}>After 60 days</th>
            <th style={head} title={`Trims only: sell the slice, buy it back if it closes ${REBUY_PCT}% lower within 60 sessions`}>Buy-back {REBUY_PCT}% lower · 60 days</th>
            {acted && <th style={head}>You traded that way</th>}
            {acted && <th style={head}>After 60 days, when you did</th>}
            <th style={head} title="Suggestions made while two or more of trend, rates, stress and breadth were against buying">60 days · risk-off</th>
            <th style={head} title="Suggestions made on every other day">60 days · otherwise</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const v = VERDICT[verdictOf(r)];
            const st = STANDING[standingOf(r)];
            const rb = r.direction === 'trim' ? VERDICT[rebuyVerdictOf(r)] : null;
            const c60 = r.at[60]?.all;
            return (
              <tr key={`${r.direction}-${r.state}-${r.kind}`} style={{ borderTop: `1px solid ${C.border}` }}>
                <td style={{ ...cell, color: DIRECTION_STYLE[r.direction].edge, fontWeight: 700 }}>
                  {r.state === 'close' ? '┄ ' : ''}{r.direction.toUpperCase()} · {r.kind}
                </td>
                <td style={cell}>{r.proposals}</td>
                <td style={cell}>{r.assets}</td>
                <td style={cell}>
                  <div style={{ color: st.color, fontWeight: 700 }}>{st.label}</div>
                  <div style={{ color: C.sub }} title={v.note}>price: {v.label.toLowerCase()}</div>
                  {rb && <div style={{ color: C.sub }}>buy-back: {rb.label.toLowerCase()}</div>}
                </td>
                <After s={r.at[20]?.all} />
                <After s={r.at[60]?.all} />
                {r.direction !== 'trim' || !c60 || c60.rebuyPct == null ? (
                  <td style={{ ...cell, color: C.dim }}>{r.direction !== 'trim' ? (c60?.dipPct != null ? `typical low ${c60.dipPct.toFixed(0)}%` : '—') : 'no outcomes yet'}</td>
                ) : (
                  <td style={cell} title={`Edge in the earlier half ${c60.rebuyHalves?.[0]?.toFixed(1) ?? '—'}, in the later half ${c60.rebuyHalves?.[1]?.toFixed(1) ?? '—'}. Typical low in the window ${c60.dipPct?.toFixed(0) ?? '—'}%`}>
                    <div>reached {(c60.filledPct ?? 0).toFixed(0)}% · {c60.rebuyPct >= 0 ? '+' : ''}{c60.rebuyPct.toFixed(1)} vs holding</div>
                    <div style={{
                      fontWeight: 700,
                      color: c60.weeks < MIN_WEEKS || c60.rebuyEdgePct == null || Math.abs(c60.rebuyEdgePct) < FLAT_EDGE_PTS ? C.sub : c60.rebuyEdgePct > 0 ? C.up : C.down,
                    }}>
                      {c60.rebuyEdgePct == null ? '—' : `${Math.abs(c60.rebuyEdgePct).toFixed(1)} ${c60.rebuyEdgePct >= 0 ? 'better' : 'worse'} than average`}
                    </div>
                  </td>
                )}
                {acted && <td style={cell}>{r.followed} of {r.proposals}</td>}
                {acted && <After s={r.at[60]?.followed} />}
                <After s={r.at[60]?.riskOff} />
                <After s={r.at[60]?.calm} />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

/**
 * Did adds made in risk-off conditions do worse than the rest?
 *
 * The one question `policy.marketDial` turns on. Answered across every kind
 * of add together, because the rule would apply to all of them, and held to
 * the same bar as a row's verdict: enough separate weeks, and a gap worth
 * naming.
 */
const RegimeNote: React.FC<{ result: ReplayAudit | null; style: React.CSSProperties }> = ({ result, style }) => {
  const split = result?.addsByRegime?.[60];
  if (!split) return null;
  const { riskOff, calm } = split;
  const say = (c: AuditCell) => (c.count === 0 || c.edgePct == null ? 'none with an outcome yet'
    : `${Math.abs(c.edgePct).toFixed(1)}% ${c.edgePct >= 0 ? 'better' : 'worse'} than typical (${c.count} adds over ${c.weeks} weeks)`);
  const gap = riskOff.edgePct != null && calm.edgePct != null ? calm.edgePct - riskOff.edgePct : null;
  const thin = riskOff.weeks < MIN_WEEKS || calm.weeks < MIN_WEEKS || gap == null;
  const verdict = thin ? { text: 'Too few weeks on one side to say whether a risk-off rule would help.', color: C.dim }
    : gap! >= FLAT_EDGE_PTS ? { text: 'Adds did clearly worse in risk-off conditions: the risk-off rule (Rules → Sizing) would have helped.', color: C.up }
    : gap! <= -FLAT_EDGE_PTS ? { text: 'Adds did better in risk-off conditions: the risk-off rule would have cost you. Leave it off.', color: C.down }
    : { text: 'No clear difference: the risk-off rule would not have helped. Leave it off.', color: C.sub };
  return (
    <div style={{ ...style, background: C.card, border: `1px solid ${C.border}`, borderRadius: 5, padding: '8px 12px', margin: '8px 0' }}>
      <div><b style={{ color: C.text }}>Adds by market conditions, after 60 days</b> — risk-off is two or more of trend, rates, stress and breadth against buying.</div>
      <div>In risk-off conditions: {say(riskOff)}. Otherwise: {say(calm)}.</div>
      <div style={{ color: verdict.color, fontWeight: 700 }}>{verdict.text}</div>
    </div>
  );
};

const AuditPanel: React.FC<{
  audit: any; replay: ReplayAudit | null; replayLoading: boolean;
  universe: UniverseRun; onRerun: () => void;
}> = ({ audit, replay, replayLoading, universe, onRerun }) => {
  const [tab, setTab] = useState<'universe' | 'holdings' | 'live'>('universe');
  const text: React.CSSProperties = { fontFamily: mono, fontSize: 12, color: C.sub, lineHeight: 1.6, maxWidth: 940 };
  const small: React.CSSProperties = { fontFamily: mono, fontSize: 11, color: C.dim, lineHeight: 1.6, maxWidth: 940 };
  const u = universe.result;
  // Scored here, by the scorer the backtests use, from the raw record
  const live = useMemo<ReplayAudit | null>(
    () => (audit?.rows?.length ? scoreLive(audit.rows, audit.horizons ?? [20, 60]) : null),
    [audit],
  );

  const tabs = [
    { key: 'universe' as const, label: 'All tracked assets', sub: u ? `${u.assets} assets` : universe.status === 'running' ? `${universe.done}/${universe.total}` : '' },
    { key: 'holdings' as const, label: 'Your holdings', sub: replay ? `${replay.assets} positions` : '' },
    { key: 'live' as const, label: 'Live record', sub: audit?.since ? `${audit.daysLogged} day${audit.daysLogged === 1 ? '' : 's'}` : 'new' },
  ];

  return (
    <div style={{ padding: '12px 16px', background: C.inner, border: `1px solid ${C.border}`, borderRadius: 6, marginBottom: 12 }}>
      <div style={{ fontFamily: mono, fontSize: 13, fontWeight: 700, color: C.text, marginBottom: 8 }}>
        Is each suggestion worth following?
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        {tabs.map(t => (
          <button
            key={t.key} onClick={() => setTab(t.key)}
            style={{
              fontFamily: mono, fontSize: 12, fontWeight: 700, padding: '6px 12px', borderRadius: 5, cursor: 'pointer',
              color: tab === t.key ? C.text : C.dim,
              background: tab === t.key ? 'rgba(0,212,170,0.12)' : 'transparent',
              border: `1px solid ${tab === t.key ? `${C.accent}55` : C.border}`,
            }}
          >
            {t.label} {t.sub && <span style={{ fontWeight: 400, color: tab === t.key ? C.sub : C.dimmer }}>{t.sub}</span>}
          </button>
        ))}
      </div>

      {/* How to read a row — the same on all three tabs, so it is said once */}
      {(
        <div style={{ ...text, background: C.card, border: `1px solid ${C.border}`, borderRadius: 5, padding: '8px 12px', marginBottom: 10 }}>
          <div><b style={{ color: C.text }}>Right</b> — how often the price then moved the way the suggestion wanted: up after an add, down after a trim or a sell.</div>
          <div>
            <b style={{ color: C.text }}>Better or worse than typical</b> — how much further it moved that way than the typical asset over the same days (the middle one, so a few big winners do not skew it).
            This is the number that says whether the suggestion added anything; a rising market makes every add look right.
          </div>
          <div>
            <span style={{ color: C.up, fontWeight: 700 }}>Green</span> the suggestion was right on average ·{' '}
            <span style={{ color: C.down, fontWeight: 700 }}>red</span> you would have done better ignoring it ·{' '}
            <span style={{ color: C.sub, fontWeight: 700 }}>grey</span> outcomes from under {MIN_WEEKS} separate weeks, or within {FLAT_EDGE_PTS} points of typical — nothing to conclude.
          </div>
          <div>
            <b style={{ color: C.text }}>Verdict</b> — the 60-day result sets the direction, but it is only called <span style={{ color: C.up, fontWeight: 700 }}>Worked</span> or{' '}
            <span style={{ color: C.down, fontWeight: 700 }}>Backfired</span> when the 20-day result agrees and so do the earlier and later half of the period, each on its own.
            Otherwise it is <span style={{ color: C.warn, fontWeight: 700 }}>Mixed</span>. Weeks are counted, not rows: twenty assets flagged in the same week are one event.
          </div>
          <div>
            <b style={{ color: C.text }}>Buy-back</b> — for trims, the trade a trim really is: sell the slice, and buy it back if price closes {REBUY_PCT}% lower inside the window.
            If it does, that is {REBUY_PCT} points gained; if not, the slice is gone and whatever the price did is the result. Shown against holding, and against the same trade on the average asset — averages here, because what separates a good trim from a bad one is how much was given up on the ones that ran away.
          </div>
          <div>
            <b style={{ color: C.text }}>Standing</b> — <span style={{ color: C.up, fontWeight: 700 }}>Proven</span>: an add or sell whose price test worked, or a trim where either the price test or the buy-back test worked (same bar: 10 separate weeks, 20 and 60 days agreeing, both halves agreeing).{' '}
            <span style={{ color: C.down, fontWeight: 700 }}>Record against it</span>: a test backfired and nothing speaks for it. <span style={{ color: C.sub, fontWeight: 700 }}>Unproven</span>: everything else.
          </div>
          <div>
            <b style={{ color: C.text }}>On the board</b> — the dot beside each row's reason is its standing. A kind whose record is against it is not proposed: the row moves to Hold, marked ✕, and says what it would have asked.
            Rules that carry out your own plan (bands, caps, ladder rungs, your targets) are never held back. Read from All tracked assets, or Your holdings for rules that only fire there.
          </div>
        </div>
      )}

      {tab === 'universe' && (
        <>
          <div style={{ ...text, marginBottom: 8 }}>
            {universe.status === 'running' && `Backtesting ${universe.total} assets — ${universe.done} done…`}
            {universe.status === 'error' && 'The backtest could not be run. '}
            {universe.status === 'idle' && 'Loading the list of tracked assets…'}
            {u && universe.status === 'done' && (
              `Each suggestion, backtested on ${u.assets} tracked stocks and funds, one day a week from ${u.from} to ${u.to}: `
              + `${u.proposals.toLocaleString('en-CA')} suggestions in all. Each asset is treated as a small position bought a year earlier, and joins from the date it has a year of history.`
              + (universe.ranAt ? ` Last run ${universe.ranAt}.` : '')
            )}
            {(universe.stale || universe.status === 'error' || universe.status === 'done') && (
              <button onClick={onRerun} style={{ marginLeft: 8, fontFamily: mono, fontSize: 11, fontWeight: 700, color: C.accent, background: 'transparent', border: `1px solid ${C.accent}66`, borderRadius: 4, padding: '2px 8px', cursor: 'pointer' }}>
                {universe.stale ? 'Rules changed — run again' : universe.status === 'error' ? 'Try again' : 'Run again'}
              </button>
            )}
          </div>
          {u && u.byKind.length > 0 && <BacktestTable rows={u.byKind} />}
          <RegimeNote result={u} style={text} />
          <div style={{ ...small, marginTop: 8 }}>
            Tests the signals only: with no real position, the rules about size (bands, sector caps) cannot fire here — see Your holdings for those.
            “Typical” is the middle result of every tracked asset on the same days. ┄ marks a row that was only close to a trigger.
            Not replayed, for lack of any history: price targets, earnings, insiders, Fibonacci, basing, the risk record and the Quality Scorecard.
            The assets are the ones you track today, so names that failed or that you dropped along the way are missing — every result is measured against the typical one of these, which limits that bias but does not remove it.
          </div>
        </>
      )}

      {tab === 'holdings' && (
        <>
          <div style={{ ...text, marginBottom: 8 }}>
            {replayLoading && 'Rebuilding two years of weekly boards…'}
            {!replayLoading && !replay && 'No history could be rebuilt — run “Calculate / Update PnL” so past positions are known.'}
            {replay && (
              `The same, on what you actually held each week from ${replay.from} to ${replay.to} — ${replay.assets} positions, `
              + `including ones you have since sold: ${replay.proposals} suggestions. Here “typical” is the middle result of everything you held at the time.`
            )}
          </div>
          {replay && replay.byKind.length > 0 && <BacktestTable rows={replay.byKind} acted />}
          <RegimeNote result={replay} style={text} />
          <div style={{ ...small, marginTop: 8 }}>
            Applies today's roles, bands and rules to the past. Positions you now mark for exit are left out — that is a decision made with hindsight.
            “You traded that way” is a trade in the same direction within two weeks.
          </div>
        </>
      )}

      {tab === 'live' && (
        <>
          <div style={{ ...text, marginBottom: 8 }}>
            {!audit?.since
              ? 'Nothing recorded yet. The board logs what it shows once a day from now on; the first results appear twenty trading days after the first suggestion.'
              : `What the board actually showed you, recorded since ${audit.since}: ${audit.proposals} suggestion${audit.proposals === 1 ? '' : 's'} over ${audit.daysLogged} day${audit.daysLogged === 1 ? '' : 's'}. `
                + `${audit.matured?.[20] ?? 0} have a 20-day outcome and ${audit.matured?.[60] ?? 0} a 60-day one. `
                + 'Unlike the backtests this includes everything — targets, earnings, insiders, your exits — exactly as shown on the day. '
                + 'Here “typical” is the middle result of everything you held that day.'}
            {audit?.afterGap > 0 && ` ${audit.afterGap} suggestion${audit.afterGap === 1 ? ' was' : 's were'} first seen after days with no log and ${audit.afterGap === 1 ? 'is' : 'are'} left out: ${audit.afterGap === 1 ? 'its' : 'their'} real start date is not known.`}
            {audit?.daysMissed > 0 && ` Nothing was logged on ${audit.daysMissed} day${audit.daysMissed === 1 ? '' : 's'} (weekends included) since the record began.`}
            {audit?.ruleVersions > 1 && ` The rules changed ${audit.ruleVersions - 1} time${audit.ruleVersions === 2 ? '' : 's'} over this record, so it grades the board as it was, not today's rules alone.`}
          </div>
          {live && live.byKind.length > 0 && <BacktestTable rows={live.byKind} acted />}
          <div style={{ ...small, marginTop: 8 }}>
            A suggestion that stays on the board for weeks counts once, from the first day it was logged — and the board is only logged on days you open it,
            so a suggestion that appeared while you were away is dated from your next visit. “You traded that way” is a trade in the same direction within two weeks.
          </div>
        </>
      )}
    </div>
  );
};

// ── board ────────────────────────────────────────────────────────────────────

interface Props {
  positions: TrimPosition[];
  indicators?: Record<string, TrimIndicators>;
  /** Trims in market-value CAD; the caller converts to the simulator's cost basis. */
  onApplyToSimulator?: (trims: { symbol: string; trimCAD: number }[]) => void;
  portfolioId?: string;
}

const ORDER: Record<PositionAction['direction'], number> = { sell: 0, trim: 1, add: 2, hold: 3, enter: 4 };

const PositionActionBoard: React.FC<Props> = ({
  positions, indicators, onApplyToSimulator, portfolioId = 'master-portfolio',
}) => {
  // Off by default: entries are a different job from managing what you hold,
  // and the data behind them is only fetched once the column is asked for.
  const [showEntry, setShowEntry] = useState(false);
  // Declared up here because opening the audit also loads the tracked universe
  const [auditOpen, setAuditOpen] = useState(false);
  const [overrides, setOverrides] = useState(loadFrameworkOverrides);
  const [sectorOverrides, setSectorOverrides] = useState(loadSectorOverrides);
  const [userTargets, setUserTargets] = useState(loadUserTargets);
  const [policy, setPolicy] = useState<TrimPolicy>(loadPolicy);
  const [showPolicy, setShowPolicy] = useState(false);
  const [limitsRev, setLimitsRev] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    const reload = () => {
      setOverrides(loadFrameworkOverrides()); setSectorOverrides(loadSectorOverrides()); setUserTargets(loadUserTargets());
      // The limits are applied in place by `framework.ts`; this makes the board re-read them
      setLimitsRev(r => r + 1);
    };
    window.addEventListener(FRAMEWORK_CHANGED_EVENT, reload);
    return () => window.removeEventListener(FRAMEWORK_CHANGED_EVENT, reload);
  }, []);

  const savePolicy = useCallback((p: TrimPolicy) => { setPolicy(p); persistSetting(POLICY_KEY, p); }, []);

  const lookbackDays = Math.max(180, Math.ceil(policy.cooldownDays * 2));
  const { data: trimsData } = useQuery(
    ['recent-trims', portfolioId, lookbackDays],
    async () => (await axios.get(`/api/pnl/recent-trims/${portfolioId}`, { params: { days: lookbackDays, buyDays: 1825 } })).data,
    { staleTime: 5 * 60 * 1000, retry: 1 },
  );
  const recentTrims: Record<string, RecentTrim> = trimsData?.bySymbol ?? {};
  // Same request, other side of the ledger — greys an add you already made
  const recentBuys: Record<string, RecentBuy> = trimsData?.buysBySymbol ?? {};

  /**
   * EMAs for every holding, from the same endpoint the price chart draws — so
   * an "above trend" trim agrees with the lines on screen when you ask why.
   */
  const emaSymbols = useMemo(
    () => positions.filter(p => p.shares > 0.001 && p.marketValue > 1).map(p => p.symbol).sort(),
    [positions],
  );
  // Shared with the sidebar gauge through the query key — one request, one reading
  const market = useMarketState();

  /**
   * The thresholds the risk exit is using, sent along so the server replays
   * the *same* rule over each symbol's history — and each symbol's sector, so
   * it is replayed against the same benchmark. Part of the query key: change a
   * threshold and the record is recomputed for the rule as it now stands.
   */
  const riskParams = useMemo(() => ({
    belowEma200Pct: policy.riskExit.belowEma200Pct,
    momentum20Pct: policy.riskExit.momentum20Pct,
    corrMinEpisodes: policy.correction.minEpisodes,
    dipMinEvents: policy.meanReversion.minEvents,
    sectors: Object.fromEntries(emaSymbols.map(s => [s, resolveFramework(s, overrides)?.sector ?? ''])),
  }), [policy.riskExit.belowEma200Pct, policy.riskExit.momentum20Pct, policy.correction.minEpisodes,
    policy.meanReversion.minEvents, emaSymbols, overrides]);

  const { data: emaData } = useQuery(
    ['ema-batch', emaSymbols.join(','), JSON.stringify(riskParams)],
    async () => (await axios.post('/api/pnl/ema-batch', {
      symbols: emaSymbols,
      types: Object.fromEntries(positions.map(p => [p.symbol, p.type ?? 's'])),
      risk: riskParams,
    })).data,
    { enabled: emaSymbols.length > 0, staleTime: 15 * 60 * 1000, retry: 1 },
  );

  /**
   * Names you could open a position in: the custom watchlist plus anything you
   * used to hold. Everything behind the ENTRY toggle is lazy — this is ~190
   * symbols against an endpoint that walks each one's full price history, so it
   * must not run for the majority of visits that never open the column.
   */
  const { data: watchlistData, isLoading: watchlistLoading, isError: watchlistError } = useQuery(
    'watchlist-data',
    async () => (await axios.get('/api/watchlist')).data as
      { active: string[]; inactive: string[]; custom: string[] },
    { enabled: showEntry || auditOpen, staleTime: 5 * 60_000, cacheTime: 30 * 60_000, retry: 1 },
  );

  const heldSymbols = useMemo(
    () => positions.filter(p => p.shares > 0.001).map(p => p.symbol),
    [positions],
  );

  /**
   * Everything tracked by sector on the Market page — a few hundred names and
   * the sector and thematic funds — joins the watchlist. Same lazy rule: only
   * once the column is asked for. It also supplies a sector for names the
   * framework has never classified, which the score needs.
   */
  const { data: sectorUniverse, isLoading: sectorUniverseLoading } = useQuery(
    'market-sector-universe',
    async () => (await axios.get('/api/market/sectors')).data as
      { symbols?: Record<string, { sector?: string; name?: string }>; etfs?: Record<string, unknown> },
    { enabled: showEntry || auditOpen, staleTime: 30 * 60_000, cacheTime: 60 * 60_000, retry: 1 },
  );

  const entrySectors = useMemo(() => {
    const out: Record<string, string> = {};
    for (const [sym, v] of Object.entries(sectorUniverse?.symbols ?? {})) if (v?.sector) out[sym] = v.sector;
    return out;
  }, [sectorUniverse]);

  /** Everything tracked that you do not hold: the watchlist and the sector universe. */
  const universeSymbols = useMemo(() => {
    if (!watchlistData) return [];
    const held = new Set(heldSymbols.map(s => s.toUpperCase()));
    return Array.from(new Set([
      ...(watchlistData.inactive ?? []),
      ...(watchlistData.custom ?? []),
      ...Object.keys(sectorUniverse?.symbols ?? {}),
      ...Object.keys(sectorUniverse?.etfs ?? {}),
    ]))
      // Crypto is outside the sleeve, so it is outside this column too
      .filter(s => !held.has(s.toUpperCase()) && entrySectors[s] !== 'Cryptocurrency' && !/-USD$/.test(s))
      .sort();
  }, [watchlistData, sectorUniverse, entrySectors, heldSymbols]);
  // The Enter column only scans it once asked to
  const entrySymbols = useMemo(() => (showEntry ? universeSymbols : []), [showEntry, universeSymbols]);

  const { data: entryEmaData, isLoading: entryEmaLoading, isError: entryEmaError } = useQuery(
    ['ema-batch-entry', entrySymbols.join(',')],
    async () => (await axios.post('/api/pnl/ema-batch', { symbols: entrySymbols, types: {} })).data,
    { enabled: showEntry && entrySymbols.length > 0, staleTime: 30 * 60 * 1000, retry: 1 },
  );
  // "Nothing qualifies today" and "still fetching" must read differently —
  // an empty result is an answer, not a scan that never finishes.
  const entryScanning = showEntry && (watchlistLoading || sectorUniverseLoading || entryEmaLoading);
  const entryFailed = showEntry && (watchlistError || entryEmaError);

  // Insiders, Fibonacci zones and correlations: context and sizing, never
  // triggers, so the board renders without them and fills them in on arrival.
  const { data: insiderData } = useQuery(
    ['board-insiders', emaSymbols.join(',')],
    () => axios.post('/api/analyst/insider/batch', { symbols: emaSymbols }).then(r => r.data),
    { enabled: emaSymbols.length > 0, staleTime: 6 * 60 * 60_000, retry: 1 },
  );
  // The scorecard's view of each business. Cached for a week on the server;
  // a first visit fetches statements, so the board does not wait for it.
  const { data: qualityData } = useQuery(
    ['board-quality', emaSymbols.join(',')],
    () => axios.post('/api/quality/batch', {
      symbols: emaSymbols,
      sectors: Object.fromEntries(emaSymbols.map(s => [s, resolveFramework(s, loadFrameworkOverrides())?.sector]).filter(([, v]) => v)),
    }).then(r => r.data),
    { enabled: emaSymbols.length > 0, staleTime: 6 * 60 * 60_000, retry: 1 },
  );
  const { data: fibData } = useQuery(
    ['board-fib', emaSymbols.join(',')],
    () => axios.get('/api/fibonacci/batch', { params: { symbols: emaSymbols.join(','), period: '6m' } }).then(r => r.data),
    { enabled: emaSymbols.length > 0, staleTime: 30 * 60_000, retry: 1 },
  );
  const { data: corrData } = useQuery(
    ['board-correlation', emaSymbols.join(',')],
    () => axios.post('/api/pnl/correlation', {
      symbols: emaSymbols, types: Object.fromEntries(positions.map(p => [p.symbol, p.type ?? 's'])),
    }).then(r => r.data),
    { enabled: emaSymbols.length > 1, staleTime: 60 * 60_000, retry: 1 },
  );

  // The sidebar already loads the earnings calendar; same key, so no second request
  const { data: earningsData } = useQuery(
    'sidebar-earnings-events',
    () => axios.get('/api/earnings/upcoming').then(r => r.data),
    { staleTime: 30 * 60 * 1000, cacheTime: 60 * 60 * 1000, retry: 1 },
  );
  // Only asked for when the rule that uses it is on
  const { data: analystData } = useQuery(
    ['board-analyst-targets', emaSymbols.join(',')],
    () => axios.post('/api/analyst/price-targets/batch', { symbols: emaSymbols }).then(r => r.data),
    { enabled: policy.riskTrim.analystTargets && emaSymbols.length > 0, staleTime: 60 * 60_000, retry: 1 },
  );

  const enrichedIndicators = useMemo(() => {
    const ema = emaData?.bySymbol ?? {};
    const out: Record<string, TrimIndicators> = { ...(indicators ?? {}) };
    const earningsIn: Record<string, number> = {};
    for (const e of (earningsData?.earnings ?? []) as { symbol: string; daysUntil: number }[]) {
      if (e.daysUntil >= 0 && (earningsIn[e.symbol] == null || e.daysUntil < earningsIn[e.symbol])) {
        earningsIn[e.symbol] = e.daysUntil;
      }
    }
    const analyst = analystData?.targets ?? {};
    const insiders = insiderData?.insiders ?? {};
    const fibs: Record<string, any> = {};
    for (const f of (Array.isArray(fibData) ? fibData : []) as any[]) fibs[f.symbol] = f;
    const pairs = corrData?.pairs ?? {};
    const quality = qualityData?.results ?? {};
    for (const [sym, e] of Object.entries(ema) as [string, any][]) {
      const mine = userTargets[sym];
      const theirs = analyst[sym]?.targetMeanCAD;
      out[sym] = {
        ...out[sym],
        aboveEma50Pct: e.aboveEma50Pct,
        aboveEma200Pct: e.aboveEma200Pct,
        reversion: e.reversion ?? null,
        basing: e.basing ?? null,
        correction: e.correction ?? null,
        extension: e.extension ?? null,
        riskRecord: e.riskRecord ?? null,
        // CAD, from the same series the chart draws — so "at target" compares
        // like with like, whatever currency the listing trades in
        closeCAD: e.close ?? null,
        targetCAD: mine != null ? mine : (theirs ?? null),
        targetSource: mine != null ? 'yours' : theirs != null ? 'analyst' : undefined,
        earningsInDays: earningsIn[sym] ?? null,
        fundamentals: readFundamentals(quality[sym]),
        insider: insiders[sym]?.hasData
          ? { sentiment: insiders[sym].sentiment, buyCount: insiders[sym].buyCount, sellCount: insiders[sym].sellCount }
          : null,
        fib: fibs[sym]?.zone
          ? {
              label: fibs[sym].zone.fibLabel, signal: fibs[sym].zone.signal,
              holdingAbove: fibs[sym].holding?.holdingAbove, strength: fibs[sym].holding?.strength,
            }
          : null,
        volatilityPct: e.volatility?.dailyPct ?? null,
        peers: pairs[sym] ?? [],
      };
    }
    return out;
  }, [indicators, emaData, earningsData, analystData, userTargets, insiderData, fibData, corrData, qualityData]);

  /**
   * Kept separate from `enrichedIndicators` so the four position columns cannot
   * change when the ENTRY toggle flips — the same symbol appearing in both sets
   * would otherwise let watchlist data leak into a held position's row.
   */
  const entryIndicators = useMemo(() => {
    const out: Record<string, TrimIndicators> = {};
    for (const [sym, e] of Object.entries(entryEmaData?.bySymbol ?? {}) as [string, any][]) {
      out[sym] = {
        aboveEma50Pct: e.aboveEma50Pct,
        aboveEma200Pct: e.aboveEma200Pct,
        reversion: e.reversion ?? null,
        basing: e.basing ?? null,
        correction: e.correction ?? null,
        extension: e.extension ?? null,
        volatilityPct: e.volatility?.dailyPct ?? null,
        closeCAD: e.close ?? null,
        // Only the entry set takes these from ema-batch. Holdings keep getting
        // them from the recommendations route, so the two never disagree on a
        // symbol that appears in both.
        rsi: e.rsi,
        momentum5: e.momentum5,
        momentum20: e.momentum20,
        distanceFromMA20: e.distanceFromMA20,
        distanceFromMA50: e.distanceFromMA50,
        macdBullish: e.macdBullish,
        bollingerB: e.bollingerB,
      };
    }
    return out;
  }, [entryEmaData]);

  const resolved = useMemo<Record<string, ResolvedPosition>>(() => {
    const out: Record<string, ResolvedPosition> = {};
    for (const sym of Object.keys(POSITION_SEEDS).concat(Object.keys(overrides))) {
      if (out[sym] || isFrameworkExcluded(sym)) continue;
      const fw = resolveFramework(sym, overrides);
      if (fw) out[sym] = fw;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overrides, limitsRev]);

  const board = useMemo(
    () => computePositionActions({
      positions, resolved, sectorOverrides, recentTrims, recentBuys, indicators: enrichedIndicators, policy, market,
      cash: LIMITS.cash.balanceCAD != null ? { balanceCAD: LIMITS.cash.balanceCAD, minPct: LIMITS.cash.minPct } : null,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [positions, resolved, sectorOverrides, trimsData, enrichedIndicators, policy, market, limitsRev],
  );

  const { data: audit } = useQuery(
    ['board-audit', portfolioId],
    async () => (await axios.get(`/api/pnl/board-audit/${portfolioId}`)).data,
    { staleTime: 10 * 60 * 1000, retry: 1 },
  );
  /**
   * The replay: what the board would have said each week for two years, run
   * through the real engine and scored against what followed. Only fetched
   * when the audit is opened — it is a few megabytes of rebuilt history.
   */
  const { data: replayData, isLoading: replayLoading } = useQuery(
    ['board-replay', portfolioId],
    async () => (await axios.post(`/api/pnl/board-replay/${portfolioId}`, {
      weeks: 104,
      sectors: Object.fromEntries(Object.entries(resolved).map(([s, fw]) => [s, fw.sector])),
    })).data,
    { enabled: auditOpen, staleTime: 60 * 60 * 1000, cacheTime: 2 * 60 * 60 * 1000, retry: 1 },
  );
  const replay = useMemo<ReplayAudit | null>(() => {
    const snaps: ReplaySnapshot[] | undefined = replayData?.snapshots;
    if (!snaps?.length) return null;
    return scoreReplay(snaps, resolved, sectorOverrides, policy);
  }, [replayData, resolved, sectorOverrides, policy]);

  /**
   * The backtest across every tracked asset — your holdings and everything in
   * the Enter column's universe. Run in batches, because a few hundred assets
   * over two years is tens of megabytes of rebuilt inputs: each batch is scored
   * and dropped before the next is asked for.
   *
   * It is the rules as they stood when it ran. Change a rule and the result is
   * marked stale rather than silently recomputed — it takes a while.
   */
  const policyKey = useMemo(() => policyKeyOf(policy), [policy]);
  const [uni, setUni] = useState<{ status: UniverseRun['status']; done: number; total: number; result: ReplayAudit | null; policyKey: string | null; ranAt: string | null }>(() => {
    // The last run, so the board's rows have their verdicts before the audit is opened
    const kept = loadBacktests(portfolioId).universe;
    return kept
      ? { status: 'done', done: 0, total: 0, result: kept.result, policyKey: kept.policyKey, ranAt: kept.ranAt }
      : { status: 'idle', done: 0, total: 0, result: null, policyKey: null, ranAt: null };
  });
  const runId = useRef(0);
  const runUniverse = useCallback(async () => {
    const id = ++runId.current;
    const heldStocks = positions.filter(p => p.shares > 0.001 && p.marketValue > 1 && p.type !== 'c').map(p => p.symbol);
    const symbols = Array.from(new Set([...universeSymbols, ...heldStocks])).sort();
    const sectors: Record<string, string> = { ...entrySectors };
    for (const [sym, fw] of Object.entries(resolved)) sectors[sym] = fw.sector;
    const bt = new UniverseBacktest(policy, sectors);
    const key = policyKeyOf(policy);
    setUni({ status: 'running', done: 0, total: symbols.length, result: null, policyKey: key, ranAt: null });
    try {
      // Ten years, so each rule is seen through more than one kind of market.
      // Small batches: a decade of weekly inputs is several megabytes a symbol.
      const BATCH = 8;
      for (let i = 0; i < symbols.length; i += BATCH) {
        const r = (await axios.post('/api/pnl/signal-backtest', { symbols: symbols.slice(i, i + BATCH), sectors, weeks: 520 }, { timeout: 180000 })).data;
        if (runId.current !== id) return;            // superseded by a newer run
        if (r?.success) bt.add(r);
        setUni(u => ({ ...u, done: Math.min(symbols.length, i + BATCH) }));
      }
      const result = bt.result();
      saveBacktest(portfolioId, 'universe', result, key);
      setUni({ status: 'done', done: symbols.length, total: symbols.length, result, policyKey: key, ranAt: new Date().toLocaleDateString('en-CA') });
    } catch (err: any) {
      console.warn('Universe backtest failed:', err?.message);
      if (runId.current === id) setUni(u => ({ ...u, status: 'error' }));
    }
  }, [positions, universeSymbols, entrySectors, resolved, policy, portfolioId]);

  // The holdings replay is kept too: it is the only record of the rules about size
  const [keptHoldings, setKeptHoldings] = useState(() => loadBacktests(portfolioId).holdings ?? null);
  useEffect(() => {
    if (replay) saveBacktest(portfolioId, 'holdings', replay, policyKey);
  }, [replay, portfolioId, policyKey]);

  // Results another browser saved arrive after the first render, with the other synced settings
  useEffect(() => {
    const reload = () => {
      const saved = loadBacktests(portfolioId);
      setKeptHoldings(saved.holdings ?? null);
      const kept = saved.universe;
      if (kept) setUni(u => (u.status === 'running' ? u
        : { status: 'done', done: 0, total: 0, result: kept.result, policyKey: kept.policyKey, ranAt: kept.ranAt }));
    };
    window.addEventListener(FRAMEWORK_CHANGED_EVENT, reload);
    return () => window.removeEventListener(FRAMEWORK_CHANGED_EVENT, reload);
  }, [portfolioId]);

  /** The verdict behind each kind of suggestion, for the dot on its row. */
  const records = useMemo(
    () => trackRecords(
      { result: uni.result, policyKey: uni.policyKey ?? undefined },
      replay ? { result: replay, policyKey } : keptHoldings,
      policyKey,
    ),
    [uni.result, uni.policyKey, replay, keptHoldings, policyKey],
  );

  // Started the first time the audit is opened, once the universe is known
  useEffect(() => {
    if (auditOpen && uni.status === 'idle' && universeSymbols.length > 0) runUniverse();
  }, [auditOpen, uni.status, universeSymbols.length, runUniverse]);

  // Results that have matured since the audit was last opened — the prompt to
  // go and look, since nothing else would ever send you there
  const maturedNow = audit?.matured?.[20] ?? 0;
  const [auditSeen, setAuditSeen] = useState<number>(() => {
    try { return Number(localStorage.getItem('board-audit-seen') ?? 0) || 0; } catch { return 0; }
  });
  const auditNew = Math.max(0, maturedNow - auditSeen);
  const openAudit = () => {
    setAuditOpen(o => !o);
    setAuditSeen(maturedNow);
    try { localStorage.setItem('board-audit-seen', String(maturedNow)); } catch {}
  };

  /**
   * Grouped by colour, then by how deep into P&L the action is warranted.
   *
   * The two directions read in opposite senses, which is the point: a trim is
   * more warranted the further into profit it is, an add the further into loss
   * — you are buying lower. So trims run down from the biggest gain and adds
   * run down from the deepest drawdown, and the P&L column is the sort key you
   * can see.
   */
  const entries = useMemo(() => {
    if (!showEntry) return [];
    return computeEntryCandidates({
      symbols: entrySymbols,
      resolved,
      indicators: entryIndicators,
      sleeveValue: board.sleeveValue,
      heldSymbols,
      sectors: entrySectors,
      market,
      policy,
    });
  }, [showEntry, entrySymbols, resolved, entryIndicators, board.sleeveValue, heldSymbols, entrySectors, market, policy]);

  /**
   * The board as shown: each rule's record deciding whether it may give an
   * order. The raw actions are still what is logged and what is backtested, so
   * a rule that is being held back keeps being graded.
   */
  const governed = useMemo(
    () => governActions(board.actions, records, policy.audit),
    [board.actions, records, policy.audit],
  );

  /**
   * Tell the server what the board is saying today, so that later it can be
   * asked whether following it helped.
   *
   * Once per day per browser, and only after the indicators have arrived — a
   * board logged before its data loaded would record holds that were really
   * just "not known yet". The server keeps one snapshot per day regardless.
   */
  useEffect(() => {
    if (!emaData?.bySymbol || !indicators || board.actions.length === 0) return;
    const today = new Date().toLocaleDateString('en-CA');
    let last: string | null = null;
    try { last = localStorage.getItem('board-log-date'); } catch {}
    if (last === today) return;
    const heldBack = new Set(governed.filter(a => a.governed?.from).map(a => a.symbol));
    const rows = board.actions
      .filter(a => a.direction !== 'hold' || (a.pending && a.near))
      .filter(a => !a.suppressed)
      .map(a => ({
        symbol: a.symbol,
        direction: a.direction === 'hold' ? a.pending : a.direction,
        state: a.direction === 'hold' ? 'close' : 'ask',
        tag: a.reasonTag,
        amountCAD: a.amountCAD,
        priceCAD: enrichedIndicators[a.symbol]?.closeCAD ?? null,
        // Held back by its track record: still logged and graded, not alerted on
        ...(heldBack.has(a.symbol) ? { withheld: true } : {}),
      }));
    // A short fingerprint of the rules in force, so the record can say when they changed
    let h = 5381;
    const rulesText = JSON.stringify({ ...policy, audit: undefined });
    for (let i = 0; i < rulesText.length; i++) h = ((h * 33) ^ rulesText.charCodeAt(i)) >>> 0;
    axios.post('/api/pnl/board-log', { rows, rules: h.toString(16), riskOff: market?.dial?.riskOff ?? null })
      .then(() => { try { localStorage.setItem('board-log-date', today); } catch {} })
      .catch(err => console.warn('Could not log the board:', err?.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [board.actions, governed, emaData, indicators]);

  const rows = useMemo(() => {
    const depth = (a: PositionAction) => a.unrealizedPnLPct ?? 0;
    return [...governed, ...entries].sort((a, b) =>
      ORDER[columnOf(a)] - ORDER[columnOf(b)]
      // What is being asked for today leads its column; what is only waiting
      // on a trigger follows it
      || Number(!!a.pending) - Number(!!b.pending)
      // Inside Hold, group by which way a row leans: sells, trims, adds, then none
      || (a.pending ? ORDER[a.pending] : 9) - (b.pending ? ORDER[b.pending] : 9)
      || Number(a.suppressed) - Number(b.suppressed)
      // The Enter column is a ranking: best entry first
      || (b.score ?? 0) - (a.score ?? 0)
      || (columnOf(a) === 'add' ? depth(a) - depth(b) : depth(b) - depth(a))
      || b.amountCAD - a.amountCAD);
  }, [governed, entries]);

  const groups = useMemo(() => {
    const keys = showEntry
      ? (['sell', 'trim', 'add', 'hold', 'enter'] as const)
      : (['sell', 'trim', 'add', 'hold'] as const);
    return keys.map(key => ({
      key,
      label: { sell: 'Sell', trim: 'Trim', add: 'Add', hold: 'Hold', enter: 'Enter' }[key],
      color: DIRECTION_STYLE[key].edge,
      rows: rows.filter(r => columnOf(r) === key),
    }));
  }, [rows, showEntry]);

  // Land on the most urgent thing rather than an empty panel
  useEffect(() => {
    if (selected && rows.some(t => t.symbol === selected)) return;
    // …and on something actually being asked for, when there is anything
    if (rows.length > 0) setSelected((rows.find(r => r.direction !== 'hold') ?? rows[0]).symbol);
  }, [rows, selected]);

  const active = rows.find(t => t.symbol === selected) ?? null;

  /** The ladder for the selected position, projected onto its P&L axis. */
  const rungs = useMemo<ChartRung[]>(() => {
    if (!active || !policy.ladder.enabled) return [];
    const mult = resolved[active.symbol]?.role === 'Anchor' ? policy.ladder.anchorMultiplier : 1;
    const booked = recentTrims[active.symbol]?.epoch?.maxRealizedGainPct ?? null;
    const gain = active.unrealizedPnLPct;
    const scaled = policy.ladder.rungs
      .map(r => ({ atGainPct: r.atGainPct * mult, trimPct: r.trimPct }))
      .sort((a, b) => a.atGainPct - b.atGainPct);
    const open = scaled.filter(r => gain != null && r.atGainPct <= gain && r.atGainPct > (booked ?? -Infinity));
    const armed = open.length > 0 ? open[open.length - 1].atGainPct : null;
    return scaled.map(r => ({
      ...r,
      taken: booked != null && r.atGainPct <= booked,
      actionable: r.atGainPct === armed,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, policy, resolved, trimsData]);

  const counts = governed.reduce(
    (acc, a) => {
      if (a.direction === 'sell' || a.direction === 'trim') {
        if (a.suppressed) acc.held++; else acc[a.direction]++;
      } else if (a.direction === 'add') acc.add++;
      // Waiting on a trigger is not "nothing to do" — counted apart from it
      else if (a.pending && a.near) acc.pending++;
      else acc.hold++;
      return acc;
    },
    { sell: 0, trim: 0, add: 0, hold: 0, held: 0, pending: 0 },
  );
  // Anything in Hold only because it is under water: blocked by the loss rule,
  // or an exit whose own condition is breakeven.
  const waiting = governed.filter(a => a.direction === 'hold' && a.reasonTag.endsWith('@ BE')).length;
  const lossBlocked = board.trim.blocked.length;
  // Risk exits the loss rule is holding back — worth their own count, since a
  // Hold column is where a warning goes to be missed.
  const atRisk = board.trim.blocked.filter(c => c.trigger === 'risk-exit').length;
  // Factors agree but no sale is proposed. Only the ones actually showing as
  // a watch row: a position with something else to do carries it as a note.
  const onWatch = governed.filter(a => a.reasonTag.endsWith('· WATCH')).length;
  const waitingEntry = governed.filter(
    a => a.direction === 'hold' && (a.reasonTag === 'SUBSCALE' || a.reasonTag === 'BUILDING'),
  ).length;
  const armedCount = board.trim.armed.length;

  // Only what the board is actually proposing: a trim its record has withheld is not one
  const proposedTrims = new Set(governed.filter(a => a.direction === 'trim' || a.direction === 'sell').map(a => a.symbol));
  const applyAll = () => onApplyToSimulator?.(
    board.trim.candidates.filter(c => proposedTrims.has(c.symbol)).map(c => ({ symbol: c.symbol, trimCAD: c.trimCAD })),
  );

  return (
    <div style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 6, padding: 16 }}>
      <div style={{ fontFamily: mono, fontSize: 9, fontWeight: 700, letterSpacing: '0.14em', color: C.dim, textTransform: 'uppercase', marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <span>Position actions</span>
          <span style={{ color: C.down }}>■ {counts.sell} sell</span>
          <span style={{ color: C.warn }}>■ {counts.trim} trim</span>
          <span style={{ color: C.up }}>■ {counts.add} add</span>
          <span style={{ color: C.dimmer }}>■ {counts.hold} hold</span>
          {counts.pending > 0 && (
            <span style={{ color: C.sub }} title="Dashed rows: the board is waiting on a specific trigger before it asks for anything">
              ┄ {counts.pending} close to a trigger
            </span>
          )}
          {counts.held > 0 && <span style={{ color: `${C.warn}bb` }}>▢ {counts.held} held back</span>}
          {waiting > 0 && (
            <span style={{ color: C.dim }} title="Marked to reduce, but under water — neverSellAtALoss is on">
              ▢ {waiting} waiting for breakeven
            </span>
          )}
          {atRisk > 0 && (
            <span style={{ color: C.down }} title="Several risk factors agree, but the position is under water and 'no sells at a loss' is on">
              ▢ {atRisk} risk exit{atRisk === 1 ? '' : 's'} held back
            </span>
          )}
          {onWatch > 0 && (
            <span style={{ color: C.orange }} title="Risk factors agree, but not enough to propose selling — see each row for what is missing">
              ▢ {onWatch} on risk watch
            </span>
          )}
          {waitingEntry > 0 && (
            <span style={{ color: C.dim }} title="Under its band, but nothing yet says buy now">
              ▢ {waitingEntry} waiting for an entry
            </span>
          )}
          {armedCount > 0 && (
            <span style={{ color: C.warn }} title="Profit rung crossed — waiting for the run to stall before trimming">
              ▢ {armedCount} rung armed
            </span>
          )}
        </span>
        <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {/* The one rule that overrides an exit verdict, so it sits where you
              can flip it and watch rows move between Hold and Sell/Trim. The
              same setting as the toggle under RULES — not a separate preview. */}
          <button
            onClick={() => savePolicy({ ...policy, neverSellAtALoss: !policy.neverSellAtALoss })}
            title={policy.neverSellAtALoss
              ? `On: ${lossBlocked} position${lossBlocked === 1 ? '' : 's'} that would be sold or trimmed ${lossBlocked === 1 ? 'is' : 'are'} held until breakeven. Click to see them as sells and trims.`
              : 'Off: sells and trims are proposed even at a loss. Click to hold them until breakeven.'}
            style={{
              fontFamily: mono, fontSize: 8, fontWeight: 700, letterSpacing: '0.1em',
              color: policy.neverSellAtALoss ? C.warn : C.dim,
              background: policy.neverSellAtALoss ? 'rgba(245,158,11,0.12)' : 'transparent',
              border: `1px solid ${policy.neverSellAtALoss ? `${C.warn}55` : C.border}`,
              borderRadius: 3, padding: '3px 7px', cursor: 'pointer', whiteSpace: 'nowrap',
            }}
          >
            {policy.neverSellAtALoss ? '● ' : '○ '}NO SELLS AT A LOSS
          </button>
          <button
            onClick={() => setShowEntry(s => !s)}
            title="Add an Enter column: the best entries among your watchlist and everything tracked by sector, scored on the same analysis as your holdings"
            style={{
              fontFamily: mono, fontSize: 8, fontWeight: 700, letterSpacing: '0.1em',
              color: showEntry ? C.a2 : C.dim,
              background: showEntry ? 'rgba(79,143,255,0.12)' : 'transparent',
              border: `1px solid ${showEntry ? `${C.a2}55` : C.border}`,
              borderRadius: 3, padding: '3px 7px', cursor: 'pointer',
            }}
          >
            ENTER{!showEntry ? ''
              : entryScanning ? ' · scanning…'
              : entryFailed ? ' · scan failed'
              : entries.length > 0 ? ` · ${entries.length} of ${entrySymbols.length}`
              : ` · none of ${entrySymbols.length} qualify`}
          </button>
          <button
            onClick={openAudit}
            title="Is each suggestion worth following? Backtested across every tracked asset, on your own holdings, and recorded live."
            style={{
              fontFamily: mono, fontSize: 8, fontWeight: 700, letterSpacing: '0.1em',
              color: auditOpen || auditNew > 0 ? C.accent : C.dim,
              background: auditOpen ? 'rgba(0,212,170,0.10)' : 'transparent',
              border: `1px solid ${auditNew > 0 ? `${C.accent}66` : C.border}`,
              borderRadius: 3, padding: '3px 7px', cursor: 'pointer', whiteSpace: 'nowrap',
            }}
          >
            AUDIT{auditNew > 0 ? ` · ${auditNew} new` : ''}
          </button>
          <button
            onClick={() => setShowPolicy(s => !s)}
            style={{ fontFamily: mono, fontSize: 8, fontWeight: 700, letterSpacing: '0.1em', color: C.dim, background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 3, padding: '3px 7px', cursor: 'pointer' }}
          >
            RULES
          </button>
          {onApplyToSimulator && board.trim.candidates.length > 0 && (
            <button
              onClick={applyAll}
              style={{ fontFamily: mono, fontSize: 8, fontWeight: 700, letterSpacing: '0.1em', color: C.accent, background: 'transparent', border: `1px solid ${C.border}`, borderRadius: 3, padding: '3px 7px', cursor: 'pointer' }}
            >
              APPLY ALL TRIMS
            </button>
          )}
        </span>
      </div>

      {auditOpen && (
        <AuditPanel
          audit={audit} replay={replay} replayLoading={replayLoading}
          universe={{ ...uni, stale: uni.status === 'done' && uni.policyKey !== policyKey }}
          onRerun={runUniverse}
        />
      )}
      {showPolicy && <RulesPanel policy={policy} onChange={savePolicy} />}

      {/* Cash against its reserve. Typed in, so it says when — a stale balance is worse than none */}
      <div style={{ fontFamily: mono, fontSize: 11, color: C.sub, marginBottom: 10 }}>
        {board.cash ? (() => {
          const c = board.cash!;
          const state = c.pct < LIMITS.cash.minPct ? { t: 'under the reserve', color: C.down }
            : c.pct > LIMITS.cash.maxPct ? { t: 'above the range — more than the reserve calls for', color: C.warn }
            : { t: 'inside the range', color: C.up };
          return (
            <>
              <b style={{ color: C.text }}>Cash</b> {money(c.balanceCAD)} · <span style={{ color: state.color, fontWeight: 700 }}>{c.pct.toFixed(1)}%</span> of sleeve plus cash,
              {' '}{state.t} ({LIMITS.cash.minPct}–{LIMITS.cash.maxPct}%). {money(c.freeCAD)} is free above the {LIMITS.cash.minPct}% reserve
              {c.askedCAD > 0 ? `, against ${money(c.askedCAD)} of adds asked for` : ''}.
              <span style={{ color: C.dim }}> Entered {LIMITS.cash.asOf ?? 'on an unknown date'} — update it in Rules → Sizing.</span>
            </>
          );
        })() : (
          <span style={{ color: C.dim }}>Cash balance not entered, so the {LIMITS.cash.minPct}–{LIMITS.cash.maxPct}% reserve cannot be checked and adds are not limited by it. Enter it in Rules → Sizing.</span>
        )}
      </div>

      {/* The chart pane now holds two charts, so it takes more of the width */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 0.58fr) minmax(0, 1.42fr)', gap: 16, alignItems: 'stretch' }}>
        {/*
          * left: four lists side by side, each sorted by P&L depth.
          *
          * Absolutely positioned inside a relative box, which is what makes the
          * lists exactly as tall as the chart beside them. In normal flow a grid
          * row is sized to its tallest item, so a long list would stretch the
          * row and the chart with it — and a short one would leave the old
          * hard-coded 372px crop. Taking the lists out of flow leaves the chart
          * as the only thing sizing the row, and they fill whatever it is.
          */}
        <div style={{ position: 'relative', minHeight: CHART_MIN_HEIGHT }}>
          <div style={{
            position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
            display: 'grid', gridTemplateColumns: `repeat(${groups.length}, minmax(0, 1fr))`, gap: 7,
            alignItems: 'stretch', minHeight: 0,
          }}>
          {groups.map(g => (
            <div key={g.key} style={{ minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
              <GroupHeader
                color={g.color} label={g.label}
                // Count only what is actually being asked for, so this
                // reconciles with the tally in the card header
                count={g.rows.filter(r => !r.suppressed && !(r.pending && r.near)).length}
                sub={[
                  g.key === 'add' && g.rows.some(r => !r.pending) ? 'to bands' : null,
                  g.key === 'trim' && counts.held > 0 ? `+${counts.held} done` : null,
                  g.key !== 'hold' && g.rows.some(r => r.pending) ? `┄ ${g.rows.filter(r => r.pending).length} close` : null,
                ].filter(Boolean).join(' · ') || undefined}
                total={g.key === 'hold' ? undefined : g.rows.filter(r => !r.suppressed && !r.pending).reduce((s, r) => s + r.amountCAD, 0)}
                totalNote={undefined}
              />
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 2 }}>
                {g.rows.map(a => (
                  <Row key={a.symbol} a={a} selected={a.symbol === selected} onClick={() => setSelected(a.symbol)} record={records.get(a.governed?.recordKey ?? recordKeyOf(a) ?? '')} />
                ))}
                {g.rows.length === 0 && (
                  <div style={{ fontFamily: mono, fontSize: 9, color: C.dimmer, padding: '4px 6px' }}>none</div>
                )}
              </div>
            </div>
          ))}
          </div>
        </div>

        {/* right: the selected position's history and its threshold */}
        <div style={{ background: C.inner, border: `1px solid ${C.border}`, borderRadius: 4, padding: 14, minHeight: CHART_MIN_HEIGHT }}>
          {active
            ? <PositionTrimChart
                action={active}
                rungs={rungs}
                recentTrim={recentTrims[active.symbol]}
                onApply={onApplyToSimulator
                  ? a => onApplyToSimulator([{ symbol: a.symbol, trimCAD: a.amountCAD }])
                  : undefined}
              />
            : <div style={{ fontFamily: mono, fontSize: 11, color: C.dim }}>Select a position.</div>}
        </div>
      </div>

      <div style={{ fontFamily: mono, fontSize: 8, lineHeight: 1.6, color: C.dimmer, marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
        Bands and verdicts are sized against the {money(board.sleeveValue)} sleeve; profit rungs and spikes against the position itself.
        A rung clears once you book that gain, so it prompts once, not daily.
        <br />
        Adds are each sized independently against the floor, so the group total assumes new cash — with {governed.length} positions
        they cannot all sit above an 8% floor at once. Treat it as a ranking, not a shopping list.
        <br />
        Dashed rows are one step from a trigger — a released tranche waiting for a bounce, an exit within {NEAR_MOVE_PCT}% of its condition, a risk
        watch. They sit in the column they would move to, carry no amount, and are not counted in its total. Further off, a row stays in Hold
        with a dotted edge in the colour of the way it leans.
        <br />
        Account-agnostic: these amounts do not distinguish TFSA, RRSP or non-registered, and carry no tax estimate.
      </div>
    </div>
  );
};

export default PositionActionBoard;
