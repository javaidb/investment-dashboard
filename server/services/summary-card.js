/**
 * The end-of-day summary as one tall picture for the phone: portfolio value,
 * the market gauges, total P&L over six months, growth by sector, the largest
 * positions, each account, today's movers, money in and what the board is asking. Same drawing method as board-card.js
 * (SVG in the dashboard's colours, rasterised with resvg).
 *
 * Input is the object summary.js builds; any part it could not get is null and
 * is drawn as missing rather than as zero.
 */
const { Resvg } = require('@resvg/resvg-js');
const { HORIZONS, weeklyChanges } = require('./summary-numbers');

const C = {
  bg: '#0b0e14', card: '#10141c', border: '#1e2535', grid: '#1a2130', flat: '#1b2231',
  text: '#e2e8f0', sub: '#94a3b8', dim: '#718096',
  up: '#22c55e', down: '#ef4444', accent: '#00d4aa', warn: '#f59e0b',
  sell: '#ef4444', trim: '#f59e0b', add: '#22c55e',
};
const FONT = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';
const W = 1080, PAD = 36, IN = 28;
const LEFT = PAD + IN, RIGHT = W - PAD - IN;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Cut text to roughly fit a width; bold DejaVu runs wider than regular. */
const fit = (s, px, size, bold) => { s = String(s ?? ''); const max = Math.floor(px / (size * (bold ? 0.68 : 0.58))); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const T = (x, y, s, { size = 22, w = 400, fill = C.text, a = 'start', ls } = {}) =>
  `<text xml:space="preserve" x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${w}" fill="${fill}" text-anchor="${a}"${ls ? ` letter-spacing="${ls}"` : ''}>${esc(s)}</text>`;
const R = (x, y, w, h, fill, rx = 0, extra = '') =>
  `<rect x="${x}" y="${y}" width="${Math.max(0, w)}" height="${Math.max(0, h)}" rx="${rx}" fill="${fill}" ${extra}/>`;
const dot = (x, y, r, fill) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`;
const ring = (x, y, r, stroke, sw = 4) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${C.card}" stroke="${stroke}" stroke-width="${sw}"/>`;

const sign = (v) => (v > 0 ? '+' : v < 0 ? '−' : '');
const cad = (v) => { const r = Math.round(v); return `${sign(r)}$${Math.abs(r).toLocaleString('en-CA')}`; };
const short = (v) => {
  const r = Math.round(v), a = Math.abs(r);
  return `${sign(r)}$${a >= 999500 ? `${(a / 1e6).toFixed(2)}M` : a >= 99950 ? `${(a / 1000).toFixed(0)}k` : a >= 1000 ? `${(a / 1000).toFixed(1)}k` : a}`;
};
const pct = (v, d = 1) => { const r = Number(v.toFixed(d)); return `${sign(r)}${Math.abs(r).toFixed(d)}%`; };
const tone = (v) => (v > 0 ? C.up : v < 0 ? C.down : C.sub);
const shares = (n) => (n >= 10 ? Math.round(n).toString() : n >= 1 ? n.toFixed(1).replace(/\.0$/, '') : n.toFixed(3));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// The same reading of the score, and the same VIX bands, as MarketStateGauge.tsx
const stateTone = (s) => (s >= 50 ? '#22c55e' : s >= 15 ? '#86efac' : s > -15 ? '#94a3b8' : s > -50 ? '#fca5a5' : '#ef4444');
const VIX_EDGES = [10, 16, 20, 30, 40, 50];
const VIX_BANDS = [['Calm', '#22c55e'], ['Normal', '#a3e635'], ['Elevated', '#eab308'], ['Fear', '#ef4444'], ['Panic', '#b91c1c']];
const vixBand = (v) => { let i = 0; while (i < 4 && v >= VIX_EDGES[i + 1]) i++; return i; };

// Kinds of asset, one fixed colour each; none is the green or red that means gain or loss
const KIND = { Stocks: '#3987e5', ETFs: '#c98500', 'Index funds': '#9085e9', Crypto: '#d95926', Cash: '#64748b' };

const SHORT_SECTOR = { 'Financial Services': 'Financials', Telecommunications: 'Telecom', 'Consumer Cyclical': 'Consumer Cyc.', 'Consumer Defensive': 'Consumer Def.', 'Alternative Investments': 'Alternatives', Cryptocurrency: 'Crypto' };
// |return| that gets the strongest colour, per column: 3% is a big day and a dull year
const HEAT_LIMIT = { d1: 1.5, w1: 3, m1: 7, m3: 12, m6: 18, ytd: 25 };

const panel = (y, h, x = PAD, w = W - 2 * PAD) => R(x, y, w, h, C.card, 18, `stroke="${C.border}"`);
const heading = (y, title, right, x = LEFT, end = RIGHT) => T(x, y + 40, title, { size: 19, w: 700, fill: C.sub, ls: 2 })
  + (right ? T(end, y + 40, right, { size: 19, fill: C.dim, a: 'end' }) : '');

function header(s, y) {
  let b = T(PAD, y + 22, s.kicker, { size: 20, w: 700, fill: C.accent, ls: 3 }) + T(W - PAD, y + 22, s.when, { size: 20, fill: C.sub, a: 'end' });
  const d = s.portfolio.d1, m = s.index?.d1;
  b += T(PAD, y + 60, 'Total balance', { size: 21, fill: C.sub }) + T(PAD, y + 122, `C$${Math.round(s.balance.total).toLocaleString('en-CA')}`, { size: 62, w: 700 });
  if (d) b += T(W - PAD, y + 88, `${cad(d.pnl)}  ${pct(d.pct, 2)}`, { size: 36, w: 700, fill: tone(Math.round(d.pnl)), a: 'end' });
  b += T(W - PAD, y + 122, [s.dayLabel, m ? `S&P 500 ${pct(m.pct, 2)}` : null].filter(Boolean).join('  ·  '), { size: 21, fill: C.sub, a: 'end' });
  y += 150;
  for (const note of s.notes || []) { b += T(PAD, y + 6, fit(note, W - 2 * PAD, 19), { size: 19, fill: C.warn }); y += 30; }
  return { b, y };
}

/** What the balance is made of: one bar, and each kind's amount and share under it. */
function balancePanel(balance, y) {
  const { parts, total } = balance, h = 178, w = RIGHT - LEFT;
  let b = panel(y, h), x = LEFT;
  parts.forEach((p) => {
    const seg = (p.value / total) * w;
    b += R(x, y + 26, Math.max(3, seg - 3), 18, KIND[p.kind], 4);
    x += seg;
  });
  const cw = w / Math.max(parts.length, 4);
  parts.forEach((p, i) => {
    const cx = LEFT + i * cw;
    const date = p.kind === 'Index funds' ? balance.fundsAsOf : p.kind === 'Cash' ? balance.cashAsOf : null;
    b += R(cx, y + 66, 14, 14, KIND[p.kind], 4) + T(cx + 22, y + 79, p.kind, { size: 19, fill: C.sub })
      + T(cx, y + 114, `$${Math.round(p.value).toLocaleString('en-CA')}`, { size: 25, w: 700 })
      + T(cx, y + 146, `${p.pct < 1 ? '<1' : p.pct.toFixed(0)}%${date ? ` · ${dayName(date)}` : ''}`, { size: 18, fill: C.dim });
  });
  return { b, y: y + h + 18 };
}

function marketPanel(market, y) {
  const h = 252;
  let b = panel(y, h);
  const dial = market?.dial;
  b += heading(y, 'MARKET STATE', dial?.known ? `${dial.count} of ${dial.known} conditions against buying` : null);
  if (!market) return { b: b + T(LEFT, y + 130, 'Market readings were not available.', { fill: C.sub }), y: y + h + 18 };
  const w = (RIGHT - LEFT - 56) / 2, x1 = LEFT, x2 = LEFT + w + 56, ly = y + 132;

  const at = (score) => x1 + ((clamp(score, -100, 100) + 100) / 200) * w;
  b += T(x1, y + 92, 'S&P 500', { size: 23, w: 700 }) + T(x1 + w, y + 92, market.label, { size: 23, w: 700, fill: stateTone(market.score), a: 'end' });
  b += R(x1, ly - 5, w, 10, 'url(#mk)', 5) + R(at(0) - 1, ly - 12, 2, 24, C.sub);
  if (market.yours) b += ring(at(market.yours.score), ly, 11, C.sub);
  b += `<circle cx="${at(market.score)}" cy="${ly}" r="14" fill="${stateTone(market.score)}" stroke="${C.card}" stroke-width="4"/>`;
  b += T(x1, ly + 42, 'Bearish', { size: 18, fill: C.dim }) + T(x1 + w, ly + 42, 'Bullish', { size: 18, fill: C.dim, a: 'end' });
  const score = (v) => `${sign(v)}${Math.abs(v)}`;
  b += dot(x1 + 8, ly + 77, 7, stateTone(market.score)) + T(x1 + 24, ly + 84, `S&P 500  ${score(market.score)}`, { size: 19, fill: C.sub });
  if (market.yours) b += ring(x1 + 224, ly + 77, 6, C.sub, 3) + T(x1 + 240, ly + 84, `your sectors  ${score(market.yours.score)}`, { size: 19, fill: C.sub });

  const vix = market.vix, band = w / 5;
  const vx = (v) => { const i = vixBand(v); return x2 + (i + (clamp(v, 10, 50) - VIX_EDGES[i]) / (VIX_EDGES[i + 1] - VIX_EDGES[i])) * band; };
  b += T(x2, y + 92, 'VIX', { size: 23, w: 700 });
  VIX_BANDS.forEach(([name, fill], i) => {
    b += R(x2 + i * band + 1, ly - 5, band - 2, 10, fill, 3, 'opacity=".75"') + T(x2 + (i + 0.5) * band, ly + 42, name, { size: 16, fill: C.dim, a: 'middle' });
  });
  if (vix == null) b += T(x2 + w, y + 92, 'not available', { size: 21, fill: C.sub, a: 'end' });
  else {
    const [name, fill] = VIX_BANDS[vixBand(vix)];
    b += T(x2 + w, y + 92, `${vix.toFixed(1)} · ${name}`, { size: 23, w: 700, fill, a: 'end' });
    const high = market.vixRecentHigh;
    if (high != null && high - vix >= 0.5) {
      const hf = VIX_BANDS[vixBand(high)][1];
      b += ring(vx(high), ly, 11, hf) + ring(x2 + 8, ly + 77, 6, hf, 3) + T(x2 + 24, ly + 84, `ten-day high ${high.toFixed(1)}`, { size: 19, fill: C.sub });
    }
    b += `<circle cx="${vx(vix)}" cy="${ly}" r="14" fill="${fill}" stroke="${C.card}" stroke-width="4"/>`;
  }
  return { b, y: y + h + 18 };
}

/** A round step that splits the range into at most five. */
function niceStep(range) {
  const p = 10 ** Math.floor(Math.log10(Math.max(range, 1) / 5));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => range / s <= 5) || 10 * p;
}

