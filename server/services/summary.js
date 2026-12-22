/**
 * The end-of-day summary: one picture on your phone after the close, or on demand.
 *
 *   scheduled  weekdays 16:45 Toronto, after the 16:30 history rebuild. If today's
 *              closing prices are not in yet it tries again every ten minutes until
 *              17:45, then sends what there is and says so on the card. Sent once a
 *              day; skipped on US market holidays.
 *   on demand  POST /api/summary/run (see routes/summary.js)
 *
 * Goes to the same ntfy topic as the board alerts (NTFY_URL); SUMMARY_CARD=off
 * turns the scheduled one off. The numbers: summary-numbers.js. The picture:
 * summary-card.js.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { isMarketOpen, isWeekend, isUsMarketHoliday, MARKET_OPEN_MINUTES, MARKET_CLOSE_MINUTES } = require('../utils/market-hours');
const N = require('./summary-numbers');
const card = require('./summary-card');

const DATA = path.join(__dirname, '../data/cache');
const STATE_FILE = path.join(DATA, 'summary-state.json');
const BOARD_FILE = path.join(DATA, 'board-latest.json');
const PORTFOLIO_FILE = path.join(DATA, 'portfolios.json');
const OVERRIDES_KEY = 'portfolio-framework-positions-v2';
const SECTOR_CAPS_KEY = 'portfolio-framework-sectors-v2';
const LIMITS_KEY = 'portfolio-framework-limits-v1'; // where the cash balance you enter in Rules is kept
const FUND_SECTOR = 'Index Funds';
const FUND_STALE_DAYS = 5;
const EARNINGS_DAYS = 14;

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(`${f}.tmp`, JSON.stringify(v)); fs.renameSync(`${f}.tmp`, f); };
const localDay = (d) => d.toLocaleDateString('en-CA');
const minutes = (d) => d.getHours() * 60 + d.getMinutes();
const shortDay = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });

const list = (names, n = 6) => (names.length > n ? `${names.slice(0, n).join(', ')} and ${names.length - n} more` : names.join(', '));

// ── sectors ──────────────────────────────────────────────────────────────────
// Yahoo and older cache entries name some sectors differently from the Targets page
const ALIAS = {
  Technology: 'Tech', 'Health Care': 'Healthcare', Finance: 'Financial Services', Financials: 'Financial Services',
  'Consumer Discretionary': 'Consumer Cyclical', 'Consumer Staples': 'Consumer Defensive', 'Communication Services': 'Telecommunications',
  Telecom: 'Telecommunications', 'Basic Materials': 'Materials', 'Raw Materials': 'Materials',
};
/** Your sector for a symbol, as on the Targets page: your override, the seed, then the price cache. */
function sectorLookup({ overrides = {}, seeds = {}, cached = () => null, types = {} }) {
  return (symbol) => {
    const s = [overrides[symbol]?.sector, seeds[symbol]?.sector, cached(symbol)].find((v) => v && v !== 'Unknown' && v !== 'null');
    return s ? ALIAS[s] || s : types[symbol] === 'c' ? 'Cryptocurrency' : 'Other';
  };
}

// ── index funds ──────────────────────────────────────────────────────────────
/**
 * The recurring index funds are kept apart from the trades (services/recurring-investments.js).
 * Turned into trades, one per purchase, they count in the balance, the P&L and the growth
 * table exactly as a stock does. A fund whose prices did not load is held at what it cost.
 */
