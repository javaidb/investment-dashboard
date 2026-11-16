const crypto = require('crypto');
const pnlCache = require('./pnl-cache');
const historicalDataCache = require('./historical-cache');
const { getDailyRates, needsUsdToCadConversion } = require('./utils/currency');
const { orderDayTrades, QUANTITY_EPSILON } = require('./utils/trade-order');

// Bumped whenever the calculation method changes so cached results computed
// with the old method are fully recalculated (the fingerprint otherwise only
// reflects the trade set).
const CALC_METHOD_VERSION = 2;

/**
 * PnLCalculator - Calculate daily P&L for portfolio assets
 *
 * This module processes portfolio trades and calculates daily P&L
 * by combining transaction history with historical price data.
 */
class PnLCalculator {
  /**
   * Build the day-keyed transaction timeline shared by every calculation:
   * transactions bucketed by date, ordered within each day, and tagged with
   * the position epoch whose average cost applies to them.
   *
   * Same-day ordering: trade sources only carry dates, so use the shared
   * rule from utils/trade-order.js — sells first when they fit the shares
   * held at day start (close-then-reopen), buys first otherwise (day trade).
   *
   * Epochs: fully selling out and later rebuying starts a new epoch. The
   * average cost applied to sells and to remaining capital is the average
   * of all buys WITHIN the current epoch (matches the breakdown tab, which
   * resets its buy accumulators on full sell-out). Within an epoch the
   * average is fixed and retroactive.
   *
   * @param {string} symbol - Asset symbol
   * @param {Array} sortedTrades - Trades for this symbol, earliest first
   * @param {Object} assetInfo - Asset metadata (type, currency)
   * @param {Function} tradeAmountCAD - Converts a trade's total to CAD
   * @returns {{ transactionMap: Map, epochs: Array }}
   */
  buildTransactionTimeline(symbol, sortedTrades, assetInfo, tradeAmountCAD) {
    const transactionMap = new Map();
    sortedTrades.forEach((trade, tradeIndex) => {
      let tradeDate = new Date(trade.date);
      let dateStr = tradeDate.toISOString().split('T')[0];

      // For stocks, move weekend transactions to next Monday
      if (assetInfo.type === 's') {
        const dayOfWeek = tradeDate.getUTCDay();
        if (dayOfWeek === 0) { // Sunday -> Monday
          tradeDate.setUTCDate(tradeDate.getUTCDate() + 1);
          const newDateStr = tradeDate.toISOString().split('T')[0];
          console.warn(`⚠️ ${symbol}: Moving Sunday transaction from ${dateStr} to Monday ${newDateStr}`);
          dateStr = newDateStr;
        } else if (dayOfWeek === 6) { // Saturday -> Monday
          tradeDate.setUTCDate(tradeDate.getUTCDate() + 2);
          const newDateStr = tradeDate.toISOString().split('T')[0];
          console.warn(`⚠️ ${symbol}: Moving Saturday transaction from ${dateStr} to Monday ${newDateStr}`);
          dateStr = newDateStr;
        }
      }

      if (!transactionMap.has(dateStr)) {
        transactionMap.set(dateStr, []);
      }
      transactionMap.get(dateStr).push({
        action: trade.action,
        quantity: trade.quantity,
        timestamp: new Date(trade.date).getTime(), // Keep timestamp for sorting
        price: trade.price,
        total: trade.total,
        totalCAD: tradeAmountCAD(trade), // Converted at the trade date's FX rate
        time: trade.date,
        tradeIndex // Position in sortedTrades, so callers can map results back
      });
    });

    const epochs = [{ buyAmount: 0, buyShares: 0 }];
    let epochShares = 0;
    for (const day of [...transactionMap.keys()].sort()) {
      const dayTxs = transactionMap.get(day);
      dayTxs.sort((a, b) => a.timestamp - b.timestamp);
      const ordered = orderDayTrades(dayTxs, epochShares);
      transactionMap.set(day, ordered);

      for (const tx of ordered) {
        if (tx.action === 'buy') {
          if (epochShares <= QUANTITY_EPSILON && epochs[epochs.length - 1].buyShares > 0) {
            epochs.push({ buyAmount: 0, buyShares: 0 }); // rebuy after full sell-out
          }
          const epoch = epochs[epochs.length - 1];
          epoch.buyAmount += tx.totalCAD;
          epoch.buyShares += tx.quantity;
          epochShares += tx.quantity;
          tx.epochIndex = epochs.length - 1;
        } else if (tx.action === 'sell') {
          tx.epochIndex = epochs.length - 1;
          epochShares -= tx.quantity;
          if (epochShares < QUANTITY_EPSILON) epochShares = 0;
        }
      }
    }
    epochs.forEach(epoch => {
      epoch.averagePrice = epoch.buyShares > 0 ? epoch.buyAmount / epoch.buyShares : 0;
    });

    return { transactionMap, epochs };
  }

