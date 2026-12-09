/**
 * The board as a picture, for the phone: ntfy shows an attached image inline
 * in the notification (iOS app 1.7+, Android), where text formatting is not
 * rendered. Drawn as SVG in the dashboard's colours, rasterised with resvg.
 *
 * Layout, top to bottom:
 *   header   what kind of alert, how many to act on, when
 *   ACT NOW  one row per position to trade: the action, the symbol, shares and
 *            C$, price, weight and P&L, the reason, an earnings badge
 *   WATCH    positions one step from a trigger, and which way they would go
 *   footer   cash the trims free and the adds need
 */
const { Resvg } = require('@resvg/resvg-js');

const C = {
  bg: '#0b0e14', card: '#10141c', inner: '#141820', border: '#1e2535',
  text: '#e2e8f0', sub: '#94a3b8', dim: '#64748b',
  sell: '#ef4444', trim: '#f59e0b', add: '#22c55e', accent: '#00d4aa', warn: '#f59e0b',
};
const FONT = "DejaVu Sans, Liberation Sans, Arial, sans-serif";
const W = 1080;
const PAD = 40;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Cut text to roughly fit a width; DejaVu Sans averages ~0.56em a character. */
const fit = (s, px, size) => { s = String(s ?? ''); const max = Math.floor(px / (size * 0.56)); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const money = (v) => `C$${Math.round(v).toLocaleString('en-CA')}`;
const shares = (n) => (n >= 10 ? Math.round(n).toString() : n >= 1 ? n.toFixed(1).replace(/\.0$/, '') : n.toFixed(3));
const pct = (v, d = 0) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}%`;
const colourOf = (dir) => C[dir] || C.sub;

function text(x, y, s, { size = 26, weight = 400, fill = C.text, anchor = 'start', family = FONT, spacing } = {}) {
  return `<text xml:space="preserve" x="${x}" y="${y}" font-family="${family}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${spacing ? ` letter-spacing="${spacing}"` : ''}>${esc(s)}</text>`;
}
const pill = (x, y, label, fill, { outline = false, w } = {}) => {
  const width = w ?? 18 + label.length * 15;
  return `<rect x="${x}" y="${y}" width="${width}" height="34" rx="8" fill="${outline ? 'none' : fill}" stroke="${fill}" stroke-width="${outline ? 2 : 0}"/>`
    + text(x + width / 2, y + 24, label, { size: 20, weight: 700, fill: outline ? fill : '#0b0e14', anchor: 'middle', spacing: 1 });
};
/** P&L on a small diverging bar: centre is break-even, ±60% at the ends. */
function pnlBar(x, y, w, v) {
  if (v == null || !Number.isFinite(v)) return '';
  const mid = x + w / 2, span = Math.max(-1, Math.min(1, v / 60)) * (w / 2);
  const fill = v >= 0 ? C.add : C.sell;
  return `<rect x="${x}" y="${y}" width="${w}" height="8" rx="4" fill="${C.border}"/>`
    + `<rect x="${Math.min(mid, mid + span)}" y="${y}" width="${Math.abs(span)}" height="8" rx="4" fill="${fill}"/>`
    + `<rect x="${mid - 1}" y="${y - 4}" width="2" height="16" fill="${C.sub}"/>`;
}

const ACT_H = 164;
const WATCH_H = 96;

function actRow(r, y, { isNew = false, earningsDays = 5 } = {}) {
  const col = colourOf(r.direction);
  const verb = { sell: 'SELL', trim: 'TRIM', add: 'ADD' }[r.direction] || String(r.direction).toUpperCase();
  let s = `<rect x="${PAD}" y="${y}" width="${W - 2 * PAD}" height="${ACT_H - 14}" rx="14" fill="${C.card}" stroke="${C.border}"/>`
    + `<rect x="${PAD}" y="${y}" width="10" height="${ACT_H - 14}" rx="5" fill="${col}"/>`;
  const x = PAD + 34;
  s += pill(x, y + 22, verb, col, { w: 86 });
  s += text(x + 104, y + 50, r.symbol, { size: 38, weight: 700 });
  // bold 38px DejaVu runs ~0.72em a character, capitals wider than average
  if (isNew) s += pill(x + 104 + Math.min(r.symbol.length, 10) * 38 * 0.72 + 18, y + 22, 'NEW', C.accent, { outline: true, w: 74 });
  // the trade, right-aligned: what to do in one glance
  const qty = r.shares > 0 ? `${shares(r.shares)} sh` : '';
  const amt = r.amountCAD > 0 ? `≈ ${money(r.amountCAD)}` : '';
  s += text(W - PAD - 26, y + 50, [qty, amt].filter(Boolean).join('  '), { size: 34, weight: 700, fill: col, anchor: 'end' });
  // facts line
  const facts = [
    r.priceCAD != null ? `@ C$${Number(r.priceCAD).toFixed(2)}` : null,
    Number.isFinite(r.currentPct) ? `weight ${r.currentPct.toFixed(1)}%` : null,
    Number.isFinite(r.unrealizedPnLPct) ? `P&L ${pct(r.unrealizedPnLPct)}` : null,
  ].filter(Boolean).join('   ·   ');
  s += text(x, y + 94, facts, { size: 22, fill: C.sub });
  s += pnlBar(W - PAD - 26 - 220, y + 82, 220, r.unrealizedPnLPct);
  // why, in one line
  const reason = [r.tag, r.label].filter(Boolean).join(' — ');
  const e = r.earningsInDays;
  const earn = e != null && e >= 0 && e <= earningsDays;
  s += text(x, y + 132, fit(reason, W - 2 * PAD - 60 - (earn ? 230 : 0), 21), { size: 21, fill: C.dim });
  if (earn) {
    const label = e === 0 ? 'EARNINGS TODAY' : `EARNINGS ${e}D`;
    s += pill(W - PAD - 26 - 210, y + 106, label, C.warn, { outline: r.direction !== 'add', w: 210 });
  }
  return s;
}

