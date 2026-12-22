const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const dotenv = require('dotenv');
const path = require('path');
const cron = require('node-cron');

// Load environment variables
dotenv.config();

// Import routes
const stockRoutes = require('./routes/stocks');
const cryptoRoutes = require('./routes/crypto');
const portfolioRoutes = require('./routes/portfolio');
const searchRoutes = require('./routes/search');
const historicalRoutes = require('./routes/historical');
const iconRoutes = require('./routes/icons');
const recurringInvestmentsRoutes = require('./routes/recurring-investments');
const pnlRoutes = require('./routes/pnl');
const newsboardRoutes = require('./routes/newsboard');
const portfolioValueRoutes = require('./routes/portfolio-value');
const rebalancingStrategiesRoutes = require('./routes/rebalancing-strategies');
const rebalancingRecommendationsRoutes = require('./routes/rebalancing-recommendations');
const taxRoutes = require('./routes/tax');
const screenerRoutes = require('./routes/screener');
const fibonacciRoutes = require('./routes/fibonacci');
const earningsRoutes = require('./routes/earnings');
const marketRoutes = require('./routes/market');
const analystRoutes = require('./routes/analyst');
const qualityRoutes = require('./routes/quality');
const settingsRoutes = require('./routes/settings');
const researchRoutes = require('./routes/research');
const questradeRoutes = require('./routes/questrade');

// Import cache for startup initialization
const holdingsCache = require('./cache');
const historicalDataCache = require('./historical-cache');
const watchlistCache = require('./watchlist-cache');
const fileTracker = require('./file-tracker');
const portfolioValueCache = require('./portfolio-value-cache');
const { runStartupPreload } = require('./startup-preload');

const app = express();
const PORT = process.env.PORT || 5000;

// Security middleware
app.use(helmet());

// Trust proxy for proper IP detection
app.set('trust proxy', 1);

// CORS configuration
app.use(cors({
  origin: process.env.NODE_ENV === 'production' 
    ? ['https://yourdomain.com'] 
    : ['http://localhost:3000'],
  credentials: true
}));

// Rate limiting with error handling
try {
  const limiter = rateLimit({
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 minutes
    max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 100, // limit each IP to 100 requests per windowMs
    message: 'Too many requests from this IP, please try again later.',
    standardHeaders: true,
    legacyHeaders: false,
    trustProxy: true,
    skipSuccessfulRequests: false,
    skipFailedRequests: false,
    handler: (req, res) => {
      res.status(429).json({
        error: 'Too many requests',
        message: 'Please try again later',
        retryAfter: Math.ceil(parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000 / 1000)
      });
    }
  });
  // Apply rate limiting only to external API routes (not local file operations)
  app.use('/api/stocks', limiter);
  app.use('/api/crypto', limiter);
  app.use('/api/search', limiter);
} catch (error) {
  console.warn('Rate limiter configuration failed, continuing without rate limiting:', error.message);
}

// Body parsing middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static files (for production)
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(path.join(__dirname, '../client/build')));
}

