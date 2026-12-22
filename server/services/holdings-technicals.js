/**
 * Where each holding stands, for the phone's holdings card (dashpi-ops) and anything
 * else on the Pi that wants it: weight, P&L, moves over 1D/1W/1M/3M/YTD, distance from
 * the 50/200-day EMAs and the 50/200-week averages, RSI(14), distance from the 52-week
 * high, 3-month return against the S&P 500, whether its move is a real change or a blip
 * (trend-shift.js), how far it is likely to travel over 60 sessions and a bad case
 * (risk-range.js), and the broker(s) it is held at.
 *
 * Built from the same price series the Add/Trim board uses (buildPriceSeries: closes in
 * CAD, EMAs seeded from a simple average), and the board's RSI (technicalSnapshot), so
 * the card and the board can never disagree about where a holding sits.
 */
const { trendShift } = require('./trend-shift');
const { suggest, readBoard } = require('./suggest');
const { riskRange } = require('./risk-range');
const { SECTOR_ETF_MAP } = require('../utils/market-data');

const BENCHMARK = 'SPY';
// Moves: key -> calendar days back (1 = the previous close; null = since last year's final close)
const PERIODS = { d1: 1, w1: 7, m1: 30, m3: 91, ytd: null };
const BROKERS = ['questrade', 'wealthsimple'];   // the upload folder is the broker of record
const MIN_BARS = 30;

const isoDate = (d) => d.toISOString().slice(0, 10);

/** Percent change from the last close on or before `days` calendar days ago to the latest
 *  close. Calendar days, so crypto (every day) and stocks (weekdays) compare fairly. */
function move(series, days) {
  if (series.length < 2) return null;
  const last = series[series.length - 1];
  let base;
  if (days === 1) {
    base = series[series.length - 2];
  } else {
    const end = new Date(`${last.date}T00:00:00Z`);
    const cutoff = days == null
      ? `${end.getUTCFullYear() - 1}-12-31`
      : isoDate(new Date(end.getTime() - days * 86400000));
    for (let i = series.length - 1; i >= 0; i--) if (series[i].date <= cutoff) { base = series[i]; break; }
    if (!base) return null;
  }
  return (last.close / base.close - 1) * 100;
}

/** The last close of each week (weeks starting Monday), oldest first. */
function weeklyCloses(series) {
  const byWeek = new Map();
  for (const p of series) {
    const d = new Date(`${p.date}T00:00:00Z`);
    const monday = isoDate(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000));
    byWeek.set(monday, p.close);
  }
  return [...byWeek.values()];
}

const sma = (values, n) => (values.length >= n ? values.slice(-n).reduce((s, v) => s + v, 0) / n : null);
const above = (last, avg) => (avg ? (last / avg - 1) * 100 : null);

/** { symbol: { brokers: [...], crypto } } from the trade record: brokers by net shares per
 *  upload folder; a position moved between brokers can net to nothing at both, so it falls
 *  back to the broker of its most recent buy. */
function tradeFacts(trades) {
  const net = {}, lastBuy = {}, crypto = {};
  for (const t of [...(trades || [])].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))) {
    if (t.type === 'c') crypto[t.symbol] = true;
    if (!BROKERS.includes(t.folder)) continue;
    const sign = t.action === 'buy' ? 1 : t.action === 'sell' ? -1 : 0;
    net[t.symbol] = net[t.symbol] || {};
    net[t.symbol][t.folder] = (net[t.symbol][t.folder] || 0) + sign * Number(t.quantity || 0);
    if (sign > 0) lastBuy[t.symbol] = t.folder;
  }
  const out = {};
  for (const sym of new Set([...Object.keys(net), ...Object.keys(crypto)])) {
    let held = BROKERS.filter(f => (net[sym]?.[f] || 0) > 1e-6);
    if (!held.length && lastBuy[sym]) held = [lastBuy[sym]];
    out[sym] = { brokers: held, crypto: !!crypto[sym] };
  }
  return out;
}

/** What a holding is compared with to tell its own move from its sector's: { symbol, type },
 *  or null for a broad-market fund, which is the market. Crypto is held against Bitcoin, and
 *  Bitcoin against the S&P 500. */
