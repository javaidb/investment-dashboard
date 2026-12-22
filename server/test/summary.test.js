// Run: cd server && npm test
// The end-of-day summary: its numbers, when it is sent, and that it draws.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const N = require('../services/summary-numbers');
const S = require('../services/summary');
const { renderSvg, renderPng } = require('../services/summary-card');
const { isUsMarketHoliday } = require('../utils/market-hours');

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ''} ${a} is not ${b}`);
const trade = (symbol, date, action, quantity, price, extra = {}) =>
  ({ symbol, date, action, quantity, price, total: quantity * price, currency: 'CAD', type: 's', ...extra });
/** One close per weekday from `from` to `to`; `at` gives the price on a date. */
const closes = (from, to, at) => {
  const out = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000) {
    const d = new Date(t);
    if (d.getUTCDay() % 6) out.push({ date: d.toISOString().slice(0, 10), close: at(d.toISOString().slice(0, 10)) });
  }
  return out;
};
const ledgerOf = (trades, prices, asOf) => N.buildLedger({ trades, prices, usdToCad: () => 1.4, asOf });
const horizon = (key) => N.HORIZONS.find((h) => h.key === key);

test('money added is not growth; the return is the price\'s', () => {
  // +10% over the month, with four times the money put in halfway at the then price
  const at = (d) => (d < '2026-12-10' ? 100 : d < '2026-12-21' ? 105 : 110);
  const l = ledgerOf([trade('A', '2026-11-02', 'buy', 10, 100), trade('A', '2026-12-14', 'buy', 40, 105)], { A: closes('2026-11-02', '2026-12-22', at) }, '2026-12-22');
  const g = N.combine(l, ['A']);
  const m1 = N.change(g, N.baseIndex(l.days, horizon('m1')));
  near(m1.pct, 10, 'time-weighted return');
  near(m1.pnl, 10 * 5 + 50 * 5, 'P&L in dollars');
  near(g.value.at(-1), 5500);
});

test('total P&L is value plus sales less purchases, through partial sales, USD and rebuys', () => {
  const trades = [
    trade('A', '2026-06-01', 'buy', 10, 50, { currency: 'USD' }),
    trade('A', '2026-07-01', 'sell', 4, 60, { currency: 'USD' }),
    trade('A', '2026-08-03', 'buy', 5, 70, { currency: 'USD' }),
    trade('B', '2026-06-02', 'buy', 3, 10),
    trade('B', '2026-09-01', 'sell', 3, 12),   // closed
    trade('B', '2026-11-02', 'buy', 2, 20),    // and opened again
  ];
  const l = ledgerOf(trades, { A: closes('2026-06-01', '2026-12-22', () => 90), B: closes('2026-06-01', '2026-12-22', () => 21) }, '2026-12-22');
  const total = N.pnlSeries(l, N.combine(l, ['A', 'B'])).at(-1).pnl;
  near(total, (11 * 90 + 2 * 21) + (4 * 60 * 1.4 + 36) - (10 * 50 * 1.4 + 5 * 70 * 1.4 + 30 + 40));
});

test('a missing price is held at cost, an oversell is capped, zero-amount transfers are skipped', () => {
  const l = ledgerOf([
    trade('NEW', '2026-12-01', 'buy', 5, 10),
    trade('X', '2026-12-01', 'buy', 2, 10), trade('X', '2026-12-02', 'sell', 4, 11),
    trade('T', '2026-12-01', 'buy', 9, 0),
  ], { X: closes('2026-12-01', '2026-12-22', () => 10) }, '2026-12-22');
  near(l.symbols.NEW.value.at(-1), 50);
  near(l.symbols.NEW.pnl.reduce((a, b) => a + b, 0), 0);
  near(l.symbols.X.pnl.reduce((a, b) => a + b, 0), 2); // two of the four shares, one dollar each
  assert.strictEqual(l.symbols.X.shares, 0);
  assert.strictEqual(l.symbols.T, undefined);
});

test('a weekend crypto trade counts on Monday; horizons before the first trade are empty', () => {
  const l = ledgerOf([trade('BTC', '2026-12-05', 'buy', 1, 100, { type: 'c' })], { BTC: closes('2026-12-01', '2026-12-22', () => 120) }, '2026-12-22');
  assert.strictEqual(l.days[0], '2026-12-07');
  const h = N.horizonsOf(l, N.combine(l, ['BTC']));
  assert.strictEqual(h.m1, null);
  assert.strictEqual(h.ytd, null);
  near(h.w1.pct, 0);
});

test('sector rows add up to the portfolio in every column, sold sectors included', () => {
  const at = (d) => 100 + Number(d.slice(8)) / 2;
  const l = ledgerOf([
    trade('A', '2025-11-03', 'buy', 10, 100), trade('B', '2025-11-03', 'buy', 5, 100),
    trade('C', '2025-11-03', 'buy', 5, 100), trade('C', '2026-11-30', 'sell', 5, 130),
  ], Object.fromEntries(['A', 'B', 'C'].map((s) => [s, closes('2025-11-03', '2026-12-22', at)])), '2026-12-22');
  const rows = N.sectorRows(l, (s) => ({ A: 'Tech', B: 'Energy', C: 'Healthcare' })[s]);
  assert.deepStrictEqual(rows.map((r) => r.name), ['Tech', 'Energy', 'Sold sectors']);
  const all = N.horizonsOf(l, N.combine(l, ['A', 'B', 'C']));
  for (const { key } of N.HORIZONS) near(rows.reduce((s, r) => s + (r.horizons[key]?.pnl || 0), 0), all[key].pnl, key);
});

test('index moves use the same windows, and weekly changes add up', () => {
  const spy = closes('2025-12-01', '2026-12-22', (d) => (d <= '2025-12-31' ? 100 : d < '2026-12-22' ? 120 : 126));
  const days = spy.map((p) => p.date);
  const h = N.indexHorizons(spy, days);
  near(h.ytd.pct, 26); near(h.d1.pct, 5); near(h.m6.pct, 5);
  const points = [0, 3, 1, 7, 7, 2, 9].map((pnl, i) => ({ date: days[i], pnl }));
  near(N.weeklyChanges(points).reduce((s, w) => s + w.change, 0), 9);
});

test('NYSE holidays', () => {
  const day = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 17); };
  for (const d of ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
    '2027-03-26', '2027-06-18', '2027-07-05', '2027-12-24', '2023-01-02', '2025-04-18']) assert.ok(isUsMarketHoliday(day(d)), d);
  for (const d of ['2026-12-24', '2026-11-27', '2026-07-02', '2021-12-31', '2027-12-31', '2026-05-18', '2026-10-12']) assert.ok(!isUsMarketHoliday(day(d)), d);
});

test('your sector wins over the seed, the seed over the cache, and names are unified', () => {
  const f = S.sectorLookup({ overrides: { A: { sector: 'Energy' } }, seeds: { A: { sector: 'Tech' }, B: { sector: 'Healthcare' } }, cached: (s) => ({ B: 'Tech', C: 'Technology' })[s] ?? null, types: { D: 'c' } });
  assert.deepStrictEqual(['A', 'B', 'C', 'D', 'E'].map(f), ['Energy', 'Healthcare', 'Tech', 'Cryptocurrency', 'Other']);
});

test('board: adds the rules hold back (C$0) are not listed as something to do', () => {
  const now = new Date(2026, 11, 22, 16, 45);
  const b = S.boardPart({ asOf: new Date(2026, 11, 22, 15, 45).toISOString(), rows: [
    { symbol: 'HELD', direction: 'add', state: 'ask', amountCAD: 0, shares: 0 },
    { symbol: 'ADD', direction: 'add', state: 'ask', amountCAD: 900, shares: 3 },
    { symbol: 'TRIM', direction: 'trim', state: 'ask', amountCAD: 100, shares: 1 },
    { symbol: 'QUIET', direction: 'sell', state: 'ask', amountCAD: 100, shares: 1, suppressed: true },
    { symbol: 'NEAR', direction: 'sell', state: 'close', amountCAD: 0, shares: 0 },
  ] }, now);
  assert.deepStrictEqual(b.asks.map((r) => r.symbol), ['TRIM', 'ADD']);
  assert.strictEqual(b.near, 1);
  assert.strictEqual(b.when, 'as of 3:45 PM');
});

// ── the whole thing on made-up inputs ────────────────────────────────────────
const MARKET = { score: 34, label: 'Leaning bullish', vix: 17.4, vixRecentHigh: 21.6, yours: { score: -8 }, dial: { count: 1, known: 4 } };
function standIn({ now = new Date(2026, 11, 22, 16, 45), lastBar = '2026-12-22', fail = false } = {}) {
  const wave = (k) => (d) => 100 + k * Math.sin(Date.parse(d) / 86400000 / 20);
  const series = { SPY: closes('2025-01-02', lastBar, wave(5)), AAA: closes('2025-01-02', lastBar, wave(20)), 'BB&B.TO': closes('2025-01-02', '2026-12-21', wave(9)) };
  const calls = { refreshed: null };
  return {
    calls,
    now: () => now,
    portfolio: () => ({
      trades: [trade('AAA', '2025-02-03', 'buy', 10, 100), trade('BB&B.TO', '2025-03-03', 'buy', 5, 100)],
      holdings: [{ symbol: 'AAA', quantity: 10 }, { symbol: 'BB&B.TO', quantity: 5 }, { symbol: 'GONE', quantity: 1e-9 }],
    }),
    series: async (s) => series[s] || [],
    rates: async () => ({ get: () => 1.4 }),
    seeds: () => ({ AAA: { sector: 'Tech' }, 'BB&B.TO': { sector: 'Food & Drink <new>' } }),
    cachedSector: () => null,
    board: () => null,
    accountOf: () => (t) => ({ AAA: 'TFSA' })[t.symbol] || 'Non-Reg',
    headline: async (s) => { if (fail) throw new Error('down'); return s === 'AAA' ? { title: 'AAA & Co <beats>', publisher: 'Wire' } : null; },
    rules: () => { if (fail) throw new Error('down'); return { position: (s) => (s === 'AAA' ? { capPct: 5, ceilingPct: 8 } : null), sectorCap: (n) => (n === 'Tech' ? 25 : undefined) }; },
    // $1,000 at 10, then $100 at 11: 109.09 units, now 12; the newest price is yesterday's
    funds: async () => { if (fail) throw new Error('down'); return [{
      symbol: 'IDX100', enabled: true, initialDate: '2026-06-01', initialAmount: 1000, contributions: [{ date: '2026-09-01', amount: 100 }],
      purchases: [{ date: '2026-06-01', amount: 1000, shares: 100 }, { date: '2026-09-01', amount: 100, shares: 100 / 11 }],
      prices: closes('2026-06-01', '2026-12-21', (d) => (d < '2026-09-01' ? 10 : d < '2026-12-01' ? 11 : 12)),
    }, { symbol: 'OFF1', enabled: false, initialAmount: 500 }]; },
    refresh: async (symbols) => { calls.refreshed = symbols; },
    rebuilding: () => false,
    api: async (url) => {
      if (fail) throw new Error('down');
      if (url === '/api/market/regime') return { success: true, market: MARKET };
      if (url === '/api/earnings/upcoming') return { success: true, earnings: [{ symbol: 'AAA', daysUntil: 2, isActive: true }, { symbol: 'ZZZ', daysUntil: 1, isActive: false }] };
      return { 'portfolio-framework-limits-v1': { cash: { balanceCAD: 750, asOf: '2026-12-01' } } };
    },
  };
}
const isPng = (b) => b.subarray(1, 4).toString() === 'PNG';

test('built after the close: today\'s numbers, a late price named, names safe to draw', async () => {
  const io = standIn();
  const s = await S.buildSummary({ refresh: true, io });
  assert.deepStrictEqual(io.calls.refreshed, ['SPY', '^VIX', 'AAA', 'BB&B.TO']);
  assert.strictEqual(s.kicker, 'MARKET CLOSE');
  assert.deepStrictEqual(s.notes, ['Latest price is from an earlier day: BB&B.TO']);
  assert.deepStrictEqual(s.earnings, [{ symbol: 'AAA', daysUntil: 2 }]);
  near(s.sectors.reduce((x, r) => x + r.value, 0), s.value);
  const svg = renderSvg(s);
  assert.doesNotMatch(svg, /NaN|undefined|Infinity/);
  assert.match(svg, /Food &amp; Drink/);
  assert.ok(isPng(renderPng(s)));
  const m = S.message(s);
  assert.match(m.title, /today$/);
  assert.match(m.body, /Leaning bullish · VIX 17\.4 Normal/);
});

test('total balance: trades, index funds, crypto and the cash you entered, each counted once', async () => {
  const io = standIn();
  const base = io.portfolio(), series = io.series;
  io.portfolio = () => ({ ...base, trades: [...base.trades, trade('BTC', '2026-11-02', 'buy', 2, 40, { type: 'c' }), trade('XEQT.TO', '2026-11-02', 'buy', 1, 30)] });
  io.series = async (s) => ({ BTC: closes('2026-11-02', '2026-12-22', () => 50), 'XEQT.TO': closes('2026-11-02', '2026-12-22', () => 33) })[s] || series(s);
  const s = await S.buildSummary({ io });
  const part = Object.fromEntries(s.balance.parts.map((p) => [p.kind, p.value]));
  near(part['Index funds'], (100 + 100 / 11) * 12);
  near(part.Crypto, 100); near(part.ETFs, 33); near(part.Cash, 750);
  near(s.balance.total, s.value + 750, 'investments plus cash');
  near(s.balance.parts.reduce((x, p) => x + p.pct, 0), 100);
  // The fund's gain is in the P&L, and its row waits for tonight's price rather than reading 0%
  const row = s.sectors.find((r) => r.name === 'Index Funds');
  near(row.horizons.m6.pnl, 100 * (11 - 10) + (100 + 100 / 11) * 1);
  assert.strictEqual(row.horizons.d1, null);
  assert.strictEqual(s.balance.fundsAsOf, '2026-12-21');
  assert.doesNotMatch(s.notes.join(), /IDX100/);
  assert.match(S.message(s).body, /^Total balance C\$/);
});

test('a fund that is also traded keeps both, and one without prices is held at cost', async () => {
  const f = S.fundTrades([{ symbol: 'A', enabled: true, initialDate: '2026-12-01', initialAmount: 300, contributions: [{ date: '2026-12-08', amount: 50 }], purchases: [], prices: [] },
    { symbol: 'B', enabled: true, error: 'Failed to fetch data' }], new Set(['A']));
  assert.deepStrictEqual(f.missing, ['B']);
  const l = ledgerOf([trade('A', '2026-12-01', 'buy', 1, 100), ...f.trades], { A: closes('2026-12-01', '2026-12-22', () => 100), ...f.prices }, '2026-12-22');
  near(l.symbols.A.value.at(-1), 100);
  near(l.symbols['A (fund)'].value.at(-1), 350);
});

test('accounts add up to the portfolio every day, even when a sale is booked to the wrong one', () => {
  const at = (d) => 100 + Number(d.slice(8));
  const trades = [
    trade('A', '2026-11-02', 'buy', 10, 100, { acct: ['TFSA'] }), trade('A', '2026-11-03', 'buy', 4, 100, { acct: ['RRSP'] }),
    trade('A', '2026-12-01', 'sell', 6, 110, { acct: ['RRSP'] }),   // two more than the RRSP has
    trade('A', '2026-12-02', 'sell', 20, 110, { acct: ['TFSA'] }),  // more than there are at all
    trade('A', '2026-12-02', 'buy', 3, 110, { acct: ['FHSA'] }),
    trade('F', '2026-11-02', 'buy', 10, 100, { acct: ['TFSA', 'FHSA'] }),
  ];
  const prices = { A: closes('2026-11-02', '2026-12-22', at), F: closes('2026-11-02', '2026-12-22', at) };
  const whole = ledgerOf(trades, prices, '2026-12-22');
  const split = N.splitByAccount(trades, (t) => t.acct);
  const parts = ledgerOf(split.trades, Object.fromEntries(Object.entries(split.keys).map(([k, v]) => [k, prices[v.symbol]])), '2026-12-22');
  const a = N.combine(whole, Object.keys(whole.symbols)), b = N.combine(parts, Object.keys(parts.symbols));
  a.value.forEach((v, i) => { near(b.value[i], v, whole.days[i]); near(b.pnl[i], a.pnl[i], whole.days[i]); });
  const rows = N.accountRows(parts, split.keys);
  near(rows.reduce((x, r) => x + r.weightPct, 0), 100);
  near(rows.find((r) => r.name === 'TFSA').value, 5 * 122);
});

test('money in and growth add up to the change in value; index funds are told apart', () => {
  const trades = [trade('A', '2026-10-01', 'buy', 10, 100), trade('A', '2026-12-17', 'buy', 5, 100), trade('A', '2026-12-18', 'sell', 2, 100), trade('F', '2026-12-21', 'buy', 1, 50)];
  const l = ledgerOf(trades, { A: closes('2026-10-01', '2026-12-22', (d) => (d === '2026-12-22' ? 110 : 100)), F: closes('2026-10-01', '2026-12-22', () => 50) }, '2026-12-22');
  const [week, month] = N.moneyIn(l, N.combine(l, ['A', 'F']), N.combine(l, ['F']));
  near(week.bought, 500); near(week.funds, 50); near(week.sold, 200); near(week.net, 350); near(week.growth, 130); near(week.change, 480);
  near(month.net + month.growth, month.change);
  // Newer than the window: everything counts from nothing
  const young = ledgerOf([trade('A', '2026-12-18', 'buy', 1, 100)], { A: closes('2026-12-18', '2026-12-22', () => 100) }, '2026-12-22');
  near(N.moneyIn(young, N.combine(young, ['A']), N.combine(young, []))[0].net, 100);
});

test('limits: shares of the sleeve, past the ceiling, past the cap, and a sector over its own', () => {
  const l = ledgerOf(Object.entries({ BIG: 20, CAP: 6, OK: 5.04, ETF: 500, BTC: 300, FUND: 400, REST: 68.96 }).map(([s, q]) => trade(s, '2026-12-01', 'buy', q, 10)),
    Object.fromEntries(['BIG', 'CAP', 'OK', 'ETF', 'BTC', 'FUND', 'REST'].map((s) => [s, closes('2026-12-01', '2026-12-22', () => 10)])), '2026-12-22');
  const c = S.concentration(l, { types: { BTC: 'c', FUND: 'f' }, sectorOf: (s) => (s === 'BIG' || s === 'CAP' ? 'Tech' : 'Other'), n: 4, rules: {
    position: (s) => (s === 'ETF' ? { excludeFromSleeve: true } : s === 'REST' ? null : { capPct: 5, ceilingPct: 8 }), sectorCap: () => 25 } });
  near(c.top[1].pct, 20);
  assert.deepStrictEqual(c.top.map((p) => [p.symbol, p.over]), [['REST', null], ['BIG', 'ceiling'], ['CAP', 'cap'], ['OK', null]]);
  assert.deepStrictEqual(c.sectors.map((x) => x.name), ['Tech']);
  assert.strictEqual(c.overCount, 2);
});

test('a headline must be new, tagged with the stock and name the company', () => {
  const since = Date.parse('2026-12-21T21:00:00Z');
  const n = (title, hour, relatedTickers = ['AAPL']) => ({ title, publisher: 'P', providerPublishTime: Date.parse(`2026-12-22T${hour}:00:00Z`) / 1000, relatedTickers });
  const pick = (news, o = {}) => S.pickHeadline(news, { ticker: 'AAPL', name: 'Apple Inc.', since, ...o })?.title;
  assert.strictEqual(pick([n('Nvidia Through VOO', 18), n("Apple's new phone", 15), n('Apple cuts prices', 14), n('Pineapple futures', 19), n('Small firm launches tools to help users of Apple', 20)]), "Apple's new phone");
  assert.strictEqual(pick([n('Apple sues', 15, ['MSFT']), { ...n('Apple old', 15), providerPublishTime: since / 1000 - 60 }]), undefined);
  // A common first word is not enough on its own
  assert.strictEqual(pick([n('Bank stocks fall', 15)], { name: 'Bank of Nova Scotia' }), undefined);
});

test('the new panels: percentages on movers, a headline safe to draw, limits in the text', async () => {
  const s = await S.buildSummary({ io: standIn() });
  const m = [...s.movers.up, ...s.movers.down].find((x) => x.symbol === 'AAA');
  near(m.pct, (m.pnl / (s.accounts.find((a) => a.name === 'TFSA').value - m.pnl)) * 100);
  assert.deepStrictEqual(s.accounts.map((a) => a.name).sort(), ['No account set', 'Non-Reg', 'TFSA']);
  near(s.accounts.reduce((x, a) => x + a.value, 0), s.value);
  assert.match(renderSvg(s), /AAA &amp; Co &lt;beats&gt;/);
  assert.match(S.message(s).body, /Over your limits: AAA/);
});

test('still draws when the market, earnings and board are all missing, and on a brand-new portfolio', async () => {
  const io = standIn({ fail: true });
  const s = await S.buildSummary({ io });
  assert.strictEqual(io.calls.refreshed, null);
  assert.strictEqual(s.market, null);
  assert.ok(isPng(renderPng(s)));
  io.portfolio = () => ({ trades: [trade('AAA', '2026-12-21', 'buy', 1, 100)], holdings: [] });
  io.funds = async () => [];
  const fresh = await S.buildSummary({ io });
  assert.doesNotMatch(renderSvg(fresh), /NaN|undefined|Infinity/);
  io.portfolio = () => ({});
  assert.strictEqual(await S.buildSummary({ io }), null);
});

test('schedule: waits for today\'s close, sends once, gives up waiting at the last try', async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'summary-')), 'state.json');
  const sent = [];
  let up = false;
  const deliver = async (m) => { if (!up) throw new Error('ntfy down'); sent.push(m); return true; };
  const go = (io, o = {}) => S.runScheduled({ io, deliver, stateFile, ...o });

  assert.ok((await go(standIn({ lastBar: '2026-12-21' }))).held, 'no close yet: wait');
  assert.ok((await go({ ...standIn(), rebuilding: () => true })).skipped, 'rebuild running: wait');
  assert.ok((await go(standIn())).error, 'sending failed');
  up = true;
  assert.ok((await go(standIn())).sent, 'so the next try sends');
  assert.ok((await go(standIn())).skipped, 'once a day');
  assert.strictEqual(sent.length, 1);

  const next = new Date(2026, 11, 23, 17, 45);
  const late = await go(standIn({ now: next }), { last: true });
  assert.ok(late.sent);
  assert.match(late.message.body, /No prices for today yet: this is Tue, Dec 22/);
  assert.match(late.message.title, /on Tue, Dec 22$/);

  assert.ok((await go(standIn({ now: new Date(2026, 11, 25, 16, 45) }))).skipped, 'Christmas');
  assert.ok((await go(standIn({ now: new Date(2026, 11, 26, 16, 45) }))).skipped, 'Saturday');
});

test('a coin\'s daily bar is filed under its own day, a stock\'s under the trading day', async () => {
  const axios = require('axios');
  const preloader = require('../historical-data-preloader');
  const saved = { get: axios.get, apply: preloader.applyHistoricalUpdate };
  const stored = {};
  preloader.applyHistoricalUpdate = (symbol, bars) => { stored[symbol] = bars.map((b) => b.date.slice(0, 10)); return { success: true }; };
  axios.get = async (url) => ({ data: { chart: { result: [{
    timestamp: [Date.parse(url.includes('BTC-USD') ? '2026-12-22T00:00:00Z' : '2026-12-22T14:30:00Z') / 1000],
    indicators: { quote: [{ open: [1], high: [1], low: [1], close: [1], volume: [1] }] }, meta: {},
  }] } } });
  try {
    for (const symbol of ['BTC', 'AAPL']) await preloader.fetchAndCacheHistoricalData({ symbol, lastDate: '2026-12-15', needsUpdate: true, missingDays: ['2026-12-22'], daysMissing: 5 });
    assert.deepStrictEqual(stored, { BTC: ['2026-12-22'], AAPL: ['2026-12-22'] });
  } finally { axios.get = saved.get; preloader.applyHistoricalUpdate = saved.apply; }
});

test('the picture goes to ntfy with the text, and the text alone if it is refused', async () => {
  const express = require('express');
  const got = [];
  const app = express();
  let refuse = false;
  app.put('/t', express.raw({ type: '*/*', limit: '5mb' }), (q, r) => { if (refuse) return r.status(413).end(); got.push({ q: q.query, png: isPng(q.body), size: q.body.length }); r.json({}); });
  app.post('/t', (q, r) => { got.push({ q: q.query }); r.json({}); });
  const server = await new Promise((res) => { const x = app.listen(0, '127.0.0.1', () => res(x)); });
  const saved = process.env.NTFY_URL;
  process.env.NTFY_URL = `http://127.0.0.1:${server.address().port}/t`;
  try {
    assert.strictEqual((await S.run({ io: standIn() })).sent, true);
    assert.ok(got[0].png);
    assert.ok(got[0].size < 2 * 1024 * 1024, 'within the free ntfy.sh attachment limit');
    assert.strictEqual(got[0].q.filename, 'summary.png');
    assert.strictEqual(got[0].q['sequence-id'], 'day-summary');
    refuse = true;
    await S.run({ io: standIn() });
    assert.strictEqual(got[1].png, undefined);
    assert.match(got[1].q.message, /Total P&L/);
  } finally {
    server.close();
    if (saved === undefined) delete process.env.NTFY_URL; else process.env.NTFY_URL = saved;
  }
});