  /**
   * Calculate the realized P&L booked by each individual sell, plus the
   * running total realized across sells, using the same epoch average cost
   * basis as calculateDailyPnL (all amounts in CAD at the trade date's rate).
   *
   * @param {string} symbol - Asset symbol
   * @param {Array} trades - Array of trades for this symbol
   * @param {Object} assetInfo - Asset metadata (type, currency)
   * @returns {Array} One entry per trade, earliest first, with realized P&L fields
   */
  async calculateTradeRealizedPnL(symbol, trades, assetInfo = {}) {
    if (!trades || trades.length === 0) return [];

    const sortedTrades = [...trades].sort((a, b) => new Date(a.date) - new Date(b.date));
    const firstTradeDate = new Date(sortedTrades[0].date);
    firstTradeDate.setHours(0, 0, 0, 0);

    // Only trade amounts are needed here (no price history), so rates are
    // only required when some trade settled in USD
    let fxRates = null;
    if (sortedTrades.some(t => t.currency === 'USD')) {
      fxRates = await getDailyRates(firstTradeDate);
    }

    const tradeAmountCAD = (trade) => {
      if (trade.currency !== 'USD') return trade.total;
      const tradeDateStr = new Date(trade.date).toISOString().split('T')[0];
      return trade.total * fxRates.get(tradeDateStr);
    };

    const { transactionMap, epochs } = this.buildTransactionTimeline(symbol, sortedTrades, assetInfo, tradeAmountCAD);

    const results = new Array(sortedTrades.length).fill(null);
    let cumulativeRealizedPnL = 0;
    // Rolling average cost per share, tracked exactly as calculateDailyPnL
    // does: buys move it, sells leave it unchanged (they remove shares at
    // the current average)
    let totalShares = 0;
    let rollingCostBasis = 0;

    for (const day of [...transactionMap.keys()].sort()) {
      for (const tx of transactionMap.get(day)) {
        const trade = sortedTrades[tx.tradeIndex];
        const base = {
          ...trade,
          totalCAD: tx.totalCAD,
          realizedPnL: null,
          realizedPnLPercent: null,
          costOfSoldShares: null,
          epochAvgCost: epochs[tx.epochIndex].averagePrice,
          cumulativeRealizedPnL
        };

        if (tx.action === 'buy') {
          totalShares += tx.quantity;
          rollingCostBasis += tx.totalCAD;
        } else if (tx.action === 'sell') {
          // Cost_Sold = Units_Sold × EpochAvg, Realized = Proceeds − Cost_Sold
          const epochAvgCost = epochs[tx.epochIndex].averagePrice;
          const costOfSoldShares = tx.quantity * epochAvgCost;
          const realizedPnL = tx.totalCAD - costOfSoldShares;
          cumulativeRealizedPnL += realizedPnL;

          const avgPriceAtSale = totalShares > 0 ? rollingCostBasis / totalShares : 0;
          totalShares -= tx.quantity;
          rollingCostBasis -= tx.quantity * avgPriceAtSale;
          if (totalShares < QUANTITY_EPSILON) {
            totalShares = 0;
            rollingCostBasis = 0; // Fully sold out: clear float dust
          }

          base.realizedPnL = realizedPnL;
          base.realizedPnLPercent = costOfSoldShares > 0 ? (realizedPnL / costOfSoldShares) * 100 : null;
          base.costOfSoldShares = costOfSoldShares;
          base.cumulativeRealizedPnL = cumulativeRealizedPnL;
        }

        // Position after this trade
        base.sharesAfter = totalShares;
        base.avgCostAfter = totalShares > 0 ? rollingCostBasis / totalShares : 0;

        results[tx.tradeIndex] = base;
      }
    }

    return results.filter(Boolean);
  }