function pnlPanel(points, y) {
  const ph = 290, wh = 96, h = 136 + ph + 34 + 22 + wh + 50;
  let b = panel(y, h) + heading(y, 'TOTAL P&L · 6 MONTHS', 'realized + unrealized, C$');
  const vals = points.map((p) => p.pnl), n = vals.length;
  if (n < 2) return { b: b + T(LEFT, y + 130, 'Not enough history yet.', { fill: C.sub }), y: y + h + 18 };
  const delta = vals[n - 1] - vals[0];
  b += T(LEFT, y + 98, cad(vals[n - 1]), { size: 46, w: 700 });
  b += T(RIGHT, y + 94, `${cad(delta)} since ${dayName(points[0].date)}`, { size: 25, w: 700, fill: tone(Math.round(delta)), a: 'end' });

  const pw = RIGHT - LEFT - 78, py = y + 136;
  const min = Math.min(...vals), max = Math.max(...vals), step = niceStep(Math.max(max - min, 10));
  const lo = Math.floor((min - step * 0.3) / step) * step, hi = Math.ceil((max + step * 0.3) / step) * step;
  const X = (k) => LEFT + (k / (n - 1)) * pw, Y = (v) => py + ph - ((v - lo) / (hi - lo)) * ph;
  const axis = (v) => {
    const a = Math.abs(v), k = a / 1000;
    return `${v < 0 ? '−' : ''}$${step >= 500 && a >= 1000 ? `${Number.isInteger(k) ? k : k.toFixed(1)}k` : a.toLocaleString('en-CA')}`;
  };
  for (let v = lo; v <= hi + step / 2; v += step) {
    const r = Math.round(v * 100) / 100;
    b += R(LEFT, Y(r), pw, 1, C.grid) + T(LEFT + pw + 14, Y(r) + 6, r === 0 ? '$0' : axis(r), { size: 18, fill: C.dim });
  }
  const line = vals.map((v, k) => `${X(k).toFixed(1)},${Y(v).toFixed(1)}`).join(' L');
  const base = Y(clamp(0, lo, hi)); // shade from zero, so below zero reads as below zero
  b += `<path d="M${line} L${X(n - 1)},${base} L${LEFT},${base} Z" fill="url(#${hi <= 0 ? 'arDown' : 'ar'})"/>`;
  if (lo < 0 && hi > 0) b += R(LEFT, base - 0.5, pw, 1.5, C.sub, 0, 'opacity=".55"');
  b += `<path d="M${line}" fill="none" stroke="${C.accent}" stroke-opacity=".25" stroke-width="10" stroke-linejoin="round"/>`
    + `<path d="M${line}" fill="none" stroke="${C.accent}" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round"/>`;
  const mark = (k, label, dy) => {
    const a = X(k) - LEFT < 90 ? 'start' : LEFT + pw - X(k) < 90 ? 'end' : 'middle';
    return `<circle cx="${X(k)}" cy="${Y(vals[k])}" r="6" fill="${C.card}" stroke="${C.text}" stroke-width="3"/>`
      + T(X(k), Y(vals[k]) + dy, label, { size: 19, w: 700, a });
  };
  b += mark(vals.indexOf(max), `high ${short(max)}`, -18) + mark(vals.indexOf(min), `low ${short(min)}`, 34);
  b += `<circle cx="${X(n - 1)}" cy="${Y(vals[n - 1])}" r="8" fill="${C.accent}" stroke="${C.card}" stroke-width="3"/>`;

  // Weekly change, on the same time axis
  const wy = py + ph + 34, mid = wy + 22 + wh / 2;
  b += T(LEFT, wy + 6, 'Weekly change', { size: 18, fill: C.dim });
  const weeks = weeklyChanges(points), biggest = Math.max(...weeks.map((w) => Math.abs(w.change)), 1);
  for (const w of weeks) {
    const bar = Math.max(2, (Math.abs(w.change) / biggest) * (wh / 2));
    b += R(X(w.from) + 2, w.change >= 0 ? mid - bar : mid, X(w.to) - X(w.from) - 4, bar, w.change >= 0 ? C.up : C.down, 3);
  }
  b += R(LEFT, mid - 0.5, pw, 1, C.sub, 0, 'opacity=".5"');
  let month = points[0].date.slice(0, 7);
  points.forEach((p, k) => {
    if (p.date.slice(0, 7) === month) return;
    month = p.date.slice(0, 7);
    if (X(k) - LEFT > 24) b += T(X(k), y + h - 22, new Date(`${p.date}T00:00:00Z`).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }), { size: 18, fill: C.dim, a: 'middle' });
  });
  return { b, y: y + h + 18 };
}

