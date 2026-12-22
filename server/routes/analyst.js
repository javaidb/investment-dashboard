const express = require('express');
const axios = require('axios');
const router = express.Router();
const { fetchQuoteSummary } = require('../utils/yahoo-finance');
const { getUSDtoCADRate } = require('../utils/currency');

const KNOWN_CRYPTOS = new Set(['BTC','ETH','ADA','SOL','DOT','LINK','UNI','MATIC','AVAX','ATOM','LTC','BCH','XRP','DOGE','SHIB','TRX','ETC','FIL','NEAR','ALGO','TRUMP']);

const priceTargetCache = {};
const insiderCache = {};
const PT_TTL  = 24 * 60 * 60 * 1000;
const PT_FAIL_TTL = 30 * 60 * 1000; // request failed (429/5xx/network) — retry sooner
const INS_TTL = 60 * 60 * 1000;

// Parallel-safe Finnhub fetch: just enforces a per-call timeout, no global throttle.
// We rely on the concurrency limit in the batch helpers to stay under 60/min.
async function finnhubGet(url) {
  return axios.get(url, { timeout: 8000 });
}

// Run `tasks` (array of async functions) with at most `concurrency` running at once.
async function pLimit(tasks, concurrency = 5) {
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      try { results[i] = await tasks[i](); } catch { results[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return results;
}

/**
 * Analyst price targets — Yahoo quoteSummary `financialData`.
 *
 * Finnhub's /stock/price-target is a premium endpoint: on our key every call
 * 403'd, the batch swallowed it, and every "analyst" target in the app was
 * really the avgCost × 1.5 fallback. Yahoo is free and also covers TSX names,
 * so symbols are passed through with their .TO/.V/.CN suffix intact (stripping
 * it would resolve CCO to Clear Channel instead of Cameco).
 *
 * Targets are quoted in the listing's currency (`price.currency`), NOT
 * `financialData.financialCurrency` — NVO reports in DKK but its ADR target is
 * USD. Native fields keep that currency; the *CAD fields are converted with the
 * live USD/CAD rate and are what the UI should compare against CAD prices.
 */
const num = v => (v && typeof v === 'object' ? v.raw : v);
const pos = v => { const n = num(v); return typeof n === 'number' && n > 0 ? n : null; };

async function fetchYahooTarget(symbol) {
  const qs = await fetchQuoteSummary(symbol, ['financialData', 'price'], 10000);
  const fd = qs?.financialData || {};
  const currency = qs?.price?.currency || null;
  const data = {
    symbol,
    source: 'yahoo',
    currency,
    targetMean:   pos(fd.targetMeanPrice),
    targetMedian: pos(fd.targetMedianPrice),
    targetHigh:   pos(fd.targetHighPrice),
    targetLow:    pos(fd.targetLowPrice),
    analystCount: pos(fd.numberOfAnalystOpinions),
    recommendationKey: fd.recommendationKey && fd.recommendationKey !== 'none' ? fd.recommendationKey : null,
    lastUpdated: new Date().toISOString(),
  };
  return data;
}

// CAD view of a target. Rate is looked up per response, not cached with the
// target, so a day-old target still converts at today's rate.
function withCAD(data, usdCad) {
  const rate = data.currency === 'CAD' ? 1 : data.currency === 'USD' ? usdCad : null;
  const cad = v => (v != null && rate != null ? v * rate : null);
  return {
    ...data,
    targetMeanCAD: cad(data.targetMean),
    targetMedianCAD: cad(data.targetMedian),
    targetHighCAD: cad(data.targetHigh),
    targetLowCAD: cad(data.targetLow),
  };
}

async function getTarget(symbol) {
  const now = Date.now();
  const c = priceTargetCache[symbol];
  if (c && now - c.ts < (c.failed ? PT_FAIL_TTL : PT_TTL)) return c.failed ? null : c.data;
  try {
    const data = await fetchYahooTarget(symbol);
    priceTargetCache[symbol] = { data, ts: now };
    return data;
  } catch (err) {
    console.warn(`⚠️ Analyst target fetch failed for ${symbol}: ${err.response?.status ?? ''} ${err.message}`);
    priceTargetCache[symbol] = { failed: true, ts: now };
    return null;
  }
}

// GET /api/analyst/price-target/:symbol
router.get('/price-target/:symbol', async (req, res) => {
  const symbol = req.params.symbol;
  if (KNOWN_CRYPTOS.has(symbol.replace(/\.(TO|V|CN)$/i, '').toUpperCase())) {
    return res.json({ success: true, symbol, priceTarget: null, message: 'Crypto — no analyst targets' });
  }
  const data = await getTarget(symbol);
  if (!data) return res.status(502).json({ success: false, error: 'target fetch failed' });
  res.json({ success: true, ...withCAD(data, await getUSDtoCADRate()) });
});

// POST /api/analyst/price-targets/batch
// Only symbols with actual coverage (a mean target) appear in `targets`;
// `failed` lists symbols whose request errored, so the UI can tell "no
// coverage" apart from "couldn't ask".
router.post('/price-targets/batch', async (req, res) => {
  const symbols = Array.from(new Set((req.body?.symbols || [])
    .filter(s => typeof s === 'string' && !KNOWN_CRYPTOS.has(s.replace(/\.(TO|V|CN)$/i, '').toUpperCase()))));

  const usdCad = await getUSDtoCADRate();
  const targets = {};
  const failed = [];

  await pLimit(symbols.map(symbol => async () => {
    const data = await getTarget(symbol);
    if (!data) failed.push(symbol);
    else if (data.targetMean != null) targets[symbol] = withCAD(data, usdCad);
  }), 4);

  if (failed.length) console.warn(`⚠️ Analyst targets: ${failed.length}/${symbols.length} failed (${failed.join(', ')})`);
  res.json({ success: true, source: 'yahoo', usdCad, targets, failed });
});

// GET /api/analyst/insider/:symbol — 90-day insider transactions
router.get('/insider/:symbol', async (req, res) => {
  const symbol = req.params.symbol.replace(/\.(TO|V|CN)$/i, '');

  if (KNOWN_CRYPTOS.has(symbol.toUpperCase())) {
    return res.json({ success: true, symbol, insider: null, message: 'Crypto — no insider data' });
  }

  const now = Date.now();
  if (insiderCache[symbol] && now - insiderCache[symbol].ts < INS_TTL) {
    return res.json({ success: true, ...insiderCache[symbol].data, cached: true });
  }

  const KEY = process.env.FINNHUB_API_KEY;
  if (!KEY) return res.json({ success: false, error: 'FINNHUB_API_KEY not set' });

  try {
    const from = new Date();
    from.setDate(from.getDate() - 90);
    const fromDate = from.toISOString().split('T')[0];
    const toDate = new Date().toISOString().split('T')[0];

    const insRes = await finnhubGet(
      `https://finnhub.io/api/v1/stock/insider-transactions?symbol=${symbol}&from=${fromDate}&to=${toDate}&token=${KEY}`
    );
    const txns = insRes.data?.data || [];
    const data = buildInsiderSummary(symbol, txns);
    insiderCache[symbol] = { data, ts: now };
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function buildInsiderSummary(symbol, txns) {
  const buys  = txns.filter(t => t.transactionType === 'P' || (t.change > 0 && t.transactionType !== 'A'));
  const sells = txns.filter(t => t.transactionType === 'S' || (t.change < 0 && !['A','F','M','G','W'].includes(t.transactionType)));

  let sentiment = 'NEUTRAL';
  if (buys.length > 0 && sells.length === 0) sentiment = 'STRONG_BUY';
  else if (buys.length > sells.length * 2) sentiment = 'BUY';
  else if (sells.length > 0 && buys.length === 0) sentiment = 'HEAVY_SELL';
  else if (sells.length > buys.length * 2) sentiment = 'SELL';

  return {
    symbol,
    sentiment,
    hasData: txns.length > 0, // true = Finnhub returned transactions (US stock)
    buyCount: buys.length,
    sellCount: sells.length,
    totalBuyShares: buys.reduce((s, t) => s + Math.abs(t.change || 0), 0),
    totalSellShares: sells.reduce((s, t) => s + Math.abs(t.change || 0), 0),
    recentTransactions: txns.slice(0, 3).map(t => ({
      name: t.name,
      date: t.transactionDate,
      shares: t.change,
      type: t.transactionType === 'P' || t.change > 0 ? 'BUY' : 'SELL',
    })),
  };
}

// POST /api/analyst/insider/batch — parallel fetch, 5 at a time
router.post('/insider/batch', async (req, res) => {
  const rawSymbols = (req.body?.symbols || [])
    .filter(s => !KNOWN_CRYPTOS.has(s.replace(/\.(TO|V|CN)$/i, '').toUpperCase()));

  const KEY = process.env.FINNHUB_API_KEY;
  if (!KEY) return res.json({ success: false, error: 'FINNHUB_API_KEY not set', insiders: {} });

  const now = Date.now();
  const from = new Date();
  from.setDate(from.getDate() - 90);
  const fromDate = from.toISOString().split('T')[0];
  const toDate = new Date().toISOString().split('T')[0];

  const insiders = {};
  const toFetch = [];

  for (const raw of rawSymbols) {
    const symbol = raw.replace(/\.(TO|V|CN)$/i, '');
    if (insiderCache[symbol] && now - insiderCache[symbol].ts < INS_TTL) {
      insiders[raw] = insiderCache[symbol].data;
    } else {
      toFetch.push({ raw, symbol });
    }
  }

  await pLimit(toFetch.map(({ raw, symbol }) => async () => {
    try {
      const insRes = await finnhubGet(
        `https://finnhub.io/api/v1/stock/insider-transactions?symbol=${symbol}&from=${fromDate}&to=${toDate}&token=${KEY}`
      );
      const txns = insRes.data?.data || [];
      const data = buildInsiderSummary(symbol, txns);
      insiderCache[symbol] = { data, ts: now };
      insiders[raw] = data;
    } catch (_) { /* skip */ }
  }), 5);

  res.json({ success: true, insiders });
});

/** { SYMBOL: mean target in CAD } for the symbols analysts cover, from the same day-long cache. */
async function meanTargetsCAD(symbols) {
  const usdCad = await getUSDtoCADRate();
  const out = {};
  await pLimit(symbols.filter(s => !KNOWN_CRYPTOS.has(s.toUpperCase())).map(symbol => async () => {
    const data = await getTarget(symbol);
    const cad = data && withCAD(data, usdCad).targetMeanCAD;
    if (cad) out[symbol] = cad;
  }), 4);
  return out;
}

module.exports = router;
module.exports.meanTargetsCAD = meanTargetsCAD;