// API Routes
app.use('/api/stocks', stockRoutes);
app.use('/api/crypto', cryptoRoutes);
app.use('/api/portfolio', portfolioRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/historical', historicalRoutes);
app.use('/api/icons', iconRoutes);
app.use('/api/recurring-investments', recurringInvestmentsRoutes);
app.use('/api/pnl', pnlRoutes);
app.use('/api/newsboard', newsboardRoutes);
app.use('/api/portfolio-value', portfolioValueRoutes);
app.use('/api/strategies', rebalancingStrategiesRoutes);
app.use('/api/rebalancing-recommendations', rebalancingRecommendationsRoutes);
app.use('/api/tax', taxRoutes);
app.use('/api/screener', screenerRoutes);
app.use('/api/fibonacci', fibonacciRoutes);
app.use('/api/earnings', earningsRoutes);
app.use('/api/market', marketRoutes);
app.use('/api/analyst', analystRoutes);
app.use('/api/quality', qualityRoutes);
app.use('/api/settings', settingsRoutes);
app.use('/api/research', researchRoutes);
app.use('/api/questrade', questradeRoutes);
app.use('/api/board', require('./routes/board'));
app.use('/api/summary', require('./routes/summary'));
app.use('/api/holdings', require('./routes/holdings'));
// Every tracked symbol (active, inactive, custom), and adding custom ones from other programs
app.use('/api/watchlist', require('./routes/watchlist'));

// Reload holdings cache from disk
app.post('/api/holdings-cache/reload', (req, res) => {
  const count = holdingsCache.reloadFromDisk();
  res.json({ success: true, entries: count });
});

// Health check endpoint; freshness says whether the data is keeping up (read by dashpi-watch)
app.get('/api/health', (req, res) => {
  let freshness = [];
  try {
    freshness = require('./services/freshness').dashboardFreshness({
      portfolioCache: require('./portfolio-value-cache'), historicalCache: historicalDataCache });
  } catch (error) {
    console.error('Freshness check failed:', error.message);
  }
  res.json({ 
    status: 'OK', 
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    freshness
  });
});

// Serve React app in production
if (process.env.NODE_ENV === 'production') {
  app.get('*', (req, res) => {
    res.sendFile(path.join(__dirname, '../client/build/index.html'));
  });
}

// Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({ 
    error: 'Something went wrong!',
    message: process.env.NODE_ENV === 'development' ? err.message : 'Internal server error'
  });
});

// 404 handler
app.use('*', (req, res) => {
  res.status(404).json({ error: 'Route not found' });
});


// Startup cache initialization function
async function initializeCache() {
  try {
    console.log('💾 Initializing cache with portfolio holdings...');
    
    // Check for file changes on startup
    console.log('📋 Checking for CSV file changes...');
    const fileChanges = fileTracker.checkForChanges();
    if (fileChanges.hasChanges) {
      console.log(`🆕 File changes detected on startup: ${fileChanges.newFiles.length} new, ${fileChanges.modifiedFiles.length} modified, ${fileChanges.deletedFiles.length} deleted`);
      console.log('💡 Consider calling /api/portfolio/auto-process to process new files');
    } else {
      console.log('✅ No file changes detected');
    }
    
    // Load portfolios from file to get the most recent one
    const fs = require('fs');
    const path = require('path');
    const PORTFOLIO_FILE = path.join(__dirname, 'data/cache', 'portfolios.json');
    
    // Get cache stats before initialization
    const statsBefore = holdingsCache.getStats();
    console.log(`📊 Cache before initialization: ${statsBefore.totalEntries} entries`);
    
    if (fs.existsSync(PORTFOLIO_FILE)) {
      const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
      const portfolioData = JSON.parse(data);
      const portfolios = Object.values(portfolioData);
      
      if (portfolios.length > 0) {
        // Get the most recent portfolio - handle file-based structure
        const mostRecentEntry = portfolios.reduce((latest, current) => {
          const currentDate = new Date(current.fileMetadata?.processedAt || current.portfolio?.createdAt || current.createdAt || 0);
          const latestDate = new Date(latest.fileMetadata?.processedAt || latest.portfolio?.createdAt || latest.createdAt || 0);
          return currentDate > latestDate ? current : latest;
        });

        // Extract the actual portfolio object
        const mostRecentPortfolio = mostRecentEntry.portfolio || mostRecentEntry;

        console.log(`🔄 Found ${portfolios.length} portfolios, using most recent: ${mostRecentPortfolio.id}`);
        
        // If there are file changes and no recent portfolio, suggest processing
        if (fileChanges.hasChanges) {
          const portfolioAge = Date.now() - new Date(mostRecentPortfolio.createdAt).getTime();
          const oneHour = 60 * 60 * 1000;
          if (portfolioAge > oneHour) {
            console.log('🔄 Most recent portfolio is older than 1 hour and files have changed - consider reprocessing');
          }
        }
        
        if (mostRecentPortfolio.holdings && Array.isArray(mostRecentPortfolio.holdings)) {
          console.log(`📈 Initializing cache with ${mostRecentPortfolio.holdings.length} holdings from portfolio ${mostRecentPortfolio.id}`);
          
          // Import the cache function dynamically to avoid circular dependencies
          const { cacheStockPricesFromHoldings } = require('./routes/portfolio');

          /*
           * Launch may be minutes after the last fetch (the boot sync, a
           * restart) or weeks after it, so the question is never "is the cache
           * old" but "is it missing anything the market has since printed".
           * cacheStockPricesFromHoldings asks that per symbol: outside the
           * session a stock holding the last close needs nothing, and a live
           * price (session stocks, crypto) is reused if it is under an hour old
           * — the hourly cron tops it up from there, so refetching a
           * 30-minute-old price at launch would buy nothing.
           */
          await cacheStockPricesFromHoldings(mostRecentPortfolio.holdings, { maxAgeMs: 60 * 60 * 1000 });

          const statsAfter = holdingsCache.getStats();
          console.log(`📊 Cache after initialization: ${statsAfter.totalEntries} entries`);

          // Initialize watchlist cache with active/inactive symbols
          console.log('📋 Initializing watchlist cache...');
          watchlistCache.updateFromHoldings(mostRecentPortfolio.holdings);
          const watchlistStats = watchlistCache.getStats();
          console.log(`📋 Watchlist initialized: ${watchlistStats.activeCount} active, ${watchlistStats.inactiveCount} inactive symbols`);
          
          // Warm the caches in priority order — see runStartupPreload()
          setTimeout(() => { runStartupPreload(); }, 2000);
        } else {
          console.log('⚠️ No holdings found in most recent portfolio');
        }
      } else {
        console.log('📝 No portfolios found in file');
        if (fileChanges.hasChanges) {
          console.log('💡 New files detected but no portfolios exist - call /api/portfolio/process-uploaded to create your first portfolio');
        }
      }
    } else {
      console.log('📝 No portfolio file found, cache will be populated on first request');
      if (fileChanges.hasChanges) {
        console.log('💡 CSV files detected but no portfolios exist - call /api/portfolio/process-uploaded to get started');
      }
    }
    
    console.log('✅ Cache initialization completed');
    console.log(`📈 Cache ready for portfolio operations`);

    // Display file tracking summary
    const fileStats = fileTracker.getStats();
    console.log(`📋 File tracking: ${fileStats.totalFiles} total files, ${fileStats.processedFiles} processed`);

    // Recalculate default risk/reward targets for all holdings
    await recalculateDefaultTargets();

  } catch (error) {
    console.warn('⚠️ Cache initialization failed, will populate on first request:', error.message);
  }
}

