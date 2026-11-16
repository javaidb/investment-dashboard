const fs = require('fs');
const path = require('path');
const questradeApi = require('./questrade-api');

// Syncs trade activities from the Questrade API into a local store.
// Rows are stored in the SAME shape as rows parsed from Questrade CSV
// exports ('Activity Type', 'Transaction Date', 'Action', ...), so the
// portfolio pipeline can feed them through processQuestradeRow() exactly
// like an uploaded file. Manual CSVs remain the source of truth for
// history up to their coverage boundary; API rows only count after it.
const DATA_DIR = path.join(__dirname, '../data/questrade');
const STORE_FILE = path.join(DATA_DIR, 'api-trades.json');
const UPLOADS_QUESTRADE_DIR = path.join(__dirname, '../uploads/questrade');

// Re-fetch the last 7 days on every sync: an activity is indexed by its
// settlement/transaction date, so a trade executed near the previous sync
// boundary can appear in the feed a few days later.
const OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;
// Questrade only serves ~16 months of account history
const MAX_HISTORY_MS = 480 * 24 * 60 * 60 * 1000;

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// Local-date day string ("2026-07-03") - toISOString() would shift the day
// across the UTC boundary for local-midnight dates
function toDayString(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function loadStore() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    }
  } catch (error) {
    console.warn('⚠️ Could not read Questrade API trade store:', error.message);
  }
  return { lastSyncedAt: null, accounts: {}, rows: [] };
}

function saveStore(store) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2));
}

function getRows() {
  return loadStore().rows || [];
}

// Parses Questrade CSV export filenames like
// "Activities_for_08Aug2025_to_07Nov2025.csv" and returns the end of the
// latest covered day, i.e. the boundary after which API trades may count.
function computeCsvBoundary(fileNames) {
  let boundary = null;
  for (const name of fileNames || []) {
    const match = name.match(/_to_(\d{1,2})([A-Za-z]{3})(\d{4})/);
    if (!match) continue;
    const month = MONTHS[match[2].toLowerCase()];
    if (month === undefined) continue;
    const endOfDay = new Date(parseInt(match[3]), month, parseInt(match[1]), 23, 59, 59, 999);
    if (!isNaN(endOfDay.getTime()) && (!boundary || endOfDay > boundary)) {
      boundary = endOfDay;
    }
  }
  return boundary;
}

function defaultCsvBoundary() {
  try {
    if (fs.existsSync(UPLOADS_QUESTRADE_DIR)) {
      const files = fs.readdirSync(UPLOADS_QUESTRADE_DIR).filter(f => f.toLowerCase().endsWith('.csv'));
      return computeCsvBoundary(files);
    }
  } catch (error) {
    console.warn('⚠️ Could not scan questrade uploads for boundary:', error.message);
  }
  return null;
}

function activityTradeDate(activity) {
  const raw = activity.tradeDate || activity.transactionDate || '';
  return raw.slice(0, 10); // "2026-07-03"
}

// Builds a row identical in shape to a parsed Questrade CSV row so
// processQuestradeRow() in routes/portfolio.js handles both sources.
// _id/_account are sync metadata, ignored by the parser.
function activityToRow(activity, account, occurrence) {
  const date = activityTradeDate(activity);
  const quantity = Math.abs(activity.quantity);
  return {
    'Activity Type': 'Trades',
    'Transaction Date': date,
    'Action': activity.action,
    'Symbol': activity.symbol,
    'Quantity': String(quantity),
    'Price': String(activity.price),
    'Currency': activity.currency,
    'Account Type': account.type,
    '_id': `${account.number}-${date}-${activity.symbol}-${activity.action.toLowerCase()}-${quantity}-${activity.price}-${occurrence}`,
    '_account': String(account.number)
  };
}