function fundTrades(investments, taken) {
  const trades = [], prices = {}, missing = [];
  for (const inv of investments || []) {
    if (!inv.enabled) continue;                                        // the dashboard counts these as nothing too
    if (!inv.contributions) { missing.push(inv.symbol); continue; }
    // A fund you also trade keeps its own line: the dashboard adds the two together
    const symbol = taken.has(inv.symbol) ? `${inv.symbol} (fund)` : inv.symbol;
    const bought = inv.purchases?.length ? inv.purchases
      : [{ date: inv.initialDate, amount: inv.initialAmount }, ...inv.contributions].map((c) => ({ ...c, shares: c.amount }));
    for (const b of bought) if (b.amount > 0) trades.push({ symbol, date: b.date, action: 'buy', quantity: b.shares, price: b.amount / b.shares, total: b.amount, currency: 'CAD', type: 'f', accounts: inv.accounts });
    prices[symbol] = inv.prices || [];
  }
  return { trades, prices, missing };
}

/** The balance by kind of asset, in a fixed order; kinds you do not hold are left out. */
function balanceParts(ledger, { types, sectorOf, cash }) {
  const sum = { Stocks: 0, ETFs: 0, 'Index funds': 0, Crypto: 0, Cash: cash?.balance || 0 };
  for (const [symbol, x] of Object.entries(ledger.symbols)) {
    const kind = types[symbol] === 'f' ? 'Index funds' : types[symbol] === 'c' ? 'Crypto'
      : /XEQT|VOO|QQQ|IBIT/.test(symbol) || ['Broad Market', 'ETF'].includes(sectorOf(symbol)) ? 'ETFs' : 'Stocks';
    sum[kind] += x.value[x.value.length - 1];
  }
  const total = Object.values(sum).reduce((a, b) => a + b, 0);
  return { total, parts: Object.entries(sum).filter(([, v]) => v >= 1).map(([kind, value]) => ({ kind, value, pct: (value / total) * 100 })) };
}

// ── concentration ────────────────────────────────────────────────────────────
/**
 * The largest holdings against the limits in Rules. Measured as the board and the Targets
 * page do: a share of the sleeve, which leaves out crypto, the recurring index funds and
 * the ETFs you marked as outside it.
 * @param {null | {position: (symbol) => object|null, sectorCap: (sector) => number|undefined}} rules
 */
function concentration(ledger, { types, sectorOf, rules, n = 5 }) {
  const all = Object.entries(ledger.symbols)
    .map(([symbol, x]) => ({ symbol, shares: x.shares, value: x.value[x.value.length - 1], fw: rules?.position(symbol) || null }))
    .filter((p) => p.shares > 0.001 && p.value > 0 && !['c', 'f'].includes(types[p.symbol]) && !p.fw?.excludeFromSleeve);
  const total = all.reduce((s, p) => s + p.value, 0);
  if (!(total > 0)) return null;
  // Past the limit as printed: 5.04% reads as 5.0% and is not called over 5%
  const over = (pct, limit) => limit != null && pct >= limit + 0.05;
  const positions = all.map(({ symbol, value, fw }) => {
    const pct = (value / total) * 100, cap = fw?.capPct ?? null, ceiling = fw?.ceilingPct ?? null;
    const limit = cap != null && ceiling != null ? Math.min(cap, ceiling) : cap ?? ceiling;
    return { symbol, pct, limit, over: over(pct, ceiling) ? 'ceiling' : over(pct, limit) ? 'cap' : null };
  }).sort((a, b) => b.pct - a.pct);
  const bySector = {};
  for (const p of all) bySector[sectorOf(p.symbol)] = (bySector[sectorOf(p.symbol)] || 0) + (p.value / total) * 100;
  const sectors = Object.entries(bySector).map(([name, pct]) => ({ name, pct, cap: rules?.sectorCap(name) ?? null }))
    .filter((s) => s.name !== 'Other' && over(s.pct, s.cap)) // Other: no sector set, so nothing to be over
    .sort((a, b) => (b.pct - b.cap) - (a.pct - a.cap));
  return { top: positions.slice(0, n), overCount: positions.filter((p) => p.over).length, held: positions.length, sectors, limitsKnown: !!rules };
}