  /**
   * Calculate daily PnL for a single asset from trades
   * @param {string} symbol - Asset symbol
   * @param {Array} trades - Array of trades for this symbol
   * @param {Object} assetInfo - Asset metadata (type, currency)
   * @returns {Array} Daily PnL records
   */
  async calculateDailyPnL(symbol, trades, assetInfo = {}) {
    if (!trades || trades.length === 0) {
      console.log(`⚠️ No trades provided for ${symbol}`);
      return [];
    }


    // Sort trades by date (earliest first)
    const sortedTrades = [...trades].sort((a, b) => new Date(a.date) - new Date(b.date));

    // Get first purchase date
    const firstPurchaseDate = new Date(sortedTrades[0].date);
    firstPurchaseDate.setHours(0, 0, 0, 0);

    // Get today's date
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    console.log(`📊 Calculating PnL for ${symbol} from ${firstPurchaseDate.toISOString().split('T')[0]} to ${today.toISOString().split('T')[0]}`);

    // Get historical price data from cache
    const historicalData = historicalDataCache.get(symbol, 'max');
    if (!historicalData || !historicalData.data || historicalData.data.length === 0) {
      console.warn(`⚠️ No historical price data found for ${symbol}`);
      return [];
    }

    // Historical closes are quoted in the listing currency: USD for US stocks
    // and crypto, CAD for Canadian listings (.TO/.V/.CN). Trades may be in
    // either currency (trade.currency).
    const needsCurrencyConversion = needsUsdToCadConversion(symbol, assetInfo.type);
    const hasUsdTrades = sortedTrades.some(t => t.currency === 'USD');

    // Per-date USD→CAD rates so each historical day is valued at that day's
    // rate, not today's (today's rate would distort the whole history).
    let fxRates = null;
    if (needsCurrencyConversion || hasUsdTrades) {
      fxRates = await getDailyRates(firstPurchaseDate);
      const assetTypeLabel = assetInfo.type === 'c' ? 'crypto' : 'stock';
      console.log(`💱 ${symbol} (${assetTypeLabel}) converting USD to CAD with per-date rates`);
    }

    // Create a map of dates to closing prices (in CAD) for fast lookup
    const priceMap = new Map();
    historicalData.data.forEach(dataPoint => {
      const dateStr = new Date(dataPoint.date).toISOString().split('T')[0];
      const closePrice = needsCurrencyConversion ? dataPoint.close * fxRates.get(dateStr) : dataPoint.close;
      priceMap.set(dateStr, closePrice);
    });

    // Convert a trade amount to CAD at the trade date's rate
    const tradeAmountCAD = (trade) => {
      if (trade.currency !== 'USD') return trade.total;
      const tradeDateStr = new Date(trade.date).toISOString().split('T')[0];
      return trade.total * fxRates.get(tradeDateStr);
    };

    // Get all trading days from first purchase to today
    // Pass asset type so crypto can include weekends
    const tradingDays = this.getTradingDaysBetween(firstPurchaseDate, today, assetInfo.type);

    // Create a map of dates to transactions, ordered within each day and
    // tagged with the position epoch they belong to
    const { transactionMap, epochs } = this.buildTransactionTimeline(symbol, sortedTrades, assetInfo, tradeAmountCAD);

    const lastEpoch = epochs[epochs.length - 1];
    console.log(`📊 ${symbol} average cost: $${lastEpoch.averagePrice.toFixed(2)} CAD ` +
      `(current epoch buys: $${lastEpoch.buyAmount.toFixed(2)} CAD / ${lastEpoch.buyShares.toFixed(8)} shares, ${epochs.length} epoch(s))`);

    // Calculate daily PnL records using AVERAGE COST BASIS (equity method per spec)
    // Using the breakdown tab approach: fixed average per epoch, RIC = Units × Avg
    // State Variables (per spec):
    // - Units (totalShares): current units held
    // - RIC (totalCostBasis): Remaining Invested Capital = Units × EpochAverage
    // - Realized_PnL (totalRealizedPnL): cumulative realized profit
    // - Rolling Cost Basis: tracked separately for visualization (changes with each transaction)
    const dailyRecords = [];
    let totalShares = 0; // Units
    let totalRealizedPnL = 0; // Realized_PnL (cumulative realized profit)
    let totalAmountInvested = 0; // Total ever invested (for accurate P&L %)
    let totalAmountReceived = 0; // Total received from sells
    let rollingCostBasis = 0; // Rolling cost basis for visualization (changes with transactions)
    let currentAveragePrice = 0; // Average buy price of the epoch currently held

    for (const tradingDay of tradingDays) {
      const dateStr = tradingDay.toISOString().split('T')[0];

      // Get closing price for this day FIRST (before processing transactions)
      let closePrice = priceMap.get(dateStr);

      // If no price for this specific day, try to find the nearest previous day
      if (!closePrice) {
        let lookbackDate = new Date(tradingDay);
        for (let i = 1; i <= 10; i++) {
          lookbackDate.setDate(lookbackDate.getDate() - 1);
          const lookbackStr = lookbackDate.toISOString().split('T')[0];
          closePrice = priceMap.get(lookbackStr);
          if (closePrice) break;
        }
      }

      // Skip days where we have no price data AND no transactions
      const dayTransactions = transactionMap.get(dateStr) || [];
      if (!closePrice && dayTransactions.length === 0) {
        console.warn(`⚠️ No price data or transactions for ${symbol} on ${dateStr}, skipping`);
        continue;
      }

      // Process any transactions on this day (already ordered by the epoch
      // pass above: sells first on close-then-reopen days, buys first on
      // day-trade days)
      let dayRealizedPnL = 0;

      for (const transaction of dayTransactions) {
        if (transaction.action === 'buy') {
          const quantity = transaction.quantity;
          // Pre-converted to CAD at the trade date's FX rate
          const amountCAD = transaction.totalCAD;

          // Per spec & breakdown tab: Buy Transaction Rules
          // Units += Units_Bought
          totalShares += quantity;

          // Track total invested for P&L percentage calculation (in CAD)
          totalAmountInvested += amountCAD;

          // Update rolling cost basis: add the cost of this purchase
          rollingCostBasis += amountCAD;

          currentAveragePrice = epochs[transaction.epochIndex].averagePrice;

        } else if (transaction.action === 'sell') {
          const quantity = transaction.quantity;
          // Pre-converted to CAD at the trade date's FX rate
          const saleProceedsCAD = transaction.totalCAD;

          // Calculate average price at time of sale for rolling cost basis
          const avgPriceAtSale = totalShares > 0 ? rollingCostBasis / totalShares : 0;

          // Per spec & breakdown tab: use the fixed average cost of the buys
          // in this sale's epoch (in CAD)
          // Cost_Sold = Units_Sold × EpochAvg
          currentAveragePrice = epochs[transaction.epochIndex].averagePrice;
          const costOfSoldShares = quantity * currentAveragePrice;

          // Per spec: Sell Transaction Rules
          // Units -= Units_Sold
          totalShares -= quantity;

          // Calculate realized P&L from this sale (in CAD)
          // Realized_PnL += Sale_Proceeds − Cost_Sold
          const salePnL = saleProceedsCAD - costOfSoldShares;
          dayRealizedPnL += salePnL;
          totalAmountReceived += saleProceedsCAD;

          // Update rolling cost basis: subtract the cost of sold shares (using average at sale time)
          rollingCostBasis -= (quantity * avgPriceAtSale);

          // Fully sold out: clear float dust so the next epoch starts clean
          if (totalShares < QUANTITY_EPSILON) {
            totalShares = 0;
            rollingCostBasis = 0;
          }
        }
      }

      totalRealizedPnL += dayRealizedPnL;

      // If still no price, use the last known price or skip
      if (!closePrice) {
        console.warn(`⚠️ No price data for ${symbol} on ${dateStr} but has transactions, using last known price or 0`);
        closePrice = dailyRecords.length > 0 ? dailyRecords[dailyRecords.length - 1].price : 0;
      }

      // Calculate RIC (Remaining Invested Capital) using the held epoch's average
      // Per breakdown tab: RIC = Units × EpochAvg (matches spec: unrealized = market - RIC)
      const totalCostBasis = totalShares * currentAveragePrice;

      // Calculate market value and P&L
      const marketValue = totalShares * closePrice;
      const unrealizedPnL = marketValue - totalCostBasis;
      const totalPnL = unrealizedPnL + totalRealizedPnL;

      // Calculate P&L percentage
      // Use total amount invested (ever) for accurate percentage
      const denominator = totalAmountInvested - totalAmountReceived;
      const totalPnLPercent = denominator > 0 ? (totalPnL / denominator) * 100 : 0;

      // Create daily record
      const record = {
        date: dateStr,
        shares: totalShares,
        costBasis: totalCostBasis,
        rollingCostBasis, // Dynamic cost basis for breakeven price visualization
        marketValue,
        unrealizedPnL,
        realizedPnL: totalRealizedPnL,
        totalPnL,
        totalPnLPercent,
        closePrice,
        totalAmountInvested, // Total ever invested (for accurate P&L calculation)
        totalAmountReceived  // Total received from sells
      };

      // Add transactions if any occurred on this day
      if (dayTransactions.length > 0) {
        record.transactions = dayTransactions;
      }

      dailyRecords.push(record);
    }

    console.log(`✅ Calculated ${dailyRecords.length} daily PnL records for ${symbol} using average cost basis (equity method)`);

    // DEBUG: Log final calculation results
    if (dailyRecords.length > 0) {
      const lastRecord = dailyRecords[dailyRecords.length - 1];
      console.log(`🔍 Final state for ${symbol}: Shares=${lastRecord.shares.toFixed(8)}, RIC=$${lastRecord.costBasis.toFixed(2)}, Realized P&L=$${lastRecord.realizedPnL.toFixed(2)}, Unrealized P&L=$${lastRecord.unrealizedPnL.toFixed(2)}`);
    }

    return dailyRecords;
  }