const dayName = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function sectorPanel(s, y) {
  const rh = 66, extra = s.index ? 2 : 1, h = 94 + (s.sectors.length + extra) * rh + 14 + 24;
  const x0 = LEFT + 250, cw = (RIGHT - x0) / HORIZONS.length;
  let b = panel(y, h) + heading(y, 'GROWTH BY SECTOR', '% is the return on prices, $ is what you made');
  HORIZONS.forEach((hz, i) => { b += T(x0 + (i + 0.5) * cw, y + 80, hz.label, { size: 20, w: 700, fill: C.sub, a: 'middle' }); });
  const row = (name, note, horizons, ry) => {
    b += T(LEFT, ry + 29, fit(name, 240, 23, true), { size: 23, w: 700 }) + T(LEFT, ry + 52, note, { size: 17, fill: C.dim });
    HORIZONS.forEach((hz, i) => {
      const c = horizons[hz.key], cx = x0 + (i + 0.5) * cw;
      const v = c ? Number(c.pct.toFixed(1)) : 0;
      const depth = 0.08 + 0.47 * Math.min(1, Math.abs(v) / HEAT_LIMIT[hz.key]);
      b += R(x0 + i * cw + 2, ry + 2, cw - 4, rh - 4, v === 0 ? C.flat : v > 0 ? C.up : C.down, 8, v === 0 ? '' : `fill-opacity="${depth.toFixed(2)}"`);
      if (!c) { b += T(cx, ry + 40, '–', { size: 21, fill: C.dim, a: 'middle' }); return; }
      b += T(cx, ry + (c.pnl == null ? 40 : 30), pct(c.pct, Math.abs(c.pct) >= 999.5 ? 0 : 1), { size: Math.abs(c.pct) >= 99.95 ? 18 : 21, w: 700, a: 'middle' });
      if (c.pnl != null) b += T(cx, ry + 52, short(c.pnl), { size: 17, fill: '#cbd5e1', a: 'middle' });
    });
  };
  let ry = y + 94;
  for (const r of s.sectors) {
    row(SHORT_SECTOR[r.name] || r.name, r.value > 0 ? `${r.weightPct < 1 ? '<1' : r.weightPct.toFixed(0)}% of investments` : 'no longer held', r.horizons, ry);
    ry += rh;
  }
  b += R(LEFT, ry + 7, RIGHT - LEFT, 1, C.sub, 0, 'opacity=".5"');
  ry += 14;
  row('Portfolio', 'all investments', s.portfolio, ry); ry += rh;
  if (s.index) row('S&P 500', 'SPY, in C$', s.index, ry);
  return { b, y: y + h + 18 };
}

