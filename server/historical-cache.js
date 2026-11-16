const fs = require('fs');
const path = require('path');
const { lastSessionClose } = require('./utils/market-hours');

/**
 * A stored date reduced to the trading day it belongs to.
 *
 * Rows arrive as plain 'YYYY-MM-DD' from older writes and as full ISO
 * timestamps from newer ones. The fast path avoids constructing a Date for the
 * overwhelmingly common already-normalised case.
 */
function dayOfPoint(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString().split('T')[0];
}

/** One row per day, earliest first, later writes winning. Never mutates input. */
function dedupeByDay(points) {
  if (!Array.isArray(points)) return { rows: [], duplicatesRemoved: 0 };

  const byDay = new Map();
  let seen = 0;
  for (const point of points) {
    if (!point || point.date == null) continue;
    const day = dayOfPoint(point.date);
    if (!day) continue;
    seen++;
    byDay.set(day, point.date === day ? point : { ...point, date: day });
  }

  const rows = Array.from(byDay.values())
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { rows, duplicatesRemoved: seen - rows.length };
}

/** Local calendar day 'YYYY-MM-DD' of a stored row date or a Date. */
function dayKey(value) {
  if (value instanceof Date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return dayOfPoint(value);
}

/** Local midnight on a stored row's trading day (never UTC-shifted). */
function localDay(value) {
  const [y, m, d] = dayKey(value).split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** `lastModified` comes from getLocalTimestamp(): local wall-clock time with a 'Z' suffix. */
function parseLocalTimestamp(value) {
  if (!value) return null;
  const parsed = new Date(String(value).replace(/Z$/, ''));
  return isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * HistoricalDataCache - Append-Only Permanent Historical Price Data Storage
 *
 * CRITICAL DESIGN PRINCIPLES:
 *
 * 1. APPEND-ONLY: Historical data is NEVER deleted, only added to
 *    - Once price data is stored, it remains forever
 *    - New trading days are appended incrementally
 *    - No automatic cleanup or expiration of old data
 *
 * 2. FOR NEW ASSETS:
 *    - Detect that asset has no cache entry
 *    - Fetch complete historical data (maximum available period)
 *    - Store all historical data points
 *
 * 3. FOR EXISTING ASSETS:
 *    - Check last stored date in cache
 *    - Identify missing trading days (weekdays only)
 *    - Fetch and append only missing data points
 *    - Never refetch or overwrite existing data
 *
 * 4. CACHE STRUCTURE:
 *    {
 *      "SYMBOL": {
 *        "lastModified": "ISO timestamp",
 *        "data": [
 *          { "date": "YYYY-MM-DD", "open": X, "high": X, "low": X, "close": X, "volume": X },
 *          ...
 *        ],
 *        "earliestLoggedDate": "YYYY-MM-DD",
 *        "latestLoggedDate": "YYYY-MM-DD",
 *        "dateSpanDays": Number,
 *        "assetInfo": { ... }
 *      }
 *    }
 *
 * ⚠️ WARNING: Do NOT add methods that delete historical data based on age or any other criteria
 */
class HistoricalDataCache {
  constructor() {
    // One compact JSON file per symbol. The previous single-file store grew
    // past 100MB and was fully rewritten (pretty-printed, synchronously) on
    // every update; per-symbol files make each write proportional to one
    // symbol's history instead of the whole dataset.
    this.cacheDir = path.join(__dirname, 'data', 'cache', 'historical');
    this.legacyCacheFile = path.join(__dirname, 'data', 'cache', 'historical-cache.json');
    this.cache = new Map(); // Structure: symbol -> {lastModified, data: []}
    this.ensureCacheDirectory();
    this.loadCache();
  }

  // Ensure cache directory exists
  ensureCacheDirectory() {
    try {
      if (!fs.existsSync(this.cacheDir)) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        console.log(`📁 Created historical cache directory: ${this.cacheDir}`);
      }
    } catch (error) {
      console.warn('⚠️ Could not create historical cache directory:', error.message);
    }
  }

  // Filesystem-safe filename for a symbol (e.g. BTC-USD.json, XEQT.TO.json)
  fileForSymbol(symbol) {
    const safe = symbol.replace(/[^A-Za-z0-9._=-]/g, '_');
    return path.join(this.cacheDir, `${safe}.json`);
  }

  // One-time migration from the legacy monolithic JSON file. The original is
  // renamed (not deleted) so historical data is never lost; delete the
  // .migrated-backup file manually once satisfied.
  migrateLegacyCacheIfNeeded() {
    try {
      if (!fs.existsSync(this.legacyCacheFile)) return;

      const existing = fs.readdirSync(this.cacheDir).filter(f => f.endsWith('.json'));
      if (existing.length > 0) {
        console.warn(`⚠️ Legacy historical-cache.json still present but per-symbol cache already has ${existing.length} files - skipping migration (delete or move the legacy file to silence this)`);
        return;
      }

      console.log('🚚 Migrating legacy historical-cache.json to per-symbol files...');
      const started = Date.now();
      const cacheData = JSON.parse(fs.readFileSync(this.legacyCacheFile, 'utf8'));
      let migrated = 0;
      for (const [symbol, entry] of Object.entries(cacheData)) {
        this.writeSymbolFile(symbol, entry);
        migrated++;
      }
      const backupFile = `${this.legacyCacheFile}.migrated-backup`;
      fs.renameSync(this.legacyCacheFile, backupFile);
      console.log(`✅ Migrated ${migrated} symbols to ${this.cacheDir} in ${Date.now() - started}ms (legacy file kept as ${path.basename(backupFile)})`);
    } catch (error) {
      console.error('❌ Legacy historical cache migration failed:', error.message);
    }
  }

  // Load cache from per-symbol files on startup
  loadCache() {
    this.migrateLegacyCacheIfNeeded();
    try {
      const files = fs.readdirSync(this.cacheDir).filter(f => f.endsWith('.json'));
      const collapsed = [];
      for (const file of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(this.cacheDir, file), 'utf8'));
          const symbol = parsed.symbol || path.basename(file, '.json');
          const { symbol: _ignored, ...entry } = parsed;
          // Normalised on the way in, so `this.cache` never holds two rows for
          // one trading day. Done here rather than in `get` because many
          // callers reach into `.cache` directly.
          const { rows, duplicatesRemoved } = dedupeByDay(entry.data);
          entry.data = rows;
          if (duplicatesRemoved > 0) collapsed.push(`${symbol}×${duplicatesRemoved}`);
          this.cache.set(symbol, entry);
        } catch (fileError) {
          console.warn(`⚠️ Skipping unreadable historical cache file ${file}:`, fileError.message);
        }
      }
      console.log(`📦 Loaded ${this.cache.size} historical cache entries from ${this.cacheDir}`);
      if (collapsed.length > 0) {
        console.log(`🧹 Collapsed duplicate trading days in ${collapsed.length} symbols: ${collapsed.slice(0, 12).join(', ')}${collapsed.length > 12 ? ' …' : ''}`);
      }
    } catch (error) {
      console.warn('⚠️ Could not load historical cache:', error.message);
      this.cache = new Map();
    }
  }

  // Persist a single symbol's entry (compact JSON, atomic via temp + rename)
  writeSymbolFile(symbol, entry) {
    const file = this.fileForSymbol(symbol);
    const tmpFile = `${file}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify({ symbol, ...entry }));
    fs.renameSync(tmpFile, file);
  }

  // Save one symbol to its own file - never rewrites the whole dataset
  saveSymbol(symbol) {
    try {
      this.ensureCacheDirectory();
      const entry = this.cache.get(symbol);
      if (!entry) return;
      this.writeSymbolFile(symbol, entry);
    } catch (error) {
      console.error(`❌ Could not save historical cache for ${symbol}:`, error.message);
    }
  }

  // Check if a date is a working day (Monday-Friday)
  isWorkingDay(date) {
    const day = date.getDay();
    return day >= 1 && day <= 5; // Monday = 1, Friday = 5
  }

  /**
   * Trading days after the last cached day whose close should exist by now.
   *
   * Two bugs used to make every symbol look behind on every launch, so the whole
   * history set was refetched each time:
   *   - 'YYYY-MM-DD' parses as UTC midnight, which is the previous evening in
   *     Eastern time, so the last cached day itself came back as missing.
   *   - The window ran through today, but before 16:00 today has no close yet.
   * Days are now read as local calendar days and the window ends at the last
   * session that has actually closed (utils/market-hours lastSessionClose).
   */
  getMissingTradingDays(lastDataDate, through = lastSessionClose()) {
    const missingDays = [];
    const endDate = new Date(through);
    endDate.setHours(0, 0, 0, 0);

    if (!lastDataDate) {
      // No existing data, return empty array (will trigger full fetch)
      return [];
    }

    const startDate = localDay(lastDataDate);
    startDate.setDate(startDate.getDate() + 1); // Start from day after last data

    // Working days after the last cached day, through the last closed session
    const currentDate = new Date(startDate);
    while (currentDate <= endDate) {
      if (this.isWorkingDay(currentDate)) {
        missingDays.push(new Date(currentDate));
      }
      currentDate.setDate(currentDate.getDate() + 1);
    }
    
    return missingDays;
  }

  // Get the last working day before today (kept for compatibility)
  getLastWorkingDay() {
    const today = new Date();
    let lastWorkingDay = new Date(today);
    
    // If today is a working day, use today as the cutoff
    if (this.isWorkingDay(today)) {
      // Set to start of today to ensure cache updates on working days
      lastWorkingDay.setHours(0, 0, 0, 0);
      return lastWorkingDay;
    }
    
    // Otherwise, go back day by day until we find a working day
    lastWorkingDay.setDate(today.getDate() - 1);
    while (!this.isWorkingDay(lastWorkingDay)) {
      lastWorkingDay.setDate(lastWorkingDay.getDate() - 1);
    }
    
    // Set to end of that working day
    lastWorkingDay.setHours(23, 59, 59, 999);
    return lastWorkingDay;
  }

  // Parse date string to Date object
  parseDate(dateStr) {
    return new Date(dateStr);
  }

  // Format date for consistent storage
  formatDate(date) {
    return date.toISOString().split('T')[0]; // YYYY-MM-DD format
  }

  // Get local timestamp in ISO format
  getLocalTimestamp() {
    const now = new Date();
    const offset = now.getTimezoneOffset();
    const localTime = new Date(now.getTime() - (offset * 60 * 1000));
    return localTime.toISOString().slice(0, -1) + 'Z'; // Keep Z suffix for consistency
  }

  // Check if cached data needs update by finding missing trading days
  needsUpdate(symbol) {
    const cached = this.cache.get(symbol);
    
    if (!cached || !cached.data || cached.data.length === 0) {
      return { needsUpdate: true, lastDate: null, missingDays: [] }; // No cache data
    }
    
    // Get the last date in our data
    const sortedData = [...cached.data].sort((a, b) => new Date(b.date) - new Date(a.date));
    const lastDate = sortedData[0].date;

    // Find missing trading days since last data date
    const sessionClose = lastSessionClose();
    const missingDays = this.getMissingTradingDays(lastDate, sessionClose);

    // A bar for the last closed session that was written before its bell is an
    // intraday partial (Yahoo includes the live bar mid-session), not the
    // close — restate that day once the close exists
    if (missingDays.length === 0 && dayKey(lastDate) === dayKey(sessionClose)) {
      const written = parseLocalTimestamp(cached.lastModified);
      if (written && written < sessionClose) missingDays.push(localDay(lastDate));
    }

    const needsUpdate = missingDays.length > 0;
    
    return { 
      needsUpdate, 
      lastDate, 
      missingDays,
      daysMissing: missingDays.length
    };
  }

  // Get cached historical data with optional period filtering
  get(symbol, period = null) {
    const cached = this.cache.get(symbol);

    if (!cached || !cached.data) {
      return null;
    }

    // One row per trading day, before anything else looks at it.
    //
    // This store has been appended to for years and mixes date formats — plain
    // 'YYYY-MM-DD' from older writes, full ISO timestamps from newer ones — so
    // the same day can sit in it twice. Every caller that treats a row as a day
    // (moving averages, RSI, momentum, EMAs) then computes over a window
    // shorter than it believes: TNZ.TO carried 78 duplicates in a single year,
    // which dragged its "200-day" average across only 122 real ones and put it
    // above the current price.
    //
    // Later writes win, and the returned rows are copies — `get` used to sort
    // the cached array in place.
    const { rows, duplicatesRemoved } = dedupeByDay(cached.data);
    let data = rows;

    // Filter data to requested period if specified
    if (period && Array.isArray(data)) {
      const periodDays = {
        '1m': 30,
        '3m': 90,
        '6m': 180,
        '1y': 365,
        'max': null // Return all data
      };

      const requestedDays = periodDays[period];
      if (requestedDays) {
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - requestedDays);

        data = data.filter(point => new Date(point.date) >= cutoffDate);
      }
    }

    const updateStatus = this.needsUpdate(symbol);

    return {
      symbol,
      data,
      lastModified: cached.lastModified,
      filteredPeriod: period,
      totalDataPoints: rows.length,
      filteredDataPoints: data.length,
      duplicatesRemoved,
      needsUpdate: updateStatus.needsUpdate,
      lastDate: updateStatus.lastDate
    };
  }

  // Calculate date metadata for cache entry
  calculateDateMetadata(data) {
    if (!Array.isArray(data) || data.length === 0) {
      return {
        earliestLoggedDate: null,
        latestLoggedDate: null,
        dateSpanDays: 0
      };
    }

    const dates = data.map(d => new Date(d.date)).filter(d => !isNaN(d));
    if (dates.length === 0) {
      return {
        earliestLoggedDate: null,
        latestLoggedDate: null,
        dateSpanDays: 0
      };
    }

    dates.sort((a, b) => a - b);
    const earliest = dates[0];
    const latest = dates[dates.length - 1];
    const spanMs = latest - earliest;
    const spanDays = Math.floor(spanMs / (1000 * 60 * 60 * 24));

    return {
      earliestLoggedDate: earliest.toISOString().split('T')[0],
      latestLoggedDate: latest.toISOString().split('T')[0],
      dateSpanDays: spanDays
    };
  }

  // Set complete historical data in cache (replaces existing data)
  set(symbol, data, metadata = null) {
    const dataArray = Array.isArray(data) ? data : (data.data || []);
    const dateMetadata = this.calculateDateMetadata(dataArray);
    
    const cacheEntry = {
      lastModified: this.getLocalTimestamp(),
      data: dataArray,
      ...dateMetadata
    };

    // Add asset metadata if provided
    if (metadata) {
      cacheEntry.assetInfo = {
        name: metadata.longName || metadata.shortName || symbol,
        symbol: metadata.symbol || symbol,
        instrumentType: metadata.instrumentType || 'UNKNOWN',
        currency: metadata.currency || 'USD',
        exchange: metadata.exchangeName || metadata.fullExchangeName || 'UNKNOWN'
      };
    }

    this.cache.set(symbol, cacheEntry);
    this.saveSymbol(symbol);

    const dataPoints = cacheEntry.data.length;
    const assetName = metadata?.longName ? ` (${metadata.longName})` : '';
    const spanInfo = dateMetadata.dateSpanDays > 0 ? ` (${dateMetadata.dateSpanDays} days span)` : '';
    console.log(`💾 Cached complete historical data for ${symbol}${assetName}: ${dataPoints} data points${spanInfo}`);
  }

  // Update cache with incremental data (merges with existing)
  updateIncremental(symbol, newData) {
    if (!newData || !Array.isArray(newData) || newData.length === 0) {
      console.log(`⚠️ Skipping incremental cache update for ${symbol}: no valid data`);
      return;
    }

    const existing = this.cache.get(symbol);
    let combinedData = [];

    if (existing && existing.data) {
      /**
       * This is where the duplicates came from. The old guard was a Set of raw
       * `date` strings, so '2026-08-05' and '2026-08-05T09:30:00.000Z' read as
       * two different days and both got stored — TNZ.TO accumulated 78 of them
       * in a year. Matching on the normalised day fixes it at the source.
       *
       * A same-day row now updates rather than being skipped, which is the
       * right way round: a later write for a day is a fresher close, not a
       * second day. Nothing is dropped that is not a restatement of a day the
       * cache already had.
       */
      const before = existing.data.length;
      combinedData = dedupeByDay([...existing.data, ...newData]).rows;
      console.log(`🔄 Incremental update for ${symbol}: added ${combinedData.length - before} new data points`);
    } else {
      combinedData = dedupeByDay(newData).rows;
      console.log(`🆕 Initial data for ${symbol}: ${combinedData.length} data points`);
    }

    // Calculate date metadata
    const dateMetadata = this.calculateDateMetadata(combinedData);

    const cacheEntry = {
      lastModified: this.getLocalTimestamp(),
      data: combinedData,
      ...dateMetadata
    };

    // Preserve existing asset info if available
    if (existing && existing.assetInfo) {
      cacheEntry.assetInfo = existing.assetInfo;
    }

    this.cache.set(symbol, cacheEntry);
    this.saveSymbol(symbol);

    const spanInfo = dateMetadata.dateSpanDays > 0 ? ` (${dateMetadata.dateSpanDays} days span)` : '';
    console.log(`💾 Updated cache for ${symbol}: ${combinedData.length} total data points${spanInfo}`);
  }

  // Get all cached symbols
  getAllSymbols() {
    return Array.from(this.cache.keys());
  }

  // DEPRECATED: Historical data should NEVER be deleted based on age
  // Historical cache is append-only and permanent by design
  // This method is kept for backwards compatibility but does nothing
  clearOldEntries(daysOld = 30) {
    console.warn(`⚠️ clearOldEntries() called but ignored - historical data is permanent and should never be auto-deleted`);
    return 0;
  }

  // Manual cleanup method (removes all entries)
  // ⚠️ WARNING: This permanently deletes ALL historical data!
  // Historical data is append-only and should NEVER be deleted except in emergencies
  // Only use this for debugging or if the cache is corrupted
  clearAll() {
    const count = this.cache.size;
    console.warn(`🚨 WARNING: About to delete ALL ${count} historical cache entries - this is PERMANENT!`);
    for (const symbol of this.cache.keys()) {
      try {
        fs.unlinkSync(this.fileForSymbol(symbol));
      } catch (error) {
        console.warn(`⚠️ Could not delete cache file for ${symbol}:`, error.message);
      }
    }
    this.cache.clear();
    console.log(`🧹 Manually cleared ${count} historical cache entries`);
    return count;
  }

  // Get cache statistics
  getStats() {
    const stats = {
      totalSymbols: this.cache.size,
      cacheFile: this.cacheDir, // kept under the old key for API compatibility
      cacheDir: this.cacheDir,
      storage: 'per-symbol files',
      symbols: {},
      needsUpdateCount: 0,
      totalDataPoints: 0
    };

    // Analyze each symbol
    for (const [symbol, value] of this.cache.entries()) {
      const updateStatus = this.needsUpdate(symbol);
      const dataPoints = Array.isArray(value.data) ? value.data.length : 0;
      
      // Get date range
      let dateRange = null;
      if (value.data && value.data.length > 0) {
        const sortedDates = value.data.map(d => d.date).sort();
        dateRange = {
          earliest: sortedDates[0],
          latest: sortedDates[sortedDates.length - 1]
        };
      }
      
      stats.symbols[symbol] = {
        lastModified: value.lastModified,
        dataPoints,
        dateRange,
        earliestLoggedDate: value.earliestLoggedDate,
        latestLoggedDate: value.latestLoggedDate,
        dateSpanDays: value.dateSpanDays,
        needsUpdate: updateStatus.needsUpdate,
        lastDate: updateStatus.lastDate,
        missingDays: updateStatus.missingDays || [],
        daysMissing: updateStatus.daysMissing || 0,
        assetInfo: value.assetInfo
      };
      
      if (updateStatus.needsUpdate) {
        stats.needsUpdateCount++;
      }
      
      stats.totalDataPoints += dataPoints;
    }

    return stats;
  }
}

// Create singleton instance
const historicalDataCache = new HistoricalDataCache();

// Startup refresh lives in startup-preload.js (ordered: portfolio assets
// first, then the long tail), run by index.js and scripts/boot-sync.js.


module.exports = historicalDataCache;