// ── headlines ────────────────────────────────────────────────────────────────
const COMMON = new Set(['the', 'first', 'bank', 'royal', 'canadian', 'american', 'national', 'united', 'general', 'global', 'international', 'new', 'north', 'great', 'western', 'southern', 'pacific', 'advanced', 'applied']);
const words = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
/** What a headline must say to be about this company: its first word, or two when the first is a common one. */
const nameKey = (name) => { const w = words(name); if (w[0] === 'the') w.shift(); return w.slice(0, COMMON.has(w[0]) ? 2 : 1).join(' '); };

/**
 * The newest headline that opens with the company's name. Yahoo tags stories with every ticker they
 * mention, so most of what it returns for a stock is about something else.
 */
function pickHeadline(news, { ticker, name, since }) {
  const key = nameKey(name);
  if (key.length < 3) return null;
  return (news || []).filter((n) => n.title && n.providerPublishTime * 1000 >= since && (n.relatedTickers || []).includes(ticker)
    // Named at the start: further in, it is usually a story about someone else
    && ` ${words(n.title).slice(0, 4).join(' ')} `.includes(` ${key} `))
    .sort((a, b) => b.providerPublishTime - a.providerPublishTime)
    .map((n) => ({ title: n.title.replace(/\s+/g, ' ').trim(), publisher: n.publisher || '' }))[0] || null;
}

async function yahooHeadline(symbol, since) {
  const ask = async (q) => (await axios.get('https://query1.finance.yahoo.com/v1/finance/search', {
    params: { q, quotesCount: 3, newsCount: 10 }, timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' },
  })).data;
  const quote = (data, ticker) => data.quotes?.find((q) => q.symbol === ticker);
  const own = await ask(symbol), listing = quote(own, symbol);
  if (!listing || listing.quoteType !== 'EQUITY') return null;
  const name = listing.longname || listing.shortname;
  const found = pickHeadline(own.news, { ticker: symbol, name, since });
  const us = symbol.replace(/\.(TO|V|NE|CN)$/, '');
  if (found || us === symbol) return found;
  // Stories on a Canadian company are filed under its US listing, if that ticker is the same company
  const other = await ask(us), twin = quote(other, us);
  return twin && nameKey(twin.longname || twin.shortname) === nameKey(name) ? pickHeadline(other.news, { ticker: us, name, since }) : null;
}

// ── inputs ───────────────────────────────────────────────────────────────────
/** Everything that touches a file, a cache or the network, so tests can stand in for it. */
const live = {
  now: () => new Date(),
  portfolio: () => readJson(PORTFOLIO_FILE, {}).masterPortfolio || {},
  // Loaded on first use: the price series lives in the P&L routes
  series: async (symbol, type) => (await require('../routes/pnl').buildPriceSeries(symbol, type)).series,
  rates: (from) => require('../utils/currency').getDailyRates(from),
  seeds: () => { try { return require('./headless-board').loadEngine().portfolio.POSITION_SEEDS; } catch (e) { console.warn('[summary] position seeds not loaded:', e.message); return {}; } },
  cachedSector: (symbol) => require('../cache').get(symbol)?.sector,
  board: () => readJson(BOARD_FILE, null),
  funds: async () => (await require('./recurring-investments').getAllRecurringInvestments({ history: true })).investments,
  headline: yahooHeadline,
  accountOf: () => require('../routes/portfolio').accountLookup(),
  /** Your limits, resolved by the board's own code so the card and the board cannot disagree. */
  rules: (settings) => {
    const { portfolio: P, framework: F } = require('./headless-board').loadEngine();
    P.applyLimits(settings[LIMITS_KEY] || {});
    const overrides = settings[OVERRIDES_KEY] || {}, caps = settings[SECTOR_CAPS_KEY] || {};
    return {
      position: (symbol) => (P.isFrameworkExcluded(symbol) ? null : F.resolveFramework(symbol, overrides)),
      sectorCap: (sector) => caps[sector]?.cap ?? P.SECTOR_POLICIES[sector]?.cap ?? P.LIMITS.sectorCapPct ?? undefined,
    };
  },
  api: (url, params) => axios.get(`http://127.0.0.1:${process.env.PORT || 5000}${url}`, { params, timeout: 180000 }).then((r) => r.data),
  /** Re-fetch the last week of daily bars and exchange rates, so a bar saved while the market was open becomes the close. */
  refresh: async (symbols) => {
    const preloader = require('../historical-data-preloader');
    const rates = require('../utils/currency').refreshRecentRates();
    const lastDate = localDay(new Date(Date.now() - 7 * 86400000));
    const failed = [];
    for (let i = 0; i < symbols.length; i += 5) {
      await Promise.all(symbols.slice(i, i + 5).map(async (symbol) => {
        const r = await preloader.fetchAndCacheHistoricalData({ symbol, lastDate, needsUpdate: true, missingDays: [lastDate], daysMissing: 5 });
        if (!r.success) failed.push(symbol);
      }));
    }
    await rates;
    if (failed.length) console.warn(`[summary] closing prices not refreshed for ${failed.join(', ')}`);
  },
  rebuilding: () => require('../historical-data-preloader').isPreloading,
};