// Two panels side by side
const HALF = (W - 2 * PAD - 18) / 2;
const X2 = PAD + HALF + 18;

/** The largest holdings against your limits, and any sector over its own. */
function concentrationPanel(c, y, h) {
  const end = PAD + HALF - IN, w = end - LEFT;
  let b = panel(y, h, PAD, HALF) + heading(y, 'LARGEST POSITIONS', '% of sleeve', LEFT, end);
  if (!c) return b + T(LEFT, y + 90, 'No stocks held', { size: 20, fill: C.dim });
  const bx = LEFT + 118, bw = w - 118 - 148;
  const scale = Math.max(...c.top.map((p) => Math.max(p.pct, p.limit || 0))) * 1.05;
  c.top.forEach((p, i) => {
    const q = y + 86 + i * 38, fill = p.over === 'ceiling' ? C.down : p.over ? C.warn : KIND.Stocks;
    b += T(LEFT, q, fit(p.symbol, 112, 20, true), { size: 20, w: 700 })
      + R(bx, q - 13, bw, 12, C.flat, 4) + R(bx, q - 13, Math.max(3, (p.pct / scale) * bw), 12, fill, 4);
    if (p.limit != null) b += R(bx + (p.limit / scale) * bw - 1.5, q - 18, 3, 22, C.text);
    b += T(end - 74, q, `${p.pct.toFixed(1)}%`, { size: 20, w: 700, a: 'end' })
      + T(end, q, p.limit == null ? 'no limit' : `max ${Number(p.limit.toFixed(1))}`, { size: 16, fill: p.over ? fill : C.dim, a: 'end' });
  });
  const count = !c.limitsKnown ? 'Your limits could not be read' : c.overCount ? `${c.overCount} of ${c.held} over the limit` : `None of ${c.held} over the limit`;
  const sectors = c.sectors.map((x) => `${SHORT_SECTOR[x.name] || x.name} ${x.pct.toFixed(0)}% (max ${x.cap})`);
  const shown = sectors[0] + (sectors.length > 1 ? ` +${sectors.length - 1} more` : '');
  b += T(LEFT, y + h - 56, count, { size: 19, fill: c.overCount ? C.warn : C.sub });
  if (c.limitsKnown) b += T(LEFT, y + h - 28, fit(sectors.length ? `Over: ${shown}` : 'No sector over its limit', w, 18), { size: 18, fill: sectors.length ? C.warn : C.sub });
  return b;
}

