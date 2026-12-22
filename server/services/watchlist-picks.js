/**
 * Watchlist names you do not hold that are worth a look, for the phone's holdings card.
 *
 * The watchlist here is what the Add/Trim board's Enter column takes from it: symbols added by
 * hand or by another program (custom) and positions you have sold (inactive).
 *
 *   roll        going up and not stretched: above a rising 50-day EMA that is above the 200-day,
 *               up over 3 months and by more than the S&P 500, and at most 60% above the
 *               200-week average
 *   recovering  20% or more below its one-year high, no new 60-session low for 15 sessions, and
 *               two of: back above the 50-day EMA, that EMA rising, ahead of the S&P 500 over a month
 *
 * And said rather than dropped in silence:
 *   stretched   on a roll but further than that above the 200-week average
 *   young       on a roll with under 200 weeks of prices, so there is no telling
 *   stale       no close within a week of the market's latest, or too few to judge
 *
 * Why 60%: of stocks on a roll, about 1 in 10 fell 20% or more within the next 60 sessions; past
 * 60% above it was 14%, past 120% 26%, past 200% 54% (168 US stocks, 2015-2026).
 *
 * Neither list did better than the typical stock over the 60 sessions after, so they are ordered
 * by risk, the mildest bad case first, not by promise. risk-range.js has the numbers on each row.
 */
const { move, weeklyCloses, tradeFacts, BENCHMARK } = require('./holdings-technicals');
const { riskRange, touchChancePct, equalRiskSizePct } = require('./risk-range');

const MIN_BARS = 30;
const STALE_DAYS = 7;
const MAX_ABOVE_200W_PCT = 60;
const RETRACED_PCT = 20;
const LOW_HELD_BARS = 15, LOW_BARS = 60, SLOPE_BARS = 10;
const DEFAULT_RISK_PCT = 0.5;   // the board's own `odds.riskPct` default
const MIN_TARGET_PCT = 2;       // nearer than this is today's price, not a target

const daysBetween = (a, b) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000;
const above = (last, avg) => (avg ? (last / avg - 1) * 100 : null);

/** Where a series stands against the two setups. market: { m1, m3 }, the S&P 500's moves. */
function setupOf(series, market) {
  const closes = series.map(p => p.close);
  const last = series[series.length - 1];
  const weekly = weeklyCloses(series);
  const d50 = above(last.close, last.ema50);
  const slope = above(last.ema50, series[series.length - 1 - SLOPE_BARS]?.ema50);
  const w200 = weekly.length >= 200 ? above(last.close, weekly.slice(-200).reduce((s, v) => s + v, 0) / 200) : null;
  const m1 = move(series, 30), m3 = move(series, 91);
  const fromHigh = (last.close / Math.max(...closes.slice(-252)) - 1) * 100;
  const recent = closes.slice(-LOW_BARS);
  const sinceLow = recent.length - 1 - recent.lastIndexOf(Math.min(...recent));

  const rolling = d50 > 0 && slope > 0 && last.ema200 != null && last.ema50 > last.ema200
    && m3 > 0 && (market.m3 == null || m3 > market.m3);
  const signs = [d50 > 0, slope > 0, m1 != null && market.m1 != null && m1 > market.m1].filter(Boolean).length;
  const recovering = fromHigh <= -RETRACED_PCT && sinceLow >= LOW_HELD_BARS && signs >= 2;
  const setup = rolling && w200 != null && w200 <= MAX_ABOVE_200W_PCT ? 'roll'
    : recovering ? 'recovering' : !rolling ? null : w200 == null ? 'young' : 'stretched';
  return { setup, signs, sinceLow, above200wSmaPct: w200, aboveEma50Pct: d50, fromHigh52wPct: fromHigh, moves: { m1, m3 } };
}

/**
 * watchlist: { inactive, custom, reasons } (watchlist-cache.js); held: symbols held now;
 * targetsFor(symbols): { SYMBOL: { yours, analyst } } in CAD, either may be missing;
 * riskPct: what a bad case may cost, in percent of everything held.
 */
async function watchlistPicks({ watchlist, held, trades, seriesFor, sectorOf = () => null,
                                targetsFor = async () => ({}), riskPct = DEFAULT_RISK_PCT }) {
  const own = new Set(held.map(s => s.toUpperCase()));
  const custom = new Set(watchlist.custom || []);
  const symbols = [...new Set([...custom, ...(watchlist.inactive || [])])].filter(s => !own.has(s.toUpperCase())).sort();
  const facts = tradeFacts(trades);
  const load = async (symbol, type) => (await seriesFor(symbol, type)).filter(p => p.close > 0);

  const spy = await load(BENCHMARK, 's');
  // Without the market's prices, today's date: an old price must not pass for a current one
  const marketDate = spy[spy.length - 1]?.date || new Date().toISOString().slice(0, 10);
  const market = { m1: move(spy, 30), m3: move(spy, 91) };

  const picks = [], stretched = [], young = [], stale = [], seriesOf = {};
  for (const symbol of symbols) {
    const type = facts[symbol]?.crypto || sectorOf(symbol) === 'Cryptocurrency' ? 'c' : 's';
    const series = await load(symbol, type);
    const last = series[series.length - 1];
    if (series.length < MIN_BARS || daysBetween(last.date, marketDate) > STALE_DAYS) { stale.push(symbol); continue; }
    const s = setupOf(series, market);
    if (s.setup === 'stretched') stretched.push({ symbol, above200wSmaPct: s.above200wSmaPct });
    else if (s.setup === 'young') young.push(symbol);
    const range = s.setup === 'roll' || s.setup === 'recovering' ? riskRange(series) : null;
    if (!range) continue;
    seriesOf[symbol] = series;
    picks.push({
      symbol, type, ...s, range,
      list: custom.has(symbol) ? 'added' : 'sold',
      reason: watchlist.reasons?.[symbol]?.reason || null,
      closeDate: last.date,
      sizePct: equalRiskSizePct(range.badPct, riskPct),
      target: null,
    });
  }

  // A price to aim for: yours; else the analysts'; and for one that has fallen, its old high if nearer
  const targets = picks.length ? await targetsFor(picks.map(p => p.symbol)) : {};
  for (const p of picks) {
    const series = seriesOf[p.symbol], close = series[series.length - 1].close;
    const t = targets[p.symbol] || {};
    const far = (v) => v > close * (1 + MIN_TARGET_PCT / 100);
    const high = Math.max(...series.slice(-252).map(x => x.close));
    const options = t.yours > 0 ? [{ v: t.yours, basis: 'yours' }]
      : [{ v: t.analyst, basis: 'analysts' }, ...(p.setup === 'recovering' ? [{ v: high, basis: 'high' }] : [])];
    const best = options.filter(o => far(o.v)).sort((a, b) => a.v - b.v)[0];
    if (!best) continue;
    const gainPct = (best.v / close - 1) * 100;
    p.target = { basis: best.basis, gainPct, chancePct: touchChancePct(series, best.v), ratio: gainPct / Math.abs(p.range.badPct) };
  }
  picks.sort((a, b) => b.range.badPct - a.range.badPct || a.symbol.localeCompare(b.symbol));
  const of = (setup) => picks.filter(p => p.setup === setup);
  return { checked: symbols.length, riskPct, roll: of('roll'), recovering: of('recovering'), stretched, young, stale };
}

module.exports = { watchlistPicks, setupOf, MAX_ABOVE_200W_PCT };
