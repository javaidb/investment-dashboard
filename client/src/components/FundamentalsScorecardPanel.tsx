import React from 'react';
import { useQuery } from 'react-query';
import axios from 'axios';
import { useCache } from '../contexts/CacheContext';

// ── Types (server payload from POST /api/quality/batch) ──────────────────────

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'na';

export interface Check {
  status: CheckStatus;
  value: string | null;
  detail: string | null;
  countsTowardScore: boolean;
}

interface QualItem { verdict: string; note: string }

export interface QualityResult {
  symbol: string;
  name?: string | null;
  currency?: string | null;
  excluded?: 'etf' | 'crypto';
  error?: string;
  metrics?: {
    roicSeries?: { year: number; roic: number }[];
    wma200?: { ma: number; distancePct: number | null; approximate: boolean; weeksUsed: number } | null;
    [key: string]: any;
  };
  checks?: Record<string, Check>;
  qualitative?: {
    items: Record<string, QualItem>;
    bearCase: string | null;
    assessedAt: string | null;
    stale: boolean;
  } | null;
  score?: { passed: number; warned: number; failed: number; total: number };
  /** The 100-point investment score; see server/utils/quality-score.js. */
  score100?: {
    earned: number; available: number; scaled: number | null; band: string | null; bandNote: string | null;
    parts: { key: string; label: string; earned: number; available: number; max: number }[];
    unscored: { label: string; max: number; reason: string }[];
    concerns: string[]; historyYears: number; source: string | null;
  };
}

// ── Check documentation (thresholds mirror server SCORING const) ─────────────

export interface CheckDoc {
  id: string;
  label: string;
  section: string;
  what: string;
  signals: string[];
  context?: boolean; // context checks don't count toward the score
}