  /**
   * Calculate and cache daily PnL for multiple assets
   * @param {Object} portfolio - Portfolio object with trades
   * @returns {Object} Results summary
   */
  async calculateAndCachePortfolioPnL(portfolio) {
    if (!portfolio || !portfolio.trades || !Array.isArray(portfolio.trades)) {
      console.warn('⚠️ Invalid portfolio structure');
      return {
        success: false,
        message: 'Invalid portfolio structure',
        processed: 0
      };
    }

    // Group trades by symbol
    const tradesBySymbol = new Map();
    portfolio.trades.forEach(trade => {
      if (!tradesBySymbol.has(trade.symbol)) {
        tradesBySymbol.set(trade.symbol, {
          trades: [],
          assetInfo: {
            symbol: trade.symbol,
            type: trade.type,
            currency: trade.currency || 'CAD'
          }
        });
      }
      tradesBySymbol.get(trade.symbol).trades.push(trade);
    });

    console.log(`📊 Processing PnL for ${tradesBySymbol.size} assets`);

    const results = {
      success: true,
      processed: 0,
      failed: 0,
      symbols: []
    };

    // Process each symbol
    for (const [symbol, data] of tradesBySymbol.entries()) {
      try {
        const dailyRecords = await this.calculateDailyPnL(
          symbol,
          data.trades,
          data.assetInfo
        );

        if (dailyRecords && dailyRecords.length > 0) {
          pnlCache.set(symbol, data.assetInfo, dailyRecords, this.computeTradesFingerprint(data.trades));
          results.processed++;
          results.symbols.push({
            symbol,
            recordCount: dailyRecords.length,
            success: true
          });
        } else {
          results.failed++;
          results.symbols.push({
            symbol,
            success: false,
            error: 'No daily records generated'
          });
        }
      } catch (error) {
        console.error(`❌ Failed to calculate PnL for ${symbol}:`, error.message);
        results.failed++;
        results.symbols.push({
          symbol,
          success: false,
          error: error.message
        });
      }
    }

    console.log(`✅ PnL calculation complete: ${results.processed} succeeded, ${results.failed} failed`);
    return results;
  }

