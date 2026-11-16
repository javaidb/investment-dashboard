/**
 * Headless boot sync — refreshes the dashboard's data without launching it.
 *
 * Runs the same work the UI triggers, in dependency order:
 *   1. Questrade "Sync Now" (Upload view) — pull new activities, reprocess portfolio
 *   2. Current prices for holdings + custom watchlist (the launch price refresh)
 *   3. Historical prices → portfolio value → daily P&L catch-up (startup preload)
 *   4. Market page "Refresh prices" — top up sector ETFs and categorized stocks
 *
 * Every step writes the same cache files the server reads, so the next
 * dashboard launch starts current. Intended for a Windows logon task
 * (see install-boot-sync.ps1), but runnable by hand:
 *
 *   node server/scripts/boot-sync.js [--full] [--skip-questrade] [--skip-market]
 *
 *   --full            also backfill the screener/watchlist long tail (slow)
 *   --skip-questrade  skip step 1
 *   --skip-market     skip step 4
 */
const path = require('path');
const fs = require('fs');
const net = require('net');
const dns = require('dns').promises;

const SERVER_DIR = path.join(__dirname, '..');
require('dotenv').config({ path: path.join(SERVER_DIR, '.env') });

// Must be set before any cache module loads — suppresses their self-started preloads
process.env.DASHBOARD_HEADLESS = '1';

const args = new Set(process.argv.slice(2));
const PORT = Number(process.env.PORT) || 5000;
const PORTFOLIO_FILE = path.join(SERVER_DIR, 'data/cache', 'portfolios.json');

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

// The running server holds every cache in memory and rewrites the files on its
// own schedule; writing them from a second process would be clobbered (or
// clobber it). If the dashboard is up it already refreshes itself — stand down.
function serverIsRunning() {
  return new Promise((resolve) => {
    const socket = net.connect({ port: PORT, host: '127.0.0.1' });
    socket.setTimeout(1500);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(false));
  });
}

// At logon the network adapter can lag the task by a minute or more
async function waitForNetwork(timeoutMs = 3 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await dns.lookup('query1.finance.yahoo.com');
      return true;
    } catch {
      await new Promise(r => setTimeout(r, 5000));
    }
  }
  return false;
}

function mostRecentHoldings() {
  if (!fs.existsSync(PORTFOLIO_FILE)) return null;
  const portfolios = Object.values(JSON.parse(fs.readFileSync(PORTFOLIO_FILE, 'utf8')));
  if (portfolios.length === 0) return null;
  const stamp = (p) => new Date(p.fileMetadata?.processedAt || p.portfolio?.createdAt || p.createdAt || 0);
  const latest = portfolios.reduce((a, b) => (stamp(b) > stamp(a) ? b : a));
  const portfolio = latest.portfolio || latest;
  return Array.isArray(portfolio.holdings) ? portfolio.holdings : null;
}

async function step(name, fn) {
  const started = Date.now();
  log(`▶ ${name}`);
  try {
    await fn();
    log(`✔ ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    return true;
  } catch (error) {
    log(`✖ ${name} failed: ${error.message}`);
    return false;
  }
}

async function main() {
  log('Boot sync starting');

  if (await serverIsRunning()) {
    log(`Dashboard server already listening on port ${PORT} — it refreshes its own data, nothing to do`);
    return 0;
  }
  if (!(await waitForNetwork())) {
    log('No network after 3 minutes — giving up');
    return 1;
  }

  let failures = 0;

  if (!args.has('--skip-questrade')) {
    const ok = await step('Questrade sync', async () => {
      const questradeApi = require('../services/questrade-api');
      if (!questradeApi.isConfigured()) {
        log('  Questrade not connected — skipping');
        return;
      }
      const questradeSync = require('../services/questrade-sync');
      const result = await questradeSync.sync();
      log(`  ${result.newTrades} new, ${result.removedTrades} removed (${result.tradeRowsStored} in the re-checked window)`);
      // reprocessPending also covers trades stored by an earlier sync whose
      // reprocess failed or was interrupted
      if (!result.reprocessPending) {
        log('  Portfolio already current — no reprocess needed');
        return;
      }
      const { processUploadedFilesCore } = require('../routes/portfolio');
      const reprocess = await processUploadedFilesCore();
      if (reprocess.statusCode !== 200) {
        throw new Error(`reprocess returned ${reprocess.statusCode}: ${reprocess.body.error || reprocess.body.message}`);
      }
      log('  Portfolio reprocessed');
    });
    if (!ok) failures++;
  }

  if (!(await step('Current prices (holdings + watchlist)', async () => {
    const holdings = mostRecentHoldings();
    if (!holdings) {
      log('  No portfolio holdings found — skipping');
      return;
    }
    const { cacheStockPricesFromHoldings } = require('../routes/portfolio');
    const watchlistCache = require('../watchlist-cache');
    // Same freshness rule as dashboard launch: live prices under an hour old are reused
    await cacheStockPricesFromHoldings(holdings, { maxAgeMs: 60 * 60 * 1000 });
    watchlistCache.updateFromHoldings(holdings);
  }))) failures++;

  if (!(await step('Historical prices, portfolio value, daily P&L', async () => {
    const { runStartupPreload } = require('../startup-preload');
    await runStartupPreload({ includeLongTail: args.has('--full') });
  }))) failures++;

  if (!args.has('--skip-market')) {
    if (!(await step('Market sector price top-up', async () => {
      const { runSectorRefresh } = require('../routes/market');
      await runSectorRefresh(false, 'all');
    }))) failures++;
  }

  log(failures ? `Boot sync finished with ${failures} failed step(s)` : 'Boot sync finished');
  return failures ? 1 : 0;
}

main()
  .then((code) => process.exit(code)) // exit handlers flush the debounced cache writes
  .catch((error) => {
    log(`Boot sync crashed: ${error.stack || error.message}`);
    process.exit(1);
  });