/** Each account's investments: value, share, today and this year. */
function accountsPanel(rows, y, h) {
  const x = X2 + IN, end = X2 + HALF - IN;
  let b = panel(y, h, X2, HALF) + heading(y, 'BY ACCOUNT', 'without cash', x, end);
  if (!rows?.length) return b + T(x, y + 90, 'Accounts could not be read', { size: 20, fill: C.dim });
  const c1 = end - 128;
  b += T(c1, y + 74, 'today', { size: 17, fill: C.dim, a: 'end' }) + T(end, y + 74, 'YTD', { size: 17, fill: C.dim, a: 'end' });
  const step = Math.min(62, (h - 100) / rows.length);
  rows.forEach((r, i) => {
    const q = y + 106 + i * step, { d1, ytd } = r.horizons;
    b += T(x, q, fit(r.name, 190, 20, true), { size: 20, w: 700 })
      + T(x, q + 24, `$${Math.round(r.value).toLocaleString('en-CA')} · ${r.weightPct < 1 ? '<1' : r.weightPct.toFixed(0)}%`, { size: 17, fill: C.sub });
    b += T(c1, q, d1 ? short(d1.pnl) : '–', { size: 20, w: 700, fill: d1 ? tone(Math.round(d1.pnl)) : C.dim, a: 'end' })
      + (d1 ? T(c1, q + 24, pct(d1.pct), { size: 17, fill: C.sub, a: 'end' }) : '');
    b += T(end, q, ytd ? short(ytd.pnl) : '–', { size: 20, w: 700, fill: ytd ? tone(Math.round(ytd.pnl)) : C.dim, a: 'end' })
      + (ytd ? T(end, q + 24, pct(ytd.pct), { size: 17, fill: C.sub, a: 'end' }) : '');
  });
  return b;
}

