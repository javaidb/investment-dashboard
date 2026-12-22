/**
 * The numbers behind the end-of-day summary card: value and P&L by day, for the
 * whole portfolio and for any group of holdings (a sector), over 1D to YTD.
 *
 * Worked out from the trades and the closing prices rather than read from the
 * P&L cache, for two reasons:
 *   - a P&L record written while the market is open (any page visit does it) is
 *     never rewritten, so "today" there can be a midday price;
 *   - its cost basis is the average of all buys of a position, later ones
 *     included, so past days move whenever you buy more. Today's total is right
 *     either way; the change since six months ago is only right here.
 *
 * One day of one holding: P&L = value today − value yesterday − bought + sold.
 * Money added or taken out is therefore never counted as growth. Returns chain
 * the daily ones (time-weighted), with the day's buys counted in the day's base,
 * so they compare directly with an index. The two can disagree in sign: +5% and
 * −$200 is a holding that rose, then fell after you put more in.
 *
 * Everything here is pure: trades and prices in, numbers out. All in CAD.
 */
const { orderTradesForCosting } = require('../utils/trade-order');

const EPS = 1e-9;
const DAY_MS = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
const daysBefore = (date, n) => iso(new Date(Date.parse(`${date}T00:00:00Z`) - n * DAY_MS));

// The same calendar windows as the holdings card (holdings-technicals.js), plus 6M
const HORIZONS = [
  { key: 'd1', label: '1D', days: 1 },
  { key: 'w1', label: '1W', days: 7 },
  { key: 'm1', label: '1M', days: 30 },
  { key: 'm3', label: '3M', days: 91 },
  { key: 'm6', label: '6M', days: 182 },
  { key: 'ytd', label: 'YTD', days: null },
];

/** Every weekday from one date to another, both included. */
function weekdays(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    const d = new Date(t);
    if (d.getUTCDay() % 6 !== 0) out.push(iso(d));
  }
  return out;
}

/** Transfers with no amount are not trades: same skip rule as the portfolio's own books. */
const usableTrades = (trades) => (trades || []).filter((t) => t.symbol && t.quantity > 0 && ['buy', 'sell'].includes(t.action)
  && !(t.action === 'sell' ? (t.total === 0 || t.price === 0) : (t.total === 0 && t.price === 0)));

/**
 * @param {object} o
 * @param {object[]} o.trades   {symbol, date, action, quantity, price, total, currency, type}
 * @param {Object<string, {date: string, close: number}[]>} o.prices  closes in CAD, oldest first
 * @param {(date: string) => number} o.usdToCad
 * @param {string} o.asOf       last day to value
 * @returns {null | {days: string[], symbols: Object}} per symbol, one number per day:
 *   value, pnl, bought, and shares / lastPriceDate at the end
 */
function buildLedger({ trades, prices, usdToCad, asOf }) {
  const usable = usableTrades(trades);
  if (!usable.length) return null;
  const ordered = orderTradesForCosting(usable);
  const days = weekdays(iso(new Date(ordered[0].date)), asOf);
  if (days.length < 2) return null;

  const bySymbol = new Map();
  for (const t of ordered) {
    if (!bySymbol.has(t.symbol)) bySymbol.set(t.symbol, []);
    bySymbol.get(t.symbol).push(t);
  }

  const symbols = {};
  for (const [symbol, list] of bySymbol) {
    const series = prices[symbol] || [];
    const value = [], pnl = [], boughtByDay = [];
    let shares = 0, prev = 0, iT = 0, iP = -1;
    for (const day of days) {
      let bought = 0, sold = 0;
      // A weekend trade (crypto) lands on the next weekday
      while (iT < list.length && iso(new Date(list[iT].date)) <= day) {
        const t = list[iT++];
        const cad = Math.abs(t.total) * (t.currency === 'USD' ? usdToCad(iso(new Date(t.date))) : 1);
        if (t.action === 'buy') { shares += t.quantity; bought += cad; continue; }
        // Selling more than was ever bought (a transfer-in): only what is held counts
        const part = Math.min(1, shares / t.quantity);
        shares -= t.quantity * part;
        sold += cad * part;
        if (shares < EPS) shares = 0;
      }
      while (iP + 1 < series.length && series[iP + 1].date <= day) iP++;
      const close = iP >= 0 ? series[iP].close : null;
      // No price yet: hold it at what it cost, so a missing price is never a loss
      const v = shares === 0 ? 0 : close > 0 ? shares * close : Math.max(0, prev + bought - sold);
      value.push(v);
      pnl.push(v - prev - bought + sold);
      boughtByDay.push(bought);
      prev = v;
    }
    symbols[symbol] = { value, pnl, bought: boughtByDay, shares, lastPriceDate: iP >= 0 ? series[iP].date : null };
  }
  return { days, symbols };
}