const sessionStarted = (now) => !isWeekend(now) && !isUsMarketHoliday(now) && minutes(now) >= MARKET_OPEN_MINUTES;

/** What the board is asking. An add the rules hold back is kept on the board at C$0: it is not something to do. */
function boardPart(snap, now) {
  if (!snap?.rows) return null;
  const rows = snap.rows.filter((r) => !r.suppressed);
  const order = { sell: 0, trim: 1, add: 2 };
  const at = new Date(snap.asOf);
  return {
    asks: rows.filter((r) => r.state === 'ask' && r.amountCAD > 0)
      .sort((a, b) => (order[a.direction] ?? 9) - (order[b.direction] ?? 9) || b.amountCAD - a.amountCAD)
      .map(({ symbol, direction, shares, amountCAD }) => ({ symbol, direction, shares, amountCAD })),
    near: rows.filter((r) => r.state === 'close').length,
    when: localDay(at) === localDay(now)
      ? `as of ${at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`
      : `from ${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`,
  };
}

/**
 * Build the summary, or null when there are no trades or prices to build it from.
 * @param {object} o
 * @param {boolean} [o.refresh]  fetch the latest daily prices first
 */
async function buildSummary({ refresh = false, io = live } = {}) {
  const now = io.now();
  const portfolio = io.portfolio();
  const soft = (p, what) => Promise.resolve(p).catch((e) => { console.warn(`[summary] ${what} not available: ${e.message}`); return null; });
  const own = portfolio.trades || [];
  const investments = await soft(io.funds(), 'index funds');
  const funds = fundTrades(investments, new Set(own.map((t) => t.symbol)));
  const trades = [...own, ...funds.trades];
  if (!trades.length) return null;
  const types = {};
  for (const t of trades) types[t.symbol] = t.type === 'c' ? 'c' : types[t.symbol] || t.type || 's';

  if (refresh && sessionStarted(now)) {
    const held = (portfolio.holdings || []).filter((h) => (h.quantity ?? h.shares ?? 0) > 1e-9).map((h) => h.symbol);
    await io.refresh([...new Set(['SPY', '^VIX', ...held])]);
  }

  const spy = await io.series('SPY', 's');
  const prices = {};
  for (const symbol of Object.keys(types)) prices[symbol] = (funds.prices[symbol] || await io.series(symbol, types[symbol])).filter((p) => p.close > 0);

  const today = localDay(now);
  // The last day the market traded; without the index, the newest day any stock has a price for
  const newest = (list) => (list.length ? list[list.length - 1].date : '');
  const asOf = newest(spy) || Object.keys(types).filter((s) => types[s] === 's').map((s) => newest(prices[s])).sort().pop();
  if (!asOf) return null;

  const first = trades.map((t) => new Date(t.date)).sort((a, b) => a - b)[0];
  const rates = await io.rates(first);
  const ledger = N.buildLedger({ trades, prices, usdToCad: (d) => rates.get(d), asOf });
  if (!ledger) return null;

  const [settings, regime, earnings] = await Promise.all([
    soft(io.api('/api/settings'), 'your sector settings'),
    soft(io.api('/api/market/regime', { fresh: 1 }), 'market state'),
    soft(io.api('/api/earnings/upcoming'), 'earnings dates'),
  ]);
  const yourSector = sectorLookup({ overrides: settings?.[OVERRIDES_KEY] || {}, seeds: io.seeds(), cached: io.cachedSector, types });
  const sectorOf = (symbol) => (types[symbol] === 'f' ? FUND_SECTOR : yourSector(symbol));
  const entered = settings?.[LIMITS_KEY]?.cash;
  const cash = entered?.balanceCAD > 0 ? { balance: entered.balanceCAD, asOf: entered.asOf || null } : null;

  const all = N.combine(ledger, Object.keys(ledger.symbols));
  const held = Object.entries(ledger.symbols).filter(([, x]) => x.shares > 0 && x.value[x.value.length - 1] >= 1);
  const unpriced = held.filter(([, x]) => !x.lastPriceDate).map(([s]) => s);
  // Crypto trades on days stocks do not, so a coin's date says nothing about the close
  const late = held.filter(([s, x]) => x.lastPriceDate && x.lastPriceDate < asOf && types[s] === 's').map(([s]) => s);
  // A fund's price is published in the evening, so at the close the newest is normally
  // yesterday's: said beside the balance, and only a warning once it is days old
  const fundDates = held.filter(([s, x]) => types[s] === 'f' && x.lastPriceDate).map(([, x]) => x.lastPriceDate).sort();
  const waiting = new Set(held.filter(([s, x]) => types[s] === 'f' && !(x.lastPriceDate >= asOf)).map(([s]) => s));
  late.push(...held.filter(([s, x]) => types[s] === 'f' && x.lastPriceDate && (Date.parse(asOf) - Date.parse(x.lastPriceDate)) / 86400000 > FUND_STALE_DAYS).map(([s]) => s));
  const closed = asOf === today && minutes(now) >= MARKET_CLOSE_MINUTES;
  const isToday = asOf === today;
  const notes = [];
  if (!isToday && sessionStarted(now)) notes.push(`No prices for today yet: this is ${shortDay(asOf)}`);
  if (late.length) notes.push(`Latest price is from an earlier day: ${list(late)}`);
  if (unpriced.length) notes.push(`No price found, counted at cost: ${list(unpriced)}`);
  if (!investments) notes.push('Index funds could not be loaded and are not included');
  if (funds.missing.length) notes.push(`Not included, could not be loaded: ${list(funds.missing)}`);

  const sectors = N.sectorRows(ledger, sectorOf);
  // No price for the day yet is not a flat day
  for (const r of sectors) if (r.name === FUND_SECTOR && waiting.size) r.horizons.d1 = null;
  const balance = balanceParts(ledger, { types, sectorOf, cash });
  const attempt = (f, what) => { try { return f(); } catch (e) { console.warn(`[summary] ${what} not available: ${e.message}`); return null; } };

  const rules = settings ? attempt(() => io.rules(settings), 'your limits') : null;
  const accounts = attempt(() => {
    const accountOf = io.accountOf();
    const split = N.splitByAccount(trades, (t) => (t.type !== 'f' ? [accountOf(t)] : t.accounts?.length ? t.accounts : ['No account set']));
    const priced = Object.fromEntries(Object.entries(split.keys).map(([k, { symbol }]) => [k, prices[symbol]]));
    return N.accountRows(N.buildLedger({ trades: split.trades, prices: priced, usdToCad: (d) => rates.get(d), asOf }), split.keys);
  }, 'accounts');

  // A headline for the day's two biggest moves that have one, published since the close before
  const movers = N.movers(ledger, { skip: waiting });
  const since = Date.parse(`${ledger.days[ledger.days.length - 2]}T21:00:00Z`);
  const biggest = [...movers.up, ...movers.down].filter((m) => types[m.symbol] === 's').sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl));
  const found = await Promise.all(biggest.map((m) => soft(io.headline(m.symbol, since), `headline for ${m.symbol}`)));
  const headlines = biggest.map((m, i) => found[i] && { symbol: m.symbol, ...found[i] }).filter(Boolean)
    .filter((h, i, list) => list.findIndex((x) => x.title === h.title) === i).slice(0, 2);

  return {
    asOf,
    current: isToday,
    kicker: closed ? 'MARKET CLOSE' : isToday ? 'DURING THE SESSION' : 'LAST CLOSE',
    when: now.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
    dayLabel: isToday ? 'today' : `on ${shortDay(asOf)}`,
    moversTitle: isToday ? "TODAY'S MOVERS" : `MOVERS ON ${shortDay(asOf).slice(5).toUpperCase()}`,
    footer: closed || !isToday ? `Closing prices of ${shortDay(asOf)}` : 'Prices so far today, not the close',
    notes,
    value: all.value[all.value.length - 1],
    balance: { ...balance, cashAsOf: cash?.asOf || null, fundsAsOf: fundDates[0] || null },
    portfolio: N.horizonsOf(ledger, all),
    index: spy.length ? N.indexHorizons(spy, ledger.days) : null,
    pnl: N.pnlSeries(ledger, all),
    sectors,
    movers,
    headlines,
    concentration: concentration(ledger, { types, sectorOf, rules }),
    accounts,
    moneyIn: N.moneyIn(ledger, all, N.combine(ledger, Object.keys(types).filter((s) => types[s] === 'f'))),
    market: regime?.success && regime.market ? regime.market : null,
    board: boardPart(io.board(), now),
    earnings: earnings?.success
      ? earnings.earnings.filter((e) => e.isActive && e.daysUntil >= 0 && e.daysUntil <= EARNINGS_DAYS)
        .sort((a, b) => a.daysUntil - b.daysUntil).slice(0, 3).map(({ symbol, daysUntil }) => ({ symbol, daysUntil }))
      : null,
  };
}

