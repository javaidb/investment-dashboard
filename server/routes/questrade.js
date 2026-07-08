const express = require('express');
const router = express.Router();
const questradeApi = require('../services/questrade-api');
const questradeSync = require('../services/questrade-sync');

// Re-runs the portfolio pipeline so freshly synced API trades flow into
// holdings, P&L and caches. Uses the same fake req/res pattern portfolio.js
// itself uses for internal reprocessing. Lazy require avoids a load cycle
// (portfolio.js requires questrade-sync at module load).
function triggerReprocess() {
  const { processUploadedFiles } = require('./portfolio');
  return new Promise((resolve) => {
    const fakeReq = { body: {} };
    const fakeRes = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(data) {
        resolve({
          triggered: true,
          statusCode: this.statusCode,
          message: data.message || data.error || 'Portfolio reprocessed'
        });
      }
    };
    processUploadedFiles(fakeReq, fakeRes).catch(error => {
      resolve({ triggered: true, statusCode: 500, message: error.message });
    });
  });
}

// Connection + sync state (does not call the Questrade API)
router.get('/status', (req, res) => {
  try {
    res.json({ success: true, ...questradeSync.getStatus() });
  } catch (error) {
    console.error('Questrade status error:', error);
    res.status(500).json({ error: 'Failed to get Questrade status' });
  }
});

// Connect / reconnect with a refresh token from the Questrade API centre.
// The token is exchanged immediately, which both validates it and rotates it.
router.post('/token', async (req, res) => {
  const { refreshToken } = req.body || {};
  if (!refreshToken || typeof refreshToken !== 'string' || !refreshToken.trim()) {
    return res.status(400).json({ error: 'refreshToken is required' });
  }

  try {
    await questradeApi.setRefreshToken(refreshToken);
    const accounts = await questradeApi.getAccounts();
    res.json({
      success: true,
      message: `Connected to Questrade (${accounts.length} account${accounts.length === 1 ? '' : 's'})`,
      accounts: accounts.map(a => ({ number: a.number, type: a.type, status: a.status }))
    });
  } catch (error) {
    console.error('Questrade token setup failed:', error.message);
    res.status(400).json({ error: error.message });
  }
});

// Fetch new activities from Questrade and reprocess the portfolio.
// Optional body: { startDate: '2026-01-01' } to force a wider re-fetch.
router.post('/sync', async (req, res) => {
  try {
    const result = await questradeSync.sync({ startDate: req.body?.startDate });

    let reprocess = { triggered: false };
    if (result.tradeRowsStored > 0 || req.body?.forceReprocess) {
      console.log('🔄 Questrade sync stored trades, reprocessing portfolio...');
      reprocess = await triggerReprocess();
    }

    res.json({ success: true, sync: result, reprocess });
  } catch (error) {
    console.error('❌ Questrade sync failed:', error.message);
    res.status(500).json({ error: error.message });
  }
});

// Used by the daily scheduler in index.js; silently no-ops when not connected
async function runScheduledSync() {
  if (!questradeApi.isConfigured()) {
    return;
  }
  try {
    console.log('⏰ Scheduled Questrade sync starting...');
    const result = await questradeSync.sync();
    if (result.tradeRowsStored > 0) {
      await triggerReprocess();
    }
    console.log(`✅ Scheduled Questrade sync done: ${result.tradeRowsStored} trade rows stored`);
  } catch (error) {
    console.error('❌ Scheduled Questrade sync failed:', error.message);
  }
}

module.exports = router;
module.exports.runScheduledSync = runScheduledSync;