/** Add holdings together, day by day. */
function combine(ledger, names) {
  const n = ledger.days.length;
  const out = { value: new Array(n).fill(0), pnl: new Array(n).fill(0), bought: new Array(n).fill(0) };
  for (const s of names) {
    const x = ledger.symbols[s];
    if (!x) continue;
    for (let i = 0; i < n; i++) { out.value[i] += x.value[i]; out.pnl[i] += x.pnl[i]; out.bought[i] += x.bought[i]; }
  }
  return out;
}

/** Index of the day a horizon starts from, or -1 when history is too short. */
function baseIndex(days, horizon) {
  if (horizon.days === 1) return days.length - 2;
  const last = days[days.length - 1];
  const cutoff = horizon.days == null ? `${Number(last.slice(0, 4)) - 1}-12-31` : daysBefore(last, horizon.days);
  let k = -1;
  while (k + 1 < days.length && days[k + 1] <= cutoff) k++;
  return k;
}

/** { pnl, pct } after the day at `base`; null when nothing was held in that time. */
function change(group, base) {
  if (base < 0) return null;
  let sum = 0, growth = 1, held = false;
  for (let i = base + 1; i < group.value.length; i++) {
    const start = group.value[i - 1] + group.bought[i];
    if (start < 0.01) continue;
    held = true;
    sum += group.pnl[i];
    growth *= Math.max(0, 1 + group.pnl[i] / start);
  }
  return held ? { pnl: sum, pct: (growth - 1) * 100 } : null;
}

const horizonsOf = (ledger, group) =>
  Object.fromEntries(HORIZONS.map((h) => [h.key, change(group, baseIndex(ledger.days, h))]));

/** The same horizons for an index, from its closes. */
function indexHorizons(series, days) {
  const upTo = (date) => { let r = null; for (const p of series) { if (p.date > date) break; r = p; } return r; };
  const last = upTo(days[days.length - 1]);
  return Object.fromEntries(HORIZONS.map((h) => {
    const k = baseIndex(days, h);
    const base = k >= 0 ? upTo(days[k]) : null;
    return [h.key, base && last ? { pct: (last.close / base.close - 1) * 100 } : null];
  }));
}

/** Total P&L since the first trade, day by day, over the last `span` calendar days. */
function pnlSeries(ledger, group, span = 182) {
  let sum = 0;
  const all = ledger.days.map((date, i) => ({ date, pnl: (sum += group.pnl[i]) }));
  const cutoff = daysBefore(ledger.days[ledger.days.length - 1], span);
  let k = all.findIndex((p) => p.date > cutoff);
  if (k > 0) k -= 1; // start from the last day on or before the cutoff, like the 6M column
  return all.slice(Math.max(0, k));
}

/** P&L change per week (weeks start Monday), with the points each one spans. */
function weeklyChanges(points) {
  const weeks = [];
  for (let i = 1; i < points.length; i++) {
    const d = new Date(`${points[i].date}T00:00:00Z`);
    const monday = iso(new Date(+d - ((d.getUTCDay() + 6) % 7) * DAY_MS));
    const c = points[i].pnl - points[i - 1].pnl;
    const last = weeks[weeks.length - 1];
    if (last && last.monday === monday) { last.change += c; last.to = i; }
    else weeks.push({ monday, change: c, from: i - 1, to: i });
  }
  return weeks;
}

/** One row per sector held now, largest first; sectors fully sold share one row at the end. */
function sectorRows(ledger, sectorOf) {
  const groups = new Map();
  for (const symbol of Object.keys(ledger.symbols)) {
    const s = sectorOf(symbol);
    if (!groups.has(s)) groups.set(s, []);
    groups.get(s).push(symbol);
  }
  const total = combine(ledger, Object.keys(ledger.symbols));
  const now = total.value[total.value.length - 1];
  const rows = [], gone = [];
  for (const [name, names] of groups) {
    const g = combine(ledger, names);
    const value = g.value[g.value.length - 1];
    if (value < 1) { gone.push(...names); continue; }
    rows.push({ name, value, weightPct: (value / now) * 100, horizons: horizonsOf(ledger, g) });
  }
  rows.sort((a, b) => b.value - a.value);
  if (gone.length) {
    const horizons = horizonsOf(ledger, combine(ledger, gone));
    // So the C$ columns still add up to the portfolio row
    if (Object.values(horizons).some(Boolean)) rows.push({ name: 'Sold sectors', value: 0, weightPct: 0, horizons });
  }
  return rows;
}