export const CHECK_DOCS: CheckDoc[] = [
  {
    id: 'roic', label: 'ROIC', section: 'Economics',
    what: 'Return on invested capital — NOPAT ÷ (debt + equity − cash), computed per year from up to 4 annual statements. The core test of whether the business creates value above its cost of capital.',
    signals: ['✓ avg ≥ 15% and latest year ≥ 12%', '△ avg 8–15%, or strong avg but latest < 12% (deteriorating)', '✗ avg < 8% — earning near or below cost of capital', '— fewer than 2 years of usable statements'],
  },
  {
    id: 'incrementalRoic', label: 'Inc. ROIC', section: 'Economics',
    what: 'Return on NEW capital deployed over the window (ΔNOPAT ÷ ΔInvested Capital). The filter almost nobody uses: headline ROIC can coast on old capital while new money earns nothing.',
    signals: ['✓ ≥ 15% (or shrinking capital base while avg ROIC stays ≥ 15%)', '△ 8–15%', '✗ < 8% — the compounding engine is dying even if headline ROIC looks fine', '— no meaningful new capital deployed, or < 3 years of data'],
  },
  {
    id: 'fcfConversion', label: 'FCF/NI', section: 'Economics',
    what: 'Free cash flow vs net income, summed over up to 4 years. Cash is the only earnings you can\'t fake — a persistent gap means accounting choices are flattering the income statement.',
    signals: ['✓ ΣFCF ÷ ΣNI ≥ 80%', '△ 50–80%, or net income ≤ 0 while FCF is positive', '✗ < 50% — earnings not backed by cash', '— cashflow statements missing'],
  },
  {
    id: 'reinvestmentRunway', label: 'Runway', section: 'Economics',
    what: 'Qualitative: is there somewhere to deploy new capital at high returns? High ROIC only compounds if the company can keep reinvesting at those rates.',
    signals: ['Verdict from the Claude-authored assessment file (quality-assessments.json)', '— no assessment on file — ask Claude to generate one'],
  },
  {
    id: 'moat', label: 'Moat', section: 'Durability',
    what: 'Qualitative: identifiable moat with evidence — pricing power visible in margins, switching costs, network effects, or structural cost advantage. A story is not a moat.',
    signals: ['Verdict from the Claude-authored assessment file', '— no assessment on file — ask Claude to generate one'],
  },
  {
    id: 'dependencies', label: 'Deps', section: 'Durability',
    what: 'Qualitative: no fragile dependencies — customer concentration, single supplier/platform, or one regulatory decision that can break the thesis with a phone call.',
    signals: ['Verdict from the Claude-authored assessment file', '— no assessment on file — ask Claude to generate one'],
  },
  {
    id: 'balanceSheet', label: 'Bal Sheet', section: 'Balance sheet',
    what: 'Net debt vs EBITDA plus interest coverage (EBIT ÷ interest expense) from the latest annual statement. Can it survive a bad stretch without refinancing at gunpoint?',
    signals: ['✓ net cash, or net debt < 1.5× EBITDA with coverage > 6×', '△ net debt 1.5–3× EBITDA, or coverage 3–6×', '✗ net debt > 3× EBITDA, or coverage < 3×', '— no debt data available'],
  },
  {
    id: 'maturityWall', label: 'Maturities', section: 'Balance sheet',
    what: 'Qualitative: no large refinancing wall due in the next 2–3 years. Ratios can look fine while a maturity cliff kills the company in a credit crunch — this lives in 10-K notes, not APIs.',
    signals: ['Verdict from the Claude-authored assessment file', '— no assessment on file — ask Claude to generate one'],
  },
  {
    id: 'capitalAllocation', label: 'Cap Alloc', section: 'People',
    what: 'Worse of two halves: (quant) buyback record — did they repurchase net of issuance, and at sensible prices vs the 4y median? — and (qual) management judgment from the assessment file.',
    signals: ['✓ net repurchases in ≥ 2 of 4 years, bought below peak prices', '△ roughly neutral, or buybacks concentrated at peak prices', '✗ persistent dilution > 2%/yr of market cap', 'Expand the row to see both halves separately'],
  },
  {
    id: 'insiderOwnership', label: 'Insiders', section: 'People',
    what: 'Percentage of shares held by insiders. People behave differently when their own money is in the thing.',
    signals: ['✓ ≥ 3% (or ≥ 0.5% for megacaps > $200B)', '△ 0.5–3%', '✗ < 0.5%', '— not reported (common for Canadian listings)'],
  },
  {
    id: 'valuation', label: 'Valuation', section: 'Price',
    what: 'Two legs: FCF yield (FCF ÷ market cap) and EV/EBIT. Cheap against normalized earnings, not peak-cycle earnings.',
    signals: ['✓ FCF yield ≥ 4% AND EV/EBIT ≤ 20', '△ one leg misses (yield 2–4%, or EV/EBIT 20–30)', '✗ both legs fail (yield < 2% and EV/EBIT > 30)', '— FCF or EBIT not positive, or financials in a different currency than the quote'],
  },
  {
    id: 'reverseDcf', label: 'Rev DCF', section: 'Price',
    what: 'Reverse DCF — solves for the FCF growth rate the current price implies (10y horizon, 10% discount, 2.5% terminal). The single best defense against overpaying for a great business.',
    signals: ['✓ implied growth ≤ 10%/yr — reasonable expectations priced in', '△ 10–20%/yr — needs sustained strong execution', '✗ > 20%/yr — priced for heroics', '— FCF per share not positive'],
  },
  {
    id: 'sentiment', label: 'Sentiment', section: 'Context',
    what: 'Context only, NOT scored. Price vs 200-week MA and distance from 52-week high. The checklist treats sentiment as an entry-timing gut-check, not a quality gate.',
    signals: ['✓ entry zone — below the 200w MA or ≥ 20% off the 52w high', '△ euphoric — within 5% of the high AND > 50% above the 200w MA', '— neutral (neither condition)'],
    context: true,
  },
  {
    id: 'positionSize', label: 'Weight', section: 'Context',
    what: 'Context only, NOT scored. Position weight vs the whole portfolio (crypto included) — could you hold through a 40% drawdown without being forced out?',
    signals: ['✓ ≤ 10% of portfolio', '△ 10–15%', '✗ > 15% — a drawdown here moves the whole portfolio'],
    context: true,
  },
];