function benchmarkFor(symbol, sector, crypto) {
  if (crypto || symbol === 'BTC') return symbol === 'BTC' ? { symbol: BENCHMARK, type: 's' } : { symbol: 'BTC', type: 'c' };
  if (sector === 'Broad Market' || symbol === BENCHMARK) return null;
  if (sector === 'Cryptocurrency') return { symbol: 'BTC', type: 'c' };   // a listed coin fund
  const fund = SECTOR_ETF_MAP[sector];
  return { symbol: fund && fund !== symbol ? fund : BENCHMARK, type: 's' };
}

/**
 * holdings: the latest day's positions ({symbol, shares, marketValue, costBasis}, see
 * routes/holdings.js); trades: the master portfolio's trades; seriesFor(symbol, type):
 * the board's series [{date, close, ema50, ema200}] oldest first; rsiOf(closes): RSI(14);
 * sectorOf(symbol): its sector as the dashboard labels it, or null; board: the last computed
 * Add/Trim board (board-latest.json), or null.
 */
async function computeTechnicals({ holdings, trades, seriesFor, rsiOf, sectorOf = () => null, board = null }) {
  const facts = tradeFacts(trades);
  const held = holdings.filter(h => h.shares > 1e-9 && h.marketValue > 1);
  const total = held.reduce((s, h) => s + h.marketValue, 0);
  const bench = await seriesFor(BENCHMARK, 's');
  const benchMoves = Object.fromEntries(Object.entries(PERIODS).map(([k, d]) => [k, move(bench, d)]));

  const benches = { [BENCHMARK]: bench };
  const benchSeries = async ({ symbol, type }) => (benches[symbol] ??= (await seriesFor(symbol, type)).filter(p => p.close > 0));

  const { rows: asking, held: withheld, ...boardState } = readBoard(board);
  const rows = [], missing = [];
  for (const h of held) {
    const type = facts[h.symbol]?.crypto ? 'c' : 's';
    const series = (await seriesFor(h.symbol, type)).filter(p => p.close > 0);
    if (series.length < MIN_BARS) { missing.push(h.symbol); continue; }
    const closes = series.map(p => p.close);
    const last = series[series.length - 1];
    const weekly = weeklyCloses(series);
    const moves = Object.fromEntries(Object.entries(PERIODS).map(([k, d]) => [k, move(series, d)]));
    let against = benchmarkFor(h.symbol, sectorOf(h.symbol), type === 'c');
    // A sector fund with no prices here yet: the market is the next best comparison
    if (against && !(await benchSeries(against)).length) against = { symbol: BENCHMARK, type: 's' };
    const shift = trendShift(series, against && await benchSeries(against), { crypto: type === 'c' });
    rows.push({
      symbol: h.symbol,
      type,
      brokers: facts[h.symbol]?.brokers || [],
      weightPct: (h.marketValue / total) * 100,
      pnlPct: h.costBasis ? (h.marketValue / h.costBasis - 1) * 100 : null,
      closeDate: last.date,
      moves,
      aboveEma50Pct: above(last.close, last.ema50),
      aboveEma200Pct: above(last.close, last.ema200),
      above50wSmaPct: above(last.close, sma(weekly, 50)),
      above200wSmaPct: above(last.close, sma(weekly, 200)),
      rsi14: rsiOf(closes),
      fromHigh52wPct: (last.close / Math.max(...closes.slice(-252)) - 1) * 100,
      vsBenchmark3mPct: moves.m3 == null || benchMoves.m3 == null ? null : moves.m3 - benchMoves.m3,
      range: riskRange(series),
      shift: shift && { ...shift, against: shift.checks.specific ? against.symbol : null },
    });
    const row = rows[rows.length - 1];
    row.suggestion = suggest({ ...row, shares: h.shares, sector: type === 'c' ? 'Cryptocurrency' : sectorOf(h.symbol) }, asking[h.symbol], withheld[h.symbol]);
  }
  rows.sort((a, b) => b.weightPct - a.weightPct);
  return { board: boardState, benchmark: { symbol: BENCHMARK, moves: benchMoves }, holdings: rows, missing };
}

module.exports = { computeTechnicals, move, weeklyCloses, tradeFacts, benchmarkFor, BENCHMARK, PERIODS };
