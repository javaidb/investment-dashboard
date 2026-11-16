import React, { useMemo } from 'react';
import { useQuery } from 'react-query';
import axios from 'axios';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import { ACCOUNTS } from '../data/accounts';

// ── palette (matches Allocation page) ──────────────────────────────────────
const C = {
  card:   '#10141c',
  inner:  '#141820',
  bg:     '#0a0c10',
  border: '#1e2535',
  text:   '#e2e8f0',
  sub:    '#94a3b8',
  dim:    '#4a5568',
  mono:   "'IBM Plex Mono', 'Courier New', monospace",
};

// Same sector palette used by the Insights diversification tab
const SECTOR_COLORS: Record<string, string> = {
  'Tech': '#3B82F6',
  'Consumer Cyclical': '#10B981',
  'Industrials': '#F59E0B',
  'Healthcare': '#EF4444',
  'Financial Services': '#8B5CF6',
  'Utilities': '#06B6D4',
  'Energy': '#F97316',
  'Materials': '#84CC16',
  'Real Estate': '#EC4899',
  'Telecommunications': '#6366F1',
  'ETF': '#9333EA',
  'ETF - Index Fund': '#9333EA',
  'Cryptocurrency': '#FBBF24',
  'Alternative Investments': '#a78bfa',
  'Unknown': '#9CA3AF',
};

// Order and colours live in data/accounts so the sidebar, these cards and the
// framework view's account dots cannot drift apart.

interface PositionLike {
  symbol: string;
  shares: number;
  marketValue: number;
  sector?: string;
  type?: string;
}

interface RecurringLike {
  symbol: string;
  name?: string;
  currentValue: number;
  accounts?: string[];
  enabled?: boolean;
  type?: string;
}

interface Props {
  positions: PositionLike[];
  recurringInvestments: RecurringLike[];
}

interface Slice {
  symbol: string;
  sector: string;
  value: number;
  color: string;
}

// Mix a hex colour toward white (pct > 0) or black (pct < 0) so assets sharing a
// sector still read as distinct slices while keeping the sector hue recognisable.
const shade = (hex: string, pct: number): string => {
  const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex);
  if (!m) return hex;
  const target = pct > 0 ? 255 : 0;
  const amt = Math.abs(pct);
  const ch = [1, 2, 3].map(i => {
    const v = parseInt(m[i], 16);
    return Math.round(v + (target - v) * amt).toString(16).padStart(2, '0');
  });
  return `#${ch.join('')}`;
};

const fmtCAD = (v: number) =>
  new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(v);

const sectorOf = (p: PositionLike): string => {
  if (p.type === 'c') return 'Cryptocurrency';
  const s = p.sector;
  if (!s || s === 'null' || s === 'Unknown') return 'Unknown';
  return s;
};

