const fs = require('fs');
const path = require('path');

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
      for (const file of files) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(this.cacheDir, file), 'utf8'));
          const symbol = parsed.symbol || path.basename(file, '.json');
          const { symbol: _ignored, ...entry } = parsed;
          this.cache.set(symbol, entry);
        } catch (fileError) {
          console.warn(`⚠️ Skipping unreadable historical cache file ${file}:`, fileError.message);
        }
      }
      console.log(`📦 Loaded ${this.cache.size} historical cache entries from ${this.cacheDir}`);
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

  // Get all missing trading days between a start date and today
  getMissingTradingDays(lastDataDate) {
    const missingDays = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0); // Start of today
    
    if (!lastDataDate) {
      // No existing data, return empty array (will trigger full fetch)
      return [];
    }
    
    const startDate = new Date(lastDataDate);
    startDate.setDate(startDate.getDate() + 1); // Start from day after last data
    startDate.setHours(0, 0, 0, 0);
    
    // Find all working days between lastDataDate and today (inclusive)
    const currentDate = new Date(startDate);
    while (currentDate <= today) {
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
    const missingDays = this.getMissingTradingDays(lastDate);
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
    
    let data = cached.data;
    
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
    
    // Sort data by date (earliest first for consistency)
    data.sort((a, b) => new Date(a.date) - new Date(b.date));
    
    const updateStatus = this.needsUpdate(symbol);
    
    return {
      symbol,
      data,
      lastModified: cached.lastModified,
      filteredPeriod: period,
      totalDataPoints: cached.data ? cached.data.length : 0,
      filteredDataPoints: data.length,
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
      // Merge existing data with new data, avoiding duplicates
      const existingDates = new Set(existing.data.map(d => d.date));
      const uniqueNewData = newData.filter(d => !existingDates.has(d.date));
      
      combinedData = [...existing.data, ...uniqueNewData];
      console.log(`🔄 Incremental update for ${symbol}: added ${uniqueNewData.length} new data points`);
    } else {
      combinedData = newData;
      console.log(`🆕 Initial data for ${symbol}: ${newData.length} data points`);
    }

    // Sort by date to maintain chronological order
    combinedData.sort((a, b) => new Date(a.date) - new Date(b.date));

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

// Auto-refresh cache on startup (append-only, never delete)
setTimeout(async () => {
  try {
    // Check for stale cache entries and refresh them
    const stats = historicalDataCache.getStats();
    if (stats.needsUpdateCount > 0) {
      console.log(`🔄 Found ${stats.needsUpdateCount} historical cache entries needing updates, refreshing...`);

      // Import preloader dynamically to avoid circular dependency
      const historicalDataPreloader = require('./historical-data-preloader');
      const preloader = historicalDataPreloader;

      const result = await preloader.prePopulateHistoricalCache();
      if (result.success) {
        console.log(`✅ Historical cache startup refresh completed: ${result.symbolsProcessed} symbols processed in ${result.duration}ms`);
      } else {
        console.log(`⚠️ Historical cache startup refresh: ${result.message}`);
      }
    } else {
      console.log('✅ All historical cache entries are up to date, no startup refresh needed');
    }
  } catch (error) {
    console.warn('⚠️ Historical cache startup refresh failed:', error.message);
  }
}, 10000); // Wait 10 seconds after startup to allow server to fully initialize

module.exports = historicalDataCache;