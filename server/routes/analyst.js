const express = require('express');
const axios = require('axios');
const router = express.Router();

const KNOWN_CRYPTOS = new Set(['BTC','ETH','ADA','SOL','DOT','LINK','UNI','MATIC','AVAX','ATOM','LTC','BCH','XRP','DOGE','SHIB','TRX','ETC','FIL','NEAR','ALGO','TRUMP']);

const priceTargetCache = {};
const insiderCache = {};
const PT_TTL  = 24 * 60 * 60 * 1000;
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

// GET /api/analyst/price-target/:symbol
router.get('/price-target/:symbol', async (req, res) => {
  const raw = req.params.symbol;
  const symbol = raw.replace(/\.(TO|V|CN)$/i, '');

  if (KNOWN_CRYPTOS.has(symbol.toUpperCase())) {
    return res.json({ success: true, symbol, priceTarget: null, message: 'Crypto — no analyst targets' });
  }

  const now = Date.now();
  if (priceTargetCache[symbol] && now - priceTargetCache[symbol].ts < PT_TTL) {
    return res.json({ success: true, ...priceTargetCache[symbol].data, cached: true });
  }

  const KEY = process.env.FINNHUB_API_KEY;
  if (!KEY) return res.json({ success: false, error: 'FINNHUB_API_KEY not set' });

  try {
    const ptRes = await finnhubGet(`https://finnhub.io/api/v1/stock/price-target?symbol=${symbol}&token=${KEY}`);
    const d = ptRes.data || {};
    const data = {
      symbol,
      targetMean: d.targetMean > 0 ? d.targetMean : null,
      targetHigh: d.targetHigh > 0 ? d.targetHigh : null,
      targetLow: d.targetLow > 0 ? d.targetLow : null,
      lastUpdated: d.lastUpdated || null,
      analystCount: d.numberOfAnalysts || null,
    };
    priceTargetCache[symbol] = { data, ts: now };
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/analyst/price-targets/batch
// Fetches up to 5 symbols in parallel to keep total time low.
router.post('/price-targets/batch', async (req, res) => {
  const rawSymbols = (req.body?.symbols || [])
    .filter(s => !KNOWN_CRYPTOS.has(s.replace(/\.(TO|V|CN)$/i, '').toUpperCase()));

  const KEY = process.env.FINNHUB_API_KEY;
  if (!KEY) return res.json({ success: false, error: 'FINNHUB_API_KEY not set', targets: {} });

  const now = Date.now();
  const targets = {};

  // Separate symbols into cached vs needs-fetch
  const toFetch = [];
  for (const raw of rawSymbols) {
    const symbol = raw.replace(/\.(TO|V|CN)$/i, '');
    if (priceTargetCache[symbol] && now - priceTargetCache[symbol].ts < PT_TTL) {
      targets[raw] = priceTargetCache[symbol].data;
    } else {
      toFetch.push({ raw, symbol });
    }
  }

  // Fetch uncached symbols in parallel (5 at a time)
  await pLimit(toFetch.map(({ raw, symbol }) => async () => {
    try {
      const ptRes = await finnhubGet(
        `https://finnhub.io/api/v1/stock/price-target?symbol=${symbol}&token=${KEY}`
      );
      const d = ptRes.data || {};
      const data = {
        symbol,
        targetMean: d.targetMean > 0 ? d.targetMean : null,
        targetHigh: d.targetHigh > 0 ? d.targetHigh : null,
        targetLow: d.targetLow > 0 ? d.targetLow : null,
        lastUpdated: d.lastUpdated || null,
        analystCount: d.numberOfAnalysts || null,
      };
      priceTargetCache[symbol] = { data, ts: now };
      // Only include in response if there's actual coverage
      if (data.targetMean !== null) targets[raw] = data;
    } catch (_) { /* skip */ }
  }), 5);

  res.json({ success: true, targets });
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

module.exports = router;