async function sync(options = {}) {
  const store = loadStore();
  const now = new Date();
  const csvBoundary = defaultCsvBoundary();
  const accounts = await questradeApi.getAccounts();
  const activeAccounts = accounts.filter(a => a.status === 'Active');

  console.log(`🔄 Questrade sync: ${activeAccounts.length} active accounts` +
    (csvBoundary ? `, CSV coverage until ${csvBoundary.toISOString().slice(0, 10)}` : ''));

  // tradeRowsStored counts every trade in the re-fetched window (the 7-day
  // overlap re-delivers the same trades each sync); newTrades/removedTrades
  // are the actual difference from what was stored, which is what decides
  // whether the portfolio needs reprocessing.
  const summary = { accounts: [], activitiesFetched: 0, tradeRowsStored: 0, newTrades: 0, removedTrades: 0 };

  for (const account of activeAccounts) {
    const accountKey = String(account.number);
    const previous = store.accounts[accountKey];

    let start;
    if (options.startDate) {
      start = new Date(options.startDate);
    } else if (previous && previous.coveredUntil) {
      start = new Date(new Date(previous.coveredUntil).getTime() - OVERLAP_MS);
    } else if (csvBoundary) {
      // First sync: begin right after the manual CSV exports leave off
      start = new Date(csvBoundary.getTime() + 1);
    } else {
      start = new Date(now.getTime() - MAX_HISTORY_MS);
    }
    start.setHours(0, 0, 0, 0);
    if (start >= now) {
      start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      start.setHours(0, 0, 0, 0);
    }

    const activities = await questradeApi.getActivities(account.number, start, now);
    const startDay = toDayString(start);
    const tradeActivities = activities.filter(a =>
      a.type === 'Trades' &&
      a.symbol &&
      ['buy', 'sell'].includes((a.action || '').toLowerCase()) &&
      activityTradeDate(a) >= startDay
    );

    // Occurrence counter keeps IDs unique when identical trades land on the
    // same day, and stable across re-fetches of the same window
    const occurrenceCounter = new Map();
    const newRows = tradeActivities.map(activity => {
      const baseKey = `${account.number}-${activityTradeDate(activity)}-${activity.symbol}-${activity.action.toLowerCase()}-${Math.abs(activity.quantity)}-${activity.price}`;
      const occurrence = occurrenceCounter.get(baseKey) || 0;
      occurrenceCounter.set(baseKey, occurrence + 1);
      return activityToRow(activity, account, occurrence);
    });

    // The fetch is authoritative for [start, now] - replace that window
    const inWindow = (row) => row._account === accountKey && row['Transaction Date'] >= startDay;
    const previousIds = new Set(store.rows.filter(inWindow).map(row => row._id));
    const fetchedIds = new Set(newRows.map(row => row._id));
    const added = newRows.filter(row => !previousIds.has(row._id)).length;
    const removed = [...previousIds].filter(id => !fetchedIds.has(id)).length;
    store.rows = store.rows.filter(row => !inWindow(row));
    store.rows.push(...newRows);
    store.accounts[accountKey] = {
      type: account.type,
      coveredUntil: now.toISOString()
    };

    console.log(`   ✓ Account ${accountKey} (${account.type}): ${activities.length} activities, ${newRows.length} trades since ${startDay} (${added} new, ${removed} removed)`);
    summary.accounts.push({
      number: accountKey,
      type: account.type,
      activitiesFetched: activities.length,
      tradeRows: newRows.length,
      newTrades: added,
      removedTrades: removed,
      fetchedFrom: startDay
    });
    summary.activitiesFetched += activities.length;
    summary.tradeRowsStored += newRows.length;
    summary.newTrades += added;
    summary.removedTrades += removed;
  }

  // Stays set until a reprocess succeeds (markReprocessed), so trades stored by
  // a sync whose reprocess failed or was interrupted still get merged next time
  if (summary.newTrades > 0 || summary.removedTrades > 0) {
    store.reprocessPending = true;
  }

  store.rows.sort((a, b) => new Date(a['Transaction Date']) - new Date(b['Transaction Date']));
  store.lastSyncedAt = now.toISOString();
  saveStore(store);

  return {
    ...summary,
    totalRowsInStore: store.rows.length,
    lastSyncedAt: store.lastSyncedAt,
    reprocessPending: !!store.reprocessPending,
    csvBoundary: csvBoundary ? csvBoundary.toISOString() : null
  };
}

// Called after the portfolio pipeline has merged the stored API rows
function markReprocessed() {
  const store = loadStore();
  if (!store.reprocessPending) return;
  store.reprocessPending = false;
  saveStore(store);
}

function getStatus() {
  const store = loadStore();
  const csvBoundary = defaultCsvBoundary();
  return {
    ...questradeApi.getTokenInfo(),
    lastSyncedAt: store.lastSyncedAt,
    accounts: store.accounts,
    apiTradeRows: (store.rows || []).length,
    csvBoundary: csvBoundary ? csvBoundary.toISOString() : null
  };
}

module.exports = {
  sync,
  getRows,
  getStatus,
  markReprocessed,
  computeCsvBoundary,
  toDayString
};