// Recalculate default risk/reward targets for all portfolio holdings
async function recalculateDefaultTargets() {
  try {
    console.log('🎯 Recalculating default risk/reward targets...');

    // Load portfolios from file
    const fs = require('fs');
    const PORTFOLIO_FILE = path.join(__dirname, 'data/cache', 'portfolios.json');

    if (!fs.existsSync(PORTFOLIO_FILE)) {
      console.log('📝 No portfolio file found, skipping target recalculation');
      return;
    }

    const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
    const portfolioData = JSON.parse(data);
    const portfolios = Object.values(portfolioData);

    if (portfolios.length === 0) {
      console.log('📝 No portfolios found, skipping target recalculation');
      return;
    }

    // Get the most recent portfolio
    const mostRecentEntry = portfolios.reduce((latest, current) => {
      const currentDate = new Date(current.fileMetadata?.processedAt || current.portfolio?.createdAt || current.createdAt || 0);
      const latestDate = new Date(latest.fileMetadata?.processedAt || latest.portfolio?.createdAt || latest.createdAt || 0);
      return currentDate > latestDate ? current : latest;
    });

    const mostRecentPortfolio = mostRecentEntry.portfolio || mostRecentEntry;

    if (!mostRecentPortfolio.holdings || !Array.isArray(mostRecentPortfolio.holdings)) {
      console.log('⚠️ No holdings found in portfolio');
      return;
    }

    // Recalculate defaults for each holding
    let updatedCount = 0;
    for (const holding of mostRecentPortfolio.holdings) {
      const symbol = holding.symbol;
      const averageBuyPrice = holding.quantity > 0 ? holding.totalInvested / holding.quantity : 0;

      if (averageBuyPrice <= 0) continue;

      // Get current price from cache
      const cachedHolding = holdingsCache.get(symbol);
      const currentPrice = cachedHolding?.cadPrice || cachedHolding?.price || 0;

      if (currentPrice <= 0) continue;

      // Calculate default targets based on average buy price
      const defaultRiskPrice = averageBuyPrice * 0.90; // avg price - 10%
      const defaultRewardPrice = averageBuyPrice * 1.5; // avg price × 1.5

      // Get existing targets to preserve custom values
      const existingTargets = holdingsCache.getTargets(symbol);

      // Update only default targets, preserve custom values
      holdingsCache.updateTargets(symbol, {
        defaultRiskPrice: defaultRiskPrice,
        defaultRewardPrice: defaultRewardPrice,
        customRiskPrice: existingTargets?.customRiskPrice || null,
        customRewardPrice: existingTargets?.customRewardPrice || null
      });

      updatedCount++;
    }

    console.log(`✅ Updated default targets for ${updatedCount} holdings`);

  } catch (error) {
    console.error('❌ Error recalculating default targets:', error.message);
  }
}