  /**
   * Stable fingerprint of a trade set. Under the final-average-cost method
   * ANY change to the trades (new buy, removed file, backfilled history)
   * retroactively changes past records, so the fingerprint decides between
   * a cheap incremental append and a full recompute.
   */
  computeTradesFingerprint(trades) {
    const keys = (trades || [])
      .map(t => t.id || `${t.date}|${t.action}|${t.quantity}|${t.total}|${t.currency || ''}`)
      .sort();
    return crypto.createHash('md5')
      .update(`method-v${CALC_METHOD_VERSION}\n${keys.join('\n')}`)
      .digest('hex');
  }

  /**
   * Update PnL cache with new trading days.
   * - Same trade set + missing days → incremental append (compute only the
   *   missing days by carrying forward the last record's state).
   * - Changed trade set or no usable cache → full recalculation.
   * @param {string} symbol - Asset symbol
   * @param {Array} trades - All trades for this symbol
   * @param {Object} assetInfo - Asset metadata
   * @returns {Object} Update result
   */
  async updatePnL(symbol, trades, assetInfo) {
    const tradesFingerprint = this.computeTradesFingerprint(trades);

    const fullRecalc = async (reason, type) => {
      console.log(`🔄 ${symbol}: ${reason}, calculating full history`);
      const dailyRecords = await this.calculateDailyPnL(symbol, trades, assetInfo);
      if (dailyRecords && dailyRecords.length > 0) {
        pnlCache.set(symbol, assetInfo, dailyRecords, tradesFingerprint);
        return { success: true, type, recordCount: dailyRecords.length };
      }
      return { success: false, error: 'No records generated' };
    };

    const existingCache = pnlCache.get(symbol);
    if (!existingCache) {
      return fullRecalc('no existing PnL cache', 'full');
    }

    if (existingCache.tradesFingerprint !== tradesFingerprint) {
      // Also covers entries written before fingerprints existed (null)
      return fullRecalc('trade set changed since last calculation', 'full-trades-changed');
    }

    // Check if update is needed
    const updateStatus = pnlCache.needsUpdate(symbol);
    if (!updateStatus.needsUpdate) {
      return {
        success: true,
        type: 'no-update-needed',
        recordCount: existingCache.dailyRecords.length
      };
    }

    // Same trade set, just missing days: append them without recomputing
    // the whole history
    const newRecords = await this.calculateIncrementalRecords(symbol, existingCache, assetInfo);
    if (newRecords === null) {
      return fullRecalc('incremental state unavailable', 'full-fallback');
    }

    if (newRecords.length > 0) {
      pnlCache.updateIncremental(symbol, newRecords);
    } else {
      console.log(`✅ PnL for ${symbol}: no new priced days to append yet`);
    }

    return {
      success: true,
      type: 'incremental',
      recordCount: existingCache.dailyRecords.length + newRecords.length,
      newRecords: newRecords.length
    };
  }