/** Today's biggest gains and losses in C$, and how many holdings rose. `skip`: not priced for today. */
function movers(ledger, { n = 3, skip = new Set() } = {}) {
  const i = ledger.days.length - 1;
  const all = Object.entries(ledger.symbols).filter(([s]) => !skip.has(s)).map(([symbol, x]) => {
    const start = (i > 0 ? x.value[i - 1] : 0) + x.bought[i];
    return { symbol, pnl: x.pnl[i], pct: start >= 0.01 ? (x.pnl[i] / start) * 100 : null, held: x.value[i] >= 1 };
  });
  const held = all.filter((m) => m.held);
  return {
    up: all.filter((m) => m.pnl >= 0.5).sort((a, b) => b.pnl - a.pnl).slice(0, n),
    down: all.filter((m) => m.pnl <= -0.5).sort((a, b) => a.pnl - b.pnl).slice(0, n),
    rose: held.filter((m) => m.pnl > 0).length,
    held: held.length,
  };
}

/**
 * The same trades with each holding split by account, so an account can be valued like a
 * sector. A sale takes the shares of its own account first and then the others' (shares moved
 * between accounts leave no trade), so the accounts always add up to the whole portfolio.
 * @param {(trade) => string[]} accountsOf  more than one: shared evenly, as the dashboard does
 * @returns {{ trades: object[], keys: Object<string, {symbol: string, account: string}> }}
 */
function splitByAccount(trades, accountsOf) {
  const held = {}, keys = {}, out = [];
  const put = (t, account, quantity) => {
    const key = `${t.symbol}|${account}`;
    keys[key] = { symbol: t.symbol, account };
    out.push({ ...t, symbol: key, quantity, total: t.total * (quantity / t.quantity) });
  };
  for (const t of orderTradesForCosting(usableTrades(trades))) {
    const mine = (held[t.symbol] = held[t.symbol] || {});
    const accounts = accountsOf(t);
    if (t.action === 'buy') {
      for (const a of accounts) { mine[a] = (mine[a] || 0) + t.quantity / accounts.length; put(t, a, t.quantity / accounts.length); }
      continue;
    }
    let left = t.quantity;
    const others = Object.keys(mine).filter((a) => !accounts.includes(a)).sort((a, b) => mine[b] - mine[a]);
    for (const a of [...accounts, ...others]) {
      const part = Math.min(left, mine[a] || 0);
      if (part <= EPS) continue;
      mine[a] -= part; left -= part;
      put(t, a, part);
    }
  }
  return { trades: out, keys };
}

/** One row per account, largest first. `ledger` is built from splitByAccount's trades. */
function accountRows(ledger, keys) {
  const groups = {};
  for (const k of Object.keys(ledger.symbols)) (groups[keys[k].account] = groups[keys[k].account] || []).push(k);
  const rows = Object.entries(groups).map(([name, names]) => {
    const g = combine(ledger, names);
    return { name, value: g.value[g.value.length - 1], horizons: horizonsOf(ledger, g) };
  }).filter((r) => r.value >= 1).sort((a, b) => b.value - a.value);
  const total = rows.reduce((s, r) => s + r.value, 0);
  return rows.map((r) => ({ ...r, weightPct: (r.value / total) * 100 }));
}

/**
 * Why the investments are worth more or less than a week and a month ago: what you put in
 * (buys less sales) and what the market did. The two always add up to the change.
 */
function moneyIn(ledger, group, funds) {
  const n = ledger.days.length;
  const sum = (list, base) => list.slice(base + 1).reduce((a, b) => a + b, 0);
  return ['w1', 'm1'].map((key) => {
    const h = HORIZONS.find((x) => x.key === key);
    const base = Math.max(-1, baseIndex(ledger.days, h));
    const change = group.value[n - 1] - (base >= 0 ? group.value[base] : 0);
    const growth = sum(group.pnl, base), bought = sum(group.bought, base), net = change - growth;
    const intoFunds = sum(funds.bought, base);
    return { days: h.days, change, growth, net, bought: bought - intoFunds, funds: intoFunds, sold: Math.max(0, bought - net) };
  });
}

module.exports = { splitByAccount, accountRows, moneyIn, HORIZONS, buildLedger, combine, baseIndex, change, horizonsOf, indexHorizons, pnlSeries, weeklyChanges, sectorRows, movers };