// Stock markets are closed evenings (after 5pm), overnight (before 8am), and weekends.
// Yahoo prices for stocks don't change during those windows, so background refreshes
// only need to hit crypto (which trades 24/7). Uses server local time.
function isStockMarketWindowClosed(now = new Date()) {
  const day = now.getDay();
  const hour = now.getHours();
  return day === 0 || day === 6 || hour < 8 || hour > 17;
}

/**
 * Do any stocks still need a price, or are we already holding the close?
 *
 * The window check above is a blunt clock test — it still refreshes 8:00-9:30
 * and 16:00-17:00, when no new print exists. This asks the cache instead: if
 * every stock was fetched after the last closing bell, there is nothing to get
 * until the next open, so the tick can skip stocks entirely.
 *
 * Deliberately per-symbol rather than one global timestamp: a symbol added or
 * failed mid-session is missing its close while everything else has one, and
 * that is exactly the case a global check would sit on until the next morning.
 *
 * Scoped to positions currently held, which is also what the sidebar shows.
 * The cache additionally holds exited positions and delisted tickers that can
 * never be fetched again — SQ, RGTI and ACCD still carry a 2020 sentinel and a
 * null price — and counting those would leave the answer permanently "yes" and
 * the skip permanently dead.
 */
function stocksNeedingPrice(now = new Date()) {
  const { shouldRefreshPrice } = require('./utils/market-hours');
  const stale = [];
  if (!holdingsCache || !holdingsCache.cache) return stale;

  let active = null;
  try {
    const watchlist = watchlistCache.getWatchlist();
    if (watchlist?.active?.length) {
      active = new Set(watchlist.active.map(s => String(s).toUpperCase()));
    }
  } catch (err) {
    // Watchlist unavailable: fall through and check everything rather than
    // silently skipping a refresh we cannot prove is unnecessary
  }

  const { isCanadianFundCode } = require('./services/recurring-investments');

  for (const [symbol, data] of holdingsCache.cache.entries()) {
    if (data.sector === 'Cryptocurrency') continue;
    // Funds are held via the recurring-investments config, so they are never in
    // the watchlist — exempt them from the active filter rather than lose them
    const isFund = isCanadianFundCode(symbol);
    if (!isFund && active && !active.has(String(symbol).toUpperCase())) continue;
    const fetchedAt = data.fetchedAt || data.lastUpdated || null;
    if (shouldRefreshPrice(fetchedAt, isFund ? 'f' : 's', now)) stale.push(symbol);
  }
  return stale;
}