const AccountAllocationCards: React.FC<Props> = ({ positions, recurringInvestments }) => {
  const { data: breakdown } = useQuery(
    'allocation-account-breakdown',
    () => axios.get('/api/portfolio/account-breakdown').then(r => r.data),
    { staleTime: 300_000, cacheTime: 900_000, retry: 1 }
  );

  // Split each holding's market value across accounts by its net-share distribution,
  // then colour every asset slice by its sector (shaded when a sector has several assets).
  const accountData = useMemo(() => {
    const symbolShares: Record<string, Record<string, number>> = breakdown?.symbolShares ?? {};
    const buckets: Record<string, Slice[]> = { TFSA: [], RRSP: [], FHSA: [], 'Non-Reg': [] };

    const push = (acct: string, symbol: string, sector: string, value: number) => {
      if (value <= 0.005 || !buckets[acct]) return;
      const existing = buckets[acct].find(s => s.symbol === symbol);
      if (existing) existing.value += value;
      else buckets[acct].push({ symbol, sector, value, color: '' });
    };

    for (const p of positions) {
      const mv = p.marketValue || 0;
      if (mv <= 0 || (p.shares ?? 0) <= 0) continue;
      const sector = sectorOf(p);
      const dist = symbolShares[p.symbol];
      const totalShares = dist ? Object.values(dist).reduce((s, v) => s + Math.max(0, v), 0) : 0;
      if (!dist || totalShares <= 0) {
        push('Non-Reg', p.symbol, sector, mv);
        continue;
      }
      for (const { key } of ACCOUNTS) {
        push(key, p.symbol, sector, mv * (Math.max(0, dist[key] || 0) / totalShares));
      }
    }

    // Recurring investments have no individual trades — split evenly across their accounts
    for (const inv of recurringInvestments) {
      const cv = inv.currentValue || 0;
      const accts = inv.accounts ?? [];
      if (inv.enabled === false || cv <= 0 || accts.length === 0) continue;
      const sector = inv.type === 'index_fund' ? 'ETF - Index Fund' : 'Alternative Investments';
      for (const a of accts) push(a, inv.symbol, sector, cv / accts.length);
    }

    const grandTotal = Object.values(buckets).reduce((s, arr) => s + arr.reduce((t, x) => t + x.value, 0), 0);

    return ACCOUNTS.map(acct => {
      const slices = buckets[acct.key].sort((a, b) => {
        if (a.sector !== b.sector) return a.sector.localeCompare(b.sector);
        return b.value - a.value;
      });

      // Shade successive assets inside the same sector
      const seen: Record<string, number> = {};
      slices.forEach(s => {
        const base = SECTOR_COLORS[s.sector] ?? SECTOR_COLORS['Unknown'];
        const idx = seen[s.sector] ?? 0;
        seen[s.sector] = idx + 1;
        s.color = idx === 0 ? base : shade(base, idx % 2 === 1 ? 0.22 * Math.ceil(idx / 2) : -0.18 * (idx / 2));
      });

      const total = slices.reduce((s, x) => s + x.value, 0);

      // Legend: assets listed under their sector, biggest sector first
      const bySector = new Map<string, Slice[]>();
      slices.forEach(s => {
        if (!bySector.has(s.sector)) bySector.set(s.sector, []);
        bySector.get(s.sector)!.push(s);
      });
      const sectors = Array.from(bySector.entries())
        .map(([sector, assets]) => ({
          sector,
          assets: [...assets].sort((a, b) => b.value - a.value),
          value: assets.reduce((s, x) => s + x.value, 0),
        }))
        .sort((a, b) => b.value - a.value);

      return { ...acct, slices, total, sectors, pct: grandTotal > 0 ? (total / grandTotal) * 100 : 0 };
    });
  }, [positions, recurringInvestments, breakdown]);

  const hasData = accountData.some(a => a.total > 0);
  if (!hasData) return null;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: 12 }}>
      {accountData.map(acct => (
        <div
          key={acct.key}
          style={{
            background: C.card, border: `1px solid ${C.border}`, borderTop: `2px solid ${acct.accent}`,
            borderRadius: 8, padding: 14, display: 'flex', flexDirection: 'column',
          }}
        >
          {/* header */}
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 2 }}>
            <span style={{ fontFamily: C.mono, fontSize: 12, fontWeight: 700, color: acct.accent, letterSpacing: '0.1em' }}>
              {acct.label}
            </span>
            <span style={{ fontFamily: C.mono, fontSize: 10, color: C.dim }}>
              {acct.pct.toFixed(1)}% of book
            </span>
          </div>
          <div style={{ fontFamily: C.mono, fontSize: 19, fontWeight: 700, color: C.text }}>
            {fmtCAD(acct.total)}
          </div>
          <div style={{ fontFamily: C.mono, fontSize: 10, color: C.dim, marginTop: 2 }}>
            {acct.slices.length} {acct.slices.length === 1 ? 'asset' : 'assets'} · {acct.sectors.length} {acct.sectors.length === 1 ? 'sector' : 'sectors'}
          </div>

          {/* pie — one slice per asset, coloured by sector */}
          {acct.slices.length > 0 ? (
            <>
              <div style={{ height: 150, marginTop: 8 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={acct.slices}
                      dataKey="value"
                      nameKey="symbol"
                      cx="50%"
                      cy="50%"
                      innerRadius={34}
                      outerRadius={62}
                      paddingAngle={1}
                      stroke={C.card}
                      strokeWidth={1}
                      isAnimationActive={false}
                    >
                      {acct.slices.map(s => <Cell key={s.symbol} fill={s.color} />)}
                    </Pie>
                    <Tooltip
                      contentStyle={{ background: C.bg, border: `1px solid ${C.border}`, borderRadius: 6, fontFamily: C.mono, fontSize: 11 }}
                      itemStyle={{ color: C.text }}
                      labelStyle={{ color: C.sub }}
                      formatter={(value: any, _n: any, entry: any) => [
                        `${fmtCAD(Number(value))} · ${acct.total > 0 ? ((Number(value) / acct.total) * 100).toFixed(1) : '0.0'}%`,
                        entry?.payload?.sector ?? '',
                      ]}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>

              {/* legend — assets grouped under their sector */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8, maxHeight: 200, overflowY: 'auto' }}>
                {acct.sectors.map(group => (
                  <div key={group.sector}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: C.mono, fontSize: 9, marginBottom: 2 }}>
                      <span style={{ width: 8, height: 8, borderRadius: 2, background: SECTOR_COLORS[group.sector] ?? SECTOR_COLORS['Unknown'], flexShrink: 0 }} />
                      <span style={{ color: C.dim, letterSpacing: '0.08em', textTransform: 'uppercase', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {group.sector}
                      </span>
                      <span style={{ color: C.dim }}>{((group.value / acct.total) * 100).toFixed(0)}%</span>
                    </div>
                    {group.assets.map(a => (
                      <div key={a.symbol} style={{ display: 'flex', alignItems: 'center', gap: 6, fontFamily: C.mono, fontSize: 10, paddingLeft: 14 }}>
                        <span style={{ width: 6, height: 6, borderRadius: 1, background: a.color, flexShrink: 0 }} />
                        <span style={{ color: C.sub, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{a.symbol}</span>
                        <span style={{ color: C.text, fontWeight: 600 }}>{((a.value / acct.total) * 100).toFixed(1)}%</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 150, marginTop: 8, background: C.inner, border: `1px solid ${C.border}`, borderRadius: 6 }}>
              <span style={{ fontFamily: C.mono, fontSize: 10, color: C.dim, fontStyle: 'italic' }}>No holdings</span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
};

export default AccountAllocationCards;
