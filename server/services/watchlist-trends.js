/**
 * Watchlist names you do not hold that are in a notable uptrend, for the phone's holdings card.
 *
 * The watchlist here is what the Add/Trim board's Enter column takes from it: symbols added by
 * hand or by another program (custom) and positions you have sold (inactive).
 *
 *   uptrends  a real change up (trend-shift.js) with the last close above both the 50 and the
 *             200-day EMA (the 50 alone when there is no 200 yet), furthest ahead of the S&P 500
 *             over three months first
 *   early     the same but not confirmed: the move up is "unconfirmed", above its 50-day EMA
 *   stale     no close within a week of the market's latest, or too few to judge: said, not guessed
 *
 * Built from the same series and checks as the holdings, so a name reads the same before and
 * after you buy it. Like them it describes what has happened: replayed over ten years, a real
 * change up was no better a time to buy than any other.
 */
const { trendShift } = require('./trend-shift');
const { move, tradeFacts, benchmarkFor, BENCHMARK } = require('./holdings-technicals');

const MIN_BARS = 30;
const STALE_DAYS = 7;
const daysBetween = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000;
const above = (last, avg) => (avg ? (last / avg - 1) * 100 : null);

/**
 * watchlist: { inactive, custom, reasons } (watchlist-cache.js); held: symbols held now;
 * the rest as computeTechnicals takes them.
 */
async function watchlistTrends({ watchlist, held, trades, seriesFor, rsiOf, sectorOf = () => null }) {
  const own = new Set(held.map(s => s.toUpperCase()));
  const custom = new Set(watchlist.custom || []);
  const symbols = [...new Set([...custom, ...(watchlist.inactive || [])])].filter(s => !own.has(s.toUpperCase())).sort();
  const facts = tradeFacts(trades);

  const loaded = {};
  const load = async (symbol, type) => (loaded[`${symbol}|${type}`] ??= (await seriesFor(symbol, type)).filter(p => p.close > 0));
  const market = await load(BENCHMARK, 's');
  // Without the market's prices, today's date: an old price must not pass for a current one
  const marketDate = market[market.length - 1]?.date || new Date().toISOString().slice(0, 10);
  const market3m = move(market, 91);

  const uptrends = [], early = [], stale = [];
  for (const symbol of symbols) {
    const sector = sectorOf(symbol);
    const crypto = !!facts[symbol]?.crypto || sector === 'Cryptocurrency';
    const type = crypto ? 'c' : 's';
    const series = await load(symbol, type);
    const last = series[series.length - 1];
    if (series.length < MIN_BARS || daysBetween(last.date, marketDate) > STALE_DAYS) { stale.push(symbol); continue; }

    let against = benchmarkFor(symbol, sector, crypto);
    if (against && !(await load(against.symbol, against.type)).length) against = { symbol: BENCHMARK, type: 's' };
    const shift = trendShift(series, against && await load(against.symbol, against.type), { crypto });
    const d50 = above(last.close, last.ema50), d200 = above(last.close, last.ema200);
    if (shift?.direction !== 'up' || d50 == null || d50 < 0) continue;
    if (shift.verdict === 'unconfirmed') { early.push(symbol); continue; }
    if (shift.verdict !== 'real' || (d200 != null && d200 < 0)) continue;

    const m3 = move(series, 91);
    const closes = series.map(p => p.close);
    uptrends.push({
      symbol, type,
      list: custom.has(symbol) ? 'added' : 'sold',
      reason: watchlist.reasons?.[symbol]?.reason || null,
      closeDate: last.date,
      since: shift.since, sessions: shift.sessions, movePct: shift.movePct,
      agree: shift.agree, of: shift.of,
      moves: { m1: move(series, 30), m3 },
      aboveEma50Pct: d50, aboveEma200Pct: d200,
      rsi14: rsiOf(closes),
      fromHigh52wPct: (last.close / Math.max(...closes.slice(-252)) - 1) * 100,
      vsBenchmark3mPct: m3 == null || market3m == null ? null : m3 - market3m,
    });
  }
  uptrends.sort((a, b) => (b.vsBenchmark3mPct ?? -Infinity) - (a.vsBenchmark3mPct ?? -Infinity) || a.symbol.localeCompare(b.symbol));
  return { checked: symbols.length, uptrends, early, stale };
}

module.exports = { watchlistTrends };