function positionPanels(s, y) {
  const h = 340;
  return { b: concentrationPanel(s.concentration, y, h) + accountsPanel(s.accounts, y, h), y: y + h + 18 };
}

/** The day's biggest gains and losses, and what was written about them. */
function moversPanel(s, y) {
  const heads = s.headlines || [], rows = Math.max(s.movers.up.length, s.movers.down.length, 1);
  const top = 90 + (rows - 1) * 42, h = top + 28 + (heads.length ? 22 + heads.length * 60 : 0);
  let b = panel(y, h) + heading(y, s.moversTitle, `${s.movers.rose} of ${s.movers.held} holdings up`);
  const colW = (RIGHT - LEFT - 56) / 2;
  const col = (list, x, none) => {
    if (!list.length) b += T(x, y + 90, none, { size: 20, fill: C.dim });
    list.forEach((m, i) => {
      const q = y + 90 + i * 42;
      b += T(x, q, fit(m.symbol, colW - 250, 21, true), { size: 21, w: 700 })
        + T(x + colW - 120, q, m.pct == null ? '' : pct(m.pct), { size: 21, w: 700, fill: tone(m.pnl), a: 'end' })
        + T(x + colW, q, Math.abs(m.pnl) >= 9999.5 ? short(m.pnl) : cad(m.pnl), { size: 21, fill: C.text, a: 'end' });
    });
  };
  col(s.movers.up, LEFT, 'No gains');
  col(s.movers.down, LEFT + colW + 56, 'No losses');
  if (heads.length) {
    b += R(LEFT, y + top + 22, RIGHT - LEFT, 1, C.border);
    heads.forEach((n, i) => {
      const q = y + top + 54 + i * 60;
      b += T(LEFT, q, fit(n.title, RIGHT - LEFT, 19), { size: 19 })
        + T(LEFT, q + 25, `${n.symbol} in the news${n.publisher ? ` · ${n.publisher}` : ''}`, { size: 16, fill: C.dim });
    });
  }
  return { b, y: y + h + 18 };
}

/** What you put in, beside what the market did: together they are the change in value. */
function moneyInPanel(windows, y, h) {
  const end = PAD + HALF - IN, c2 = end, c1 = end - 128;
  let b = panel(y, h, PAD, HALF) + heading(y, 'MONEY IN') + T(c1, y + 40, '7 days', { size: 19, fill: C.dim, a: 'end' }) + T(c2, y + 40, '30 days', { size: 19, fill: C.dim, a: 'end' });
  const row = (label, get, q, o = {}) => {
    b += T(LEFT, q, label, { size: o.size || 19, w: o.w, fill: o.fill || C.sub });
    [c1, c2].forEach((x, i) => { const v = get(windows[i]); b += T(x, q, short(v), { size: o.size || 19, w: o.w, fill: o.tone ? tone(Math.round(v)) : C.text, a: 'end' }); });
  };
  row('Bought', (m) => m.bought, y + 88);
  row('Index funds', (m) => m.funds, y + 122);
  row('Sold', (m) => -m.sold, y + 156);
  b += R(LEFT, y + 174, end - LEFT, 1, C.border);
  row('You put in', (m) => m.net, y + 206, { size: 21, w: 700, fill: C.text });
  row('Growth', (m) => m.growth, y + 240, { size: 21, w: 700, fill: C.text, tone: true });
  b += R(LEFT, y + 256, end - LEFT, 1, C.border);
  row('Change in value', (m) => m.change, y + h - 26);
  return b;
}