// ── the message ──────────────────────────────────────────────────────────────
/** The same story in a few plain lines: what the lock screen shows, and all there is if the picture fails. */
function message(s) {
  const d = s.portfolio.d1;
  const lines = [`Total balance C$${Math.round(s.balance.total).toLocaleString('en-CA')}${s.index?.d1 ? ` · S&P 500 ${card.pct(s.index.d1.pct)}` : ''}`];
  if (s.balance.parts.length > 1) lines.push(s.balance.parts.map((p) => `${p.kind} ${card.short(p.value).replace('+', '')}`).join(' · '));
  if (s.pnl.length > 1) {
    const last = s.pnl[s.pnl.length - 1].pnl;
    lines.push(`Total P&L ${card.cad(last)} · ${card.cad(last - s.pnl[0].pnl)} in 6 months`);
  }
  if (s.market) lines.push(`Market: ${s.market.label}${s.market.vix != null ? ` · VIX ${s.market.vix.toFixed(1)} ${card.vixName(s.market.vix)}` : ''}`);
  const sectors = s.sectors.filter((r) => r.value > 0 && r.horizons.d1).sort((a, b) => b.horizons.d1.pnl - a.horizons.d1.pnl);
  if (sectors.length > 1) {
    const say = (r) => `${r.name} ${card.cad(r.horizons.d1.pnl)}`;
    lines.push(`Best ${say(sectors[0])} · worst ${say(sectors[sectors.length - 1])}`);
  }
  const big = [...s.movers.up, ...s.movers.down].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl)).slice(0, 2);
  if (big.length) lines.push(`Biggest moves: ${big.map((m) => `${m.symbol} ${card.cad(m.pnl)}${m.pct == null ? '' : ` (${card.pct(m.pct)})`}`).join(' · ')}`);
  const over = [...(s.concentration?.top || []).filter((p) => p.over).map((p) => `${p.symbol} ${p.pct.toFixed(1)}%`), ...(s.concentration?.sectors || []).map((x) => `${x.name} ${x.pct.toFixed(0)}%`)];
  if (over.length) lines.push(`Over your limits: ${list(over, 4)}`);
  if (s.notes.length) lines.push(...s.notes);
  const up = d && Math.round(d.pnl) >= 0;
  return {
    title: d ? `${up ? '🟢' : '🔴'} ${card.cad(d.pnl)} (${card.pct(d.pct, 2)}) ${s.dayLabel}` : `Portfolio summary, ${s.dayLabel}`,
    body: lines.join('\n'),
    priority: 3,
    tags: 'bar_chart',
    replaces: 'day-summary',
    filename: 'summary.png',
    picture: () => card.renderPng(s),
  };
}