// Automatic cache refresh function
async function refreshCacheBackground(options = {}) {
  try {
    console.log('🔄 Background cache refresh starting...');

    // Load portfolios from file to get the most recent one
    const fs = require('fs');
    const PORTFOLIO_FILE = path.join(__dirname, 'data/cache', 'portfolios.json');

    if (fs.existsSync(PORTFOLIO_FILE)) {
      const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
      const portfolioData = JSON.parse(data);
      const portfolios = Object.values(portfolioData);

      if (portfolios.length > 0) {
        // Get the most recent portfolio - handle file-based structure
        const mostRecentEntry = portfolios.reduce((latest, current) => {
          const currentDate = new Date(current.fileMetadata?.processedAt || current.portfolio?.createdAt || current.createdAt || 0);
          const latestDate = new Date(latest.fileMetadata?.processedAt || latest.portfolio?.createdAt || latest.createdAt || 0);
          return currentDate > latestDate ? current : latest;
        });

        // Extract the actual portfolio object
        const mostRecentPortfolio = mostRecentEntry.portfolio || mostRecentEntry;

        if (mostRecentPortfolio.holdings && Array.isArray(mostRecentPortfolio.holdings)) {
          const { cacheStockPricesFromHoldings } = require('./routes/portfolio');
          await cacheStockPricesFromHoldings(mostRecentPortfolio.holdings, options);

          const stats = holdingsCache.getStats();
          console.log(`✅ Background cache refresh completed: ${stats.totalEntries} entries updated`);
        }
      }
    }
  } catch (error) {
    console.error('❌ Background cache refresh failed:', error.message);
  }
}

app.listen(PORT, async () => {
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📊 Investment Dashboard API ready`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);

  // Initialize cache on startup
  await initializeCache();

  // Schedule automatic cache refresh every hour
  // Cron expression: '0 * * * *' = At minute 0 of every hour (e.g., 9:00, 10:00, 11:00)
  cron.schedule('0 * * * *', () => {
    // Two gates, cheapest first: the clock rules out the obvious dead hours,
    // then the cache rules out the rest — after the close there is no newer
    // print to fetch, so ticks between the bell and the next open are wasted.
    const stale = stocksNeedingPrice();
    const skipStocks = isStockMarketWindowClosed() || stale.length === 0;
    const why = isStockMarketWindowClosed()
      ? 'market closed - crypto only'
      : stale.length === 0
        ? 'all stocks hold the close - crypto only'
        : `${stale.length} stock(s) need a price`;
    console.log(`⏰ Hourly cache refresh triggered by scheduler (${why})`);
    refreshCacheBackground({ skipStocks });
  });

  console.log('⏰ Scheduled automatic cache refresh every hour');

  // Daily history rebuild after the close (4:30pm Toronto, weekdays).
  // The hourly job above only refreshes current prices; the daily bars in
  // historical/ and the portfolio's dailyRecords were otherwise rebuilt only at
  // startup or when a page asked, so a server left running stopped adding days
  // (and the 9:30 holdings card kept showing an old close). Phase 1 only: the
  // screener long tail is not needed day to day (symbols added to the watchlist are included).
  cron.schedule('30 16 * * 1-5', () => {
    console.log('⏰ After-close history rebuild triggered by scheduler');
    runStartupPreload({ includeLongTail: false });
  }, { timezone: 'America/Toronto' });
  console.log('⏰ Scheduled after-close history rebuild (4:30pm weekdays, Toronto)');

  // Daily Questrade sync after market close (6pm local, every day).
  // Weekends too: Questrade refresh tokens lapse after ~3 days unused, and
  // Friday 6pm to Monday 6pm is right at that limit. Weekend runs just find
  // no new trades but keep the token rotating.
  // No-ops unless a Questrade refresh token has been configured.
  cron.schedule('0 18 * * *', () => {
    questradeRoutes.runScheduledSync();
  });
  console.log('⏰ Scheduled daily Questrade sync (6pm every day, when connected)');

  // Also sync once shortly after startup, so a reboot or a long power cut
  // never leaves trades or the token stale until the next 6pm run. Delayed
  // so the startup cache preload gets the network first.
  setTimeout(() => { questradeRoutes.runScheduledSync(); }, 5 * 60 * 1000);
  console.log('⏰ Questrade sync scheduled 5 minutes after startup (when connected)');

  // The Add / Trim / Sell board, computed here so it no longer depends on
  // someone opening the Allocation page, and its phone alerts (NTFY_URL)
  require('./services/board-alerts').schedule(cron);

  // The end-of-day summary card, after the 4:30pm rebuild above
  require('./services/summary').schedule(cron);
});

module.exports = app; 