const QUAL_LABELS: Record<string, string> = {
  moat: 'Moat',
  dependencies: 'Dependencies',
  maturityWall: 'Debt maturities',
  reinvestmentRunway: 'Reinvestment runway',
  management: 'Management',
};

// ── Rendering helpers ────────────────────────────────────────────────────────

export const STATUS_GLYPH: Record<CheckStatus, string> = { pass: '✓', warn: '△', fail: '✗', na: '—' };
export const STATUS_COLOR: Record<CheckStatus, string> = { pass: '#34d399', warn: '#fbbf24', fail: '#f87171', na: '#4a5568' };
const STATUS_RANK: Record<CheckStatus, number> = { pass: 3, warn: 2, fail: 1, na: 0 };

export const scoreColor = (passed: number, total: number) => {
  if (total === 0) return '#4a5568';
  const frac = passed / total;
  return frac >= 0.75 ? '#34d399' : frac >= 0.5 ? '#fbbf24' : '#f87171';
};

const MONO = "'IBM Plex Mono','Courier New',monospace";

// ── Component ────────────────────────────────────────────────────────────────

const FundamentalsScorecardPanel: React.FC = () => {
  const { latestPortfolio } = useCache();
  const [sortKey, setSortKey] = React.useState<string>('score');
  const [sortDir, setSortDir] = React.useState<'asc' | 'desc'>('desc');
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [includeInactive, setIncludeInactive] = React.useState(false);
  const [includeTracked, setIncludeTracked] = React.useState(false);
  const [headerPopup, setHeaderPopup] = React.useState<{ doc: CheckDoc; x: number; y: number } | null>(null);
  const popupRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!headerPopup) return;
    const dismiss = (e: MouseEvent) => {
      if (popupRef.current && popupRef.current.contains(e.target as Node)) return;
      setHeaderPopup(null);
    };
    document.addEventListener('mousedown', dismiss);
    return () => document.removeEventListener('mousedown', dismiss);
  }, [headerPopup]);

  const handleSort = (key: string) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir(key === 'symbol' ? 'asc' : 'desc'); }
  };

  // Check-column headers open a doc popup (like the Timing table);
  // sorting by that column lives inside the popup
  const handleHeaderClick = (e: React.MouseEvent<HTMLTableCellElement>, doc: CheckDoc) => {
    e.stopPropagation();
    if (headerPopup?.doc.id === doc.id) { setHeaderPopup(null); return; }
    const rect = e.currentTarget.getBoundingClientRect();
    const PW = 300;
    let x = rect.left;
    if (x + PW > window.innerWidth - 10) x = window.innerWidth - PW - 10;
    setHeaderPopup({ doc, x, y: rect.bottom + 7 });
  };

  const allHoldings = (latestPortfolio?.holdings || [])
    .filter((h: any) => (h.quantity || 0) > 0.000001);
  const holdings = allHoldings.filter((h: any) => h.type !== 'c' && (h.quantity || 0) > 0.01);
  const activeSymbols: string[] = holdings.map((h: any) => h.symbol);

  // Watchlist supplies previously-held (inactive) and manually tracked (custom)
  // symbols; the server route filters crypto/ETFs among them into the footer
  const { data: watchlistData } = useQuery(
    'quality-watchlist',
    async () => (await axios.get('/api/watchlist')).data,
    { staleTime: 60 * 60 * 1000, retry: 1 }
  );
  const inactiveSymbols: string[] = watchlistData?.inactive || [];
  const trackedSymbols: string[] = watchlistData?.custom || [];

  // symbol → origin, first source wins (active > inactive > tracked)
  const origin: Record<string, 'active' | 'inactive' | 'tracked'> = {};
  const stockSymbols: string[] = [];
  const addSymbols = (syms: string[], from: 'active' | 'inactive' | 'tracked') => {
    for (const s of syms) {
      const u = String(s).toUpperCase();
      if (origin[u]) continue;
      origin[u] = from;
      stockSymbols.push(u);
    }
  };
  addSymbols(activeSymbols, 'active');
  if (includeInactive) addSymbols(inactiveSymbols, 'inactive');
  if (includeTracked) addSymbols(trackedSymbols, 'tracked');

  // Holdings from portfolios.json carry cost-basis fields only — use market
  // value when present, cost basis (totalInvested) otherwise. Weight is vs the
  // WHOLE portfolio (crypto included): position sizing doesn't care what the
  // rest of the money is in.
  const valueOf = (h: any): number => {
    if (h.marketValue != null) return h.marketValue;
    const px = h.cadPrice ?? h.price;
    if (px != null) return px * (h.quantity ?? 0);
    return h.totalInvested ?? 0;
  };
  const totalValue = allHoldings.reduce((sum: number, h: any) => sum + valueOf(h), 0);
  const weights: Record<string, number> = {};
  if (totalValue > 0) {
    for (const h of holdings) weights[h.symbol] = valueOf(h) / totalValue;
  }

  const { data, isLoading } = useQuery(
    ['quality-scorecard', stockSymbols.join(',')],
    async () => {
      if (stockSymbols.length === 0) return { results: {} };
      const res = await axios.post('/api/quality/batch', { symbols: stockSymbols, weights });
      return res.data;
    },
    { enabled: stockSymbols.length > 0, staleTime: 60 * 60 * 1000, cacheTime: 2 * 60 * 60 * 1000, retry: 1 }
  );

  if (stockSymbols.length === 0) return null;

  const results: Record<string, QualityResult> = data?.results || {};
  const scored = stockSymbols.filter(s => results[s]?.checks);
  const excluded = stockSymbols.filter(s => results[s]?.excluded);
  const errored = stockSymbols.filter(s => results[s]?.error);

  const rows = (() => {
    const base = [...scored];
    base.sort((a, b) => {
      let av: number, bv: number;
      if (sortKey === 'symbol') return sortDir === 'asc' ? a.localeCompare(b) : b.localeCompare(a);
      if (sortKey === 'score') {
        const sa = results[a].score!, sb = results[b].score!;
        av = sa.total ? sa.passed / sa.total : -1;
        bv = sb.total ? sb.passed / sb.total : -1;
      } else {
        av = STATUS_RANK[results[a].checks![sortKey]?.status ?? 'na'];
        bv = STATUS_RANK[results[b].checks![sortKey]?.status ?? 'na'];
      }
      return sortDir === 'asc' ? av - bv : bv - av;
    });
    return base;
  })();

  const sections = ['Economics', 'Durability', 'Balance sheet', 'People', 'Price'];

  return (
    <div style={{ backgroundColor: '#10141c', borderRadius: '16px', border: '1px solid #1e2535', overflow: 'hidden' }}>

      {/* Header */}
      <div style={{ padding: '14px 20px', borderBottom: '1px solid #1e2535', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <h3 style={{ margin: 0, fontFamily: MONO, fontSize: '11px', fontWeight: 700, color: '#94a3b8', letterSpacing: '0.12em', textTransform: 'uppercase' }}>
            Holdings Scorecard
          </h3>
          <p style={{ margin: '2px 0 0', fontSize: '11px', color: '#64748b' }}>
            12-point checklist (research/quality-checklist.md) · click a header for scoring rules · click a row for details ·{' '}
            {isLoading ? 'Loading…' : `${scored.length} / ${stockSymbols.length} stocks scored`}
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {/* Scope toggles: active always shown; inactive/tracked opt-in */}
          <span style={{ fontSize: '10px', padding: '3px 9px', borderRadius: '5px', background: 'rgba(59,130,246,0.12)', color: '#60a5fa', border: '1px solid rgba(59,130,246,0.25)', fontWeight: 700, fontFamily: MONO, letterSpacing: '0.06em' }}>
            ACTIVE {activeSymbols.length}
          </span>
          <button
            onClick={() => setIncludeInactive(v => !v)}
            title="Include previously held positions (all shares sold)"
            style={{
              fontSize: '10px', padding: '3px 9px', borderRadius: '5px', fontWeight: 700, fontFamily: MONO, letterSpacing: '0.06em', cursor: 'pointer',
              background: includeInactive ? 'rgba(59,130,246,0.12)' : 'transparent',
              color: includeInactive ? '#60a5fa' : '#4a5568',
              border: includeInactive ? '1px solid rgba(59,130,246,0.25)' : '1px solid #1e2535',
            }}
          >
            + INACTIVE {inactiveSymbols.length}
          </button>
          <button
            onClick={() => setIncludeTracked(v => !v)}
            title="Include custom watchlist symbols (tracked, never held)"
            style={{
              fontSize: '10px', padding: '3px 9px', borderRadius: '5px', fontWeight: 700, fontFamily: MONO, letterSpacing: '0.06em', cursor: 'pointer',
              background: includeTracked ? 'rgba(59,130,246,0.12)' : 'transparent',
              color: includeTracked ? '#60a5fa' : '#4a5568',
              border: includeTracked ? '1px solid rgba(59,130,246,0.25)' : '1px solid #1e2535',
            }}
          >
            + TRACKED {trackedSymbols.length}
          </button>
          <span style={{ fontSize: '10px', padding: '2px 8px', borderRadius: '4px', background: 'rgba(16,185,129,0.12)', color: '#34d399', border: '1px solid rgba(16,185,129,0.25)', fontWeight: 700, fontFamily: MONO }}>
            Yahoo + Claude
          </span>
        </div>
      </div>

      {isLoading && scored.length === 0 ? (
        <div style={{ padding: '24px', display: 'flex', alignItems: 'center', gap: '10px', color: '#64748b', fontSize: '13px' }}>
          <div className="loading-spinner" />
          Fetching annual statements (first run takes ~30s; cached for 7 days after)…
        </div>
      ) : (
        <div style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 'calc(100vh - 280px)', minHeight: '400px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
            <thead style={{ background: '#10141c', position: 'sticky', top: 0, zIndex: 10 }}>
              <tr style={{ borderBottom: '1px solid #1e2535' }}>
                <th
                  onClick={() => handleSort('symbol')}
                  style={{ padding: '9px 14px', textAlign: 'left', color: sortKey === 'symbol' ? '#60a5fa' : '#4a5568', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', fontFamily: MONO, background: '#10141c', whiteSpace: 'nowrap', position: 'sticky', left: 0, zIndex: 2, cursor: 'pointer', userSelect: 'none' }}
                >
                  Symbol {sortKey === 'symbol' ? (sortDir === 'asc' ? '▲' : '▼') : '⇅'}
                </th>
                <th
                  onClick={() => handleSort('score')}
                  title="Passed checks / applicable checks. Items with no data are excluded from the denominator."
                  style={{ padding: '9px 10px', textAlign: 'center', color: sortKey === 'score' ? '#60a5fa' : '#4a5568', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', fontFamily: MONO, background: '#10141c', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }}
                >
                  Score {sortKey === 'score' ? (sortDir === 'asc' ? '▲' : '▼') : '⇅'}
                </th>
                <th
                  title="The 100-point investment score, scaled from the points that could be scored. Hover a value for the parts, what is left out, and any concerns."
                  style={{ padding: '9px 10px', textAlign: 'center', color: '#4a5568', fontSize: '10px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', fontFamily: MONO, background: '#10141c', whiteSpace: 'nowrap' }}
                >
                  Out of 100
                </th>
                {CHECK_DOCS.map(doc => {
                  const active = sortKey === doc.id;
                  const popupOpen = headerPopup?.doc.id === doc.id;
                  return (
                    <th
                      key={doc.id}
                      onClick={e => handleHeaderClick(e, doc)}
                      style={{
                        padding: '9px 6px', textAlign: 'center', fontSize: '10px', fontWeight: 700,
                        color: popupOpen || active ? '#60a5fa' : doc.context ? '#2d3648' : '#4a5568',
                        textTransform: 'uppercase', letterSpacing: '0.06em', fontFamily: MONO,
                        background: '#10141c', whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none',
                        borderLeft: doc.id === 'sentiment' ? '1px solid #1e2535' : undefined,
                      }}
                    >
                      {doc.label}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map((symbol, i) => {
                const r = results[symbol];
                const isExpanded = expanded === symbol;
                const bg = i % 2 === 0 ? '#10141c' : 'rgba(30,37,53,0.5)';
                return (
                  <React.Fragment key={symbol}>
                    <tr
                      onClick={() => setExpanded(isExpanded ? null : symbol)}
                      style={{ backgroundColor: isExpanded ? 'rgba(59,130,246,0.06)' : bg, borderBottom: '1px solid #131720', cursor: 'pointer' }}
                    >
                      <td style={{ padding: '9px 14px', fontWeight: 700, fontSize: '13px', color: '#e2e8f0', whiteSpace: 'nowrap', position: 'sticky', left: 0, zIndex: 1, backgroundColor: isExpanded ? '#131a28' : bg }}>
                        {symbol}
                        {origin[symbol] === 'inactive' && <span title="Previously held — all shares sold" style={{ marginLeft: '6px', fontSize: '9px', fontWeight: 700, fontFamily: MONO, color: '#4a5568', border: '1px solid #1e2535', borderRadius: '3px', padding: '1px 4px', verticalAlign: 'middle' }}>PREV</span>}
                        {origin[symbol] === 'tracked' && <span title="Custom watchlist — tracked, never held" style={{ marginLeft: '6px', fontSize: '9px', fontWeight: 700, fontFamily: MONO, color: '#4a5568', border: '1px solid #1e2535', borderRadius: '3px', padding: '1px 4px', verticalAlign: 'middle' }}>WATCH</span>}
                        {r.qualitative?.stale && <span title="Qualitative assessment > 180 days old" style={{ color: '#fbbf24', marginLeft: '6px' }}>●</span>}
                      </td>
                      <td style={{ padding: '9px 10px', textAlign: 'center', whiteSpace: 'nowrap' }}>
                        <span style={{ fontFamily: MONO, fontWeight: 700, fontSize: '12px', padding: '2px 8px', borderRadius: '4px', color: scoreColor(r.score!.passed, r.score!.total), border: `1px solid ${scoreColor(r.score!.passed, r.score!.total)}33`, background: `${scoreColor(r.score!.passed, r.score!.total)}14` }}>
                          {r.score!.passed}/{r.score!.total}
                        </span>
                      </td>
                      <td
                        style={{ padding: '9px 10px', textAlign: 'center', whiteSpace: 'nowrap', fontFamily: MONO, fontSize: '11px' }}
                        title={r.score100 ? [
                          `${r.score100.earned} of the ${r.score100.available} points that could be scored (${r.score100.historyYears} years, ${r.score100.source ?? 'source unknown'})`,
                          ...r.score100.parts.map(p => `${p.label}: ${p.earned}/${p.available} scored of ${p.max}`),
                          r.score100.bandNote ?? '',
                          r.score100.concerns.length ? `Concerns: ${r.score100.concerns.join('; ')}` : '',
                          r.score100.unscored.length ? `Not scored: ${r.score100.unscored.map(u => `${u.label} (${u.max})`).join(', ')}` : '',
                        ].filter(Boolean).join('\n') : 'No score'}
                      >
                        {r.score100 && r.score100.scaled != null ? (
                          <>
                            <div style={{ fontWeight: 700, color: !r.score100.band ? '#94a3b8' : r.score100.scaled >= 75 ? '#22c55e' : r.score100.scaled >= 65 ? '#f59e0b' : '#ef4444' }}>
                              {r.score100.scaled}{r.score100.concerns.length ? ' ⚠' : ''}
                            </div>
                            <div style={{ fontSize: '9px', color: '#4a5568' }}>{r.score100.band ?? 'not banded'} · {r.score100.available} pts</div>
                          </>
                        ) : <span style={{ color: '#4a5568' }}>—</span>}
                      </td>
                      {CHECK_DOCS.map(doc => {
                        const c = r.checks![doc.id];
                        const status = c?.status ?? 'na';
                        return (
                          <td
                            key={doc.id}
                            title={c ? [doc.label, c.value, c.detail].filter(Boolean).join(' — ') : doc.label}
                            style={{ padding: '9px 6px', textAlign: 'center', borderLeft: doc.id === 'sentiment' ? '1px solid #1e2535' : undefined }}
                          >
                            <span style={{ color: STATUS_COLOR[status], fontWeight: 700, fontSize: '13px', opacity: doc.context ? 0.7 : 1 }}>
                              {STATUS_GLYPH[status]}
                            </span>
                          </td>
                        );
                      })}
                    </tr>

                    {isExpanded && (
                      <tr style={{ backgroundColor: '#0d1017', borderBottom: '1px solid #1e2535' }}>
                        <td colSpan={2 + CHECK_DOCS.length} style={{ padding: '14px 20px' }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '14px' }}>
                            {sections.map(section => {
                              const docs = CHECK_DOCS.filter(d => d.section === section);
                              return (
                                <div key={section} style={{ flex: '1 1 260px', minWidth: '240px', background: '#10141c', border: '1px solid #1e2535', borderRadius: '10px', padding: '10px 14px' }}>
                                  <div style={{ fontFamily: MONO, fontSize: '10px', fontWeight: 700, color: '#4a5568', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: '8px' }}>
                                    {section}
                                  </div>
                                  {docs.map(doc => {
                                    const c = r.checks![doc.id];
                                    const status = c?.status ?? 'na';
                                    return (
                                      <div key={doc.id} style={{ marginBottom: '8px' }}>
                                        <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px' }}>
                                          <span style={{ color: STATUS_COLOR[status], fontWeight: 700 }}>{STATUS_GLYPH[status]}</span>
                                          <span style={{ color: '#e2e8f0', fontWeight: 600, fontSize: '12px' }}>{doc.label}</span>
                                          {c?.value && <span style={{ color: '#94a3b8', fontFamily: MONO, fontSize: '11px' }}>{c.value}</span>}
                                        </div>
                                        {c?.detail && <div style={{ color: '#64748b', fontSize: '11px', marginLeft: '18px', lineHeight: 1.4 }}>{c.detail}</div>}
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })}

                            {/* Context + qualitative meta card */}
                            <div style={{ flex: '1 1 260px', minWidth: '240px', background: '#10141c', border: '1px solid #1e2535', borderRadius: '10px', padding: '10px 14px' }}>
                              <div style={{ fontFamily: MONO, fontSize: '10px', fontWeight: 700, color: '#4a5568', letterSpacing: '0.1em', textTransform: 'uppercase', marginBottom: '8px' }}>
                                Context (not scored)
                              </div>
                              {CHECK_DOCS.filter(d => d.context).map(doc => {
                                const c = r.checks![doc.id];
                                const status = c?.status ?? 'na';
                                return (
                                  <div key={doc.id} style={{ marginBottom: '8px' }}>
                                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px' }}>
                                      <span style={{ color: STATUS_COLOR[status], fontWeight: 700 }}>{STATUS_GLYPH[status]}</span>
                                      <span style={{ color: '#e2e8f0', fontWeight: 600, fontSize: '12px' }}>{doc.label}</span>
                                      {c?.value && <span style={{ color: '#94a3b8', fontFamily: MONO, fontSize: '11px' }}>{c.value}</span>}
                                    </div>
                                    {c?.detail && <div style={{ color: '#64748b', fontSize: '11px', marginLeft: '18px', lineHeight: 1.4 }}>{c.detail}</div>}
                                  </div>
                                );
                              })}
                              {r.qualitative?.bearCase && (
                                <div style={{ marginTop: '10px', paddingTop: '8px', borderTop: '1px solid #1e2535' }}>
                                  <span style={{ color: '#f87171', fontSize: '10px', fontWeight: 700, fontFamily: MONO, letterSpacing: '0.08em' }}>BEAR CASE </span>
                                  <span style={{ color: '#94a3b8', fontSize: '11px' }}>{r.qualitative.bearCase}</span>
                                </div>
                              )}
                              <div style={{ marginTop: '8px', fontSize: '10px', color: '#4a5568' }}>
                                {r.qualitative?.assessedAt
                                  ? <>Qualitative assessed {r.qualitative.assessedAt}{r.qualitative.stale && <span style={{ color: '#fbbf24' }}> (stale — ask Claude to refresh)</span>}</>
                                  : 'No qualitative assessment on file — ask Claude to generate one'}
                                {' · '}Reverse DCF assumes 10% discount, 10y horizon, 2.5% terminal growth
                              </div>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>

          {(excluded.length > 0 || errored.length > 0) && (
            <div style={{ padding: '8px 16px', fontSize: '11px', color: '#4a5568', borderTop: '1px solid #131720' }}>
              {excluded.length > 0 && <>Excluded ({excluded.map(s => results[s].excluded).join('/')}: fundamentals don't apply): {excluded.join(', ')}</>}
              {excluded.length > 0 && errored.length > 0 && ' · '}
              {errored.length > 0 && <>No data: {errored.join(', ')}</>}
            </div>
          )}
        </div>
      )}

      {/* Column-doc popup (same pattern as the Timing table headers) */}
      {headerPopup && (
        <div
          ref={popupRef}
          onClick={e => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: headerPopup.x,
            top: headerPopup.y,
            zIndex: 9999,
            width: 300,
            background: '#10141c',
            border: '1px solid #1e2535',
            borderRadius: 7,
            padding: '12px 15px 13px',
            boxShadow: '0 20px 56px rgba(0,0,0,0.65), 0 0 0 1px rgba(30,37,53,0.5)',
            animation: 'timingHeaderIn 0.17s cubic-bezier(0.16, 1, 0.3, 1)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 9 }}>
            <span style={{ fontFamily: MONO, fontSize: '11px', fontWeight: 700, color: '#60a5fa', letterSpacing: '0.13em', textTransform: 'uppercase' }}>
              {headerPopup.doc.label}
            </span>
            <span style={{ fontFamily: MONO, fontSize: '9px', color: '#4a5568', letterSpacing: '0.08em', textTransform: 'uppercase' }}>
              {headerPopup.doc.section}{headerPopup.doc.context ? ' · not scored' : ''}
            </span>
          </div>
          <div style={{ height: 1, background: '#1e2535', marginBottom: 10 }} />
          <div style={{ fontFamily: MONO, fontSize: '11px', color: '#e2e8f0', lineHeight: 1.6, opacity: 0.75, marginBottom: 11 }}>
            {headerPopup.doc.what}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
            {headerPopup.doc.signals.map((s, i) => (
              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                <span style={{ fontFamily: MONO, fontSize: '10px', color: '#60a5fa', marginTop: 1, flexShrink: 0, opacity: 0.6 }}>·</span>
                <span style={{ fontFamily: MONO, fontSize: '11px', color: '#94a3b8', lineHeight: 1.45 }}>{s}</span>
              </div>
            ))}
          </div>
          <button
            onClick={() => { handleSort(headerPopup.doc.id); setHeaderPopup(null); }}
            style={{
              marginTop: 12, width: '100%', padding: '6px 0',
              fontFamily: MONO, fontSize: '10px', fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase',
              color: '#60a5fa', background: 'rgba(59,130,246,0.10)',
              border: '1px solid rgba(59,130,246,0.25)', borderRadius: 5, cursor: 'pointer',
            }}
          >
            ⇅ Sort by this column
          </button>
        </div>
      )}
    </div>
  );
};

export default FundamentalsScorecardPanel;