// ── running it ───────────────────────────────────────────────────────────────
const send = (msg) => require('./board-alerts').send(msg);
let running = false;

/** Build and send now. `{ busy }`, `{ error }` or `{ summary, message, sent }`. */
async function run({ notify = true, refresh = true, io = live, deliver = send, hold = () => false } = {}) {
  if (running) return { busy: true };
  running = true;
  const started = Date.now();
  try {
    const summary = await buildSummary({ refresh, io });
    if (!summary) return { error: 'No trades or prices to summarise yet' };
    if (hold(summary)) return { summary, held: true, sent: false };
    const msg = message(summary);
    const sent = notify ? await deliver(msg) : false;
    console.log(`[summary] ${summary.asOf} built in ${Math.round((Date.now() - started) / 1000)}s, ${sent ? 'sent' : 'not sent'}`);
    return { summary, message: msg, sent };
  } catch (e) {
    console.error('[summary] failed:', e.message);
    return { error: e.message };
  } finally {
    running = false;
  }
}

/** One scheduled try. Sends at most once a day; `last` sends even without today's close. */
async function runScheduled({ last = false, io = live, deliver = send, stateFile = STATE_FILE } = {}) {
  const now = io.now(), day = localDay(now);
  if (isWeekend(now) || isUsMarketHoliday(now) || isMarketOpen(now)) return { skipped: 'no close today' };
  if (readJson(stateFile, {}).sentDay === day) return { skipped: 'already sent' };
  if (!last && io.rebuilding()) return { skipped: 'the after-close rebuild is still running' };
  const result = await run({ io, deliver, hold: (s) => !last && !s.current });
  if (result.held) console.log('[summary] today\'s close is not in yet; trying again in ten minutes');
  if (result.sent) writeJson(stateFile, { sentDay: day });
  return result;
}

const enabled = () => (process.env.SUMMARY_CARD || 'on').trim() !== 'off';

function schedule(cron) {
  if (!enabled()) { console.log('⏰ End-of-day summary off (SUMMARY_CARD=off)'); return; }
  if (!(process.env.NTFY_URL || '').trim()) { console.log('⏰ End-of-day summary: no NTFY_URL, so nothing to send it to'); return; }
  const tz = { timezone: 'America/Toronto' };
  const attempt = (last) => () => { runScheduled({ last }).catch((e) => console.error('[summary] failed:', e.message)); };
  cron.schedule('45,55 16 * * 1-5', attempt(false), tz);
  cron.schedule('5,15,25,35 17 * * 1-5', attempt(false), tz);
  cron.schedule('45 17 * * 1-5', attempt(true), tz);
  console.log('⏰ End-of-day summary: weekdays 16:45 (Toronto), to ntfy');
}

module.exports = { buildSummary, message, run, runScheduled, schedule, sectorLookup, boardPart, fundTrades, balanceParts, concentration, pickHeadline };