function bottomPanels(s, y) {
  const h = 312, w = HALF, x2 = X2;
  let b = moneyInPanel(s.moneyIn, y, h) + panel(y, h, x2, w);
  // The board, and earnings
  const bx = x2 + IN, end = x2 + w - IN;
  b += heading(y, 'BOARD & AHEAD', s.board?.when, bx, end);
  if (!s.board) b += T(bx, y + 90, 'No board computed yet', { size: 20, fill: C.dim });
  else {
    if (!s.board.asks.length) b += T(bx, y + 90, 'Nothing to act on', { size: 20, fill: C.sub });
    s.board.asks.slice(0, 3).forEach((r, i) => {
      const q = y + 62 + i * 42;
      b += R(bx, q, 72, 32, C[r.direction] || C.sub, 7) + T(bx + 36, q + 23, r.direction.toUpperCase(), { size: 17, w: 700, fill: C.bg, a: 'middle' })
        + T(bx + 86, q + 24, fit(r.symbol, 130, 21, true), { size: 21, w: 700 })
        + T(end, q + 24, `${r.shares > 0 ? `${shares(r.shares)} sh ` : ''}≈ $${Math.round(r.amountCAD).toLocaleString('en-CA')}`, { size: 19, fill: C.sub, a: 'end' });
    });
    const more = s.board.asks.length - 3;
    b += T(bx, y + 218, [more > 0 ? `${more} more to act on` : null, `${s.board.near} close to a trigger`].filter(Boolean).join(' · '), { size: 19, fill: C.sub });
  }
  const er = s.earnings;
  b += T(bx, y + 252, 'Earnings', { size: 19, fill: C.dim });
  b += T(bx, y + h - 32, fit(er == null ? 'dates not available' : er.length ? er.map((e) => `${e.symbol} ${e.daysUntil === 0 ? 'today' : `${e.daysUntil}d`}`).join(' · ') : 'none in the next two weeks', w - 2 * IN, 19), { size: 19, fill: C.sub });
  return { b, y: y + h + 44 };
}

function renderSvg(s) {
  const grad = (id, colour, a, z) => `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${colour}" stop-opacity="${a}"/><stop offset="1" stop-color="${colour}" stop-opacity="${z}"/></linearGradient>`;
  let body = `<defs><linearGradient id="mk"><stop offset="0" stop-color="${C.down}"/><stop offset=".42" stop-color="#2a3347"/><stop offset=".58" stop-color="#2a3347"/><stop offset="1" stop-color="${C.up}"/></linearGradient>`
    + `${grad('ar', C.accent, 0.38, 0)}${grad('arDown', C.accent, 0, 0.38)}</defs>`;
  let y = PAD;
  for (const part of [(q) => header(s, q), (q) => balancePanel(s.balance, q), (q) => marketPanel(s.market, q), (q) => pnlPanel(s.pnl, q), (q) => sectorPanel(s, q), (q) => positionPanels(s, q), (q) => moversPanel(s, q), (q) => bottomPanels(s, q)]) {
    const r = part(y);
    body += r.b; y = r.y;
  }
  body += T(PAD, y, s.footer, { size: 18, fill: C.dim }) + T(W - PAD, y, 'Buys and sells are not counted as growth', { size: 18, fill: C.dim, a: 'end' });
  y += PAD;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${y}" viewBox="0 0 ${W} ${y}">${R(0, 0, W, y, C.bg)}${body}</svg>`;
}

function renderPng(summary) {
  return new Resvg(renderSvg(summary), { font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' }, fitTo: { mode: 'width', value: W } })
    .render().asPng();
}

module.exports = { renderSvg, renderPng, cad, pct, short, vixName: (v) => VIX_BANDS[vixBand(v)][0] };