  /**
   * Compute daily records for only the days after the last cached record.
   * Valid only when the trade set is unchanged (fingerprint-checked by the
   * caller): no transactions can occur in the window, so shares, cost basis
   * and realized P&L carry forward and only market value moves.
   * Returns null when the cached state is unusable (old record shape).
   */
  async calculateIncrementalRecords(symbol, existingCache, assetInfo = {}) {
    const records = existingCache.dailyRecords;
    const lastRecord = records[records.length - 1];

    // Records written by older code may lack the carried-forward fields
    const requiredFields = ['shares', 'costBasis', 'realizedPnL', 'totalAmountInvested', 'totalAmountReceived'];
    if (!lastRecord || requiredFields.some(field => typeof lastRecord[field] !== 'number')) {
      return null;
    }

    // Parse the last record's date as LOCAL midnight and start the day after
    const [y, m, d] = String(lastRecord.date).slice(0, 10).split('-').map(Number);
    const start = new Date(y, m - 1, d);
    start.setDate(start.getDate() + 1);
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const missingDays = this.getTradingDaysBetween(start, today, assetInfo.type);
    if (missingDays.length === 0) return [];

    const historicalData = historicalDataCache.get(symbol, 'max');
    if (!historicalData || !historicalData.data || historicalData.data.length === 0) {
      console.warn(`⚠️ No historical price data for ${symbol}, cannot append days`);
      return [];
    }

    // Price map limited to the missing window (plus lookback margin),
    // converted with per-date FX like the full calculation
    const needsCurrencyConversion = needsUsdToCadConversion(symbol, assetInfo.type);
    const windowStart = new Date(start);
    windowStart.setDate(windowStart.getDate() - 15);
    const fxRates = needsCurrencyConversion ? await getDailyRates(windowStart) : null;
    const windowStartStr = windowStart.toISOString().split('T')[0];

    const priceMap = new Map();
    for (const point of historicalData.data) {
      const dateStr = new Date(point.date).toISOString().split('T')[0];
      if (dateStr < windowStartStr) continue;
      const closePrice = needsCurrencyConversion ? point.close * fxRates.get(dateStr) : point.close;
      priceMap.set(dateStr, closePrice);
    }

    const {
      shares, costBasis, rollingCostBasis = costBasis,
      realizedPnL, totalAmountInvested, totalAmountReceived
    } = lastRecord;

    const newRecords = [];
    for (const tradingDay of missingDays) {
      const dateStr = tradingDay.toISOString().split('T')[0];

      // Same lookup as the full calculation: exact day, then up to 10 days back
      let closePrice = priceMap.get(dateStr);
      if (!closePrice) {
        const lookbackDate = new Date(tradingDay);
        for (let i = 1; i <= 10 && !closePrice; i++) {
          lookbackDate.setDate(lookbackDate.getDate() - 1);
          closePrice = priceMap.get(lookbackDate.toISOString().split('T')[0]);
        }
      }
      if (!closePrice) continue; // No price yet (e.g. today before close data lands)

      const marketValue = shares * closePrice;
      const unrealizedPnL = marketValue - costBasis;
      const totalPnL = unrealizedPnL + realizedPnL;
      const denominator = totalAmountInvested - totalAmountReceived;
      const totalPnLPercent = denominator > 0 ? (totalPnL / denominator) * 100 : 0;

      newRecords.push({
        date: dateStr,
        shares,
        costBasis,
        rollingCostBasis,
        marketValue,
        unrealizedPnL,
        realizedPnL,
        totalPnL,
        totalPnLPercent,
        closePrice,
        totalAmountInvested,
        totalAmountReceived
      });
    }

    if (newRecords.length > 0) {
      console.log(`➕ ${symbol}: appended ${newRecords.length} incremental day(s) (${newRecords[0].date} → ${newRecords[newRecords.length - 1].date})`);
    }
    return newRecords;
  }

  // Helper: Get all trading days between two dates
  getTradingDaysBetween(startDate, endDate, assetType = 's') {
    const tradingDays = [];
    const current = new Date(startDate);
    const end = new Date(endDate);

    current.setHours(0, 0, 0, 0);
    end.setHours(0, 0, 0, 0);

    while (current <= end) {
      if (this.isWorkingDay(current, assetType)) {
        tradingDays.push(new Date(current));
      }
      current.setDate(current.getDate() + 1);
    }

    return tradingDays;
  }

  // Helper: Check if date is a working day
  isWorkingDay(date, assetType = 's') {
    // Crypto trades 24/7, so all days are trading days
    if (assetType === 'c') {
      return true;
    }

    // Stocks only trade on weekdays
    const day = date.getDay();
    return day >= 1 && day <= 5; // Monday = 1, Friday = 5
  }
}

// Create singleton instance
const pnlCalculator = new PnLCalculator();

module.exports = pnlCalculator;