function watchRow(r, y, { earningsDays = 5 } = {}) {
  const col = colourOf(r.direction);
  const verb = { sell: '→ SELL', trim: '→ TRIM', add: '→ ADD' }[r.direction] || '→';
  let s = `<rect x="${PAD}" y="${y}" width="${W - 2 * PAD}" height="${WATCH_H - 12}" rx="12" fill="${C.inner}" stroke="${C.border}"/>`;
  const x = PAD + 24;
  s += pill(x, y + 16, verb, col, { outline: true, w: 112 });
  s += text(x + 130, y + 42, r.symbol, { size: 30, weight: 700 });
  if (r.priceCAD != null) s += text(W - PAD - 24, y + 42, `C$${Number(r.priceCAD).toFixed(2)}`, { size: 24, fill: C.sub, anchor: 'end' });
  const e = r.earningsInDays;
  const earn = e != null && e >= 0 && e <= earningsDays ? `  ·  earnings ${e === 0 ? 'today' : `in ${e}d`}` : '';
  s += text(x, y + 74, fit([r.tag, r.label].filter(Boolean).join(' — ') + earn, W - 2 * PAD - 50, 20), { size: 20, fill: C.dim });
  return s;
}

/**
 * @param {object} card
 *   kicker   small heading ("MORNING BOARD")
 *   title    big line ("2 to act on · 3 close")
 *   when     right of the header ("Wed Dec 9 · 4:55 pm")
 *   act      rows to trade      watch   rows near a trigger
 *   newKeys  Set of "SYMBOL:direction" to badge NEW
 *   note     optional line under the header
 */
function renderSvg({ kicker, title, when, act = [], watch = [], newKeys = new Set(), note, earningsDays = 5 }) {
  let y = PAD;
  let body = '';
  body += text(PAD, y + 22, kicker, { size: 20, weight: 700, fill: C.accent, spacing: 3 });
  if (when) body += text(W - PAD, y + 22, when, { size: 20, fill: C.sub, anchor: 'end' });
  body += text(PAD, y + 72, title, { size: 44, weight: 700 });
  y += 92;
  if (note) { body += text(PAD, y + 22, fit(note, W - 2 * PAD, 22), { size: 22, fill: C.sub }); y += 40; }
  y += 14;

  const section = (label, n) => { const s = text(PAD, y + 22, `${label} (${n})`, { size: 20, weight: 700, fill: C.sub, spacing: 2 }); y += 40; return s; };
  if (act.length) {
    body += section('ACT NOW', act.length);
    for (const r of act) { body += actRow(r, y, { isNew: newKeys.has(`${r.symbol}:${r.direction}`), earningsDays }); y += ACT_H; }
  }
  if (watch.length) {
    y += act.length ? 10 : 0;
    body += section('WATCH — ONE STEP FROM A TRIGGER', watch.length);
    for (const r of watch) { body += watchRow(r, y, { earningsDays }); y += WATCH_H; }
  }
  if (!act.length && !watch.length) {
    body += text(PAD, y + 40, 'Nothing asking and nothing close to a trigger.', { size: 28, fill: C.sub });
    y += 70;
  }
  // totals
  const freed = act.filter((r) => r.direction !== 'add').reduce((s, r) => s + (r.amountCAD || 0), 0);
  const needed = act.filter((r) => r.direction === 'add').reduce((s, r) => s + (r.amountCAD || 0), 0);
  y += 10;
  body += `<rect x="${PAD}" y="${y}" width="${W - 2 * PAD}" height="2" fill="${C.border}"/>`;
  y += 40;
  const totals = [freed > 0 ? `Sells/trims free ≈ ${money(freed)}` : null, needed > 0 ? `Adds need ≈ ${money(needed)}` : null].filter(Boolean).join('   ·   ');
  body += text(PAD, y, totals || 'No cash moves', { size: 24, weight: 700, fill: C.text });
  body += text(W - PAD, y, 'Tap to open the board', { size: 20, fill: C.dim, anchor: 'end' });
  y += PAD;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${y}" viewBox="0 0 ${W} ${y}">`
    + `<rect width="${W}" height="${y}" fill="${C.bg}"/>${body}</svg>`;
}

function renderPng(card) {
  const svg = renderSvg(card);
  return new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' }, fitTo: { mode: 'width', value: W } })
    .render().asPng();
}

module.exports = { renderSvg, renderPng };
