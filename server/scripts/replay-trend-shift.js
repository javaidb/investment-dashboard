/**
 * Does the blip / real-change reading (services/trend-shift.js) mean anything?
 *
 *   node scripts/replay-trend-shift.js          from server/, reads the price cache, writes nothing
 *
 * Replays every cached symbol day by day, takes the first day of each verdict as an
 * event (a repeat within 60 sessions is the same event), and asks what the price did
 * over the next 20, 60 and 120 sessions: how often it went on in the same direction,
 * and by how much, against the same symbol on any day. The comparison is what matters:
 * these are names you hold, so they mostly went up whatever the signal said.
 */
const { shiftHistory } = require('../services/trend-shift');
const { getSeries, SECTOR_ETF_MAP } = require('../utils/market-data');
const historicalCache = require('../historical-cache');
const holdingsCache = require('../cache');
const { buildPriceSeries } = require('../routes/pnl');
const { benchmarkFor, tradeFacts } = require('../services/holdings-technicals');
const { readTrades } = require('../routes/holdings');

const HORIZONS = [20, 60, 120];
const FUNDS = new Set([...Object.values(SECTOR_ETF_MAP), '^VIX', 'TLT', 'HYG']);
const median = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];
const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;

async function replay({ seriesFor, symbols, sectorOf, isCrypto }) {
  const rows = {}; // kind -> horizon -> [{ went, edge }]
  const add = (kind, h, v) => { ((rows[kind] ??= {})[h] ??= []).push(v); };
  for (const symbol of symbols) {
    const crypto = isCrypto(symbol);
    const series = await seriesFor(symbol, crypto ? 'c' : 's');
    const b = benchmarkFor(symbol, sectorOf(symbol), crypto);
    const bench = b ? await seriesFor(b.symbol, b.type) : null;
    const history = shiftHistory(series, bench, { crypto });
    const base = {};
    for (const h of HORIZONS) {
      const all = [];
      for (let i = 200; i + h < series.length; i++) all.push((series[i + h].close / series[i].close - 1) * 100);
      if (all.length) base[h] = { usual: median(all), up: all.filter(x => x > 0).length / all.length };
    }
    const lastEvent = {};
    let prev = null;
    for (let i = 200; i < series.length; i++) {
      const r = history[i];
      const kinds = [];
      if (r && r.dir) kinds.push([`${r.verdict} ${r.dir > 0 ? 'up' : 'down'}`, r.dir]);
      // The plain alternative: a close across the 200-day EMA
      const a = series[i - 1], c = series[i];
      if (a.ema200 && c.ema200 && (a.close < a.ema200) !== (c.close < c.ema200)) {
        const d = c.close > c.ema200 ? 1 : -1;
        kinds.push([`200-day cross ${d > 0 ? 'up' : 'down'}`, d]);
      }
      const names = kinds.map(k => k[0]);
      for (const [kind, dir] of kinds) {
        if (prev?.includes(kind) || i - (lastEvent[kind] ?? -999) < 60) continue;
        lastEvent[kind] = i;
        for (const h of HORIZONS) {
          if (i + h >= series.length || !base[h]) continue;
          const f = (series[i + h].close / series[i].close - 1) * 100;
          add(kind, h, { went: f * dir > 0 ? 1 : 0, any: dir > 0 ? base[h].up : 1 - base[h].up, edge: (f - base[h].usual) * dir });
        }
      }
      prev = names;
    }
  }
  return rows;
}

function print(rows) {
  console.log('kind                   ahead  events  went on   any day   median edge (points, + = further than usual that way)');
  for (const kind of Object.keys(rows).sort()) {
    for (const h of HORIZONS) {
      const v = rows[kind][h] || [];
      if (!v.length) continue;
      console.log(`${kind.padEnd(22)} ${String(h).padStart(4)}d ${String(v.length).padStart(7)} ${(mean(v.map(x => x.went)) * 100).toFixed(0).padStart(7)}% `
        + `${(mean(v.map(x => x.any)) * 100).toFixed(0).padStart(8)}% ${median(v.map(x => x.edge)).toFixed(1).padStart(7)}`);
    }
  }
}

if (require.main === module) {
  const symbols = historicalCache.getAllSymbols().filter(s => !FUNDS.has(s) && getSeries(s).length > 400);
  const facts = tradeFacts(readTrades());
  replay({
    symbols,
    isCrypto: (s) => !!facts[s]?.crypto,
    sectorOf: (s) => holdingsCache.get(s)?.sector || null,
    seriesFor: async (s, t) => (await buildPriceSeries(s, t)).series,
  }).then((rows) => { console.log(`${symbols.length} symbols`); print(rows); process.exit(0); })
    .catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { replay, print };
