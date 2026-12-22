const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const holdingsCache = require('../cache');
const historicalDataCache = require('../historical-cache');
const watchlistCache = require('../watchlist-cache');
const fileTracker = require('../file-tracker');
const questradeSync = require('../services/questrade-sync');
const { fetchYahooChart } = require('../utils/yahoo-finance');
const { getUSDtoCADRate, getDailyRates } = require('../utils/currency');
const { orderTradesForCosting } = require('../utils/trade-order');
const canadianListings = require('../utils/canadian-listings');
const { isCanadianFundCode, fetchCanadianFundHistory } = require('../services/recurring-investments');

const RECURRING_INVESTMENTS_FILE = path.join(__dirname, '../data/recurring-investments.json');

/**
 * Read the recurring-investments config synchronously.
 *
 * The service module exposes an async loader, but the price-cache pass builds
 * its symbol list before any awaiting starts, and a config file this small is
 * not worth restructuring that around.
 */
function loadRecurringInvestments() {
  try {
    if (!fs.existsSync(RECURRING_INVESTMENTS_FILE)) return [];
    const config = JSON.parse(fs.readFileSync(RECURRING_INVESTMENTS_FILE, 'utf8'));
    return (config.recurringInvestments || []).filter(i => i && i.symbol && i.active !== false);
  } catch (error) {
    console.warn(`⚠️ Could not read recurring investments: ${error.message}`);
    return [];
  }
}

function getRecurringInvestmentSymbols() {
  return loadRecurringInvestments().map(i => i.symbol.toUpperCase());
}

function getRecurringInvestmentName(symbol) {
  const match = loadRecurringInvestments().find(
    i => i.symbol.toUpperCase() === String(symbol).toUpperCase()
  );
  return match ? match.name : null;
}
// Lazy-required to avoid circular dependency at module load time
let _getFundamentals = null;
function getFundamentalsLazy(symbol) {
  if (!_getFundamentals) {
    _getFundamentals = require('./rebalancing-recommendations').getFundamentals;
  }
  return _getFundamentals(symbol);
}
const router = express.Router();

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, '../uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + '.csv');
  }
});

const upload = multer({ 
  storage: storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'text/csv' || file.originalname.endsWith('.csv')) {
      cb(null, true);
    } else {
      cb(new Error('Only CSV files are allowed'), false);
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit
  }
});

// File-based storage for portfolio data
const PORTFOLIO_FILE = path.join(__dirname, '../data/cache', 'portfolios.json');

// Master portfolio ID - single source of truth for all portfolio data
const MASTER_PORTFOLIO_ID = 'master-portfolio';

// Parsed trades are cached in the file registry and only re-parsed when the
// source file changes. Bump this to force a one-time reparse of every source
// when parsing/normalization rules change (v2: Canadian listing suffixes are
// preserved instead of stripped; v3: the TSX USD-denominated class folds into
// its CAD twin; v4: Wealthsimple renamed activities-export's transaction_date
// column to effective_at and made it a timestamp).
const PARSER_VERSION = 4;

// Normalize a trade symbol to its canonical form.
//
// Canadian tickers can collide with unrelated US companies (DLR.TO is the
// Global X US Dollar ETF, but bare DLR is Digital Realty on NYSE), so
// explicit exchange information from a trade source must never be thrown
// away:
// - A symbol with a .TO/.V/.CN suffix keeps it, and the mapping is recorded
//   in the Canadian-listings registry (see utils/canadian-listings.js).
// - A bare ticker known to be a Canadian listing gets its suffix added,
//   unless the trade is in USD (then the bare US listing is the one meant).
// - Any other exchange suffix is stripped (ABC.XYZ -> ABC), as before.
const CANADIAN_SUFFIX_RE = /^(.+)\.(TO|V|CN)$/;

// The TSX lists a USD-denominated class of some securities under a ".U"
// ticker (DLR.TO and DLR.U.TO are the same Global X US Dollar ETF unit). A
// Norbert's Gambit buys the CAD class, journals the units to the USD class
// and sells them there, so the two tickers have to fold into a single holding
// - otherwise the buy leaves a phantom position open and the sell is dropped
// for "insufficient quantity" against an empty USD-class holding.
const TSX_USD_CLASS_RE = /^(.+)\.U\.(TO|V|CN)$/;
const BARE_USD_CLASS_RE = /^(.+)\.U$/;

function normalizeSymbol(symbol, currency) {
  if (!symbol) return symbol;

  const upper = symbol.trim().toUpperCase();

  const usdClassMatch = upper.match(TSX_USD_CLASS_RE);
  if (usdClassMatch) {
    canadianListings.register(usdClassMatch[1], usdClassMatch[2]);
    return `${usdClassMatch[1]}.${usdClassMatch[2]}`;
  }

  const canadianMatch = upper.match(CANADIAN_SUFFIX_RE);
  if (canadianMatch) {
    canadianListings.register(canadianMatch[1], canadianMatch[2]);
    return upper;
  }

  // Sources that drop the exchange suffix report the USD class bare (DLR.U).
  // The trade is in USD, so the currency check below would resolve it to the
  // colliding US listing; only the registry knows it is Canadian.
  const bareUsdClassMatch = upper.match(BARE_USD_CLASS_RE);
  if (bareUsdClassMatch) {
    const knownSuffix = canadianListings.getSuffix(bareUsdClassMatch[1]);
    if (knownSuffix) {
      return `${bareUsdClassMatch[1]}.${knownSuffix}`;
    }
  }

  const baseSymbol = upper.split('.')[0];
  if (currency !== 'USD') {
    const knownSuffix = canadianListings.getSuffix(baseSymbol);
    if (knownSuffix) {
      return `${baseSymbol}.${knownSuffix}`;
    }
  }
  return baseSymbol;
}

// Load portfolios from file (master portfolio structure)
function loadPortfolios() {
  try {
    // Ensure portfolio directory exists
    const portfolioDir = path.dirname(PORTFOLIO_FILE);
    if (!fs.existsSync(portfolioDir)) {
      fs.mkdirSync(portfolioDir, { recursive: true });
      console.log(`📁 Created portfolio directory: ${portfolioDir}`);
    }

    if (fs.existsSync(PORTFOLIO_FILE)) {
      const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
      const portfolioData = JSON.parse(data);
      const portfolios = new Map();

      // Check if this is the NEW master portfolio format
      if (portfolioData.masterPortfolio && portfolioData.masterPortfolio.id === MASTER_PORTFOLIO_ID) {
        console.log('✅ Loading master portfolio format');
        portfolios.set(MASTER_PORTFOLIO_ID, portfolioData.masterPortfolio);
        console.log(`📊 Master portfolio loaded: ${portfolioData.masterPortfolio.holdings?.length || 0} holdings, ${portfolioData.masterPortfolio.trades?.length || 0} trades`);
        console.log(`📁 File registry: ${Object.keys(portfolioData.fileRegistry || {}).length} files tracked`);
        return portfolios;
      }

      // Check if this is the old per-file format
      const isOldPerFileFormat = Object.keys(portfolioData).some(key => {
        const item = portfolioData[key];
        return item && item.fileMetadata && item.portfolio;
      });

      if (isOldPerFileFormat) {
        console.log('🔄 Migrating from old per-file format to master portfolio...');
        // Collect all trades from all files
        const allTrades = [];
        const fileRegistry = {};

        for (const [filename, fileData] of Object.entries(portfolioData)) {
          if (fileData && fileData.portfolio && fileData.portfolio.trades) {
            console.log(`  📄 Migrating ${filename}: ${fileData.portfolio.trades.length} trades`);

            // Add source file to each trade for tracking
            const tradesWithSource = fileData.portfolio.trades.map(trade => ({
              ...trade,
              sourceFile: filename,
              id: trade.id || `${filename}-${trade.date}-${trade.symbol}-${trade.action}-${trade.quantity || 0}-${trade.price || 0}-${trade.total || 0}`
            }));

            allTrades.push(...tradesWithSource);

            // Track file in registry
            if (fileData.fileMetadata) {
              const crypto = require('crypto');
              fileRegistry[filename] = {
                checksum: crypto.createHash('md5').update(filename + fileData.fileMetadata.lastModified).digest('hex'),
                processedAt: fileData.fileMetadata.processedAt,
                lastModified: fileData.fileMetadata.lastModified,
                folder: fileData.fileMetadata.folder,
                tradeCount: tradesWithSource.length,
                tradeIds: tradesWithSource.map(t => t.id)
              };
            }
          }
        }

        console.log(`  ✅ Migration collected ${allTrades.length} total trades from ${Object.keys(fileRegistry).length} files`);

        // Create master portfolio (will be calculated and saved by next reprocess)
        const masterPortfolio = {
          id: MASTER_PORTFOLIO_ID,
          trades: allTrades,
          holdings: [], // Will be recalculated
          summary: {},  // Will be recalculated
          createdAt: new Date().toISOString(),
          migrated: true
        };

        portfolios.set(MASTER_PORTFOLIO_ID, masterPortfolio);

        // Save migrated data immediately
        saveMasterPortfolio(portfolios, fileRegistry);
        console.log('✅ Migration complete, master portfolio saved');

        return portfolios;
      }

      // Check if this is very old format (portfolioId -> portfolio directly)
      const isVeryOldFormat = Object.keys(portfolioData).some(key => {
        const item = portfolioData[key];
        return item && item.id && item.trades && item.holdings && !item.fileMetadata;
      });

      if (isVeryOldFormat) {
        console.log('🔄 Migrating from very old format to master portfolio...');
        // Merge all portfolios into one
        const allTrades = [];

        for (const [id, portfolio] of Object.entries(portfolioData)) {
          if (portfolio && portfolio.trades) {
            console.log(`  📄 Migrating portfolio ${id}: ${portfolio.trades.length} trades`);
            const tradesWithIds = portfolio.trades.map(trade => ({
              ...trade,
              id: trade.id || `${id}-${trade.date}-${trade.symbol}-${trade.action}-${trade.quantity || 0}-${trade.price || 0}-${trade.total || 0}`
            }));
            allTrades.push(...tradesWithIds);
          }
        }

        const masterPortfolio = {
          id: MASTER_PORTFOLIO_ID,
          trades: allTrades,
          holdings: [], // Will be recalculated
          summary: {},  // Will be recalculated
          createdAt: new Date().toISOString(),
          migrated: true
        };

        portfolios.set(MASTER_PORTFOLIO_ID, masterPortfolio);
        saveMasterPortfolio(portfolios, {});
        console.log('✅ Migration complete from very old format');

        return portfolios;
      }

      console.log('⚠️ Unknown portfolio format, starting fresh');
    } else {
      console.log('📁 No portfolio file found, starting with empty portfolios');
    }
  } catch (error) {
    console.warn('⚠️ Could not load portfolios from file:', error.message);
  }
  return new Map();
}

// Load just the file registry from the portfolio file
function loadPortfolioFileRegistry() {
  try {
    if (fs.existsSync(PORTFOLIO_FILE)) {
      const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
      const portfolioData = JSON.parse(data);
      return portfolioData.fileRegistry || {};
    }
  } catch (error) {
    console.warn('⚠️ Could not load file registry:', error.message);
  }
  return {};
}

// Save master portfolio to file with file registry
function saveMasterPortfolio(portfolios, fileRegistry = null) {
  try {
    const masterPortfolio = portfolios.get(MASTER_PORTFOLIO_ID);

    if (!masterPortfolio) {
      console.warn('⚠️ No master portfolio found to save');
      return;
    }

    // Load existing file registry if not provided
    let currentFileRegistry = fileRegistry;
    if (!currentFileRegistry && fs.existsSync(PORTFOLIO_FILE)) {
      try {
        const existingData = JSON.parse(fs.readFileSync(PORTFOLIO_FILE, 'utf8'));
        currentFileRegistry = existingData.fileRegistry || {};
      } catch (error) {
        console.warn('⚠️ Could not load existing file registry:', error.message);
        currentFileRegistry = {};
      }
    } else if (!currentFileRegistry) {
      currentFileRegistry = {};
    }

    const portfolioData = {
      masterPortfolio: masterPortfolio,
      fileRegistry: currentFileRegistry,
      lastUpdated: new Date().toISOString(),
      version: '2.0' // Master portfolio version
    };

    fs.writeFileSync(PORTFOLIO_FILE, JSON.stringify(portfolioData, null, 2));
    console.log(`💾 Saved master portfolio: ${masterPortfolio.holdings?.length || 0} holdings, ${masterPortfolio.trades?.length || 0} trades`);
    console.log(`📁 File registry: ${Object.keys(currentFileRegistry).length} files tracked`);

    // Update watchlist cache with master portfolio holdings
    try {
      if (masterPortfolio.holdings && Array.isArray(masterPortfolio.holdings)) {
        watchlistCache.updateFromHoldings(masterPortfolio.holdings);
        console.log(`📋 Updated watchlist cache from master portfolio`);
      }
    } catch (watchlistError) {
      console.warn('⚠️ Could not update watchlist cache:', watchlistError.message);
    }
  } catch (error) {
    console.error('❌ Could not save master portfolio to file:', error.message);
  }
}

// Save portfolios to file with file-based caching structure (LEGACY - kept for compatibility)
function savePortfolios(portfolios, fileMetadata = null) {
  try {
    let portfolioData = {};
    
    // Load existing file-based data if it exists
    if (fs.existsSync(PORTFOLIO_FILE)) {
      try {
        const existingData = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
        const parsedData = JSON.parse(existingData);
        
        // Check if existing data is in new file-based format
        const isNewFormat = Object.keys(parsedData).some(key => {
          const item = parsedData[key];
          return item && item.fileMetadata && item.portfolio;
        });
        
        if (isNewFormat) {
          portfolioData = parsedData;
        }
      } catch (parseError) {
        console.warn('⚠️ Could not parse existing portfolio data, starting fresh');
      }
    }
    
    // If fileMetadata is provided, update specific files
    if (fileMetadata && Array.isArray(fileMetadata)) {
      for (const fileMeta of fileMetadata) {
        const portfolio = Array.from(portfolios.values()).find(p => p.id === fileMeta.portfolioId);
        if (portfolio) {
          portfolioData[fileMeta.filename] = {
            fileMetadata: {
              folder: fileMeta.folder,
              filename: fileMeta.filename,
              fileSize: fileMeta.fileSize,
              lastModified: fileMeta.lastModified,
              processedAt: new Date().toISOString()
            },
            portfolio: portfolio
          };
        }
      }
    } else {
      // Fallback: save all portfolios without specific file metadata (legacy mode)
      const timestamp = new Date().toISOString();
      for (const [portfolioId, portfolio] of portfolios.entries()) {
        const filename = `portfolio_${portfolioId}.csv`;
        portfolioData[filename] = {
          fileMetadata: {
            folder: 'unknown',
            filename: filename,
            fileSize: 0,
            lastModified: timestamp,
            processedAt: timestamp
          },
          portfolio: portfolio
        };
      }
    }
    
    fs.writeFileSync(PORTFOLIO_FILE, JSON.stringify(portfolioData, null, 2));
    console.log(`💾 Saved ${Object.keys(portfolioData).length} file entries containing ${portfolios.size} portfolios`);

    // Update watchlist cache with the most recent portfolio's holdings
    try {
      const portfolioEntries = Object.values(portfolioData);
      if (portfolioEntries.length > 0) {
        const mostRecentEntry = portfolioEntries.reduce((latest, current) => {
          const currentDate = new Date(current.fileMetadata?.processedAt || current.portfolio?.createdAt || 0);
          const latestDate = new Date(latest.fileMetadata?.processedAt || latest.portfolio?.createdAt || 0);
          return currentDate > latestDate ? current : latest;
        });

        const mostRecentPortfolio = mostRecentEntry.portfolio || mostRecentEntry;
        if (mostRecentPortfolio.holdings && Array.isArray(mostRecentPortfolio.holdings)) {
          watchlistCache.updateFromHoldings(mostRecentPortfolio.holdings);
          console.log(`📋 Updated watchlist cache from portfolio ${mostRecentPortfolio.id}`);
        }
      }
    } catch (watchlistError) {
      console.warn('⚠️ Could not update watchlist cache:', watchlistError.message);
    }
  } catch (error) {
    console.error('❌ Could not save portfolios to file:', error.message);
  }
}

// In-memory storage for portfolio data (in production, use a database)
const portfolios = loadPortfolios();

// Startup check for file modifications - run automatically when module loads
(async function startupFileCheck() {
  try {
    console.log('🚀 Running startup file modification check...');

    const modificationCheck = checkFileModifications();

    if (modificationCheck.hasOutdatedFiles) {
      console.log(`📄 Startup detected ${modificationCheck.outdatedFiles.length} outdated files, auto-reprocessing...`);
      console.log(`📄 Outdated files: ${modificationCheck.outdatedFiles.map(f => f.name).join(', ')}`);

      // Wait a moment for the server to fully initialize
      setTimeout(async () => {
        try {
          const result = await processUploadedFilesCore();
          if (result.statusCode === 200) {
            console.log('✅ Startup auto-reprocessing completed successfully');
          } else {
            console.warn('⚠️ Startup auto-reprocessing failed:', result.body);
          }
        } catch (error) {
          console.warn('⚠️ Startup auto-reprocessing error:', error.message);
        }
      }, 2000); // Wait 2 seconds for server to be ready
    } else {
      console.log('✅ Startup check: All files are up to date');
    }
  } catch (error) {
    console.warn('⚠️ Startup file check error:', error.message);
  }
})();

// Processing locks and request deduplication
let isProcessing = false;
const activeRequests = new Map(); // Track active requests to prevent duplicates
const portfolioRequestQueue = new Map(); // Queue for portfolio requests

// Middleware to automatically check for file modifications and reprocess if needed
// Throttle the synchronous CSV-modification scan so it doesn't run on every
// portfolio GET (it stats every tracked upload file)
let lastModificationCheckAt = 0;
const MODIFICATION_CHECK_INTERVAL_MS = 30 * 1000;

// Reprocess CSVs in the background when uploads changed on disk. Requests are
// served from existing data immediately; the core pipeline updates the
// in-memory portfolios map when processing completes and manages the
// isProcessing lock itself.
function startBackgroundReprocess() {
  processUploadedFilesCore()
    .then(result => {
      if (result.statusCode === 200) {
        console.log('✅ Background auto-reprocessing completed');
      } else {
        console.warn('⚠️ Background auto-reprocessing failed:', result.body);
      }
    })
    .catch(error => {
      console.warn('⚠️ Background auto-reprocessing error:', error.message);
    });
}

const autoReprocessMiddleware = (req, res, next) => {
  try {
    // Skip auto-check for certain endpoints to avoid infinite loops
    const skipPaths = ['/process-uploaded', '/auto-process', '/check-modifications', '/upload'];
    const shouldSkip = skipPaths.some(path => req.path.includes(path));

    if (shouldSkip || isProcessing) {
      return next();
    }

    if (Date.now() - lastModificationCheckAt < MODIFICATION_CHECK_INTERVAL_MS) {
      return next();
    }
    lastModificationCheckAt = Date.now();

    const modificationCheck = checkFileModifications();
    if (modificationCheck.hasOutdatedFiles) {
      console.log(`📄 Found ${modificationCheck.outdatedFiles.length} outdated files, reprocessing in background: ${modificationCheck.outdatedFiles.map(f => f.name).join(', ')}`);
      startBackgroundReprocess();
    }

    next();
  } catch (error) {
    console.error('❌ Auto-reprocess middleware error:', error.message);
    next(); // Continue even if auto-reprocessing fails
  }
};

// Request deduplication utility
function deduplicateRequest(key, requestPromise) {
  if (activeRequests.has(key)) {
    console.log(`🔄 Deduplicating request for key: ${key}`);
    return activeRequests.get(key);
  }
  
  const promise = requestPromise()
    .finally(() => {
      activeRequests.delete(key);
    });
  
  activeRequests.set(key, promise);
  return promise;
}

// Request queue utility for expensive operations
async function queueRequest(queueKey, operation) {
  if (portfolioRequestQueue.has(queueKey)) {
    console.log(`⏳ Queueing request for: ${queueKey}`);
    await portfolioRequestQueue.get(queueKey);
  }
  
  const promise = operation();
  portfolioRequestQueue.set(queueKey, promise);
  
  try {
    const result = await promise;
    return result;
  } finally {
    portfolioRequestQueue.delete(queueKey);
  }
}

// Helper function to get USD to CAD exchange rate
// Upload and process CSV file
router.post('/upload', upload.single('trades'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No CSV file uploaded' });
    }

    const trades = [];
    const portfolioId = Date.now().toString();

    // Parse CSV file
    fs.createReadStream(req.file.path)
      .pipe(csv())
      .on('data', (row) => {
        // Validate required columns
        if (!row.symbol || !row.date || !row.action || !row.quantity || !row.price) {
          throw new Error('Missing required columns: symbol, date, action, quantity, price');
        }

        trades.push({
          symbol: normalizeSymbol(row.symbol.toUpperCase()),
          date: new Date(row.date),
          action: row.action.toLowerCase(),
          quantity: parseFloat(row.quantity),
          price: parseFloat(row.price),
          total: parseFloat(row.quantity) * parseFloat(row.price)
        });
      })
      .on('end', async () => {
        try {
          // Clean up uploaded file
          fs.unlinkSync(req.file.path);

          // Process trades and calculate portfolio
          const portfolio = await processTrades(trades);
          
          // Store portfolio data
          portfolios.set(portfolioId, {
            id: portfolioId,
            trades: trades,
            holdings: portfolio.holdings,
            summary: portfolio.summary,
            createdAt: new Date().toISOString()
          });
          
          // Save to file
          savePortfolios(portfolios);

          res.json({
            portfolioId: portfolioId,
            message: 'Portfolio uploaded successfully',
            summary: portfolio.summary,
            holdings: portfolio.holdings
          });
        } catch (error) {
          console.error('Portfolio processing error:', error);
          res.status(500).json({ error: 'Failed to process portfolio data' });
        }
      })
      .on('error', (error) => {
        // Clean up uploaded file on error
        if (fs.existsSync(req.file.path)) {
          fs.unlinkSync(req.file.path);
        }
        res.status(400).json({ error: 'Invalid CSV format: ' + error.message });
      });

  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Failed to upload file' });
  }
});

// Check for file changes (can be called independently)
router.get('/check-changes', (req, res) => {
  try {
    const changes = fileTracker.checkForChanges();
    const stats = fileTracker.getStats();
    
    res.json({
      success: true,
      changes: changes,
      stats: stats,
      hasChanges: changes.hasChanges,
      message: changes.hasChanges ? 
        `Found ${changes.newFiles.length} new and ${changes.modifiedFiles.length} modified files` :
        'No file changes detected'
    });
  } catch (error) {
    console.error('File change check error:', error);
    res.status(500).json({ error: 'Failed to check for file changes' });
  }
});

// Check file modifications against cache
router.get('/check-modifications', (req, res) => {
  try {
    const modificationCheck = checkFileModifications();
    
    res.json({
      success: true,
      ...modificationCheck,
      message: modificationCheck.hasOutdatedFiles ? 
        `${modificationCheck.outdatedFiles.length} files need reprocessing` :
        'All files are up to date'
    });
  } catch (error) {
    console.error('File modification check error:', error);
    res.status(500).json({ error: 'Failed to check file modifications' });
  }
});

// Read and process uploaded CSV files
router.post('/process-uploaded', async (req, res) => {
  return await processUploadedFiles(req, res);
});

// Get historical data for portfolio stocks
router.get('/:portfolioId/historical', async (req, res) => {
  try {
    const { portfolioId } = req.params;
    const { period = '1y', interval = '1d' } = req.query;
    
    const portfolio = portfolios.get(portfolioId);
    if (!portfolio) {
      return res.status(404).json({ error: 'Portfolio not found' });
    }

    if (!portfolio.holdings || !Array.isArray(portfolio.holdings)) {
      return res.status(400).json({ error: 'Invalid portfolio holdings' });
    }

    // Extract stock symbols from portfolio holdings
    const stockSymbols = portfolio.holdings
      .filter(holding => holding.type === 's' && holding.quantity > 0)
      .map(holding => holding.symbol);

    if (stockSymbols.length === 0) {
      return res.json({
        portfolioId,
        symbols: [],
        results: {},
        message: 'No stock holdings found in portfolio'
      });
    }

    console.log(`📊 Fetching historical data for ${stockSymbols.length} portfolio stocks`);

    // Make request to historical endpoint
    const axios = require('axios');
    const baseURL = process.env.NODE_ENV === 'production' 
      ? 'https://yourdomain.com/api' 
      : 'http://localhost:5000/api';
    
    const response = await axios.post(`${baseURL}/historical/stocks/batch`, {
      symbols: stockSymbols,
      period,
      interval
    }, {
      timeout: 30000
    });

    res.json({
      portfolioId,
      symbols: stockSymbols,
      period,
      interval,
      ...response.data
    });

  } catch (error) {
    console.error('❌ Portfolio historical data error:', error.message);
    res.status(500).json({ 
      error: 'Failed to fetch portfolio historical data',
      message: error.message
    });
  }
});

// Get monthly holdings data with daily resolution
router.get('/:portfolioId/monthly', autoReprocessMiddleware, async (req, res) => {
  const { portfolioId } = req.params;
  
  try {
    const portfolio = portfolios.get(portfolioId);
    if (!portfolio) {
      return res.status(404).json({ error: 'Portfolio not found' });
    }
    
    if (!portfolio.holdings || !Array.isArray(portfolio.holdings)) {
      return res.status(400).json({ error: 'Invalid portfolio holdings' });
    }

    console.log(`📊 Fetching monthly data for portfolio ${portfolioId}`);
    
    // Calculate date range for last 3 months (90 days)
    const now = new Date();
    const lastMonth = new Date(now);
    lastMonth.setDate(now.getDate() - 90); // Go back 90 days (3 months)
    lastMonth.setHours(0, 0, 0, 0); // Start of day
    
    const startTimestamp = Math.floor(lastMonth.getTime() / 1000);
    const endTimestamp = Math.floor(now.getTime() / 1000);
    
    console.log(`📅 Date range: ${lastMonth.toISOString()} to ${now.toISOString()}`);

    // The monthly endpoint should get updated portfolio data with current prices first
    // Since the stored portfolio might not have the latest prices, use cache-based data
    let holdingsWithPrices = [];

    // Spot rate used only when a cached entry predates exchangeRate tracking
    const monthlySpotRate = await getUSDtoCADRate();

    if (portfolio.holdings && Array.isArray(portfolio.holdings)) {
      holdingsWithPrices = portfolio.holdings.map(holding => {
        try {
          if (!holding || !holding.symbol) {
            return null;
          }
          
          const cachedData = holdingsCache && holdingsCache.get ? holdingsCache.get(holding.symbol) : null;
          if (cachedData &&
              typeof cachedData === 'object' &&
              cachedData.cadPrice !== undefined &&
              cachedData.cadPrice !== null &&
              !isNaN(cachedData.cadPrice)) {
            const cadPrice = Number(cachedData.cadPrice) || 0;
            const exchangeRate = Number(cachedData.exchangeRate) || monthlySpotRate;

            // Convert USD holdings to CAD for calculations
            const totalInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalInvested) || 0);
            const totalAmountInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0);
            const realizedPnLCAD = holding.currency === 'USD' ? (Number(holding.realizedPnL) || 0) * exchangeRate : (Number(holding.realizedPnL) || 0);

            const currentValue = cadPrice * (Number(holding.quantity) || 0);
            const unrealizedPnL = currentValue - totalInvestedCAD;
            const totalPnL = unrealizedPnL + realizedPnLCAD;
            const amountSoldCAD = holding.currency === 'USD' ? (Number(holding.amountSold) || 0) * exchangeRate : (Number(holding.amountSold) || 0);
            const netInvestedCAD = totalAmountInvestedCAD - amountSoldCAD;
            const pnlDenominator = (totalPnL >= 0 && netInvestedCAD > 0) ? netInvestedCAD : totalAmountInvestedCAD;
            const totalPnLPercent = pnlDenominator > 0 ? (totalPnL / pnlDenominator) * 100 : 0;

            return {
              ...holding,
              companyName: cachedData.companyName || holding.symbol,
              currentPrice: cadPrice,
              currentValue: currentValue,
              unrealizedPnL: unrealizedPnL,
              totalPnL: totalPnL,
              totalPnLPercent: totalPnLPercent,
              usdPrice: Number(cachedData.usdPrice) || 0,
              exchangeRate: exchangeRate,
              cacheUsed: true
            };
          }
          
          // No cached price - never fabricate one. Include the holding only
          // if it already carries price data.
          return holding.currentPrice ? holding : null;
        } catch (error) {
          console.error(`Error processing holding ${holding?.symbol}:`, error);
          return null;
        }
      }).filter(Boolean);
    }

    console.log(`📊 Total holdings processed: ${holdingsWithPrices.length}`);

    // Show all holdings, with those having price data first
    const holdingsWithData = holdingsWithPrices
      .sort((a, b) => {
        const aHasData = a.currentPrice !== null && a.currentPrice !== undefined && a.currentPrice > 0;
        const bHasData = b.currentPrice !== null && b.currentPrice !== undefined && b.currentPrice > 0;
        
        // First, prioritize holdings with price data
        if (aHasData && !bHasData) return -1;
        if (!aHasData && bHasData) return 1;
        
        // Among holdings with data, sort by performance
        if (aHasData && bHasData) {
          return (b.totalPnLPercent || 0) - (a.totalPnLPercent || 0);
        }
        
        // Among holdings without data, sort alphabetically
        return a.symbol.localeCompare(b.symbol);
      }); // Process ALL holdings as requested
      
    console.log(`📈 Found ${holdingsWithData.length} holdings with price data:`, 
      holdingsWithData.map(h => ({ symbol: h.symbol, currentPrice: h.currentPrice, totalPnLPercent: h.totalPnLPercent })));

    if (holdingsWithData.length === 0) {
      return res.json({
        portfolioId,
        results: {},
        dateRange: {
          start: lastMonth.toISOString(),
          end: now.toISOString(),
          days: 30
        },
        summary: {
          total: 0,
          successful: 0,
          failed: 0
        },
        message: 'No holdings with price data found'
      });
    }

    console.log(`📈 Processing ${holdingsWithData.length} top performing holdings`);
    
    const results = {};
    const timeout = 30000; // 30 second timeout
    const promises = holdingsWithData.map(async (holding) => {
      try {
        const symbol = holding.symbol;
        const cacheKey = `${symbol}_monthly_1d_${startTimestamp}`;
        
        // Skip chart generation for holdings without current price data
        if (!holding.currentPrice || holding.currentPrice <= 0) {
          results[symbol] = {
            data: [],
            meta: {
              companyName: holding.companyName || holding.symbol,
              currentPrice: null,
              change: null,
              changePercent: null,
              currency: 'CAD',
              monthlyPerformance: null
            },
            success: false,
            noData: true
          };
          return;
        }
        
        // Try to get historical data from cache first (for stocks)
        if (holding.type === 's') {
          // Check cache first - ALWAYS use cache if available, regardless of needsUpdate flag
          const cachedHistorical = historicalDataCache.get(symbol, '3m');

          if (cachedHistorical && cachedHistorical.data && cachedHistorical.data.length >= 30) {
            // Use cached data (even if needsUpdate is true - we prefer cache over API calls)
            console.log(`📦 Using cached historical data for ${symbol} (${cachedHistorical.data.length} days available)`);
            const historicalData = cachedHistorical.data;
            const meta = cachedHistorical.meta;
            
            if (historicalData && historicalData.length > 0) {
              // Calculate monthly performance from cached data
              const firstPrice = historicalData[0]?.close;
              const lastPrice = historicalData[historicalData.length - 1]?.close;
              const change = lastPrice - firstPrice;
              const changePercent = firstPrice ? (change / firstPrice) * 100 : 0;

              results[symbol] = {
                data: historicalData,
                meta: {
                  ...meta,
                  companyName: meta.companyName || holding.companyName || symbol,
                  currentPrice: meta.currentPrice || holding.currentPrice,
                  change: change,
                  changePercent: changePercent,
                  monthlyPerformance: changePercent
                },
                success: true,
                fromCache: true
              };
              return;
            }
          }

          // If no cache or needs update, fetch from Yahoo Finance
          try {
            console.log(`🌐 Fetching fresh historical data for ${rawSymbol}`);
            const params = {
              period1: startTimestamp,
              period2: endTimestamp,
              interval: '1d',
              includePrePost: false
            };

            const fetched = await fetchYahooChart(rawSymbol, params, 8000);
            const response = fetched ? { data: fetched.data } : { data: {} };

            if (response.data.chart?.result?.[0]) {
              const result = response.data.chart.result[0];
              const timestamps = result.timestamp || [];
              const quotes = result.indicators.quote[0];
              const meta = result.meta;
              
              if (timestamps.length && quotes) {
                const historicalData = timestamps.map((timestamp, index) => ({
                  date: new Date(timestamp * 1000).toISOString(),
                  open: quotes.open?.[index] || null,
                  high: quotes.high?.[index] || null,
                  low: quotes.low?.[index] || null,
                  close: quotes.close?.[index] || null,
                  volume: quotes.volume?.[index] || null
                })).filter(item => item.close !== null);

                // Calculate monthly performance
                const firstPrice = historicalData[0]?.close;
                const lastPrice = historicalData[historicalData.length - 1]?.close;
                const change = lastPrice - firstPrice;
                const changePercent = firstPrice ? (change / firstPrice) * 100 : 0;

                // Cache the current price data with datetime for future use
                const currentPrice = meta.regularMarketPrice || lastPrice;
                if (currentPrice) {
                  const currency = meta.currency || 'USD';
                  const exchangeRate = await getUSDtoCADRate();

                  let cadPrice, usdPrice;
                  if (currency === 'CAD') {
                    // Price is already in CAD (e.g., Canadian stocks like XEQT.TO)
                    cadPrice = currentPrice;
                    usdPrice = currentPrice / exchangeRate;
                  } else {
                    // Price is in USD, convert to CAD
                    cadPrice = currentPrice * exchangeRate;
                    usdPrice = currentPrice;
                  }

                  holdingsCache.update(rawSymbol, {
                    price: currentPrice,
                    usdPrice: usdPrice,
                    cadPrice: cadPrice,
                    companyName: meta.longName || meta.shortName || rawSymbol,
                    exchangeRate: exchangeRate,
                    fetchedAt: new Date().toISOString(),
                    currency: currency
                  });
                  console.log(`💾 Cached price data for ${rawSymbol}: $${currentPrice} ${currency} ($${cadPrice.toFixed(2)} CAD) at ${new Date().toISOString()}`);
                }

                // Cache the historical data
                const historicalCacheData = {
                  data: historicalData,
                  meta: {
                    companyName: meta.longName || meta.shortName || holding.companyName || symbol,
                    currentPrice: currentPrice || holding.currentPrice,
                    currency: meta.currency || 'USD'
                  },
                  dateRange: {
                    start: new Date(startTimestamp * 1000).toISOString(),
                    end: new Date(endTimestamp * 1000).toISOString(),
                    days: 30
                  }
                };
                
                historicalDataCache.updateIncremental(symbol, historicalCacheData.data);

                results[symbol] = {
                  data: historicalData,
                  meta: {
                    companyName: meta.longName || meta.shortName || holding.companyName || symbol,
                    currentPrice: currentPrice || holding.currentPrice,
                    change: change,
                    changePercent: changePercent,
                    currency: meta.currency || 'USD',
                    monthlyPerformance: changePercent
                  },
                  success: true,
                  fromCache: false
                };
                return;
              }
            }
          } catch (error) {
            console.warn(`⚠️ Yahoo Finance failed for ${symbol}: ${error.message}`);
            
            // Try to use stale cache data if available
            if (cachedHistorical && cachedHistorical.data && cachedHistorical.data.length > 0) {
              console.log(`📦 Using stale cached data for ${symbol} due to API failure`);
              const historicalData = cachedHistorical.data;
              const meta = cachedHistorical.meta;
              
              const firstPrice = historicalData[0]?.close;
              const lastPrice = historicalData[historicalData.length - 1]?.close;
              const change = lastPrice - firstPrice;
              const changePercent = firstPrice ? (change / firstPrice) * 100 : 0;

              results[symbol] = {
                data: historicalData,
                meta: {
                  ...meta,
                  companyName: meta.companyName || holding.companyName || symbol,
                  currentPrice: meta.currentPrice || holding.currentPrice,
                  change: change,
                  changePercent: changePercent,
                  monthlyPerformance: changePercent
                },
                success: true,
                fromCache: true,
                stale: true
              };
              return;
            }
          }
        }
        
        // For crypto, don't generate mock data - historical data unavailable
        if (holding.type === 'c') {
          results[symbol] = {
            data: [],
            meta: {
              companyName: holding.companyName || holding.symbol,
              currentPrice: holding.currentPrice,
              change: null,
              changePercent: null,
              currency: 'CAD',
              monthlyPerformance: null
            },
            success: false,
            noData: true
          };
          return;
        }
        
        // Fallback: Generate mock daily data for the last month (stocks only)
        console.log(`🔄 Generating mock monthly data for ${symbol}`);
        const mockData = [];
        const daysInPeriod = 30;
        const basePrice = holding.currentPrice || 200;
        // Cap the total change to realistic values (-50% to +50%)
        const totalChange = Math.max(-50, Math.min(50, holding.totalPnLPercent || 5));
        const mockChangePercent = totalChange;
        
        for (let i = 0; i <= daysInPeriod; i++) {
          const dayDate = new Date(lastMonth.getTime() + (i * 24 * 60 * 60 * 1000));
          const progress = i / daysInPeriod;
          const priceChange = (totalChange / 100) * basePrice * progress;
          const dailyPrice = basePrice + priceChange + (Math.random() - 0.5) * basePrice * 0.02; // Add daily volatility
          
          mockData.push({
            date: dayDate.toISOString(),
            open: dailyPrice * (1 + (Math.random() - 0.5) * 0.02),
            high: dailyPrice * (1 + Math.random() * 0.03),
            low: dailyPrice * (1 - Math.random() * 0.03),
            close: dailyPrice,
            volume: Math.floor(Math.random() * 5000000) + 500000
          });
        }
        
        results[symbol] = {
          data: mockData,
          meta: {
            companyName: holding.companyName || holding.symbol,
            currentPrice: holding.currentPrice,
            change: holding.totalPnL,
            changePercent: holding.totalPnLPercent,
            currency: 'CAD',
            monthlyPerformance: mockChangePercent
          },
          success: true,
          mock: true
        };
        
      } catch (error) {
        console.error(`❌ Failed to process monthly data for ${holding.symbol}: ${error.message}`);
        results[holding.symbol] = {
          error: error.message,
          success: false
        };
      }
    });

    try {
      await Promise.race([
        Promise.all(promises),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Monthly data timeout')), timeout))
      ]);
    } catch (error) {
      console.warn(`⚠️ Monthly data processing timed out or failed: ${error.message}`);
      // Continue with whatever results we have
    }
    
    const successCount = Object.values(results).filter(r => r.success).length;

    res.json({
      portfolioId,
      results,
      dateRange: {
        start: lastMonth.toISOString(),
        end: now.toISOString(),
        days: 30
      },
      summary: {
        total: Object.keys(results).length,
        successful: successCount,
        failed: Object.keys(results).length - successCount
      },
      message: `Retrieved monthly data for ${successCount} holdings`
    });

  } catch (error) {
    console.error('❌ Portfolio monthly data error:', error.message);
    res.status(500).json({ 
      error: 'Failed to fetch portfolio monthly data',
      message: error.message
    });
  }
});

// Watchlist management endpoints
router.get('/watchlist', (req, res) => {
  try {
    const watchlist = watchlistCache.getWatchlist();
    res.json({
      success: true,
      watchlist,
      message: `Watchlist contains ${watchlist.totalSymbols} symbols (${watchlist.active.length} active, ${watchlist.inactive.length} inactive)`
    });
  } catch (error) {
    console.error('Watchlist fetch error:', error);
    res.status(500).json({ error: 'Failed to get watchlist' });
  }
});

router.get('/watchlist/stats', (req, res) => {
  try {
    const stats = watchlistCache.getStats();
    res.json({
      success: true,
      stats,
      message: `Watchlist: ${stats.activeCount} active, ${stats.inactiveCount} inactive symbols`
    });
  } catch (error) {
    console.error('Watchlist stats error:', error);
    res.status(500).json({ error: 'Failed to get watchlist statistics' });
  }
});

router.post('/watchlist/add', (req, res) => {
  try {
    const { symbol, isActive } = req.body;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    watchlistCache.addSymbol(symbol, isActive !== false);
    const watchlist = watchlistCache.getWatchlist();

    res.json({
      success: true,
      watchlist,
      message: `Added ${symbol} to ${isActive !== false ? 'active' : 'inactive'} watchlist`
    });
  } catch (error) {
    console.error('Watchlist add error:', error);
    res.status(500).json({ error: 'Failed to add symbol to watchlist' });
  }
});

router.delete('/watchlist/remove/:symbol', (req, res) => {
  try {
    const { symbol } = req.params;
    const removed = watchlistCache.removeSymbol(symbol);

    if (removed) {
      const watchlist = watchlistCache.getWatchlist();
      res.json({
        success: true,
        watchlist,
        message: `Removed ${symbol} from watchlist`
      });
    } else {
      res.status(404).json({ error: `Symbol ${symbol} not found in watchlist` });
    }
  } catch (error) {
    console.error('Watchlist remove error:', error);
    res.status(500).json({ error: 'Failed to remove symbol from watchlist' });
  }
});

router.delete('/watchlist/clear', (req, res) => {
  try {
    const result = watchlistCache.clearAll();
    res.json({
      success: true,
      message: `Cleared watchlist: ${result.activeCount} active, ${result.inactiveCount} inactive symbols removed`
    });
  } catch (error) {
    console.error('Watchlist clear error:', error);
    res.status(500).json({ error: 'Failed to clear watchlist' });
  }
});

router.post('/watchlist/refresh', (req, res) => {
  try {
    // Get the most recent portfolio and refresh watchlist
    const PORTFOLIO_FILE = path.join(__dirname, '../data/cache', 'portfolios.json');

    if (fs.existsSync(PORTFOLIO_FILE)) {
      const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
      const portfolioData = JSON.parse(data);
      const portfolios = Object.values(portfolioData);

      if (portfolios.length > 0) {
        const mostRecentEntry = portfolios.reduce((latest, current) => {
          const currentDate = new Date(current.fileMetadata?.processedAt || current.portfolio?.createdAt || current.createdAt || 0);
          const latestDate = new Date(latest.fileMetadata?.processedAt || latest.portfolio?.createdAt || latest.createdAt || 0);
          return currentDate > latestDate ? current : latest;
        });

        const mostRecentPortfolio = mostRecentEntry.portfolio || mostRecentEntry;

        if (mostRecentPortfolio.holdings && Array.isArray(mostRecentPortfolio.holdings)) {
          watchlistCache.updateFromHoldings(mostRecentPortfolio.holdings);
          const watchlist = watchlistCache.getWatchlist();

          res.json({
            success: true,
            watchlist,
            message: `Refreshed watchlist from portfolio: ${watchlist.active.length} active, ${watchlist.inactive.length} inactive symbols`
          });
        } else {
          res.status(404).json({ error: 'No holdings found in most recent portfolio' });
        }
      } else {
        res.status(404).json({ error: 'No portfolios found' });
      }
    } else {
      res.status(404).json({ error: 'No portfolio file found' });
    }
  } catch (error) {
    console.error('Watchlist refresh error:', error);
    res.status(500).json({ error: 'Failed to refresh watchlist' });
  }
});

// Add symbol to custom watchlist
router.post('/watchlist/custom/add', async (req, res) => {
  try {
    const { symbol } = req.body;

    if (!symbol) {
      return res.status(400).json({ error: 'Symbol is required' });
    }

    const added = watchlistCache.addCustomSymbol(symbol);
    const watchlist = watchlistCache.getWatchlist();

    // If symbol was successfully added, trigger historical cache update in background
    if (added) {
      setTimeout(async () => {
        try {
          console.log(`📈 Fetching historical data for newly added custom symbol ${symbol}...`);
          const historicalDataPreloader = require('../historical-data-preloader');
          await historicalDataPreloader.quickUpdateSymbols([symbol.toUpperCase()]);
          console.log(`✅ Historical cache updated for ${symbol}`);
        } catch (error) {
          console.error(`❌ Error updating historical cache for ${symbol}:`, error.message);
        }
      }, 500); // Start 500ms after response to avoid delaying user response
    }

    res.json({
      success: true,
      added,
      watchlist,
      message: added
        ? `Added ${symbol.toUpperCase()} to custom watchlist`
        : `${symbol.toUpperCase()} already in custom watchlist`
    });
  } catch (error) {
    console.error('Custom watchlist add error:', error);
    res.status(500).json({ error: 'Failed to add symbol to custom watchlist' });
  }
});

// Remove symbol from custom watchlist
router.delete('/watchlist/custom/remove/:symbol', (req, res) => {
  try {
    const { symbol } = req.params;
    const removed = watchlistCache.removeCustomSymbol(symbol);

    if (removed) {
      const watchlist = watchlistCache.getWatchlist();
      res.json({
        success: true,
        watchlist,
        message: `Removed ${symbol.toUpperCase()} from custom watchlist`
      });
    } else {
      res.status(404).json({ error: `Symbol ${symbol} not found in custom watchlist` });
    }
  } catch (error) {
    console.error('Custom watchlist remove error:', error);
    res.status(500).json({ error: 'Failed to remove symbol from custom watchlist' });
  }
});

// ==================== INSIGHTS ENDPOINT ====================
// GET /api/portfolio/insights - Get win/loss analysis and cost basis insights
// NOTE: This MUST come before /:portfolioId route to avoid parameter matching
router.get('/insights', async (req, res) => {
  try {
    const portfolios = loadPortfolios();
    const masterPortfolio = portfolios.get(MASTER_PORTFOLIO_ID);

    if (!masterPortfolio || !masterPortfolio.trades || masterPortfolio.trades.length === 0) {
      return res.json({
        positions: [],
        winLossStats: null,
        message: 'No portfolio data found. Upload CSV files to see insights.'
      });
    }

    // Fetch current prices for holdings
    let holdingsWithPrices = [];
    if (masterPortfolio.holdings && masterPortfolio.holdings.length > 0) {
      console.log('📊 Fetching current prices for insights...');
      holdingsWithPrices = await getCurrentPrices(masterPortfolio.holdings);
    }

    // Convert holdings to position format with cost basis
    const positions = holdingsWithPrices.map(holding => {
      const currentPrice = holding.currentPrice || 0;
      const shares = holding.quantity || 0;
      const marketValue = currentPrice * shares;
      const totalCost = holding.totalInvested || 0;
      const unrealizedPnL = marketValue - totalCost;
      const unrealizedPnLPercent = totalCost > 0 ? (unrealizedPnL / totalCost) * 100 : 0;

      return {
        symbol: holding.symbol,
        shares,
        averageCost: holding.averageCost || (totalCost / shares),
        totalCost,
        currentPrice,
        marketValue,
        unrealizedPnL,
        unrealizedPnLPercent,
        realizedPnL: holding.realizedPnL || 0,
        totalPnL: unrealizedPnL + (holding.realizedPnL || 0),
        sector: holding.sector && holding.sector !== 'null' ? holding.sector : 'Unknown',
        type: holding.type || 's'
      };
    });

    // Attach first-buy metadata to each position
    const firstBuyBySymbol = {};
    masterPortfolio.trades.forEach(t => {
      if (t.action === 'buy') {
        const existing = firstBuyBySymbol[t.symbol];
        if (!existing || new Date(t.date) < new Date(existing.date)) {
          firstBuyBySymbol[t.symbol] = t;
        }
      }
    });
    positions.forEach(p => {
      const first = firstBuyBySymbol[p.symbol];
      if (first) {
        p.firstBuyDate = first.date;
        p.firstBuyPrice = first.price;
        p.holdingDays = Math.floor((Date.now() - new Date(first.date).getTime()) / 86400000);
      }
    });

    // Calculate win/loss stats from realized trades
    const winLossStats = await calculateWinLossStats(masterPortfolio.trades);

    // Calculate sector performance
    const sectorPerformance = calculateSectorPerformance(holdingsWithPrices, masterPortfolio.trades);

    // Calculate tax loss harvesting candidates
    const taxLossHarvesting = calculateTaxLossHarvesting(positions);

    // Calculate portfolio health metrics
    const portfolioHealth = calculatePortfolioHealth(positions, holdingsWithPrices);

    // Calculate time-based insights
    const timeBasedInsights = calculateTimeBasedInsights(masterPortfolio.trades);

    // Calculate account placement analysis (async — fetches dividend yields from Finnhub)
    const accountPlacements = await calculateAccountPlacements(masterPortfolio.trades, positions);

    // Fetch recurring investments data
    let recurringInvestments = [];
    try {
      const recurringService = require('../services/recurring-investments');
      const recurringData = await recurringService.getAllRecurringInvestments();
      recurringInvestments = recurringData.investments || [];
    } catch (error) {
      console.log('Could not fetch recurring investments:', error.message);
    }

    res.json({
      positions,
      winLossStats,
      sectorPerformance,
      taxLossHarvesting,
      portfolioHealth,
      timeBasedInsights,
      recurringInvestments,
      accountPlacements
    });
  } catch (error) {
    console.error('Error fetching insights:', error);
    res.status(500).json({ error: 'Failed to fetch insights', details: error.message });
  }
});

// Per-account share distribution (TFSA / RRSP / FHSA / Non-Reg)
// Returns net shares per (symbol, account) so the frontend can multiply by its live currentValue,
// ensuring account values always sum to the displayed portfolio total. Also returns realized P&L
// per account, so callers can show total (realized + unrealized) return per account.
// NOTE: must be before /:portfolioId to avoid parameter matching
router.get('/account-breakdown', async (req, res) => {
  try {
    const portfolios = loadPortfolios();
    const masterPortfolio = portfolios.get(MASTER_PORTFOLIO_ID);
    if (!masterPortfolio || !masterPortfolio.trades) {
      return res.json({ symbolShares: {}, realizedPnL: { TFSA: 0, RRSP: 0, FHSA: 0, 'Non-Reg': 0 } });
    }

    const questradeAccountLookup = buildAccountTypeLookup();
    const ACCOUNTS = ['TFSA', 'RRSP', 'FHSA', 'Non-Reg'];
    const acctOf = (trade) => {
      const a = getAccountTypeFromTrade(trade, questradeAccountLookup);
      return ACCOUNTS.includes(a) ? a : 'Non-Reg';
    };
    // Upload folder is the broker of record; crypto-exchange trades belong to neither
    const brokerOf = (trade) =>
      trade.folder === 'questrade' ? 'Q' : trade.folder === 'wealthsimple' ? 'W' : null;

    // Net shares per (symbol, account)
    const raw = {};
    for (const trade of masterPortfolio.trades) {
      const acct = acctOf(trade);
      if (!raw[trade.symbol]) raw[trade.symbol] = { TFSA: 0, RRSP: 0, FHSA: 0, 'Non-Reg': 0 };
      if (trade.action === 'buy') raw[trade.symbol][acct] += trade.quantity;
      else if (trade.action === 'sell') raw[trade.symbol][acct] -= trade.quantity;
    }

    // Drop symbols with no net holdings (fully sold)
    const symbolShares = {};
    for (const [sym, dist] of Object.entries(raw)) {
      const total = Object.values(dist).reduce((s, v) => s + v, 0);
      if (total > 0.001) symbolShares[sym] = dist;
    }

    // Realized P&L. Mirrors processTrades() exactly — same trade ordering, same skip rules,
    // same average-cost basis — but bucketed by the supplied key so a sale realizes against
    // the average cost of that bucket's own shares.
    const usdToCadRate = await getUSDtoCADRate();
    // `siblingKeysOf` (optional) names buckets that may cover a sell the trade's own bucket
    // can't. Shares move over at the sibling's average cost, modelling an in-kind transfer
    // between brokers — without it a position opened at one broker and sold at the other
    // would clamp and silently drop its proceeds.
    const costLots = (keyOf, siblingKeysOf) => {
      const lots = new Map();
      for (const trade of orderTradesForCosting(masterPortfolio.trades)) {
        if (trade.action === 'sell' && (trade.total === 0 || trade.price === 0)) continue;
        if (trade.action === 'buy' && trade.total === 0 && trade.price === 0) continue;

        const key = keyOf(trade);
        if (key === null) continue;
        if (!lots.has(key)) {
          lots.set(key, {
            account: acctOf(trade), broker: brokerOf(trade), isCrypto: trade.type === 'c',
            quantity: 0, averagePrice: 0, totalInvested: 0,
            totalAmountInvested: 0, amountSold: 0, totalBuyAmount: 0, totalBuyShares: 0,
          });
        }
        const lot = lots.get(key);
        const tradeTotalCAD = trade.currency === 'USD' ? trade.total * usdToCadRate : trade.total;

        // Pull in shares from a sibling bucket before the sell branch can clamp
        if (trade.action === 'sell' && lot.quantity < trade.quantity && siblingKeysOf) {
          for (const sibKey of siblingKeysOf(trade)) {
            if (lot.quantity >= trade.quantity) break;
            const sib = sibKey === key ? null : lots.get(sibKey);
            if (!sib || sib.quantity <= 0) continue;

            const move = Math.min(trade.quantity - lot.quantity, sib.quantity);
            const movedCost = move * sib.averagePrice;
            // Removing shares and their cost at the average leaves the average unchanged
            sib.quantity -= move;
            sib.totalBuyShares = Math.max(0, sib.totalBuyShares - move);
            sib.totalBuyAmount = Math.max(0, sib.totalBuyAmount - movedCost);
            sib.totalAmountInvested -= movedCost;
            sib.totalInvested = sib.quantity * sib.averagePrice;

            lot.quantity += move;
            lot.totalBuyShares += move;
            lot.totalBuyAmount += movedCost;
            lot.totalAmountInvested += movedCost;
            lot.averagePrice = lot.totalBuyShares > 0 ? lot.totalBuyAmount / lot.totalBuyShares : 0;
            lot.totalInvested = lot.quantity * lot.averagePrice;
          }
        }

        if (trade.action === 'buy') {
          lot.totalBuyAmount += tradeTotalCAD;
          lot.totalBuyShares += trade.quantity;
          lot.quantity += trade.quantity;
          lot.totalAmountInvested += tradeTotalCAD;
          lot.averagePrice = lot.totalBuyShares > 0 ? lot.totalBuyAmount / lot.totalBuyShares : 0;
          lot.totalInvested = lot.quantity * lot.averagePrice;
        } else if (trade.action === 'sell') {
          if (lot.quantity < trade.quantity) {
            // Oversell (usually a transfer-in with no matching buy) — realize only what we hold
            const adjustedTotal = tradeTotalCAD * (lot.quantity / trade.quantity);
            lot.quantity = 0;
            lot.amountSold += adjustedTotal;
            lot.totalInvested = 0;
            lot.totalBuyShares = 0;
            lot.totalBuyAmount = 0;
            lot.averagePrice = 0;
          } else {
            lot.quantity -= trade.quantity;
            lot.amountSold += tradeTotalCAD;
            lot.totalInvested = lot.quantity * lot.averagePrice;
            if (lot.quantity < 1e-9) {
              lot.quantity = 0;
              lot.totalInvested = 0;
              lot.totalBuyShares = 0;
              lot.totalBuyAmount = 0;
              lot.averagePrice = 0;
            }
          }
        }
      }
      return lots;
    };

    const zero = () => ({ TFSA: 0, RRSP: 0, FHSA: 0, 'Non-Reg': 0 });
    const realizedPnL   = zero();
    const grossInvested = zero(); // every buy ever made
    const amountSold    = zero(); // proceeds of every sell
    // Same three, restricted to crypto, so callers can net crypto out of a P&L figure
    const crypto = { realizedPnL: zero(), grossInvested: zero(), amountSold: zero() };

    for (const lot of costLots(t => `${t.symbol}|${acctOf(t)}`).values()) {
      const costBasisOfSoldShares = lot.totalAmountInvested - lot.totalInvested;
      const realized = lot.amountSold === 0 ? 0 : lot.amountSold - costBasisOfSoldShares;

      grossInvested[lot.account] += lot.totalAmountInvested;
      amountSold[lot.account]    += lot.amountSold;
      realizedPnL[lot.account]   += realized;

      if (lot.isCrypto) {
        crypto.grossInvested[lot.account] += lot.totalAmountInvested;
        crypto.amountSold[lot.account]    += lot.amountSold;
        crypto.realizedPnL[lot.account]   += realized;
      }
    }

    // Broker split (Q = Questrade, W = Wealthsimple). Separate lot walk keyed by
    // (symbol, account, broker), with sells able to borrow shares from the sibling broker
    // so a position transferred between brokers still realizes against its real cost.
    // Crypto-exchange trades belong to neither broker and are skipped.
    // These sum to the account figures to within a few dollars: a borrowed share carries the
    // sibling's average cost, which blends differently than the single account-wide average.
    const brokers = {};
    for (const a of ACCOUNTS) brokers[a] = { Q: { realizedPnL: 0, grossInvested: 0, amountSold: 0 },
                                             W: { realizedPnL: 0, grossInvested: 0, amountSold: 0 } };
    const brokerLots = costLots(
      t => brokerOf(t) && `${t.symbol}|${acctOf(t)}|${brokerOf(t)}`,
      t => ['Q', 'W'].map(b => `${t.symbol}|${acctOf(t)}|${b}`),
    );
    for (const lot of brokerLots.values()) {
      const b = brokers[lot.account][lot.broker];
      const costBasisOfSoldShares = lot.totalAmountInvested - lot.totalInvested;
      b.realizedPnL   += lot.amountSold === 0 ? 0 : lot.amountSold - costBasisOfSoldShares;
      b.grossInvested += lot.totalAmountInvested;
      b.amountSold    += lot.amountSold;
    }

    // Net shares per (symbol, account, broker) so open-position value can be split too
    const brokerShares = {};
    for (const trade of masterPortfolio.trades) {
      const broker = brokerOf(trade);
      if (!broker || !symbolShares[trade.symbol]) continue;
      const acct = acctOf(trade);
      if (!brokerShares[trade.symbol]) brokerShares[trade.symbol] = {};
      if (!brokerShares[trade.symbol][acct]) brokerShares[trade.symbol][acct] = { Q: 0, W: 0 };
      const sign = trade.action === 'buy' ? 1 : trade.action === 'sell' ? -1 : 0;
      brokerShares[trade.symbol][acct][broker] += sign * trade.quantity;
    }

    res.json({ symbolShares, realizedPnL, grossInvested, amountSold, crypto, brokers, brokerShares });
  } catch (error) {
    res.status(500).json({ error: 'Failed to compute account breakdown', details: error.message });
  }
});

// Get portfolio summary
const DIVIDEND_CACHE_FILE = path.join(__dirname, '../data/cache/dividend-cache.json');

// NOTE: must stay registered before GET /:portfolioId or that param route
// captures the "dividends" path segment
router.get('/dividends', (req, res) => {
  try {
    if (!fs.existsSync(DIVIDEND_CACHE_FILE)) {
      return res.json({ dividends: {} });
    }
    const raw = JSON.parse(fs.readFileSync(DIVIDEND_CACHE_FILE, 'utf8'));
    const TTL_7D = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const dividends = {};
    for (const [symbol, entry] of Object.entries(raw)) {
      if (now - entry.fetchedAt < TTL_7D && entry.data) {
        const yield_ = entry.data.dividendYieldTTM ?? entry.data.dividendYield ?? null;
        if (yield_ !== null && yield_ !== undefined) {
          dividends[symbol] = yield_;
        }
      }
    }
    res.json({ dividends });
  } catch (err) {
    console.error('Error reading dividend cache:', err.message);
    res.json({ dividends: {} });
  }
});

router.get('/:portfolioId', autoReprocessMiddleware, async (req, res) => {
  const { portfolioId } = req.params;
  
  try {
    console.log('🔍 Portfolio GET request received for ID:', portfolioId);
    
    const { refresh } = req.query;

    if (!portfolioId) {
      console.log('❌ No portfolio ID provided');
      return res.status(400).json({ error: 'Portfolio ID is required' });
    }
    
    console.log('📊 Current portfolios in memory:', Array.from(portfolios.keys()));
    const portfolio = portfolios.get(portfolioId);

    if (!portfolio) {
      console.log('❌ Portfolio not found:', portfolioId);
      return res.status(404).json({ error: 'Portfolio not found' });
    }

    console.log('✅ Portfolio found, validating structure...');
    console.log('Portfolio structure:', {
      hasHoldings: !!portfolio.holdings,
      holdingsType: typeof portfolio.holdings,
      holdingsLength: portfolio.holdings ? portfolio.holdings.length : 'N/A',
      hasSummary: !!portfolio.summary,
      summaryType: typeof portfolio.summary
    });

    // Validate portfolio structure
    if (!portfolio.holdings || !Array.isArray(portfolio.holdings)) {
      console.error('❌ Invalid portfolio structure:', portfolio);
      return res.status(500).json({ error: 'Invalid portfolio data structure' });
    }

    console.log('🔄 Serving portfolio from cache for', portfolio.holdings.length, 'holdings...');

    // Step 1: Kick off a deduplicated background price refresh. The response
    // is served from the cache immediately - requests never wait on Yahoo.
    triggerBackgroundPriceRefresh(portfolio.holdings);

    // Spot rate used only when a cached entry predates exchangeRate tracking
    const spotRateForDisplay = await getUSDtoCADRate();

    // Step 2: Process holdings with cached data
    let holdingsWithPrices;
    try {
      console.log('📊 Step 2: Processing holdings with price data...');
      holdingsWithPrices = portfolio.holdings.map(holding => {
        try {
          if (!holding || !holding.symbol) {
            console.warn('Invalid holding object:', holding);
            return null;
          }

          const cachedData = holdingsCache && holdingsCache.get ? holdingsCache.get(holding.symbol) : null;
          if (cachedData &&
              typeof cachedData === 'object' &&
              cachedData.cadPrice !== undefined &&
              cachedData.cadPrice !== null &&
              !isNaN(cachedData.cadPrice)) {
            const cadPrice = Number(cachedData.cadPrice) || 0;
            const exchangeRate = Number(cachedData.exchangeRate) || spotRateForDisplay;

            // Convert USD holdings to CAD for calculations
            const totalInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalInvested) || 0);
            const totalAmountInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0);
            const realizedPnLCAD = holding.currency === 'USD' ? (Number(holding.realizedPnL) || 0) * exchangeRate : (Number(holding.realizedPnL) || 0);

            const currentValue = cadPrice * (Number(holding.quantity) || 0);
            const unrealizedPnL = currentValue - totalInvestedCAD;
            const totalPnL = unrealizedPnL + realizedPnLCAD;
            const amountSoldCAD2 = holding.currency === 'USD' ? (Number(holding.amountSold) || 0) * exchangeRate : (Number(holding.amountSold) || 0);
            const netInvestedCAD2 = totalAmountInvestedCAD - amountSoldCAD2;
            const pnlDenominator2 = (totalPnL >= 0 && netInvestedCAD2 > 0) ? netInvestedCAD2 : totalAmountInvestedCAD;
            const totalPnLPercent = pnlDenominator2 > 0 ? (totalPnL / pnlDenominator2) * 100 : 0;

            console.log(`💰 Using cached data for ${holding.symbol}: $${cadPrice.toFixed(2)} CAD (age: ${cachedData.fetchedAt ? Math.round((Date.now() - new Date(cachedData.fetchedAt).getTime()) / 1000 / 60) : 'unknown'} min)`);

            return {
              ...holding,
              companyName: cachedData.companyName || holding.symbol,
              sector: cachedData.sector || holding.sector || null, // Use sector from cache, fallback to holding
              subsector: cachedData.subsector || null,
              currentPrice: cadPrice,
              currentValue: currentValue,
              unrealizedPnL: unrealizedPnL,
              totalPnL: totalPnL,
              totalPnLPercent: totalPnLPercent,
              usdPrice: Number(cachedData.usdPrice) || 0,
              exchangeRate: exchangeRate,
              cacheUsed: true,
              priceStale: holdingsCache.isStale(holding.symbol),
              priceAsOf: cachedData.fetchedAt || null
            };
          }

          // No cached price - never fabricate one. Null values make missing
          // data visible instead of quietly repricing the portfolio.
          // Return holding with null values if no data available
          return {
            ...holding,
            companyName: holding.symbol,
            currentPrice: null,
            currentValue: null,
            unrealizedPnL: null,
            totalPnL: null,
            totalPnLPercent: null,
            usdPrice: null,
            exchangeRate: null,
            cacheUsed: false,
            fallbackUsed: false
          };
        } catch (holdingError) {
          console.error(`Error processing holding ${holding?.symbol}:`, holdingError);
          return holding;
        }
      }).filter(Boolean); // Remove null entries
      console.log('✅ Cache-only processing completed');
    } catch (error) {
      console.error('❌ Cache processing failed:', error);
      // Ultimate fallback - return original holdings with basic structure
      holdingsWithPrices = portfolio.holdings.map(holding => ({
        ...holding,
        companyName: holding.symbol,
        currentPrice: null,
        currentValue: null,
        unrealizedPnL: null,
        totalPnL: null,
        totalPnLPercent: null,
        usdPrice: null,
        exchangeRate: null,
        cacheUsed: false,
        fallbackUsed: false
      }));
    }

    // Validate holdingsWithPrices
    if (!holdingsWithPrices || !Array.isArray(holdingsWithPrices)) {
      console.error('❌ Failed to process holdings with prices');
      return res.status(500).json({ error: 'Failed to process portfolio holdings' });
    }

    console.log('📤 Sending portfolio response...');
    res.json({
      id: portfolioId,
      summary: portfolio.summary || {},
      holdings: holdingsWithPrices,
      trades: portfolio.trades || [],
      createdAt: portfolio.createdAt,
      lastUpdated: new Date().toISOString(),
      dataSource: 'API'
    });
    console.log('✅ Portfolio response sent successfully');
  } catch (error) {
    console.error('❌ Portfolio retrieval error:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ error: 'Failed to retrieve portfolio', details: error.message });
  }
});

// Get all portfolios
router.get('/', autoReprocessMiddleware, (req, res) => {
  try {
    const portfolioList = Array.from(portfolios.values()).map(portfolio => ({
      id: portfolio.id,
      summary: portfolio.summary,
      createdAt: portfolio.createdAt,
      lastUpdated: new Date().toISOString()
    }));

    res.json(portfolioList);
  } catch (error) {
    console.error('Portfolio list error:', error);
    res.status(500).json({ error: 'Failed to retrieve portfolios' });
  }
});

// Delete portfolio
router.delete('/:portfolioId', (req, res) => {
  try {
    const { portfolioId } = req.params;
    const deleted = portfolios.delete(portfolioId);

    if (!deleted) {
      return res.status(404).json({ error: 'Portfolio not found' });
    }

    // Save to file after deletion (no specific file metadata needed for deletion)
    savePortfolios(portfolios);

    res.json({ message: 'Portfolio deleted successfully' });
  } catch (error) {
    console.error('Portfolio deletion error:', error);
    res.status(500).json({ error: 'Failed to delete portfolio' });
  }
});

// Get portfolio data from cache only (no API calls) - for instant loading
router.get('/:portfolioId/cached', async (req, res) => {
  const { portfolioId } = req.params;
  
  try {
    if (!portfolioId) {
      console.log('❌ No portfolio ID provided');
      return res.status(400).json({ error: 'Portfolio ID is required' });
    }
    
    const portfolio = portfolios.get(portfolioId);

    if (!portfolio) {
      console.log('❌ Portfolio not found:', portfolioId);
      return res.status(404).json({ error: 'Portfolio not found' });
    }

    
    // Validate portfolio structure
    if (!portfolio.holdings || !Array.isArray(portfolio.holdings)) {
      console.error('❌ Invalid portfolio structure:', portfolio);
      return res.status(500).json({ error: 'Invalid portfolio data structure' });
    }

    // Spot rate used only when a cached entry predates exchangeRate tracking
    const spotRate = await getUSDtoCADRate();

    // Return portfolio data merged with current cached holdings prices (no fresh API calls)
    const holdingsWithCachedPrices = portfolio.holdings.map(holding => {
      const symbol = holding.symbol;
      const cachedHolding = holdingsCache?.cache?.get(symbol);

      if (cachedHolding) {
        // Calculate current values using cached prices
        const currentPrice = cachedHolding.cadPrice || cachedHolding.price || null;
        const exchangeRate = cachedHolding.exchangeRate || spotRate;

        // Convert USD holdings to CAD for calculations
        const totalInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalInvested) || 0);
        const totalAmountInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0);
        const realizedPnLCAD = holding.currency === 'USD' ? (Number(holding.realizedPnL) || 0) * exchangeRate : (Number(holding.realizedPnL) || 0);

        const currentValue = currentPrice ? holding.quantity * currentPrice : 0;
        // If no price data, unrealized P&L is negative cost basis (total loss)
        const unrealizedPnL = currentValue - totalInvestedCAD;
        const totalPnL = unrealizedPnL + realizedPnLCAD;
        const amountSoldCAD5 = holding.currency === 'USD' ? (Number(holding.amountSold) || 0) * exchangeRate : (Number(holding.amountSold) || 0);
        const netInvestedCAD5 = totalAmountInvestedCAD - amountSoldCAD5;
        const pnlDenominator5 = (totalPnL >= 0 && netInvestedCAD5 > 0) ? netInvestedCAD5 : totalAmountInvestedCAD;

        return {
          ...holding,
          currentPrice: currentPrice,
          currentValue: currentValue,
          unrealizedPnL: unrealizedPnL,
          realizedPnL: realizedPnLCAD,
          totalPnL: totalPnL,
          totalPnLPercent: pnlDenominator5 > 0 ? (totalPnL / pnlDenominator5) * 100 : 0,
          companyName: cachedHolding.companyName || holding.companyName || symbol,
          sector: cachedHolding.sector || holding.sector || null,
          subsector: cachedHolding.subsector || null,
          cacheUsed: true,
          cacheTimestamp: cachedHolding.lastUpdated || cachedHolding.fetchedAt
        };
      } else {
        // No cached data available
        // Convert USD holdings to CAD for calculations
        const exchangeRate = spotRate;
        const totalInvestedCAD = holding.currency === 'USD' ? (Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalInvested) || 0);
        const realizedPnLCAD = holding.currency === 'USD' ? (Number(holding.realizedPnL) || 0) * exchangeRate : (Number(holding.realizedPnL) || 0);

        // Set currentValue to 0 and unrealizedPnL to negative cost basis
        const currentValue = 0;
        const unrealizedPnL = -totalInvestedCAD;
        const totalPnL = unrealizedPnL + realizedPnLCAD;
        const totalAmountInvestedCAD6 = holding.currency === 'USD' ? (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0) * exchangeRate : (Number(holding.totalAmountInvested) || Number(holding.totalInvested) || 0);
        const amountSoldCAD6 = holding.currency === 'USD' ? (Number(holding.amountSold) || 0) * exchangeRate : (Number(holding.amountSold) || 0);
        const netInvestedCAD6 = totalAmountInvestedCAD6 - amountSoldCAD6;
        const pnlDenominator6 = (totalPnL >= 0 && netInvestedCAD6 > 0) ? netInvestedCAD6 : totalAmountInvestedCAD6;

        return {
          ...holding,
          currentPrice: null,
          currentValue: currentValue,
          unrealizedPnL: unrealizedPnL,
          realizedPnL: realizedPnLCAD,
          totalPnL: totalPnL,
          totalPnLPercent: pnlDenominator6 > 0 ? (totalPnL / pnlDenominator6) * 100 : 0,
          cacheUsed: false
        };
      }
    });

    // Enrich trades with folder information from file registry
    const fileRegistry = loadPortfolioFileRegistry();
    const enrichedTrades = portfolio.trades ? portfolio.trades.map(trade => {
      // If trade already has folder, keep it
      if (trade.folder) {
        return trade;
      }

      // Otherwise, look up folder from file registry using sourceFile
      if (trade.sourceFile && fileRegistry[trade.sourceFile]) {
        return {
          ...trade,
          folder: fileRegistry[trade.sourceFile].folder
        };
      }

      // No folder info available
      return trade;
    }) : [];

    const response = {
      ...portfolio,
      holdings: holdingsWithCachedPrices,
      trades: enrichedTrades,
      cached: true,
      message: 'Data retrieved from cache only, no API calls made'
    };

    res.json(response);
    
  } catch (error) {
    console.error('❌ Portfolio cached request error:', error);
    res.status(500).json({ 
      error: 'Failed to retrieve cached portfolio data',
      details: error.message 
    });
  }
});

// Get currency conversion rate
router.get('/currency/rate', async (req, res) => {
  try {
    const rate = await getUSDtoCADRate();
    res.json({
      usdToCad: rate,
      cadToUsd: 1 / rate,
      timestamp: new Date().toISOString(),
      source: 'exchangerate-api.com'
    });
  } catch (error) {
    console.error('Currency rate error:', error);
    res.status(500).json({ error: 'Failed to fetch currency rate' });
  }
});

// Helper function to check if files have been modified since last cache update
function checkFileModifications() {
  try {
    console.log('🔍 Checking file modifications against cache...');
    
    // Load current portfolios cache
    let portfolioData = {};
    if (fs.existsSync(PORTFOLIO_FILE)) {
      try {
        const data = fs.readFileSync(PORTFOLIO_FILE, 'utf8');
        portfolioData = JSON.parse(data);
      } catch (error) {
        console.warn('⚠️ Could not read portfolio cache file:', error.message);
        return { hasOutdatedFiles: true, outdatedFiles: [], reason: 'Cache file unreadable' };
      }
    } else {
      console.log('📁 No portfolio cache file found, all files need processing');
      return { hasOutdatedFiles: true, outdatedFiles: [], reason: 'No cache file exists' };
    }

    // Get all current CSV files
    const uploadsDirWealthsimple = path.join(__dirname, '../uploads/wealthsimple');
    const uploadsDirCrypto = path.join(__dirname, '../uploads/crypto');
    const uploadsDirQuestrade = path.join(__dirname, '../uploads/questrade');
    const allFiles = [];

    // Scan wealthsimple folder
    if (fs.existsSync(uploadsDirWealthsimple)) {
      const wealthsimpleFiles = fs.readdirSync(uploadsDirWealthsimple)
        .filter(file => file.toLowerCase().endsWith('.csv'))
        .map(file => ({
          name: file,
          path: path.join(uploadsDirWealthsimple, file),
          folder: 'wealthsimple'
        }));
      allFiles.push(...wealthsimpleFiles);
    }

    // Scan crypto folder
    if (fs.existsSync(uploadsDirCrypto)) {
      const cryptoFiles = fs.readdirSync(uploadsDirCrypto)
        .filter(file => file.toLowerCase().endsWith('.csv'))
        .map(file => ({
          name: file,
          path: path.join(uploadsDirCrypto, file),
          folder: 'crypto'
        }));
      allFiles.push(...cryptoFiles);
    }

    // Scan questrade folder
    if (fs.existsSync(uploadsDirQuestrade)) {
      const questradeFiles = fs.readdirSync(uploadsDirQuestrade)
        .filter(file => file.toLowerCase().endsWith('.csv'))
        .map(file => ({
          name: file,
          path: path.join(uploadsDirQuestrade, file),
          folder: 'questrade'
        }));
      allFiles.push(...questradeFiles);
    }

    if (allFiles.length === 0) {
      console.log('📁 No CSV files found in upload directories');
      return { hasOutdatedFiles: false, outdatedFiles: [], reason: 'No CSV files found' };
    }

    const outdatedFiles = [];

    // The v2.0 master-portfolio format tracks processed files in
    // portfolioData.fileRegistry; older files may still use the legacy
    // per-file layout (portfolioData[name].fileMetadata). Checking only the
    // legacy layout flagged every file as "not in cache" forever, so each
    // check kicked off a full CSV reprocess.
    const fileRegistry = portfolioData.fileRegistry || {};

    // Check each file against cache
    for (const fileInfo of allFiles) {
      try {
        const fileStats = fs.statSync(fileInfo.path);
        const actualModified = fileStats.mtime.toISOString();

        const registryEntry = fileRegistry[fileInfo.name];
        const legacyEntry = portfolioData[fileInfo.name]?.fileMetadata;
        const cachedModified = registryEntry?.lastModified || legacyEntry?.lastModified || null;

        if (!cachedModified) {
          console.log(`📄 File ${fileInfo.name} not found in cache - needs processing`);
          outdatedFiles.push({
            ...fileInfo,
            reason: 'Not in cache',
            actualModified: actualModified,
            cachedModified: null
          });
          continue;
        }

        // Compare timestamps
        if (actualModified !== cachedModified) {
          console.log(`📄 File ${fileInfo.name} is outdated (actual ${actualModified} vs cached ${cachedModified})`);

          outdatedFiles.push({
            ...fileInfo,
            reason: 'Modified since cache',
            actualModified: actualModified,
            cachedModified: cachedModified
          });
        }
      } catch (error) {
        console.warn(`⚠️ Error checking file ${fileInfo.name}:`, error.message);
        outdatedFiles.push({
          ...fileInfo,
          reason: 'Error reading file',
          actualModified: null,
          cachedModified: null,
          error: error.message
        });
      }
    }
    
    const hasOutdatedFiles = outdatedFiles.length > 0;
    
    if (hasOutdatedFiles) {
      console.log(`🔄 Found ${outdatedFiles.length} outdated files that need reprocessing`);
    } else {
      console.log(`✅ All ${allFiles.length} files are up to date`);
    }
    
    return {
      hasOutdatedFiles,
      outdatedFiles,
      totalFiles: allFiles.length,
      upToDateFiles: allFiles.length - outdatedFiles.length,
      reason: hasOutdatedFiles ? `${outdatedFiles.length} files need reprocessing` : 'All files up to date'
    };
    
  } catch (error) {
    console.error('❌ Error checking file modifications:', error.message);
    return {
      hasOutdatedFiles: true,
      outdatedFiles: [],
      reason: 'Error during check: ' + error.message,
      error: error.message
    };
  }
}

// Helper function to proactively cache ALL asset prices from portfolio holdings
// Fire-and-forget price refresh. Concurrent GETs share one in-flight refresh
// instead of each paying for (or duplicating) the Yahoo round-trips.
function triggerBackgroundPriceRefresh(holdings, options = {}) {
  return deduplicateRequest('background-price-refresh', () =>
    cacheStockPricesFromHoldings(holdings, options)
  ).catch(error => {
    console.warn('⚠️ Background price refresh failed:', error.message);
  });
}

async function cacheStockPricesFromHoldings(holdings, options = {}) {
  if (!holdings || !Array.isArray(holdings)) {
    console.log('📊 No holdings provided for price caching');
    return;
  }

  // Get ALL holdings (stocks AND crypto) with valid symbols
  const portfolioHoldings = holdings.filter(holding =>
    holding && holding.symbol && (holding.type === 's' || holding.type === 'c')
  );

  // Get custom watchlist symbols and add them to the list to cache
  const watchlist = watchlistCache.getWatchlist();
  const customSymbols = watchlist.custom || [];

  // Create holdings objects for custom symbols (try to detect if stock or crypto)
  const customHoldings = customSymbols.map(symbol => {
    // Detect crypto vs stock (simple heuristic: common crypto symbols)
    const cryptoSymbols = ['BTC', 'ETH', 'DOGE', 'SOL', 'ADA', 'XRP', 'USDT', 'BNB', 'USDC', 'SHIB', 'AVAX', 'DOT', 'MATIC', 'LTC', 'TRX', 'LINK', 'UNI', 'ATOM', 'XMR', 'ZEC', 'TRUMP'];
    const isCrypto = cryptoSymbols.includes(symbol.toUpperCase());

    return {
      symbol: symbol,
      type: isCrypto ? 'c' : 's',
      quantity: 0, // Custom symbols have no quantity
      isCustom: true
    };
  });

  /*
   * Recurring investments (Scotia Fundserv codes) are assets you hold, but they
   * arrive from a config file rather than a brokerage CSV, so they appear in no
   * holdings list and no watchlist — and were therefore in nobody's refresh
   * list. Their cached prices sat four months stale, ~19% off the live NAV,
   * because the only code that ever priced them was the recurring-investments
   * page fetching on demand.
   */
  const recurringHoldings = getRecurringInvestmentSymbols().map(symbol => ({
    symbol,
    type: 's',
    quantity: 0,
    isRecurring: true,
  }));

  // Combine portfolio holdings and custom holdings, removing duplicates
  const symbolSet = new Set(portfolioHoldings.map(h => h.symbol.toUpperCase()));
  const uniqueCustomHoldings = customHoldings.filter(h => !symbolSet.has(h.symbol.toUpperCase()));
  const seen = new Set([...symbolSet, ...uniqueCustomHoldings.map(h => h.symbol.toUpperCase())]);
  const uniqueRecurringHoldings = recurringHoldings.filter(h => !seen.has(h.symbol.toUpperCase()));
  let allHoldings = [...portfolioHoldings, ...uniqueCustomHoldings, ...uniqueRecurringHoldings];

  // Background refreshes outside market hours only need crypto - stock prices are frozen at the close
  if (options.skipStocks) {
    const stockCount = allHoldings.filter(h => h.type === 's').length;
    allHoldings = allHoldings.filter(h => h.type !== 's');
    console.log(`🌙 Market closed - skipping ${stockCount} stock symbols, refreshing ${allHoldings.length} crypto symbols only`);
  }

  if (allHoldings.length === 0) {
    console.log('📊 No holdings found for caching');
    return;
  }

  console.log(`🔄 Starting proactive caching for ${allHoldings.length} assets (${portfolioHoldings.length} portfolio + ${uniqueCustomHoldings.length} custom):`,
    allHoldings.map(h => `${h.symbol}(${h.type}${h.isCustom ? ',custom' : ''})`).join(', '));

  /*
   * Skip any symbol whose cached price is still current — market-aware, not a
   * flat age: outside the session a stock holding the last close (or a fund
   * holding the last NAV) is as current as it gets however old the fetch, and
   * only live prices age. `maxAgeMs` is how old a live price may be; launch
   * passes a longer one than the hourly tick so a dashboard started shortly
   * after the boot sync reuses its prices instead of refetching them.
   */
  const maxAgeMs = options.maxAgeMs ?? 15 * 60 * 1000;
  const { isPriceCurrent } = require('../utils/market-hours');
  let skippedCurrent = 0;

  // Process assets concurrently but with a reasonable limit to avoid overwhelming APIs
  const batchSize = 5; // Reduced from 10 to 5 to avoid rate limits
  for (let i = 0; i < allHoldings.length; i += batchSize) {
    const batch = allHoldings.slice(i, i + batchSize);

    // Each mapper resolves to true when it actually hit the API, so the
    // inter-batch rate-limit delay only applies after real fetches
    const batchPromises = batch.map(async (holding) => {
      try {
        const rawSymbol = holding.symbol;

        const cachedData = holdingsCache.get(rawSymbol);
        if (cachedData && cachedData.fetchedAt) {
          const assetType = holding.type === 'c' ? 'c' : (isCanadianFundCode(rawSymbol) ? 'f' : 's');
          if (isPriceCurrent(cachedData.fetchedAt, assetType, new Date(), maxAgeMs).current) {
            skippedCurrent++;
            return false; // Skip API call but cache data is available for portfolio summary
          }
        }

        console.log(`📈 Fetching fresh price for ${rawSymbol} (${holding.type})...`);

        if (isCanadianFundCode(rawSymbol)) {
          /*
           * Mutual fund, not a listed security: Yahoo 404s on Fundserv codes,
           * so the NAV comes from the same Barchart proxy the recurring
           * investments page uses. NAVs are published in CAD and struck once a
           * day after the close, so the newest row is the current price and
           * `priceDate` is the NAV's own date rather than the moment we asked —
           * a fund quoted at 4pm and fetched at 9pm is still that day's NAV.
           */
          const rows = await fetchCanadianFundHistory(rawSymbol, new Date(Date.now() - 30 * 864e5));

          if (rows && rows.length > 0) {
            const latest = rows[rows.length - 1];
            const exchangeRate = await getUSDtoCADRate();

            holdingsCache.update(rawSymbol, {
              price: latest.close,
              usdPrice: latest.close / exchangeRate,
              cadPrice: latest.close,
              companyName: getRecurringInvestmentName(rawSymbol) || rawSymbol,
              exchangeRate,
              fetchedAt: new Date().toISOString(),
              priceDate: latest.date,
              currency: 'CAD'
            });

            console.log(`✅ Cached fund ${rawSymbol}: $${latest.close} CAD (NAV ${latest.date})`);
          } else {
            console.warn(`⚠️ No NAV data available for fund ${rawSymbol}`);
          }
        } else if (holding.type === 's') {
          // Fetch stock price from Yahoo Finance with Canadian exchange fallback
          const fetched = await fetchYahooChart(rawSymbol, {}, 8000);
          const response = fetched ? { data: fetched.data } : { data: {} };

          if (response.data?.chart?.result?.[0]) {
            const result = response.data.chart.result[0];
            const meta = result.meta;
            const currentPrice = meta.regularMarketPrice || meta.previousClose;
            
            if (currentPrice) {
              // Check if the price is already in CAD or needs conversion
              const currency = meta.currency || 'USD';
              const exchangeRate = await getUSDtoCADRate();

              let cadPrice, usdPrice;
              if (currency === 'CAD') {
                // Price is already in CAD (e.g., Canadian stocks like XEQT.TO)
                cadPrice = currentPrice;
                usdPrice = currentPrice / exchangeRate;
              } else {
                // Price is in USD, convert to CAD
                cadPrice = currentPrice * exchangeRate;
                usdPrice = currentPrice;
              }

              // Update cache with fresh data
              holdingsCache.update(rawSymbol, {
                price: currentPrice,
                usdPrice: usdPrice,
                cadPrice: cadPrice,
                companyName: meta.longName || meta.shortName || getStockName(rawSymbol),
                exchangeRate: exchangeRate,
                fetchedAt: new Date().toISOString(),
                priceDate: new Date().toISOString(), // When this price is from
                currency: currency
              });

              console.log(`✅ Cached stock ${rawSymbol}: $${currentPrice} ${currency} ($${cadPrice.toFixed(2)} CAD)`);
            } else {
              console.warn(`⚠️ No price data available for stock ${rawSymbol}`);
            }
          } else {
            console.warn(`⚠️ Invalid response format for stock ${rawSymbol}`);
          }
        } else if (holding.type === 'c') {
          // Fetch crypto price from Yahoo Finance (e.g., BTC-USD, ETH-USD)
          const cryptoSymbol = `${rawSymbol.toUpperCase()}-USD`;
          const yahooUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${cryptoSymbol}`;
          const response = await axios.get(yahooUrl, { timeout: 8000 });

          if (response.data?.chart?.result?.[0]) {
            const result = response.data.chart.result[0];
            const meta = result.meta;
            const currentPrice = meta.regularMarketPrice || meta.previousClose;

            if (currentPrice) {
              // Determine currency and calculate prices accordingly
              const currency = meta.currency || 'USD';
              const exchangeRate = await getUSDtoCADRate();

              let cadPrice, usdPrice;
              if (currency === 'CAD') {
                // Price is already in CAD (e.g., Canadian stocks)
                cadPrice = currentPrice;
                usdPrice = currentPrice / exchangeRate;
              } else {
                // Price is in USD (crypto and US stocks), convert to CAD
                cadPrice = currentPrice * exchangeRate;
                usdPrice = currentPrice;
              }

              // Update cache with fresh data
              holdingsCache.update(rawSymbol, {
                price: currentPrice,
                usdPrice: usdPrice,
                cadPrice: cadPrice,
                companyName: meta.longName || meta.shortName || getCryptoName(rawSymbol),
                exchangeRate: exchangeRate,
                fetchedAt: new Date().toISOString(),
                priceDate: new Date().toISOString(), // When this price is from
                currency: currency
              });

              console.log(`✅ Cached ${rawSymbol}: $${currentPrice} ${currency} ($${cadPrice.toFixed(2)} CAD)`);
            } else {
              console.warn(`⚠️ No price data available for ${rawSymbol}`);
            }
          } else {
            console.warn(`⚠️ Invalid response format for ${rawSymbol}`);
          }
        }
        return true; // An API call was made (regardless of outcome)
      } catch (error) {
        console.warn(`❌ Failed to cache price for ${holding.symbol}: ${error.message}`);
        return true;
      }
    });

    // Wait for current batch to complete before processing next batch
    const batchResults = await Promise.all(batchPromises);

    // Delay between batches to avoid Yahoo Finance rate limits - but only
    // when the batch actually called the API (fully-cached runs finish in ms)
    if (i + batchSize < allHoldings.length && batchResults.some(Boolean)) {
      console.log(`⏳ Waiting 5 seconds before next batch to avoid rate limits...`);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }

  const stats = holdingsCache.getStats();
  console.log(`💾 Price caching completed: ${allHoldings.length - skippedCurrent} fetched, ${skippedCurrent} already current. Cache now contains ${stats.totalEntries} entries`);
}

// Helper function to process trades and calculate holdings
async function processTrades(trades) {
  const holdings = new Map();
  let totalInvested = 0;
  let totalRealizedPnL = 0; // Track P&L from sales
  let totalAmountSold = 0; // Track total amount sold

  // Get USD to CAD exchange rate once for all trades
  const usdToCadRate = await getUSDtoCADRate();
  console.log(`💱 Using exchange rate: 1 USD = ${usdToCadRate} CAD`);

  // Order trades chronologically; same-day buys/sells follow the shared
  // close-then-reopen rule so a full sell-out with a same-day rebuy hits
  // zero and resets the average cost (see utils/trade-order.js)
  const orderedTrades = orderTradesForCosting(trades);

  for (const trade of orderedTrades) {
    const symbol = trade.symbol;

    // Skip trades with invalid data (0 total amount or 0 price for sells)
    if (trade.action === 'sell' && (trade.total === 0 || trade.price === 0)) {
      console.warn(`⚠️ Skipping invalid sell trade for ${symbol}: total=${trade.total}, price=${trade.price}, qty=${trade.quantity}, date=${trade.date}, file=${trade.sourceFile || 'unknown'}`);
      continue;
    }

    // Skip buy trades with 0 total (free/promotional shares can be kept as they don't affect P&L)
    if (trade.action === 'buy' && trade.total === 0 && trade.price === 0) {
      console.warn(`⚠️ Skipping free/promotional buy trade for ${symbol}: qty=${trade.quantity}, date=${trade.date}, file=${trade.sourceFile || 'unknown'}`);
      continue;
    }

    if (!holdings.has(symbol)) {
      holdings.set(symbol, {
        symbol: symbol,
        quantity: 0,
        averagePrice: 0,
        totalInvested: 0,
        totalAmountInvested: 0, // Track total amount ever invested (ALWAYS in CAD)
        realizedPnL: 0,
        amountSold: 0, // Track total amount sold (ALWAYS in CAD)
        totalBuyAmount: 0, // Track total buy amount for accurate average cost (ALWAYS in CAD)
        totalBuyShares: 0, // Track total buy shares for accurate average cost
        type: trade.type, // 's' for stock, 'c' for crypto
        currency: 'CAD' // All holdings store amounts in CAD
      });
    }

    const holding = holdings.get(symbol);

    // Convert trade to CAD if needed
    const tradeTotalCAD = trade.currency === 'USD' ? trade.total * usdToCadRate : trade.total;
    const tradePriceCAD = trade.currency === 'USD' ? trade.price * usdToCadRate : trade.price;

    if (trade.action === 'buy') {
      // Track total buys for accurate average cost calculation
      holding.totalBuyAmount += tradeTotalCAD;
      holding.totalBuyShares += trade.quantity;
      holding.quantity += trade.quantity;
      holding.totalAmountInvested += tradeTotalCAD; // Accumulate in CAD

      // Calculate average price using ALL buys (not affected by sells)
      holding.averagePrice = holding.totalBuyShares > 0 ? holding.totalBuyAmount / holding.totalBuyShares : 0;

      // Calculate cost basis for remaining shares
      holding.totalInvested = holding.quantity * holding.averagePrice;

      totalInvested += tradeTotalCAD;
    } else if (trade.action === 'sell') {
      if (holding.quantity < trade.quantity) {
        console.warn(`⚠️ Insufficient quantity for ${symbol}: trying to sell ${trade.quantity} but only have ${holding.quantity}. Adjusting sell quantity.`);

        // Adjust sell quantity to available amount
        const adjustedQuantity = holding.quantity;
        const adjustedTotal = tradeTotalCAD * (adjustedQuantity / trade.quantity);

        holding.quantity = 0;
        holding.amountSold += adjustedTotal; // Track adjusted amount sold (in CAD)
        totalAmountSold += adjustedTotal;

        holding.totalInvested = 0;
        // Reset buy accumulators so a future rebuy starts with a fresh average price
        holding.totalBuyShares = 0;
        holding.totalBuyAmount = 0;
        holding.averagePrice = 0;
        // realizedPnL will be calculated AFTER all trades are processed
      } else {
        holding.quantity -= trade.quantity;
        holding.amountSold += tradeTotalCAD; // Track amount sold (in CAD)
        totalAmountSold += tradeTotalCAD;

        // Recalculate cost basis for remaining shares using the SAME average price
        holding.totalInvested = holding.quantity * holding.averagePrice;

        // If fully sold out, reset buy accumulators so a future rebuy starts fresh
        if (holding.quantity < 1e-9) {
          holding.quantity = 0;
          holding.totalInvested = 0;
          holding.totalBuyShares = 0;
          holding.totalBuyAmount = 0;
          holding.averagePrice = 0;
        }
        // realizedPnL will be calculated AFTER all trades are processed
      }
    }
  }

  // Convert holdings map to array and calculate realized P&L for each holding
  const holdingsArray = Array.from(holdings.values())
    .map(holding => {
      // Calculate realized P&L correctly:
      // realizedPnL = amountSold - costBasisOfSoldShares
      // costBasisOfSoldShares = totalAmountInvested - totalInvested (remaining cost basis)
      const costBasisOfSoldShares = holding.totalAmountInvested - holding.totalInvested;
      holding.realizedPnL = holding.amountSold - costBasisOfSoldShares;

      // Accumulate to total
      totalRealizedPnL += holding.realizedPnL;

      if (holding.quantity === 0) {
        holding.quantity = 1e-9;
      }
      return holding;
    });

  console.log('📊 Final holdings:', holdingsArray.map(h => ({ symbol: h.symbol, type: h.type, quantity: h.quantity, realizedPnL: h.realizedPnL })));

  return {
    holdings: holdingsArray,
    summary: {
      totalInvested: totalInvested,
      totalRealized: totalRealizedPnL, // Keep as P&L for backward compatibility
      totalAmountSold: totalAmountSold, // Add new field for total amount sold
      totalHoldings: holdingsArray.length,
      totalQuantity: holdingsArray.reduce((sum, h) => sum + h.quantity, 0)
    }
  };
}

// Helper function to get current prices for holdings with cache fallback
async function getCurrentPrices(holdings) {
  if (!holdings || !Array.isArray(holdings)) {
    console.warn('Invalid holdings array provided to getCurrentPrices');
    return [];
  }
  
  console.log(`📊 Processing ${holdings.length} holdings for price data`);
  const holdingsWithPrices = [];

  // Get exchange rate once for all USD holdings
  const usdToCadRate = await getUSDtoCADRate();
  console.log(`💱 Using exchange rate for display conversions: 1 USD = ${usdToCadRate} CAD`);

  // Process holdings sequentially to avoid overwhelming APIs
  for (const holding of holdings) {
    try {
      if (!holding || !holding.symbol) {
        console.warn('Invalid holding object, skipping:', holding);
        holdingsWithPrices.push(holding);
        continue;
      }
      
      let currentPrice = null;
      let companyName = holding.symbol;
      let exchangeRate = null;
      let cadPrice = null;
      let currentValue = null;
      let unrealizedPnL = null;
      let totalPnL = null;
      let totalPnLPercent = null;
      let usdPrice = null;
      let cacheUsed = false;
      
      console.log(`🔍 Processing ${holding.symbol} (type: ${holding.type})`);
      
      // Try to fetch fresh data from API first
      try {
        if (holding.type === 'c') {
          // Fetch crypto price from CoinGecko
          const coinGeckoUrl = `https://api.coingecko.com/api/v3/simple/price?ids=${getCoinGeckoId(holding.symbol)}&vs_currencies=usd`;
          const cryptoResponse = await axios.get(coinGeckoUrl, { timeout: 8000 });
          const coinId = getCoinGeckoId(holding.symbol);
          const fetchedPrice = cryptoResponse.data[coinId]?.usd;
          
          if (fetchedPrice) {
            console.log(`✅ Fetched fresh crypto price for ${holding.symbol}: $${fetchedPrice} USD`);
            currentPrice = fetchedPrice;
            companyName = getCryptoName(holding.symbol);
            
            // Get exchange rate and calculate CAD price
            exchangeRate = await getUSDtoCADRate();
            cadPrice = currentPrice * exchangeRate;
            usdPrice = currentPrice;
            
            // Update cache with fresh data (preserve sector if it exists)
            const existingCache = holdingsCache.get(holding.symbol);
            holdingsCache.update(holding.symbol, {
              price: currentPrice,
              usdPrice: currentPrice,
              cadPrice: cadPrice,
              companyName: companyName,
              exchangeRate: exchangeRate,
              sector: existingCache?.sector || 'Cryptocurrency'
            });
          } else {
            throw new Error('No price data returned from CoinGecko');
          }
        } else if (holding.type === 's') {
          // Fetch stock price from Yahoo Finance with Canadian exchange fallback
          const fetched = await fetchYahooChart(holding.symbol, {}, 8000);
          const stockResponse = fetched ? { data: fetched.data } : { data: {} };

          if (stockResponse.data?.chart?.result?.[0]) {
            const result = stockResponse.data.chart.result[0];
            const meta = result.meta;
            const fetchedPrice = meta.regularMarketPrice || meta.previousClose;
            
            if (fetchedPrice) {
              currentPrice = fetchedPrice;
              companyName = meta.longName || meta.shortName || getStockName(holding.symbol);

              // Determine currency and calculate prices accordingly
              const currency = meta.currency || 'USD';
              exchangeRate = await getUSDtoCADRate();

              if (currency === 'CAD') {
                // Price is already in CAD (e.g., Canadian stocks like XEQT.TO)
                cadPrice = currentPrice;
                usdPrice = currentPrice / exchangeRate;
              } else {
                // Price is in USD, convert to CAD
                cadPrice = currentPrice * exchangeRate;
                usdPrice = currentPrice;
              }

              console.log(`✅ Fetched fresh stock price for ${holding.symbol}: $${fetchedPrice} ${currency}`);

              // Update cache with fresh data including datetime (preserve sector if it exists)
              const existingCacheStock = holdingsCache.get(holding.symbol);
              holdingsCache.update(holding.symbol, {
                price: currentPrice,
                usdPrice: usdPrice,
                cadPrice: cadPrice,
                companyName: companyName,
                exchangeRate: exchangeRate,
                fetchedAt: new Date().toISOString(),
                currency: currency,
                sector: existingCacheStock?.sector || null
              });
              console.log(`💾 Cached price data for ${holding.symbol}: $${currentPrice} ${currency} ($${cadPrice.toFixed(2)} CAD) at ${new Date().toISOString()}`);
            } else {
              throw new Error('No price data in Yahoo Finance response');
            }
          } else {
            throw new Error('Invalid response format from Yahoo Finance');
          }
        }
      } catch (apiError) {
        console.warn(`❌ API fetch failed for ${holding.symbol}: ${apiError.message}`);
        
        // Fall back to the last cached price if the API fails - never a
        // hardcoded constant. The staleness flag tells the client the price
        // may be out of date.
        const cachedData = holdingsCache.get(holding.symbol);
        if (cachedData) {
          const priceAge = cachedData.fetchedAt
            ? Math.round((Date.now() - new Date(cachedData.fetchedAt).getTime()) / 60000)
            : null;
          console.log(`🔄 Using cached data as fallback for ${holding.symbol}${priceAge !== null ? ` (${priceAge} min old)` : ''}`);
          currentPrice = cachedData.usdPrice || 0;
          companyName = cachedData.companyName || holding.symbol;
          exchangeRate = cachedData.exchangeRate || usdToCadRate;
          cadPrice = cachedData.cadPrice || 0;
          usdPrice = cachedData.usdPrice || 0;
          cacheUsed = true;
        } else {
          console.log(`❌ No cached or API data available for ${holding.symbol}, leaving price null`);
        }
      }
      
      // Holdings are already stored in CAD
      // Calculate financial metrics
      if (cadPrice && holding.quantity) {
        currentValue = cadPrice * (holding.quantity || 0);
        unrealizedPnL = currentValue - (holding.totalInvested || 0);
        totalPnL = unrealizedPnL + (holding.realizedPnL || 0);
        const totalAmtInv7 = holding.totalAmountInvested || holding.totalInvested || 0;
        const netInvested7 = totalAmtInv7 - (Number(holding.amountSold) || 0);
        const pnlDenominator7 = (totalPnL >= 0 && netInvested7 > 0) ? netInvested7 : totalAmtInv7;
        totalPnLPercent = pnlDenominator7 > 0 ? (totalPnL / pnlDenominator7) * 100 : 0;
      }

      // Get sector from cache if available
      const cachedData = holdingsCache.get(holding.symbol);
      const sector = cachedData?.sector || holding.sector || null;

      holdingsWithPrices.push({
        ...holding,
        companyName: companyName,
        sector: sector, // Include sector from cache
        subsector: cachedData?.subsector || null,
        currentPrice: cadPrice, // Store CAD price for display
        currentValue: currentValue,
        unrealizedPnL: unrealizedPnL,
        totalPnL: totalPnL,
        totalPnLPercent: totalPnLPercent,
        usdPrice: usdPrice, // Keep USD price for reference
        exchangeRate: usdToCadRate, // Store exchange rate for transparency
        cacheUsed: cacheUsed, // Flag to indicate if cache was used
        priceStale: cacheUsed ? holdingsCache.isStale(holding.symbol) : false,
        priceAsOf: cacheUsed ? (cachedData?.fetchedAt || null) : new Date().toISOString()
      });
    } catch (error) {
      console.error(`Critical error processing holding ${holding?.symbol}:`, error);
      // Return the holding without price data rather than failing completely
      holdingsWithPrices.push(holding);
    }
  }

  console.log(`✅ Completed processing ${holdingsWithPrices.length} holdings`);
  return holdingsWithPrices;
}

// Helper function to get crypto names
function getCryptoName(symbol) {
  const cryptoNames = {
    'BTC': 'Bitcoin',
    'ETH': 'Ethereum',
    'ADA': 'Cardano',
    'SOL': 'Solana',
    'DOGE': 'Dogecoin'
  };
  return cryptoNames[symbol] || symbol;
}

// Helper function to get CoinGecko IDs for crypto symbols
function getCoinGeckoId(symbol) {
  const coinGeckoIds = {
    'BTC': 'bitcoin',
    'ETH': 'ethereum',
    'ADA': 'cardano',
    'SOL': 'solana',
    'DOGE': 'dogecoin'
  };
  return coinGeckoIds[symbol] || symbol.toLowerCase();
}

// Helper function to get stock names
function getStockName(symbol) {
  const stockNames = {
    'AAPL': 'Apple Inc.',
    'GOOGL': 'Alphabet Inc.',
    'MSFT': 'Microsoft Corporation',
    'TSLA': 'Tesla, Inc.',
    'AMZN': 'Amazon.com Inc.',
    'META': 'Meta Platforms Inc.',
    'NVDA': 'NVIDIA Corporation',
    'NFLX': 'Netflix Inc.',
    'AMD': 'Advanced Micro Devices',
    'INTC': 'Intel Corporation',
    'SPY': 'SPDR S&P 500 ETF',
    'QQQ': 'Invesco QQQ Trust',
    'VTI': 'Vanguard Total Stock Market ETF',
    'RIVN': 'Rivian Automotive Inc.',
    'VOO': 'Vanguard S&P 500 ETF',
    'TSM': 'Taiwan Semiconductor Manufacturing',
    'ACHR': 'Archer Aviation Inc.',
    'MSTR': 'MicroStrategy Incorporated'
  };
  return stockNames[symbol] || symbol;
}

// Helper function to process crypto format rows
function processCryptoRow(row, filename) {
  // Skip completely empty rows or rows with missing essential data
  if (!row.symbol || !row.date || !row.action || !row.quantity || !row['total amount'] || !row.type || 
      row.symbol.trim() === '' || row.date.trim() === '' || row.action.trim() === '' || 
      row.quantity.trim() === '' || row['total amount'].trim() === '' || row.type.trim() === '') {
    console.log(`Skipping empty/invalid row in ${filename}:`, row);
    return null;
  }

  // Only process BUY or SELL transactions
  if (row.action.toLowerCase() !== 'buy' && row.action.toLowerCase() !== 'sell') {
    return null;
  }

  // Validate type values
  if (row.type.toLowerCase() !== 's' && row.type.toLowerCase() !== 'c') {
    console.warn(`Invalid type '${row.type}' in ${filename}. Must be 's' for stock or 'c' for crypto`);
    return null;
  }

  // Parse date - handle both simple dates and datetime formats
  let parsedDate;
  try {
    parsedDate = new Date(row.date);
    if (isNaN(parsedDate.getTime())) {
      throw new Error('Invalid date');
    }
  } catch (dateError) {
    console.warn(`Invalid date format for ${row.symbol}: ${row.date}`);
    parsedDate = new Date(); // Use current date as fallback
  }

  const totalAmount = parseFloat(row['total amount']);
  const quantity = parseFloat(row.quantity);
  const pricePerUnit = totalAmount / quantity; // Calculate price per share/coin

  return {
    symbol: normalizeSymbol(row.symbol.trim().toUpperCase()),
    date: parsedDate,
    action: row.action.toLowerCase(),
    quantity: quantity,
    price: pricePerUnit, // Price per share/coin in CAD
    total: totalAmount, // Total amount invested in CAD
    type: row.type.toLowerCase(), // 's' for stock, 'c' for crypto
    currency: 'CAD' // All amounts are in CAD
  };
}

// Minimal RFC4180 field splitter for the hand-rolled CSV scans below (the main
// ingest path uses csv-parser). Wealthsimple quotes descriptions that contain
// commas, e.g. `"TSLA - Tesla Inc: Sold 2.0000 shares..., FX Rate: 1.3684"`,
// which a plain split(',') would shift every later column by.
function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++; } // escaped quote
      else inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

// The trade date column in Wealthsimple's activities export. Files exported
// before ~Aug 2026 use a date-only `transaction_date`; newer ones renamed it to
// `effective_at` and made it a full ISO timestamp. Only the calendar date is
// used either way, so both normalize to the same YYYY-MM-DD.
function wealthsimpleActivityDate(row) {
  const raw = (row.transaction_date || row.effective_at || '').trim();
  return raw.substring(0, 10);
}

// Helper function to process Wealthsimple activities-export format rows
// Format: transaction_date|effective_at, settlement_date, account_id, account_type, activity_type, activity_sub_type, [description], direction, symbol, name, currency, quantity, unit_price, commission, net_cash_amount
function processWealthsimpleActivitiesRow(row, filename) {
  const activityDate = wealthsimpleActivityDate(row);

  // Skip completely empty rows or rows with missing essential data
  if (!activityDate || !row.activity_type || !row.symbol || !row.quantity ||
      row.activity_type.trim() === '' ||
      row.symbol.trim() === '' || row.quantity.trim() === '') {
    console.log(`Skipping empty/invalid row in ${filename}:`, row);
    return null;
  }

  // Only process Trade activity type
  if (row.activity_type.toUpperCase() !== 'TRADE') {
    return null;
  }

  // Determine action from activity_sub_type
  const subType = (row.activity_sub_type || '').toUpperCase();
  if (subType !== 'BUY' && subType !== 'SELL') {
    console.log(`Skipping non-buy/sell trade in ${filename}: ${subType}`);
    return null;
  }

  const rawSymbol = row.symbol.trim();
  const symbol = normalizeSymbol(rawSymbol, (row.currency || '').trim().toUpperCase());
  const quantity = Math.abs(parseFloat(row.quantity)); // Use absolute value
  const unitPrice = parseFloat(row.unit_price);
  const netCashAmount = Math.abs(parseFloat(row.net_cash_amount));
  const action = subType.toLowerCase();

  // Parse transaction date
  let parsedDate;
  try {
    parsedDate = new Date(activityDate);
    if (isNaN(parsedDate.getTime())) {
      throw new Error('Invalid date');
    }
  } catch (dateError) {
    console.warn(`Invalid date format for ${symbol}: ${activityDate}`);
    parsedDate = new Date(); // Use current date as fallback
  }

  // Extract account type from column if present, otherwise fall back to filename keyword
  const rawAccountType = (row.account_type || '').trim();
  let accountType = 'Non-Reg';
  if (/tfsa/i.test(rawAccountType)) accountType = 'TFSA';
  else if (/rrsp/i.test(rawAccountType)) accountType = 'RRSP';
  else if (/fhsa/i.test(rawAccountType)) accountType = 'FHSA';
  else {
    // Fall back to filename keyword
    const lc = filename.toLowerCase();
    if (lc.includes('tfsa')) accountType = 'TFSA';
    else if (lc.includes('rrsp')) accountType = 'RRSP';
    else if (lc.includes('fhsa')) accountType = 'FHSA';
  }

  return {
    symbol: symbol, // Already uppercased by normalizeSymbol
    date: parsedDate,
    action: action,
    quantity: quantity,
    price: unitPrice, // Price per share in CAD
    total: netCashAmount, // Total amount in CAD
    type: 's', // Wealthsimple is for stocks
    currency: row.currency || 'CAD',
    accountType
  };
}

// Helper function to process Wealthsimple monthly-statement format rows
// Format: date, transaction, description, amount, balance, currency
function processWealthsimpleMonthlyRow(row, filename) {
  // Skip completely empty rows or rows with missing essential data
  if (!row.date || !row.transaction || !row.description || !row.amount ||
      row.date.trim() === '' || row.transaction.trim() === '' ||
      row.description.trim() === '' || row.amount.trim() === '') {
    console.log(`Skipping empty/invalid row in ${filename}:`, row);
    return null;
  }

  // Only process BUY or SELL transactions
  if (row.transaction.toUpperCase() !== 'BUY' && row.transaction.toUpperCase() !== 'SELL') {
    return null;
  }

  // Extract symbol and quantity from description
  // Format: "TSLA - Tesla Inc: Bought 1.0000 shares (executed at 2025-04-30), FX Rate: 1.4065"
  // Format: "TSLA - Tesla Inc: Sold 1.0000 shares (executed at 2025-03-18), FX Rate: 1.4026"
  // Format: "XEQT.TO - iShares Core Equity ETF Portfolio: Bought 10.0000 shares (executed at 2025-10-10)"
  const description = row.description;
  const symbolMatch = description.match(/^([A-Z]+(?:\.[A-Z]+)?)\s*-\s*/);
  
  // Check for both "Bought" and "Sold" patterns
  const boughtMatch = description.match(/Bought\s+([\d.]+)\s+shares/);
  const soldMatch = description.match(/Sold\s+([\d.]+)\s+shares/);
  
  if (!symbolMatch || (!boughtMatch && !soldMatch)) {
    console.warn(`Could not extract symbol or quantity from description in ${filename}: ${description}`);
    return null;
  }

  const rawSymbol = symbolMatch[1];
  const symbol = normalizeSymbol(rawSymbol, (row.currency || '').trim().toUpperCase());
  const quantity = parseFloat(boughtMatch ? boughtMatch[1] : soldMatch[1]);
  const amount = parseFloat(row.amount);
  
  // For Wealthsimple: 
  // - BUY transactions: negative amounts (money going out)
  // - SELL transactions: positive amounts (money coming in)
  const totalAmount = Math.abs(amount);
  const action = row.transaction.toLowerCase();
  const pricePerUnit = totalAmount / quantity;

  // Parse date
  let parsedDate;
  try {
    parsedDate = new Date(row.date);
    if (isNaN(parsedDate.getTime())) {
      throw new Error('Invalid date');
    }
  } catch (dateError) {
    console.warn(`Invalid date format for ${symbol}: ${row.date}`);
    parsedDate = new Date(); // Use current date as fallback
  }

  return {
    symbol: symbol.trim(), // Already uppercased by normalizeSymbol
    date: parsedDate,
    action: action,
    quantity: quantity,
    price: pricePerUnit, // Price per share in CAD
    total: totalAmount, // Total amount in CAD
    type: 's', // Wealthsimple is for stocks
    currency: 'CAD' // All amounts are in CAD
  };
}

// Wrapper function to detect Wealthsimple CSV format and route to appropriate parser
function processWealthsimpleRow(row, filename) {
  // Detect format by checking for columns unique to each format
  // Activities-export format has: transaction_date (or effective_at), activity_type, activity_sub_type, unit_price
  // Monthly-statement format has: date, transaction, description, balance

  if ((row.transaction_date || row.effective_at) && row.activity_type && row.activity_sub_type) {
    // New activities-export format
    return processWealthsimpleActivitiesRow(row, filename);
  } else if (row.date && row.transaction && row.description) {
    // Old monthly-statement format
    return processWealthsimpleMonthlyRow(row, filename);
  } else {
    // Unknown format or empty row
    return null;
  }
}

// Helper function to process Questrade format rows
function processQuestradeRow(row, filename) {
  // Normalize column names (csv-parser lowercases them)
  const activityType = row['Activity Type'] || row['activity type'];

  // Only process rows with Activity Type = "Trades"
  if (!activityType || activityType.trim() !== 'Trades') {
    return null;
  }

  // Skip completely empty rows or rows with missing essential data
  const transactionDate = row['Transaction Date'] || row['transaction date'];
  const action = row['Action'] || row['action'];
  const symbol = row['Symbol'] || row['symbol'];
  const quantity = row['Quantity'] || row['quantity'];
  const price = row['Price'] || row['price'];
  const currency = row['Currency'] || row['currency'];
  const rawAccountType = (row['Account Type'] || row['account type'] || '').trim();

  if (!transactionDate || !action || !symbol || !quantity || !price || !currency ||
      transactionDate.trim() === '' || action.trim() === '' || symbol.trim() === '' ||
      quantity.trim() === '' || price.trim() === '' || currency.trim() === '') {
    console.log(`Skipping empty/invalid row in ${filename}:`, row);
    return null;
  }

  // Only process Buy or Sell transactions
  if (action.toLowerCase() !== 'buy' && action.toLowerCase() !== 'sell') {
    return null;
  }

  // Parse date - Questrade format: "2025-10-23 0:00"
  let parsedDate;
  try {
    parsedDate = new Date(transactionDate);
    if (isNaN(parsedDate.getTime())) {
      throw new Error('Invalid date');
    }
  } catch (dateError) {
    console.warn(`Invalid date format for ${symbol}: ${transactionDate}`);
    parsedDate = new Date(); // Use current date as fallback
  }

  const quantityNum = parseFloat(quantity);
  const priceNum = parseFloat(price);
  const totalAmount = Math.abs(quantityNum * priceNum);

  // Determine if this is a stock or crypto
  // Most Questrade trades are stocks, but we can check for common crypto symbols
  const cryptoSymbols = ['BTC', 'ETH', 'ADA', 'SOL', 'DOGE', 'XRP', 'LTC', 'BCH', 'MATIC', 'AVAX', 'DOT', 'LINK', 'UNI', 'ATOM', 'SHIB', 'TRX', 'ETC', 'FIL', 'NEAR', 'ALGO', 'TRUMP'];
  const symbolUpper = symbol.trim().toUpperCase();
  const isCrypto = cryptoSymbols.includes(symbolUpper) || symbolUpper.endsWith('-USD');

  // Determine currency - Questrade shows USD or CAD
  const tradeCurrency = currency.trim().toUpperCase();

  // Normalize Questrade account type string → canonical label
  let accountType = 'Non-Reg';
  if (/tfsa/i.test(rawAccountType)) accountType = 'TFSA';
  else if (/rrsp/i.test(rawAccountType)) accountType = 'RRSP';
  else if (/fhsa/i.test(rawAccountType)) accountType = 'FHSA';

  return {
    symbol: normalizeSymbol(symbolUpper, tradeCurrency),
    date: parsedDate,
    action: action.toLowerCase(),
    quantity: Math.abs(quantityNum), // Use absolute value for quantity
    price: priceNum, // Price per share in original currency
    total: totalAmount, // Total amount in original currency
    type: isCrypto ? 'c' : 's', // 's' for stock, 'c' for crypto
    currency: tradeCurrency, // USD or CAD
    accountType // 'TFSA' | 'RRSP' | 'FHSA' | 'Non-Reg'
  };
}

// Lightweight freshness map: { [symbol]: fetchedAt ISO string }
router.get('/cache/freshness', (req, res) => {
  try {
    const { isPriceCurrent, isMarketOpen } = require('../utils/market-hours');
    const now = new Date();
    const marketOpen = isMarketOpen(now);

    // `freshness` stays a bare symbol -> timestamp map for backwards
    // compatibility; `status` carries the judgement. Whether a price is current
    // depends on the market clock, which the server knows and the client would
    // otherwise have to reimplement.
    const freshness = {};
    const status = {};

    if (holdingsCache && holdingsCache.cache) {
      for (const [symbol, data] of holdingsCache.cache.entries()) {
        const fetchedAt = data.fetchedAt || data.lastUpdated || null;
        freshness[symbol] = fetchedAt;
        const assetType = isCanadianFundCode(symbol) ? 'f'
          : data.sector === 'Cryptocurrency' ? 'c'
          : 's';
        const { current, reason, ageMs } = isPriceCurrent(fetchedAt, assetType, now);
        status[symbol] = { fetchedAt, current, reason, ageMs, assetType };
      }
    }

    res.json({ success: true, marketOpen, freshness, status });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get cache freshness' });
  }
});

// Cache management endpoints
router.get('/cache/stats', (req, res) => {
  try {
    const stats = holdingsCache.getStats();
    res.json({
      success: true,
      cache: stats,
      message: `Cache contains ${stats.totalEntries} entries`
    });
  } catch (error) {
    console.error('Cache stats error:', error);
    res.status(500).json({ error: 'Failed to get cache statistics' });
  }
});

router.get('/cache/data', (req, res) => {
  try {
    const cacheData = {};
    
    // Check if holdingsCache and its cache property exist
    if (holdingsCache && holdingsCache.cache) {
      for (const [symbol, data] of holdingsCache.cache.entries()) {
        cacheData[symbol] = data;
      }
    } else {
      console.warn('Holdings cache not available or not properly initialized');
    }
    
    res.json({
      success: true,
      cache: cacheData,
      message: `Retrieved ${Object.keys(cacheData).length} cache entries`
    });
  } catch (error) {
    console.error('Cache data error:', error);
    res.status(500).json({ error: 'Failed to get cache data' });
  }
});

router.delete('/cache/clear', (req, res) => {
  try {
    // Clear all cache entries
    const stats = holdingsCache.getStats();
    holdingsCache.cache.clear();
    holdingsCache.saveCache();
    
    res.json({
      success: true,
      message: `Cleared ${stats.totalEntries} cache entries`
    });
  } catch (error) {
    console.error('Cache clear error:', error);
    res.status(500).json({ error: 'Failed to clear cache' });
  }
});

// Historical cache management endpoints
router.get('/cache/historical/stats', (req, res) => {
  try {
    const stats = historicalDataCache.getStats();
    res.json({
      success: true,
      cache: stats,
      message: `Historical cache contains ${stats.totalEntries} entries (${stats.needsUpdateCount} need updates)`
    });
  } catch (error) {
    console.error('Historical cache stats error:', error);
    res.status(500).json({ error: 'Failed to get historical cache statistics' });
  }
});

router.delete('/cache/historical/clear', (req, res) => {
  try {
    const count = historicalDataCache.clearAll();
    res.json({
      success: true,
      message: `Cleared ${count} historical cache entries`
    });
  } catch (error) {
    console.error('Historical cache clear error:', error);
    res.status(500).json({ error: 'Failed to clear historical cache' });
  }
});

router.delete('/cache/historical/cleanup', (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7;
    const count = historicalDataCache.clearOldEntries(days);
    res.json({
      success: true,
      message: `Cleaned up ${count} historical cache entries older than ${days} days`
    });
  } catch (error) {
    console.error('Historical cache cleanup error:', error);
    res.status(500).json({ error: 'Failed to cleanup historical cache' });
  }
});

// Get historical cache data for a specific symbol
router.get('/cache/historical/:symbol', (req, res) => {
  try {
    const { symbol } = req.params;
    const { period = '1m' } = req.query; // Default to 1 month for Holdings Performance
    
    // Search through all cache entries to find the most recent entry for this symbol
    let latestEntry = null;
    let latestTimestamp = 0;
    
    const cacheEntry = historicalDataCache.cache.get(symbol);
    if (cacheEntry) {
      latestEntry = cacheEntry;
      latestTimestamp = new Date(cacheEntry.lastModified).getTime();
    }
    
    // If no cache entry found, try to fetch fresh data from historical endpoint
    if (!latestEntry) {
      console.log(`🔍 No cache found for ${symbol}, fetching fresh historical data`);

      // Determine if this is likely a crypto symbol and redirect to appropriate endpoint
      const cryptoSymbols = ['BTC', 'ETH', 'ADA', 'SOL', 'DOT', 'LINK', 'UNI', 'MATIC', 'AVAX', 'ATOM', 'LTC', 'BCH', 'XRP', 'DOGE', 'SHIB', 'TRX', 'ETC', 'FIL', 'NEAR', 'ALGO', 'TRUMP'];
      const isCrypto = cryptoSymbols.includes(symbol.toUpperCase());
      
      if (isCrypto) {
        // Redirect to crypto historical endpoint for fresh data
        return res.redirect(`/api/historical/crypto/${symbol}?period=${period}&interval=1d`);
      } else {
        // Redirect to stock historical endpoint for fresh data  
        return res.redirect(`/api/historical/stock/${symbol}?period=${period}&interval=1d`);
      }
    }
    
    // Filter data to requested period and order from earliest to latest
    let filteredData = latestEntry.data || [];
    
    if (period && period !== 'max' && Array.isArray(filteredData)) {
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
        
        filteredData = filteredData.filter(point => new Date(point.date) >= cutoffDate);
      }
    }
    
    // Sort data from earliest to latest (ascending order)
    filteredData.sort((a, b) => new Date(a.date) - new Date(b.date));
    
    res.json({
      success: true,
      symbol: symbol,
      data: filteredData,
      meta: {
        ...latestEntry.meta,
        earliestLoggedDate: latestEntry.earliestLoggedDate,
        latestLoggedDate: latestEntry.latestLoggedDate,
        dateSpanDays: latestEntry.dateSpanDays,
        filteredPeriod: period,
        totalDataPoints: latestEntry.data ? latestEntry.data.length : 0,
        filteredDataPoints: filteredData.length
      },
      fromCache: true,
      stale: historicalDataCache.needsUpdate(symbol).needsUpdate
    });
  } catch (error) {
    console.error(`Historical cache get error for ${req.params.symbol}:`, error);
    res.status(500).json({ error: 'Failed to get historical cache data' });
  }
});

// Batch endpoint to get weekly changes for multiple symbols at once
// Returns array of last 3 weeks of changes [week-2, week-1, this week]
router.post('/cache/weekly-changes', (req, res) => {
  try {
    const { symbols } = req.body;

    if (!Array.isArray(symbols) || symbols.length === 0) {
      return res.status(400).json({ error: 'symbols array is required' });
    }

    console.log(`📊 Calculating weekly changes (3 periods) for ${symbols.length} symbols from cache`);
    const weeklyChanges = {};

    symbols.forEach(symbol => {
      try {
        const cacheEntry = historicalDataCache.cache.get(symbol);

        if (!cacheEntry || !cacheEntry.data || cacheEntry.data.length < 22) {
          console.warn(`⚠️ Insufficient data for ${symbol}: ${cacheEntry?.data?.length || 0} points`);
          return;
        }

        // Sort data from earliest to latest
        const sortedData = [...cacheEntry.data].sort((a, b) => new Date(a.date) - new Date(b.date));

        // Calculate changes for last 3 weeks (7 trading days each)
        const changes = [];
        for (let i = 0; i < 3; i++) {
          const endIdx = sortedData.length - 1 - (i * 7);
          const startIdx = endIdx - 7;

          if (startIdx >= 0) {
            const currentPrice = sortedData[endIdx].close;
            const previousPrice = sortedData[startIdx].close;

            if (currentPrice && previousPrice) {
              const changePercent = ((currentPrice - previousPrice) / previousPrice) * 100;
              changes.unshift(changePercent); // Add to front to maintain chronological order
            }
          }
        }

        if (changes.length === 3) {
          weeklyChanges[symbol] = changes;
        }
      } catch (err) {
        console.warn(`❌ Error calculating weekly change for ${symbol}:`, err.message);
      }
    });

    console.log(`✅ Calculated weekly changes for ${Object.keys(weeklyChanges).length}/${symbols.length} symbols`);

    res.json({
      success: true,
      weeklyChanges,
      calculatedCount: Object.keys(weeklyChanges).length,
      requestedCount: symbols.length
    });
  } catch (error) {
    console.error('Weekly changes batch error:', error);
    res.status(500).json({ error: 'Failed to calculate weekly changes' });
  }
});

// Batch endpoint to get daily changes for multiple symbols at once
// Returns array of last 3 days of changes [day-2, day-1, today]
router.post('/cache/daily-changes', (req, res) => {
  try {
    const { symbols } = req.body;

    if (!Array.isArray(symbols) || symbols.length === 0) {
      return res.status(400).json({ error: 'symbols array is required' });
    }

    console.log(`📊 Calculating daily changes (3 periods) for ${symbols.length} symbols from cache`);
    const dailyChanges = {};

    symbols.forEach(symbol => {
      try {
        const cacheEntry = historicalDataCache.cache.get(symbol);

        if (!cacheEntry || !cacheEntry.data || cacheEntry.data.length < 4) {
          console.warn(`⚠️ Insufficient data for ${symbol}: ${cacheEntry?.data?.length || 0} points`);
          return;
        }

        // Sort data from earliest to latest
        const sortedData = [...cacheEntry.data].sort((a, b) => new Date(a.date) - new Date(b.date));

        // Calculate changes for last 3 days
        const changes = [];
        for (let i = 0; i < 3; i++) {
          const currentIdx = sortedData.length - 1 - i;
          const previousIdx = currentIdx - 1;

          if (previousIdx >= 0) {
            const currentPrice = sortedData[currentIdx].close;
            const previousPrice = sortedData[previousIdx].close;

            if (currentPrice && previousPrice) {
              const changePercent = ((currentPrice - previousPrice) / previousPrice) * 100;
              changes.unshift(changePercent); // Add to front to maintain chronological order
            }
          }
        }

        if (changes.length === 3) {
          dailyChanges[symbol] = changes;
        }
      } catch (err) {
        console.warn(`❌ Error calculating daily change for ${symbol}:`, err.message);
      }
    });

    console.log(`✅ Calculated daily changes for ${Object.keys(dailyChanges).length}/${symbols.length} symbols`);

    res.json({
      success: true,
      dailyChanges,
      calculatedCount: Object.keys(dailyChanges).length,
      requestedCount: symbols.length
    });
  } catch (error) {
    console.error('Daily changes batch error:', error);
    res.status(500).json({ error: 'Failed to calculate daily changes' });
  }
});

// Batch endpoint to calculate 14-period RSI for multiple symbols from cached historical data
router.post('/cache/rsi-data', (req, res) => {
  try {
    const { symbols } = req.body;
    if (!Array.isArray(symbols) || symbols.length === 0) {
      return res.status(400).json({ error: 'symbols array is required' });
    }

    const rsiData = {};
    const period = 14;

    symbols.forEach(symbol => {
      try {
        const cacheEntry = historicalDataCache.cache.get(symbol);
        if (!cacheEntry || !cacheEntry.data || cacheEntry.data.length < period + 1) return;

        const closes = [...cacheEntry.data]
          .sort((a, b) => new Date(a.date) - new Date(b.date))
          .map(d => d.close)
          .filter(c => c > 0);

        if (closes.length < period + 1) return;

        // Wilder's smoothed RSI
        const changes = closes.slice(1).map((c, i) => c - closes[i]);
        let avgGain = 0, avgLoss = 0;
        for (let i = 0; i < period; i++) {
          if (changes[i] > 0) avgGain += changes[i];
          else avgLoss += Math.abs(changes[i]);
        }
        avgGain /= period;
        avgLoss /= period;

        for (let i = period; i < changes.length; i++) {
          const gain = changes[i] > 0 ? changes[i] : 0;
          const loss = changes[i] < 0 ? Math.abs(changes[i]) : 0;
          avgGain = (avgGain * (period - 1) + gain) / period;
          avgLoss = (avgLoss * (period - 1) + loss) / period;
        }

        if (avgLoss === 0) { rsiData[symbol] = 100; return; }
        const rs = avgGain / avgLoss;
        rsiData[symbol] = Math.round(100 - 100 / (1 + rs));
      } catch (err) {
        console.warn(`RSI calc error for ${symbol}:`, err.message);
      }
    });

    res.json({ success: true, rsiData });
  } catch (error) {
    console.error('RSI batch error:', error);
    res.status(500).json({ error: 'Failed to calculate RSI' });
  }
});

// Batch endpoint to get monthly changes for multiple symbols at once
// Returns array of last 3 months of changes [month-2, month-1, this month]
router.post('/cache/monthly-changes', (req, res) => {
  try {
    const { symbols } = req.body;

    if (!Array.isArray(symbols) || symbols.length === 0) {
      return res.status(400).json({ error: 'symbols array is required' });
    }

    console.log(`📊 Calculating monthly changes (3 periods) for ${symbols.length} symbols from cache`);
    const monthlyChanges = {};

    symbols.forEach(symbol => {
      try {
        const cacheEntry = historicalDataCache.cache.get(symbol);

        if (!cacheEntry || !cacheEntry.data || cacheEntry.data.length < 90) {
          console.warn(`⚠️ Insufficient data for ${symbol}: ${cacheEntry?.data?.length || 0} points`);
          return;
        }

        // Sort data from earliest to latest
        const sortedData = [...cacheEntry.data].sort((a, b) => new Date(a.date) - new Date(b.date));

        // Calculate changes for last 3 months (~30 trading days each)
        const changes = [];
        for (let i = 0; i < 3; i++) {
          const endIdx = sortedData.length - 1 - (i * 30);
          const startIdx = endIdx - 30;

          if (startIdx >= 0) {
            const currentPrice = sortedData[endIdx].close;
            const previousPrice = sortedData[startIdx].close;

            if (currentPrice && previousPrice) {
              const changePercent = ((currentPrice - previousPrice) / previousPrice) * 100;
              changes.unshift(changePercent); // Add to front to maintain chronological order
            }
          }
        }

        if (changes.length === 3) {
          monthlyChanges[symbol] = changes;
        }
      } catch (err) {
        console.warn(`❌ Error calculating monthly change for ${symbol}:`, err.message);
      }
    });

    console.log(`✅ Calculated monthly changes for ${Object.keys(monthlyChanges).length}/${symbols.length} symbols`);

    res.json({
      success: true,
      monthlyChanges,
      calculatedCount: Object.keys(monthlyChanges).length,
      requestedCount: symbols.length
    });
  } catch (error) {
    console.error('Monthly changes batch error:', error);
    res.status(500).json({ error: 'Failed to calculate monthly changes' });
  }
});

// Batch endpoint to get quarterly changes for multiple symbols at once
router.post('/cache/quarterly-changes', (req, res) => {
  try {
    const { symbols } = req.body;

    if (!Array.isArray(symbols) || symbols.length === 0) {
      return res.status(400).json({ error: 'symbols array is required' });
    }

    console.log(`📊 Calculating quarterly changes for ${symbols.length} symbols from cache`);
    const quarterlyChanges = {};

    symbols.forEach(symbol => {
      try {
        const cacheEntry = historicalDataCache.cache.get(symbol);

        if (!cacheEntry || !cacheEntry.data || cacheEntry.data.length < 90) {
          console.warn(`⚠️ Insufficient data for ${symbol}: ${cacheEntry?.data?.length || 0} points`);
          return;
        }

        // Sort data from earliest to latest
        const sortedData = [...cacheEntry.data].sort((a, b) => new Date(a.date) - new Date(b.date));

        const currentPrice = sortedData[sortedData.length - 1].close;
        const threeMonthsAgoPrice = sortedData[sortedData.length - 91].close; // ~90 trading days

        if (currentPrice && threeMonthsAgoPrice) {
          const changePercent = ((currentPrice - threeMonthsAgoPrice) / threeMonthsAgoPrice) * 100;
          quarterlyChanges[symbol] = changePercent;
        }
      } catch (err) {
        console.warn(`❌ Error calculating quarterly change for ${symbol}:`, err.message);
      }
    });

    console.log(`✅ Calculated quarterly changes for ${Object.keys(quarterlyChanges).length}/${symbols.length} symbols`);

    res.json({
      success: true,
      quarterlyChanges,
      calculatedCount: Object.keys(quarterlyChanges).length,
      requestedCount: symbols.length
    });
  } catch (error) {
    console.error('Quarterly changes batch error:', error);
    res.status(500).json({ error: 'Failed to calculate quarterly changes' });
  }
});

// 90-day daily portfolio value history for sparkline
router.post('/cache/portfolio-history', (req, res) => {
  try {
    const { holdings } = req.body;
    if (!Array.isArray(holdings) || holdings.length === 0) {
      return res.status(400).json({ error: 'holdings array required' });
    }

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 130); // ~90 trading days
    const startDate = cutoff.toISOString().split('T')[0];

    // Build per-symbol price maps from historical cache
    const priceMaps = {};
    holdings.forEach(({ symbol }) => {
      const entry = historicalDataCache.cache.get(symbol);
      if (!entry?.data) return;
      const map = new Map();
      entry.data.filter(d => d.date >= startDate).forEach(d => map.set(d.date, d.close));
      priceMaps[symbol] = map;
    });

    // Collect all trading dates covered by at least one symbol
    const allDates = new Set();
    Object.values(priceMaps).forEach(map => map.forEach((_, d) => allDates.add(d)));
    const sortedDates = [...allDates].sort();
    if (sortedDates.length === 0) return res.json({ success: true, history: [] });

    // Use the full date range. Symbols with shorter cache history are back-seeded
    // with their first known price so the chart always covers the full ~90-day span
    // without truncation or jump artifacts.
    const effectiveDates = sortedDates;
    if (effectiveDates.length === 0) return res.json({ success: true, history: [] });

    const filled = {};
    holdings.forEach(({ symbol }) => {
      if (!priceMaps[symbol]) return;
      const mapDates = [...priceMaps[symbol].keys()].sort();
      // Seed with the earliest known price so dates before data exists are filled.
      let last = mapDates.length > 0 ? priceMaps[symbol].get(mapDates[0]) : null;
      filled[symbol] = {};
      effectiveDates.forEach(date => {
        const p = priceMaps[symbol].get(date);
        if (p != null) last = p;
        if (last != null) filled[symbol][date] = last;
      });
    });

    const totalCostBasis = holdings.reduce((s, h) => s + (h.costBasis || 0), 0);

    const history = effectiveDates.map(date => {
      let value = 0;
      holdings.forEach(({ symbol, quantity }) => {
        const p = filled[symbol]?.[date];
        if (p != null) value += p * quantity;
      });
      return { date, value, pnl: value - totalCostBasis };
    }).filter(d => d.value > 0);

    // Drop the first 3 points — forward-fill seeding can still leave
    // slight initialization artifacts on the earliest entries.
    const trimmed = history.length > 6 ? history.slice(3) : history;

    res.json({ success: true, history: trimmed });
  } catch (err) {
    console.error('Portfolio history error:', err);
    res.status(500).json({ error: 'Failed to compute portfolio history' });
  }
});

// YTD changes for portfolio symbols + SPY (always included for vs-S&P calc)
router.post('/cache/ytd-changes', (req, res) => {
  try {
    const { symbols } = req.body;
    if (!Array.isArray(symbols) || symbols.length === 0) {
      return res.status(400).json({ error: 'symbols array is required' });
    }

    const allSymbols = [...new Set([...symbols, 'SPY'])];
    const jan1 = new Date(new Date().getFullYear(), 0, 1).toISOString().split('T')[0];
    const ytdChanges = {};

    allSymbols.forEach(symbol => {
      try {
        const cacheEntry = historicalDataCache.cache.get(symbol);
        if (!cacheEntry || !cacheEntry.data || cacheEntry.data.length === 0) return;

        const sortedData = [...cacheEntry.data].sort((a, b) => new Date(a.date) - new Date(b.date));
        const jan1Entry = sortedData.find(d => d.date >= jan1);
        if (!jan1Entry) return;

        const currentPrice = sortedData[sortedData.length - 1].close;
        const jan1Price = jan1Entry.close;

        if (currentPrice && jan1Price) {
          ytdChanges[symbol] = ((currentPrice - jan1Price) / jan1Price) * 100;
        }
      } catch (err) {
        console.warn(`⚠️ YTD change error for ${symbol}:`, err.message);
      }
    });

    console.log(`✅ YTD changes: ${Object.keys(ytdChanges).length}/${allSymbols.length} symbols (SPY included)`);
    res.json({ success: true, ytdChanges });
  } catch (error) {
    console.error('YTD changes batch error:', error);
    res.status(500).json({ error: 'Failed to calculate YTD changes' });
  }
});

router.delete('/cache/:symbol', (req, res) => {
  try {
    const { symbol } = req.params;
    const deleted = holdingsCache.cache.delete(symbol);
    holdingsCache.saveCache();

    res.json({
      success: true,
      message: deleted ? `Removed ${symbol} from cache` : `${symbol} not found in cache`
    });
  } catch (error) {
    console.error('Cache delete error:', error);
    res.status(500).json({ error: 'Failed to delete cache entry' });
  }
});

// Update sector for a symbol in cache
router.put('/cache/:symbol/sector', (req, res) => {
  try {
    const { symbol } = req.params;
    const { sector } = req.body;

    console.log(`🏷️ Updating sector for ${symbol} to: ${sector || 'null'}`);

    // Get existing cache entry
    const cached = holdingsCache.cache.get(symbol);
    if (!cached) {
      return res.status(404).json({ error: `Symbol ${symbol} not found in cache` });
    }

    // Update sector
    cached.sector = sector || null;
    holdingsCache.cache.set(symbol, cached);
    holdingsCache.saveCache();

    res.json({
      success: true,
      symbol: symbol,
      sector: cached.sector,
      message: `Updated sector for ${symbol}`
    });

  } catch (error) {
    console.error('Sector update error:', error);
    res.status(500).json({ error: 'Failed to update sector' });
  }
});

// Update subsector for a symbol in cache
router.put('/cache/:symbol/subsector', (req, res) => {
  try {
    const { symbol } = req.params;
    const { subsector } = req.body;

    console.log(`🏷️ Updating subsector for ${symbol} to: ${subsector || 'null'}`);

    const cached = holdingsCache.cache.get(symbol);
    if (!cached) {
      return res.status(404).json({ error: `Symbol ${symbol} not found in cache` });
    }

    // Normalize to single string or null
    cached.subsector = (typeof subsector === 'string' && subsector)
      ? subsector
      : (Array.isArray(subsector) && subsector.length > 0 ? subsector[0] : null);
    holdingsCache.cache.set(symbol, cached);
    holdingsCache.saveCache();

    res.json({
      success: true,
      symbol: symbol,
      subsector: cached.subsector,
      message: `Updated subsector for ${symbol}`
    });

  } catch (error) {
    console.error('Subsector update error:', error);
    res.status(500).json({ error: 'Failed to update subsector' });
  }
});

// Update other sectors for a symbol in cache
router.put('/cache/:symbol/other-sectors', (req, res) => {
  try {
    const { symbol } = req.params;
    const { otherSectors } = req.body;

    console.log(`🏷️ Updating other sectors for ${symbol} to: ${otherSectors || 'null'}`);

    const cached = holdingsCache.cache.get(symbol);
    if (!cached) {
      return res.status(404).json({ error: `Symbol ${symbol} not found in cache` });
    }

    cached.otherSectors = Array.isArray(otherSectors) && otherSectors.length > 0 ? otherSectors : null;
    holdingsCache.cache.set(symbol, cached);
    holdingsCache.saveCache();

    res.json({
      success: true,
      symbol,
      otherSectors: cached.otherSectors,
      message: `Updated other sectors for ${symbol}`
    });

  } catch (error) {
    console.error('Other sectors update error:', error);
    res.status(500).json({ error: 'Failed to update other sectors' });
  }
});

// Update conviction level for a symbol in cache
router.put('/cache/:symbol/conviction', (req, res) => {
  try {
    const { symbol } = req.params;
    const { conviction } = req.body;

    console.log(`💪 Updating conviction level for ${symbol} to: ${conviction || 'null'}`);

    // Get existing cache entry
    const cached = holdingsCache.cache.get(symbol);
    if (!cached) {
      return res.status(404).json({ error: `Symbol ${symbol} not found in cache` });
    }

    // Update conviction
    cached.conviction = conviction || null;
    holdingsCache.cache.set(symbol, cached);
    holdingsCache.saveCache();

    res.json({
      success: true,
      symbol: symbol,
      conviction: cached.conviction,
      message: `Updated conviction level for ${symbol}`
    });

  } catch (error) {
    console.error('Conviction update error:', error);
    res.status(500).json({ error: 'Failed to update conviction level' });
  }
});

// Debug endpoint to reset processing flag
router.post('/debug/reset-flag', (req, res) => {
  const wasProcessing = isProcessing;
  isProcessing = false;
  console.log(`🔓 DEBUG: Manual reset of processing flag (was: ${wasProcessing})`);
  res.json({
    success: true,
    message: 'Processing flag has been reset',
    wasProcessing: wasProcessing,
    nowProcessing: isProcessing
  });
});

// File tracking management endpoints
router.get('/files/tracking/stats', (req, res) => {
  try {
    const stats = fileTracker.getStats();
    const changes = fileTracker.checkForChanges();
    
    res.json({
      success: true,
      stats: stats,
      changes: changes,
      message: `Tracking ${stats.totalFiles} files (${stats.processedFiles} processed)`
    });
  } catch (error) {
    console.error('File tracking stats error:', error);
    res.status(500).json({ error: 'Failed to get file tracking statistics' });
  }
});

router.post('/files/tracking/update', (req, res) => {
  try {
    fileTracker.updateTracking();
    const stats = fileTracker.getStats();
    
    res.json({
      success: true,
      stats: stats,
      message: `Updated tracking for ${stats.totalFiles} files`
    });
  } catch (error) {
    console.error('File tracking update error:', error);
    res.status(500).json({ error: 'Failed to update file tracking' });
  }
});

router.delete('/files/tracking/clear', (req, res) => {
  try {
    const count = fileTracker.clearTracking();
    
    res.json({
      success: true,
      message: `Cleared tracking for ${count} files`
    });
  } catch (error) {
    console.error('File tracking clear error:', error);
    res.status(500).json({ error: 'Failed to clear file tracking' });
  }
});

// Auto-process files if changes detected
router.post('/auto-process', async (req, res) => {
  try {
    // Check for file modifications against cache
    const modificationCheck = checkFileModifications();

    // Allow forcing reprocess via query parameter (useful after migration)
    const forceReprocess = req.query.force === 'true';

    if (!modificationCheck.hasOutdatedFiles && !forceReprocess) {
      return res.json({
        success: true,
        processed: false,
        message: modificationCheck.reason,
        modificationCheck: modificationCheck,
        hint: 'Add ?force=true to force reprocess and calculate holdings'
      });
    }

    if (forceReprocess && !modificationCheck.hasOutdatedFiles) {
      console.log('🔄 Force reprocessing all files to recalculate holdings...');
    }

    console.log('🔄 Auto-processing due to file modifications...');
    console.log(`📄 Outdated files: ${modificationCheck.outdatedFiles.map(f => f.name).join(', ')}`);
    
    // Run the shared processing pipeline and wrap its result
    const result = await processUploadedFilesCore();
    if (result.statusCode === 200) {
      return res.json({
        success: true,
        processed: true,
        message: `Files auto-processed due to modifications: ${modificationCheck.outdatedFiles.map(f => f.name).join(', ')}`,
        modificationCheck: modificationCheck,
        processingResult: result.body
      });
    }
    return res.status(result.statusCode).json({
      success: false,
      processed: false,
      message: 'Auto-processing failed',
      modificationCheck: modificationCheck,
      error: result.body
    });

  } catch (error) {
    console.error('Auto-process error:', error);
    res.status(500).json({ 
      success: false,
      processed: false,
      error: 'Failed to auto-process files',
      message: error.message 
    });
  }
});

// Clean up duplicate portfolios
router.post('/cleanup/duplicates', (req, res) => {
  try {
    console.log('🧹 Starting portfolio cleanup...');
    
    const portfoliosArray = Array.from(portfolios.entries());
    const uniquePortfolios = new Map();
    let duplicatesRemoved = 0;
    
    // Group portfolios by their content hash (summary + holdings count)
    for (const [id, portfolio] of portfoliosArray) {
      const contentHash = JSON.stringify({
        totalInvested: portfolio.summary?.totalInvested,
        totalHoldings: portfolio.summary?.totalHoldings,
        holdingsCount: portfolio.holdings?.length
      });
      
      if (!uniquePortfolios.has(contentHash)) {
        // Keep the first occurrence (oldest)
        uniquePortfolios.set(contentHash, { id, portfolio });
      } else {
        // Remove duplicate
        portfolios.delete(id);
        duplicatesRemoved++;
        console.log(`🗑️ Removed duplicate portfolio: ${id}`);
      }
    }
    
    // Save cleaned up portfolios (no specific file metadata needed for cleanup)
    savePortfolios(portfolios);
    
    console.log(`✅ Cleanup completed. Removed ${duplicatesRemoved} duplicates, kept ${portfolios.size} unique portfolios`);
    
    res.json({
      success: true,
      message: `Cleanup completed successfully`,
      duplicatesRemoved: duplicatesRemoved,
      remainingPortfolios: portfolios.size
    });
  } catch (error) {
    console.error('Portfolio cleanup error:', error);
    res.status(500).json({ error: 'Failed to cleanup portfolios' });
  }
});

// Core CSV/API-trade processing pipeline, independent of Express. Returns
// { statusCode, body } so both HTTP routes and internal callers (startup
// check, background reprocess, Questrade sync) consume the same result
// instead of constructing fake req/res objects. Never rejects for expected
// conditions; unexpected errors surface as a 500 result.
async function processUploadedFilesCore() {
  // Check if already processing to prevent race conditions
  if (isProcessing) {
    console.log('⚠️ Portfolio processing already in progress, rejecting request');
    return {
      statusCode: 429,
      body: {
        error: 'Portfolio processing already in progress. Please wait and try again.',
        isProcessing: true
      }
    };
  }

  isProcessing = true;
  const processingStartTime = Date.now();
  const PROCESSING_TIMEOUT = 300000; // 5 minutes timeout

  try {
    console.log('🔄 Processing uploaded CSV files...');

    // Check for file changes first
    const changes = fileTracker.checkForChanges();
    if (changes.hasChanges) {
      console.log(`📊 File changes detected: ${changes.newFiles.length} new, ${changes.modifiedFiles.length} modified, ${changes.deletedFiles.length} deleted`);
    }

    // Get all current files
    const allFiles = fileTracker.getAllCSVFiles();

    console.log('📁 Found files:', allFiles.map(f => f.name));
    console.log(`⏱️ Processing timeout set to ${PROCESSING_TIMEOUT / 1000} seconds`);

    // Trades synced from the Questrade API act as an additional virtual source
    const questradeApiRows = questradeSync.getRows();

    if (allFiles.length === 0 && questradeApiRows.length === 0) {
      console.log('❌ No CSV files found in uploads directory and no Questrade API trades synced');
      return {
        statusCode: 404,
        body: {
          error: 'No trade data found',
          suggestion: 'Place CSV files in server/uploads/wealthsimple/, server/uploads/crypto/, or server/uploads/questrade/ directories, or connect the Questrade API and sync'
        }
      };
    }

    // Use master portfolio ID instead of generating new ones
    const portfolioId = MASTER_PORTFOLIO_ID;
    console.log('🆔 Using master portfolio ID:', portfolioId);

    // Load existing master portfolio if it exists
    const existingMasterPortfolio = portfolios.get(MASTER_PORTFOLIO_ID);
    let existingTrades = existingMasterPortfolio?.trades || [];
    let existingFileRegistry = {};

    // Load existing file registry
    if (fs.existsSync(PORTFOLIO_FILE)) {
      try {
        const portfolioData = JSON.parse(fs.readFileSync(PORTFOLIO_FILE, 'utf8'));
        existingFileRegistry = portfolioData.fileRegistry || {};
        console.log(`📁 Loaded existing file registry with ${Object.keys(existingFileRegistry).length} files`);
      } catch (error) {
        console.warn('⚠️ Could not load existing file registry:', error.message);
      }
    }

    const crypto = require('crypto');
    const newFileRegistry = {};
    const allTradesMap = new Map(); // Use Map to track trades by ID for deduplication

    // Start with existing trades from master portfolio
    if (existingTrades && existingTrades.length > 0) {
      console.log(`📦 Loading ${existingTrades.length} existing trades from master portfolio`);
      existingTrades.forEach(trade => {
        if (trade.id) {
          allTradesMap.set(trade.id, trade);
        }
      });
    }

    // Track files we've seen (to detect deletions)
    const currentFiles = new Set(allFiles.map(f => f.name));

    // Process each CSV file
    for (let i = 0; i < allFiles.length; i++) {
      const fileInfo = allFiles[i];
      const { path: filePath, folder: fileType } = fileInfo;
      console.log(`📄 [${i+1}/${allFiles.length}] Processing ${fileType} file:`, fileInfo.name);

      // Get file metadata and calculate checksum
      let fileStats;
      let fileChecksum;
      try {
        fileStats = fs.statSync(filePath);
        const fileContent = fs.readFileSync(filePath);
        fileChecksum = crypto.createHash('md5').update(fileContent).digest('hex');
        console.log(`   ✓ File stats: ${fileStats.size} bytes, checksum: ${fileChecksum.substring(0, 8)}...`);
      } catch (statError) {
        console.error(`   ✗ Error getting file stats for ${fileInfo.name}:`, statError.message);
        continue;
      }

      // Check if file has changed since last processing (or was parsed by an
      // older parser version)
      const existingFileData = existingFileRegistry[fileInfo.name];
      const fileChanged = !existingFileData ||
        existingFileData.checksum !== fileChecksum ||
        existingFileData.parserVersion !== PARSER_VERSION;

      if (!fileChanged) {
        console.log(`   ⏭️  File unchanged, keeping existing ${existingFileData.tradeCount} trades`);
        // Keep the entry but refresh lastModified: an mtime-only change
        // (same content re-downloaded) would otherwise flag this file as
        // outdated on every modification check, forever
        newFileRegistry[fileInfo.name] = {
          ...existingFileData,
          lastModified: fileStats.mtime.toISOString()
        };
        continue;
      }

      if (existingFileData) {
        console.log(`   🔄 File modified, removing old trades and reprocessing`);
        // Remove old trades from this file
        if (existingFileData.tradeIds && Array.isArray(existingFileData.tradeIds)) {
          existingFileData.tradeIds.forEach(tradeId => {
            allTradesMap.delete(tradeId);
          });
        }
      } else {
        console.log(`   ✨ New file detected, processing trades`);
      }

      // Parse CSV and extract trades
      const trades = [];
      let tradeCounter = 0; // Counter for ensuring unique IDs
      console.log(`   ⏳ Starting CSV parsing for ${fileInfo.name}...`);
      await new Promise((resolve, reject) => {
        fs.createReadStream(filePath)
          .pipe(csv())
          .on('data', (row) => {
            try {
              // Create defensive copy of row to prevent csv-parser object reuse issues
              const rowCopy = { ...row };
              let trade = null;

              if (fileType === 'crypto') {
                trade = processCryptoRow(rowCopy, fileInfo.name);
              } else if (fileType === 'wealthsimple') {
                trade = processWealthsimpleRow(rowCopy, fileInfo.name);
              } else if (fileType === 'questrade') {
                trade = processQuestradeRow(rowCopy, fileInfo.name);
              }

              if (trade) {
                // Create a defensive copy to avoid object mutation issues
                const tradeCopy = { ...trade };

                // Generate unique trade ID (always regenerate to ensure proper format)
                // Include price, total, and counter to handle identical trades in same file
                tradeCopy.id = `${fileInfo.name}-${tradeCopy.date}-${tradeCopy.symbol}-${tradeCopy.action}-${tradeCopy.quantity}-${tradeCopy.price}-${tradeCopy.total}-${tradeCounter}`;
                tradeCopy.sourceFile = fileInfo.name; // Track source file
                tradeCopy.folder = fileType; // Track source folder (wealthsimple, questrade, crypto)
                trades.push(tradeCopy);
                tradeCounter++; // Increment counter for next trade
              }
            } catch (error) {
              console.warn(`Error processing row in ${fileInfo.name}:`, error.message);
            }
          })
          .on('end', () => {
            console.log(`   ✅ Completed processing ${fileInfo.name}, found ${trades.length} trades`);

            // Add trades to the map
            const tradeIds = [];
            trades.forEach(trade => {
              allTradesMap.set(trade.id, trade);
              tradeIds.push(trade.id);
            });

            // Update file registry
            newFileRegistry[fileInfo.name] = {
              checksum: fileChecksum,
              parserVersion: PARSER_VERSION,
              processedAt: new Date().toISOString(),
              lastModified: fileStats.mtime.toISOString(),
              folder: fileType,
              tradeCount: trades.length,
              tradeIds: tradeIds,
              fileSize: fileStats.size
            };

            resolve();
          })
          .on('error', (error) => {
            console.error(`   ✗ Error processing ${fileInfo.name}:`, error.message);
            resolve(); // Continue with other files instead of rejecting
          });
      });
    }

    // ── Questrade API trades (virtual source) ────────────────────────────
    // Rows synced from the Questrade API are stored in the same shape as
    // Questrade CSV rows and flow through processQuestradeRow like any
    // uploaded file. Trades on or before the manual-CSV coverage boundary
    // are excluded so API data never double-counts CSV-exported trades.
    const QUESTRADE_API_SOURCE = 'questrade-api';
    if (questradeApiRows.length > 0) {
      currentFiles.add(QUESTRADE_API_SOURCE); // protect from deleted-file cleanup below

      const questradeCsvBoundary = questradeSync.computeCsvBoundary(
        allFiles.filter(f => f.folder === 'questrade').map(f => f.name)
      );
      const boundaryDay = questradeCsvBoundary ? questradeSync.toDayString(questradeCsvBoundary) : null;
      const mergeableRows = boundaryDay
        ? questradeApiRows.filter(row => (row['Transaction Date'] || '').slice(0, 10) > boundaryDay)
        : questradeApiRows;

      const apiChecksum = crypto.createHash('md5')
        .update(JSON.stringify(mergeableRows.map(row => row._id)))
        .digest('hex');
      const existingApiData = existingFileRegistry[QUESTRADE_API_SOURCE];

      if (existingApiData && existingApiData.checksum === apiChecksum &&
          existingApiData.parserVersion === PARSER_VERSION) {
        console.log(`   ⏭️  Questrade API trades unchanged, keeping existing ${existingApiData.tradeCount} trades`);
        newFileRegistry[QUESTRADE_API_SOURCE] = existingApiData;
      } else {
        if (existingApiData && Array.isArray(existingApiData.tradeIds)) {
          existingApiData.tradeIds.forEach(tradeId => allTradesMap.delete(tradeId));
        }

        const apiTradeIds = [];
        for (const row of mergeableRows) {
          const trade = processQuestradeRow({ ...row }, QUESTRADE_API_SOURCE);
          if (!trade) continue;
          trade.id = `${QUESTRADE_API_SOURCE}-${row._id}`;
          trade.sourceFile = QUESTRADE_API_SOURCE;
          trade.folder = 'questrade';
          allTradesMap.set(trade.id, trade);
          apiTradeIds.push(trade.id);
        }

        newFileRegistry[QUESTRADE_API_SOURCE] = {
          checksum: apiChecksum,
          parserVersion: PARSER_VERSION,
          processedAt: new Date().toISOString(),
          folder: 'questrade',
          tradeCount: apiTradeIds.length,
          tradeIds: apiTradeIds,
          source: 'questrade-api'
        };
        console.log(`🔌 Questrade API: merged ${apiTradeIds.length} trades` +
          (boundaryDay ? ` after CSV coverage end ${boundaryDay}` : '') +
          ` (${questradeApiRows.length - mergeableRows.length} skipped as CSV-covered)`);
      }
    }

    // Handle deleted files - remove their trades from the master portfolio
    const deletedFiles = Object.keys(existingFileRegistry).filter(filename => !currentFiles.has(filename));
    if (deletedFiles.length > 0) {
      console.log(`🗑️  Detected ${deletedFiles.length} deleted files, removing their trades`);
      deletedFiles.forEach(filename => {
        const fileData = existingFileRegistry[filename];
        if (fileData.tradeIds && Array.isArray(fileData.tradeIds)) {
          console.log(`   Removing ${fileData.tradeIds.length} trades from deleted file: ${filename}`);
          fileData.tradeIds.forEach(tradeId => {
            allTradesMap.delete(tradeId);
          });
        }
      });
    }

    // Canonicalize symbols across sources: a Canadian listing learned from
    // one source (e.g. DLR.TO from the Questrade API) must also apply to
    // bare-ticker trades of the same stock parsed earlier in this run or
    // cached from suffix-less sources like Wealthsimple. Runs every
    // reprocess, so registry learning order never splits a holding.
    let canonicalized = 0;
    for (const trade of allTradesMap.values()) {
      if (!trade.symbol) continue;

      // Fold the TSX USD-denominated class into its CAD twin (DLR.U.TO ->
      // DLR.TO) so a Norbert's Gambit closes the position it opened.
      const usdClassMatch = trade.symbol.match(TSX_USD_CLASS_RE);
      if (usdClassMatch) {
        trade.symbol = `${usdClassMatch[1]}.${usdClassMatch[2]}`;
        canonicalized++;
        continue;
      }

      if (trade.currency !== 'USD' && !trade.symbol.includes('.')) {
        const knownSuffix = canadianListings.getSuffix(trade.symbol);
        if (knownSuffix) {
          trade.symbol = `${trade.symbol}.${knownSuffix}`;
          canonicalized++;
        }
      }
    }
    if (canonicalized > 0) {
      console.log(`🍁 Canonicalized ${canonicalized} trade(s) to known Canadian listings`);
    }

    // Convert trades map back to array
    const allTrades = Array.from(allTradesMap.values());
    console.log(`📊 Total trades in master portfolio: ${allTrades.length}`);
    
    // Process all trades and calculate portfolio
    console.log('🔄 Processing trades and calculating portfolio...');
    const portfolio = await processTrades(allTrades);
    console.log('✅ Portfolio calculation completed');
    
    // Check if we're approaching timeout
    const elapsedTime = Date.now() - processingStartTime;
    console.log(`⏱️ Elapsed time: ${elapsedTime / 1000}s`);

    // Proactively cache stock prices for the new portfolio (with timeout)
    console.log('📊 Proactively caching stock prices for new portfolio...');
    try {
      const remainingTime = PROCESSING_TIMEOUT - elapsedTime;
      if (remainingTime > 30000) { // Only cache if we have at least 30 seconds left
        const cachePromise = cacheStockPricesFromHoldings(portfolio.holdings);
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Price caching timeout')), Math.min(remainingTime - 5000, 60000))
        );
        await Promise.race([cachePromise, timeoutPromise]);
      } else {
        console.warn('⚠️ Skipping price caching due to time constraints');
      }
    } catch (cacheError) {
      console.warn('⚠️ Stock price caching failed for new portfolio:', cacheError.message);
    }
    
    // Store master portfolio data
    const portfolioData = {
      id: portfolioId,
      trades: allTrades,
      holdings: portfolio.holdings,
      summary: portfolio.summary,
      createdAt: existingMasterPortfolio?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    console.log('💾 Storing master portfolio data...');
    portfolios.set(portfolioId, portfolioData);
    console.log('📊 Master portfolio in memory with', portfolio.holdings.length, 'holdings');

    // Save master portfolio with file registry
    saveMasterPortfolio(portfolios, newFileRegistry);

    // Update file tracking to mark all files as processed
    fileTracker.updateTracking();
    fileTracker.markAsProcessed(portfolioId);
    // The stored Questrade API rows are now merged into the portfolio
    questradeSync.markReprocessed();

    console.log('✅ Master portfolio processing completed successfully');
    
    // Pre-populate historical cache for newly discovered symbols. The headless
    // boot sync runs its own preload right after, so it skips this one.
    if (process.env.DASHBOARD_HEADLESS !== '1') setTimeout(async () => {
      try {
        console.log('📈 Updating historical cache for newly processed portfolio assets...');
        const historicalDataPreloader = require('../historical-data-preloader');
        const updateResult = await historicalDataPreloader.prePopulateHistoricalCache();
        
        if (updateResult.success && updateResult.symbolsProcessed > 0) {
          console.log(`✅ Historical cache updated: ${updateResult.symbolsProcessed} symbols processed`);
        } else if (updateResult.symbolsProcessed === 0) {
          console.log('✅ Historical cache already up to date');
        }
      } catch (error) {
        console.error('❌ Error updating historical cache after file processing:', error.message);
      }
    }, 1000); // Start 1 second after response to avoid delaying user response

    return {
      statusCode: 200,
      body: {
        portfolioId: portfolioId,
        message: `Processed ${allFiles.length} CSV files successfully`,
        summary: portfolio.summary,
        holdings: portfolio.holdings,
        filesProcessed: allFiles.map(f => f.name),
        fileChanges: changes
      }
    };

  } catch (error) {
    console.error('❌ Uploaded files processing error:', error);
    return {
      statusCode: 500,
      body: { error: 'Failed to process uploaded files: ' + error.message }
    };
  } finally {
    // Always release the processing lock
    isProcessing = false;
    console.log('🔓 Released processing lock');
  }
}

// Thin Express wrapper around the core pipeline
async function processUploadedFiles(req, res) {
  const result = await processUploadedFilesCore();
  res.status(result.statusCode).json(result.body);
}

// Portfolio asset discovery endpoints
router.get('/discovery/assets', (req, res) => {
  try {
    const portfolioAssetDiscovery = require('../portfolio-asset-discovery');
    const stats = portfolioAssetDiscovery.getDiscoveryStats();
    
    res.json({
      success: true,
      discovery: stats,
      message: `Discovered ${stats.totalSymbols} unique portfolio assets`
    });
  } catch (error) {
    console.error('Asset discovery error:', error);
    res.status(500).json({ error: 'Failed to discover portfolio assets' });
  }
});

router.get('/discovery/symbols', (req, res) => {
  try {
    const portfolioAssetDiscovery = require('../portfolio-asset-discovery');
    const allSymbols = portfolioAssetDiscovery.getAllUniqueSymbols();
    
    res.json({
      success: true,
      symbols: allSymbols,
      count: allSymbols.length,
      message: `Found ${allSymbols.length} unique symbols`
    });
  } catch (error) {
    console.error('Symbol discovery error:', error);
    res.status(500).json({ error: 'Failed to discover symbols' });
  }
});

// Historical data pre-population endpoints
router.post('/historical/preload', async (req, res) => {
  try {
    const historicalDataPreloader = require('../historical-data-preloader');
    const result = await historicalDataPreloader.prePopulateHistoricalCache();
    
    if (result.success) {
      res.json({
        success: true,
        result: result,
        message: `Pre-populated historical data for ${result.symbolsProcessed} symbols`
      });
    } else {
      res.status(500).json({
        success: false,
        error: result.message,
        result: result
      });
    }
  } catch (error) {
    console.error('Historical pre-population error:', error);
    res.status(500).json({ error: 'Failed to pre-populate historical data' });
  }
});

router.get('/historical/preload/status', (req, res) => {
  try {
    const historicalDataPreloader = require('../historical-data-preloader');
    const status = historicalDataPreloader.getStatus();
    
    res.json({
      success: true,
      status: status,
      message: status.isPreloading ? 'Historical data pre-population in progress' : 'Ready for historical data pre-population'
    });
  } catch (error) {
    console.error('Preloader status error:', error);
    res.status(500).json({ error: 'Failed to get preloader status' });
  }
});

// Get risk metrics for portfolio holdings
router.get('/:portfolioId/risk-metrics', async (req, res) => {
  const { portfolioId } = req.params;

  try {
    console.log('📊 Risk metrics request for portfolio:', portfolioId);

    const portfolio = portfolios.get(portfolioId);
    if (!portfolio) {
      return res.status(404).json({ error: 'Portfolio not found' });
    }

    if (!portfolio.holdings || !Array.isArray(portfolio.holdings)) {
      return res.status(400).json({ error: 'Invalid portfolio holdings' });
    }

    // Process all holdings in parallel for better performance
    const promises = portfolio.holdings.map(async (holding) => {
      try {
        const symbol = holding.symbol;
        let historicalData = null;

        // Try to get historical data from cache first
        const cachedHistorical = historicalDataCache.get(symbol, '3m');

        if (cachedHistorical && cachedHistorical.data && cachedHistorical.data.length >= 30) {
          console.log(`📦 Using cached historical data for ${symbol} (${cachedHistorical.data.length} days, needsUpdate: ${cachedHistorical.needsUpdate})`);
          historicalData = cachedHistorical;
        } else if (holding.type === 's') {
          // For stocks, fetch from Yahoo Finance if not in cache or needs update
          console.log(`🌐 Fetching historical data for ${symbol} from Yahoo Finance`);

          try {
            const endTimestamp = Math.floor(Date.now() / 1000);
            const startTimestamp = endTimestamp - (90 * 24 * 60 * 60); // 90 days ago

            const params = {
              period1: startTimestamp,
              period2: endTimestamp,
              interval: '1d',
              includePrePost: false
            };

            const fetched = await fetchYahooChart(symbol, params, 8000);
            const response = fetched ? { data: fetched.data } : { data: {} };

            if (response.data.chart?.result?.[0]) {
              const result = response.data.chart.result[0];
              const timestamps = result.timestamp || [];
              const quotes = result.indicators.quote[0];
              const meta = result.meta;

              if (timestamps.length && quotes) {
                const fetchedData = timestamps.map((timestamp, index) => ({
                  date: new Date(timestamp * 1000).toISOString(),
                  open: quotes.open?.[index] || null,
                  high: quotes.high?.[index] || null,
                  low: quotes.low?.[index] || null,
                  close: quotes.close?.[index] || null,
                  volume: quotes.volume?.[index] || null
                })).filter(item => item.close !== null);

                console.log(`✅ Fetched ${fetchedData.length} days of data for ${symbol}`);

                // Cache the historical data
                historicalDataCache.updateIncremental(symbol, fetchedData);

                historicalData = {
                  data: fetchedData,
                  meta: {
                    companyName: meta.longName || meta.shortName || holding.companyName || symbol,
                    currentPrice: meta.regularMarketPrice || null,
                    currency: meta.currency || 'USD'
                  }
                };
              }
            }
          } catch (fetchError) {
            console.warn(`⚠️ Failed to fetch historical data for ${symbol}: ${fetchError.message}`);
            // Try to use stale cache data if available
            if (cachedHistorical && cachedHistorical.data && cachedHistorical.data.length > 0) {
              console.log(`📦 Using stale cached data for ${symbol}`);
              historicalData = cachedHistorical;
            }
          }
        }

        console.log(`📊 Processing ${symbol}: has historical data = ${!!historicalData}, data points = ${historicalData?.data?.length || 0}`);

        // Get current price from holdings cache FIRST
        const cachedHolding = holdingsCache?.cache?.get(symbol);
        const currentPrice = cachedHolding?.cadPrice || cachedHolding?.price || holding.currentPrice || null;

        // Calculate risk metrics with the actual current price
        const riskMetrics = await calculateRiskMetrics(symbol, holding, historicalData, currentPrice);

        // Calculate current value and P&L
        const currentValue = currentPrice && holding.quantity ? currentPrice * holding.quantity : null;
        const unrealizedPnL = currentValue && holding.totalInvested ? currentValue - holding.totalInvested : null;
        const totalPnL = unrealizedPnL !== null ? unrealizedPnL + (holding.realizedPnL || 0) : (holding.realizedPnL || 0);

        return {
          symbol: symbol,
          companyName: holding.companyName || symbol,
          type: holding.type || 's', // Include type field
          quantity: holding.quantity,
          currentPrice: currentPrice, // Include current price
          totalInvested: holding.totalInvested,
          currentValue: currentValue,
          totalPnL: totalPnL,
          totalPnLPercent: (() => {
            const totalAmtInv8 = holding.totalAmountInvested || holding.totalInvested || 0;
            const netInvested8 = totalAmtInv8 - (Number(holding.amountSold) || 0);
            const denom8 = (totalPnL >= 0 && netInvested8 > 0) ? netInvested8 : totalAmtInv8;
            return denom8 > 0 ? (totalPnL / denom8) * 100 : 0;
          })(),
          ...riskMetrics
        };

      } catch (error) {
        console.warn(`Error processing risk metrics for ${holding.symbol}:`, error.message);
        // Return null for failed holdings
        return null;
      }
    });

    // Wait for all holdings to be processed (with 60s timeout)
    const results = await Promise.all(promises);
    const holdingsWithRisk = results.filter(r => r !== null);

    res.json({
      portfolioId: portfolioId,
      holdings: holdingsWithRisk,
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    console.error('Risk metrics error:', error);
    res.status(500).json({ error: 'Failed to calculate risk metrics' });
  }
});

// Update custom risk/reward targets for a symbol
router.put('/targets/:symbol', (req, res) => {
  const { symbol } = req.params;
  const { customRiskPrice, customRewardPrice } = req.body;

  try {
    console.log(`🎯 Updating custom targets for ${symbol}:`, { customRiskPrice, customRewardPrice });

    // Validate inputs
    if (customRiskPrice !== null && customRiskPrice !== undefined && (typeof customRiskPrice !== 'number' || customRiskPrice < 0)) {
      return res.status(400).json({ error: 'customRiskPrice must be a positive number or null' });
    }

    if (customRewardPrice !== null && customRewardPrice !== undefined && (typeof customRewardPrice !== 'number' || customRewardPrice < 0)) {
      return res.status(400).json({ error: 'customRewardPrice must be a positive number or null' });
    }

    // Build update object
    const targets = {};
    if (customRiskPrice !== undefined) targets.customRiskPrice = customRiskPrice;
    if (customRewardPrice !== undefined) targets.customRewardPrice = customRewardPrice;

    // Update in cache
    const success = holdingsCache.updateTargets(symbol, targets);

    if (!success) {
      return res.status(404).json({ error: `Symbol ${symbol} not found in cache` });
    }

    // Get updated targets
    const updatedTargets = holdingsCache.getTargets(symbol);

    res.json({
      success: true,
      symbol: symbol,
      targets: updatedTargets
    });

  } catch (error) {
    console.error(`Error updating targets for ${symbol}:`, error);
    res.status(500).json({ error: 'Failed to update targets' });
  }
});

// Get targets for a specific symbol
router.get('/targets/:symbol', (req, res) => {
  const { symbol } = req.params;

  try {
    const targets = holdingsCache.getTargets(symbol);

    if (!targets) {
      return res.status(404).json({ error: `No targets found for ${symbol}` });
    }

    res.json({
      symbol: symbol,
      targets: targets
    });

  } catch (error) {
    console.error(`Error getting targets for ${symbol}:`, error);
    res.status(500).json({ error: 'Failed to get targets' });
  }
});

// Helper function to calculate risk/reward metrics for a holding
async function calculateRiskMetrics(symbol, holding, historicalData, currentMarketPrice = null) {
  const metrics = {
    sharpeRatio: null,
    volatility: null,
    beta: null,
    maxDrawdown: null,
    totalReturn: null,
    riskLevel: 'Unknown',
    riskPrice: null,
    rewardPrice: null,
    riskRewardRatio: null
  };

  try {
    if (!historicalData || !historicalData.data || historicalData.data.length < 30) {
      // Need at least 30 days of data for meaningful metrics
      return metrics;
    }

    const data = historicalData.data;
    const prices = data.map(d => d.close);
    const n = prices.length;

    // Calculate daily returns
    const returns = [];
    for (let i = 1; i < n; i++) {
      returns.push((prices[i] - prices[i - 1]) / prices[i - 1]);
    }

    // 1. Volatility (Standard Deviation of returns, annualized)
    const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    const variance = returns.reduce((sum, r) => sum + Math.pow(r - mean, 2), 0) / returns.length;
    const dailyVolatility = Math.sqrt(variance);
    metrics.volatility = dailyVolatility * Math.sqrt(252); // Annualized (252 trading days)

    // 2. Total Return
    const firstPrice = prices[0];
    const lastPrice = prices[n - 1];
    metrics.totalReturn = ((lastPrice - firstPrice) / firstPrice) * 100;

    // 3. Sharpe Ratio (assuming 4% risk-free rate, annualized)
    const riskFreeRate = 0.04;
    const annualizedReturn = mean * 252; // Annualize daily return
    metrics.sharpeRatio = metrics.volatility > 0 ? (annualizedReturn - riskFreeRate) / metrics.volatility : 0;

    // 4. Maximum Drawdown
    let peak = prices[0];
    let maxDD = 0;
    for (let i = 1; i < n; i++) {
      if (prices[i] > peak) {
        peak = prices[i];
      }
      const drawdown = (peak - prices[i]) / peak;
      if (drawdown > maxDD) {
        maxDD = drawdown;
      }
    }
    metrics.maxDrawdown = maxDD * 100; // Convert to percentage

    // 5. Beta (simplified - using S&P 500 as proxy)
    // For now, estimate based on volatility
    // Typical market volatility is ~15-20% annually
    metrics.beta = metrics.volatility / 0.18; // Rough estimate

    // 6. Risk Level classification
    if (metrics.volatility < 0.15) {
      metrics.riskLevel = 'Low';
    } else if (metrics.volatility < 0.30) {
      metrics.riskLevel = 'Medium';
    } else if (metrics.volatility < 0.50) {
      metrics.riskLevel = 'High';
    } else {
      metrics.riskLevel = 'Very High';
    }

    // 7. Calculate ATR (Average True Range) - 14-period default
    const atrPeriod = 14;
    let atrSum = 0;
    let atrCount = 0;

    for (let i = 1; i < Math.min(n, atrPeriod + 1); i++) {
      const high = data[i].high || data[i].close;
      const low = data[i].low || data[i].close;
      const prevClose = data[i - 1].close;

      const tr = Math.max(
        high - low,
        Math.abs(high - prevClose),
        Math.abs(low - prevClose)
      );

      atrSum += tr;
      atrCount++;
    }

    const atr = atrCount > 0 ? atrSum / atrCount : 0;

    // 8. Detect resistance levels using swing highs
    const resistanceLevels = [];
    const lookback = 5; // Look 5 days back and forward

    for (let i = lookback; i < n - lookback; i++) {
      const currentHigh = data[i].high || data[i].close;
      let isSwingHigh = true;

      // Check if current point is higher than surrounding points
      for (let j = i - lookback; j <= i + lookback; j++) {
        if (j !== i) {
          const compareHigh = data[j].high || data[j].close;
          if (compareHigh >= currentHigh) {
            isSwingHigh = false;
            break;
          }
        }
      }

      if (isSwingHigh) {
        resistanceLevels.push(currentHigh);
      }
    }

    // Use the actual current market price if provided, otherwise use last historical price
    const currentPrice = currentMarketPrice || prices[n - 1];

    // Find the nearest resistance above current price
    const resistancesAbove = resistanceLevels.filter(r => r > currentPrice).sort((a, b) => a - b);
    const nearestResistance = resistancesAbove.length > 0 ? resistancesAbove[0] : null;

    // 9. Calculate average buy price (total invested / quantity)
    const averageBuyPrice = holding.quantity > 0 ? holding.totalInvested / holding.quantity : currentPrice;

    // 10. Calculate breakeven price accounting for realized P&L
    // Breakeven = (Cost Basis - Realized P&L) / Quantity
    const realizedPnL = holding.realizedPnL || 0;
    const breakEvenPrice = holding.quantity > 0
      ? (holding.totalInvested - realizedPnL) / holding.quantity
      : averageBuyPrice;

    // 11. Calculate default targets
    const traditionalRewardPrice = averageBuyPrice * 1.5; // Traditional 1.5x target
    const defaultRiskPrice = averageBuyPrice * 0.90; // Risk at avg price - 10%
    // Use whichever is greater: traditional reward target OR breakeven price
    const defaultRewardPrice = Math.max(traditionalRewardPrice, breakEvenPrice);

    // 12. Check for custom targets in cache, otherwise use defaults
    const cachedTargets = holdingsCache.getTargets(symbol);

    // Always update default targets (they change based on current price/profit)
    holdingsCache.updateTargets(symbol, {
      defaultRiskPrice: defaultRiskPrice,
      defaultRewardPrice: defaultRewardPrice,
      // Preserve existing custom values
      customRiskPrice: cachedTargets?.customRiskPrice || null,
      customRewardPrice: cachedTargets?.customRewardPrice || null
    });

    // Use custom targets if defined, otherwise fall back to newly calculated defaults
    metrics.riskPrice = cachedTargets?.customRiskPrice || defaultRiskPrice;
    metrics.rewardPrice = cachedTargets?.customRewardPrice || defaultRewardPrice;
    metrics.breakEvenPrice = breakEvenPrice; // Include breakeven price for UI display
    metrics.averageBuyPrice = averageBuyPrice; // Include average buy price for UI display

    // 12. Risk:Reward Ratio
    const risk = currentPrice - metrics.riskPrice;
    const reward = metrics.rewardPrice - currentPrice;

    if (risk > 0) {
      metrics.riskRewardRatio = reward / risk;
    } else {
      // If current price is below risk price (can happen if avg buy is well below current), ratio is negative
      metrics.riskRewardRatio = -1;
    }

    // Round values for display
    if (metrics.sharpeRatio !== null) metrics.sharpeRatio = Number(metrics.sharpeRatio.toFixed(2));
    if (metrics.volatility !== null) metrics.volatility = Number((metrics.volatility * 100).toFixed(2)); // Convert to %
    if (metrics.beta !== null) metrics.beta = Number(metrics.beta.toFixed(2));
    if (metrics.maxDrawdown !== null) metrics.maxDrawdown = Number(metrics.maxDrawdown.toFixed(2));
    if (metrics.totalReturn !== null) metrics.totalReturn = Number(metrics.totalReturn.toFixed(2));
    if (metrics.riskPrice !== null) metrics.riskPrice = Number(metrics.riskPrice.toFixed(2));
    if (metrics.rewardPrice !== null) metrics.rewardPrice = Number(metrics.rewardPrice.toFixed(2));
    if (metrics.riskRewardRatio !== null) metrics.riskRewardRatio = Number(metrics.riskRewardRatio.toFixed(2));
    if (metrics.breakEvenPrice !== null) metrics.breakEvenPrice = Number(metrics.breakEvenPrice.toFixed(2));
    if (metrics.averageBuyPrice !== null) metrics.averageBuyPrice = Number(metrics.averageBuyPrice.toFixed(2));

  } catch (error) {
    console.warn(`Error calculating risk metrics for ${symbol}:`, error.message);
  }

  return metrics;
}

// Helper function to calculate positions with current prices for insights
async function calculatePositionsWithPrices(trades) {
  // Group trades by symbol
  const positionMap = new Map();

  // Sort trades by date
  const sortedTrades = [...trades].sort((a, b) => new Date(a.date) - new Date(b.date));

  // Calculate positions using FIFO/Average Cost
  for (const trade of sortedTrades) {
    const symbol = trade.symbol;
    let position = positionMap.get(symbol) || {
      symbol,
      shares: 0,
      totalCost: 0,
      realizedPnL: 0
    };

    if (trade.action === 'buy') {
      position.shares += trade.quantity;
      position.totalCost += trade.total;
    } else if (trade.action === 'sell') {
      // Calculate realized P&L for this sale
      const avgCost = position.shares > 0 ? position.totalCost / position.shares : 0;
      const saleValue = trade.total;
      const costBasis = avgCost * trade.quantity;
      position.realizedPnL += (saleValue - costBasis);

      // Update position
      position.shares -= trade.quantity;
      position.totalCost -= costBasis;
    }

    positionMap.set(symbol, position);
  }

  // Filter to only open positions
  const openPositions = Array.from(positionMap.values()).filter(p => p.shares > 0.0001);

  // Fetch current prices for all positions
  const positionsWithPrices = await Promise.all(
    openPositions.map(async (position) => {
      try {
        const currentPrice = await getCurrentPriceForInsights(position.symbol);
        const averageCost = position.totalCost / position.shares;
        const marketValue = currentPrice * position.shares;
        const unrealizedPnL = marketValue - position.totalCost;
        const unrealizedPnLPercent = (unrealizedPnL / position.totalCost) * 100;
        const totalPnL = unrealizedPnL + (position.realizedPnL || 0);

        return {
          symbol: position.symbol,
          shares: position.shares,
          averageCost,
          totalCost: position.totalCost,
          currentPrice,
          marketValue,
          unrealizedPnL,
          unrealizedPnLPercent,
          realizedPnL: position.realizedPnL || 0,
          totalPnL
        };
      } catch (error) {
        console.error(`Error fetching price for ${position.symbol}:`, error.message);
        // Return position with null price data
        return {
          symbol: position.symbol,
          shares: position.shares,
          averageCost: position.totalCost / position.shares,
          totalCost: position.totalCost,
          currentPrice: 0,
          marketValue: 0,
          unrealizedPnL: 0,
          unrealizedPnLPercent: 0,
          realizedPnL: position.realizedPnL || 0,
          totalPnL: position.realizedPnL || 0
        };
      }
    })
  );

  return positionsWithPrices;
}

// Helper function to get current price for a symbol (for insights)
async function getCurrentPriceForInsights(symbol) {
  // Try to get price from holdings cache (already populated by other endpoints)
  const cached = holdingsCache.get(symbol);
  if (cached) {
    // Cache might have price directly or in a nested object
    if (typeof cached === 'number') {
      return cached;
    } else if (cached.price) {
      return cached.price;
    } else if (cached.currentPrice) {
      return cached.currentPrice;
    }
  }

  // If not in cache, return 0 (prices will be fetched by background processes)
  return 0;
}

// Helper function to calculate win/loss statistics.
// All profits are converted to CAD at the trade date's USD/CAD rate. Sells
// that exceed the recorded position (e.g. shares transferred in from another
// broker, so no buy exists in the trade history) have no knowable cost basis;
// the uncovered portion is excluded and the symbol is reported in
// incompleteSymbols instead of counting its full proceeds as profit.
async function calculateWinLossStats(trades) {
  // Group trades by symbol to track complete positions
  const symbolTrades = new Map();

  for (const trade of trades) {
    if (!symbolTrades.has(trade.symbol)) {
      symbolTrades.set(trade.symbol, []);
    }
    symbolTrades.get(trade.symbol).push(trade);
  }

  const usdTradeTimes = trades
    .filter(t => t.currency === 'USD')
    .map(t => new Date(t.date).getTime());
  const dailyRates = usdTradeTimes.length > 0
    ? await getDailyRates(new Date(Math.min(...usdTradeTimes)))
    : null;

  const toCAD = (amount, trade) => {
    if (trade.currency !== 'USD' || !dailyRates) return amount;
    return amount * dailyRates.get(new Date(trade.date).toISOString().split('T')[0]);
  };

  const closedPositions = [];
  const incompleteSymbols = new Set();

  // Analyze each symbol for closed positions
  for (const [symbol, symbolTradeList] of symbolTrades) {
    // Sort by date; trade dates are day-granularity, so on a same-day
    // buy+sell process the buy first to keep the position from going negative
    const sorted = [...symbolTradeList].sort((a, b) => {
      const diff = new Date(a.date) - new Date(b.date);
      if (diff !== 0) return diff;
      return (a.action === 'buy' ? 0 : 1) - (b.action === 'buy' ? 0 : 1);
    });

    let position = {
      shares: 0,
      totalCost: 0 // CAD
    };

    for (const trade of sorted) {
      if (trade.action === 'buy') {
        position.shares += trade.quantity;
        position.totalCost += toCAD(trade.total, trade);
      } else if (trade.action === 'sell') {
        // Only the portion covered by recorded buys has a cost basis. Excess
        // under 0.1% of the sell is fractional-quantity rounding, not a
        // genuinely missing buy, so don't flag the symbol for it.
        const coveredQty = Math.min(trade.quantity, position.shares);
        if ((trade.quantity - coveredQty) / trade.quantity > 0.001) {
          incompleteSymbols.add(symbol);
        }
        if (coveredQty > 0) {
          const avgCost = position.totalCost / position.shares;
          const saleValue = toCAD(trade.total, trade) * (coveredQty / trade.quantity);
          const costBasis = avgCost * coveredQty;
          const pnl = saleValue - costBasis;

          closedPositions.push({
            symbol,
            profit: pnl,
            isWin: pnl > 0
          });

          position.shares -= coveredQty;
          position.totalCost -= costBasis;
        }
      }
    }
  }

  if (closedPositions.length === 0) {
    return null; // No realized trades yet
  }

  const wins = closedPositions.filter(p => p.isWin);
  const losses = closedPositions.filter(p => !p.isWin);

  const totalRealized = closedPositions.reduce((sum, p) => sum + p.profit, 0);
  const averageGain = wins.length > 0
    ? wins.reduce((sum, p) => sum + p.profit, 0) / wins.length
    : 0;
  const averageLoss = losses.length > 0
    ? losses.reduce((sum, p) => sum + p.profit, 0) / losses.length
    : 0;

  // Find best and worst trades
  const sortedByProfit = [...closedPositions].sort((a, b) => b.profit - a.profit);
  const bestTrade = sortedByProfit[0] || null;
  const worstTrade = sortedByProfit[sortedByProfit.length - 1] || null;

  return {
    totalTrades: closedPositions.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    winRate: (wins.length / closedPositions.length) * 100,
    averageGain,
    averageLoss,
    totalRealized,
    bestTrade: bestTrade ? { symbol: bestTrade.symbol, profit: bestTrade.profit } : null,
    worstTrade: worstTrade ? { symbol: worstTrade.symbol, profit: worstTrade.profit } : null,
    incompleteSymbols: [...incompleteSymbols].sort()
  };
}

// Calculate sector performance
function calculateSectorPerformance(holdings, trades) {
  const sectorData = new Map();

  holdings.forEach(holding => {
    const sector = holding.sector && holding.sector !== 'null' ? holding.sector : 'Unknown';
    if (!sectorData.has(sector)) {
      sectorData.set(sector, {
        sector,
        totalValue: 0,
        totalCost: 0,
        unrealizedPnL: 0,
        realizedPnL: 0,
        positions: 0,
        winners: 0,
        losers: 0
      });
    }

    const data = sectorData.get(sector);
    data.totalValue += holding.marketValue || 0;
    data.totalCost += holding.totalInvested || 0;
    data.unrealizedPnL += holding.unrealizedPnL || 0;
    data.realizedPnL += holding.realizedPnL || 0;
    data.positions++;

    if ((holding.unrealizedPnL || 0) > 10) data.winners++;
    if ((holding.unrealizedPnL || 0) < -10) data.losers++;
  });

  const sectors = Array.from(sectorData.values()).map(s => ({
    ...s,
    totalPnL: s.unrealizedPnL + s.realizedPnL,
    winRate: s.positions > 0 ? ((s.winners / s.positions) * 100) : 0,
    percentOfPortfolio: 0 // Will calculate below
  }));

  const totalPortfolioValue = sectors.reduce((sum, s) => sum + s.totalValue, 0);
  sectors.forEach(s => {
    s.percentOfPortfolio = totalPortfolioValue > 0 ? (s.totalValue / totalPortfolioValue) * 100 : 0;
  });

  return sectors.sort((a, b) => b.totalValue - a.totalValue);
}

// Calculate tax loss harvesting candidates
function calculateTaxLossHarvesting(positions) {
  const candidates = positions
    .filter(p => p.shares > 0 && p.unrealizedPnL < -100) // Loss > $100
    .map(p => ({
      symbol: p.symbol,
      shares: p.shares,
      unrealizedLoss: p.unrealizedPnL,
      costBasis: p.totalCost,
      currentValue: p.marketValue,
      potentialTaxSavings: Math.abs(p.unrealizedPnL) * 0.25 // Assume 25% tax rate
    }))
    .sort((a, b) => a.unrealizedLoss - b.unrealizedLoss);

  const totalLosses = candidates.reduce((sum, c) => sum + Math.abs(c.unrealizedLoss), 0);
  const totalTaxSavings = candidates.reduce((sum, c) => sum + c.potentialTaxSavings, 0);

  return {
    candidates,
    totalLosses,
    totalTaxSavings,
    count: candidates.length
  };
}

// Calculate portfolio health metrics
function calculatePortfolioHealth(positions, holdings) {
  const activePositions = positions.filter(p => p.shares > 0);
  const totalValue = activePositions.reduce((sum, p) => sum + p.marketValue, 0);
  const totalCost = activePositions.reduce((sum, p) => sum + p.totalCost, 0);
  const totalUnrealized = activePositions.reduce((sum, p) => sum + p.unrealizedPnL, 0);
  const totalRealized = activePositions.reduce((sum, p) => sum + (p.realizedPnL || 0), 0);

  // Diversification score (1-100, higher is better)
  const symbols = activePositions.length;
  const largestPosition = Math.max(...activePositions.map(p => p.marketValue), 0);
  const largestPercent = totalValue > 0 ? (largestPosition / totalValue) * 100 : 0;
  const diversificationScore = Math.max(0, Math.min(100,
    (symbols * 10) - (largestPercent * 2)
  ));

  // Dead money (positions stuck near breakeven for a while)
  const deadMoney = activePositions.filter(p => Math.abs(p.unrealizedPnL) <= 50).length;

  // Concentration risk
  const top5Value = activePositions
    .sort((a, b) => b.marketValue - a.marketValue)
    .slice(0, 5)
    .reduce((sum, p) => sum + p.marketValue, 0);
  const concentrationRisk = totalValue > 0 ? (top5Value / totalValue) * 100 : 0;

  return {
    totalPositions: activePositions.length,
    totalValue,
    totalCost,
    totalUnrealized,
    totalRealized,
    overallReturn: totalCost > 0 ? ((totalValue - totalCost) / totalCost) * 100 : 0,
    unrealizedToRealizedRatio: totalRealized !== 0 ? totalUnrealized / Math.abs(totalRealized) : 0,
    diversificationScore: Math.round(diversificationScore),
    deadMoneyCount: deadMoney,
    concentrationRisk: Math.round(concentrationRisk),
    largestPosition: {
      percent: Math.round(largestPercent),
      symbol: activePositions.sort((a, b) => b.marketValue - a.marketValue)[0]?.symbol || 'N/A'
    }
  };
}

// Calculate time-based insights
function calculateTimeBasedInsights(trades) {
  const now = new Date();
  const monthlyStats = new Map();

  // Analyze trades by month
  trades.forEach(trade => {
    const date = new Date(trade.date);
    const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

    if (!monthlyStats.has(monthKey)) {
      monthlyStats.set(monthKey, {
        month: monthKey,
        buys: 0,
        sells: 0,
        buyValue: 0,
        sellValue: 0,
        netInvested: 0
      });
    }

    const stats = monthlyStats.get(monthKey);
    if (trade.action === 'buy') {
      stats.buys++;
      stats.buyValue += trade.total;
      stats.netInvested += trade.total;
    } else if (trade.action === 'sell') {
      stats.sells++;
      stats.sellValue += trade.total;
      stats.netInvested -= trade.total;
    }
  });

  const monthlyData = Array.from(monthlyStats.values()).sort((a, b) => b.month.localeCompare(a.month));

  // Find best and worst months by net investment
  const bestMonth = monthlyData.reduce((best, curr) =>
    curr.netInvested > best.netInvested ? curr : best, monthlyData[0] || { month: 'N/A', netInvested: 0 });

  const worstMonth = monthlyData.reduce((worst, curr) =>
    curr.netInvested < worst.netInvested ? curr : worst, monthlyData[0] || { month: 'N/A', netInvested: 0 });

  // Recent activity (last 30 days)
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const recentTrades = trades.filter(t => new Date(t.date) >= thirtyDaysAgo);

  return {
    monthlyData: monthlyData.slice(0, 12), // Last 12 months
    bestMonth,
    worstMonth,
    recentActivity: {
      trades: recentTrades.length,
      buys: recentTrades.filter(t => t.action === 'buy').length,
      sells: recentTrades.filter(t => t.action === 'sell').length
    },
    totalTradingDays: monthlyStats.size
  };
}

// ── Account Placement Analysis ────────────────────────────────────────────────

function getAccountTypeFromTrade(trade, questradeAccountLookup) {
  // Questrade rows carry an explicit accountType field when freshly parsed — use it first
  if (trade.accountType) return trade.accountType;
  // Wealthsimple filenames contain the account type (e.g. "TFSA-monthly-...")
  const sourceFile = trade.sourceFile || '';
  const lc = sourceFile.toLowerCase();
  if (lc.includes('tfsa')) return 'TFSA';
  if (lc.includes('rrsp')) return 'RRSP';
  if (lc.includes('fhsa')) return 'FHSA';
  // Fall back to the runtime CSV lookup for older cached Questrade trades
  if (questradeAccountLookup && trade.symbol && trade.date) {
    const dateKey = new Date(trade.date).toISOString().substring(0, 10); // YYYY-MM-DD
    const key = `${sourceFile}|${trade.symbol}|${dateKey}|${trade.action}|${trade.quantity}`;
    const found = questradeAccountLookup.get(key);
    if (found) return found;
  }
  return 'Non-Reg';
}

// Build a lookup from raw CSV files so older cached trades (without accountType) get
// the correct account type without requiring a cache clear.
// Key: "filename|symbol|YYYY-MM-DD|action|quantity"  Value: 'TFSA'|'RRSP'|'FHSA'|'Non-Reg'
function buildAccountTypeLookup() {
  const lookup = new Map();

  // ── Questrade files ────────────────────────────────────────────────────────
  const questradeDir = path.join(__dirname, '../uploads/questrade');
  if (fs.existsSync(questradeDir)) {
    for (const filename of fs.readdirSync(questradeDir).filter(f => f.toLowerCase().endsWith('.csv'))) {
      try {
        const lines = fs.readFileSync(path.join(questradeDir, filename), 'utf8').split('\n');
        if (lines.length < 2) continue;
        const header = lines[0].split(',').map(h => h.trim());
        const col = {};
        header.forEach((h, i) => { col[h] = i; });

        for (let i = 1; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;
          // Account Type is last col, Activity Type is second-last — avoids splitting on Description commas
          const last = line.lastIndexOf(',');
          const secondLast = line.lastIndexOf(',', last - 1);
          const rawAccountType = line.substring(last + 1).trim();
          if (line.substring(secondLast + 1, last).trim() !== 'Trades') continue;

          const parts = line.split(',');
          const symbol = (parts[col['Symbol']] || '').trim();
          const transactionDate = (parts[col['Transaction Date']] || '').trim();
          const action = (parts[col['Action']] || '').trim().toLowerCase();
          const quantity = (parts[col['Quantity']] || '').trim();
          if (!symbol || !transactionDate || !action || !quantity) continue;

          let accountType = 'Non-Reg';
          if (/tfsa/i.test(rawAccountType)) accountType = 'TFSA';
          else if (/rrsp/i.test(rawAccountType)) accountType = 'RRSP';
          else if (/fhsa/i.test(rawAccountType)) accountType = 'FHSA';

          const normQty = String(parseFloat(quantity)); // "1.00000" → "1", "0.5" → "0.5"
          lookup.set(`${filename}|${symbol}|${transactionDate.substring(0, 10)}|${action}|${normQty}`, accountType);
        }
      } catch (e) {
        console.warn(`buildAccountTypeLookup (questrade): could not read ${filename}:`, e.message);
      }
    }
  }

  // ── Wealthsimple activities-export files (have account_type column) ────────
  const wsDir = path.join(__dirname, '../uploads/wealthsimple');
  if (fs.existsSync(wsDir)) {
    const activityFiles = fs.readdirSync(wsDir)
      .filter(f => f.toLowerCase().endsWith('.csv') && f.toLowerCase().startsWith('activities-'));
    for (const filename of activityFiles) {
      try {
        const lines = fs.readFileSync(path.join(wsDir, filename), 'utf8').split('\n');
        if (lines.length < 2) continue;
        const header = splitCsvLine(lines[0]).map(h => h.trim());
        const col = {};
        header.forEach((h, i) => { col[h] = i; });

        // Only process if account_type column exists
        if (col['account_type'] == null) continue;
        // Exports before ~Aug 2026 name the trade date column transaction_date
        const dateCol = col['transaction_date'] != null ? col['transaction_date'] : col['effective_at'];

        for (let i = 1; i < lines.length; i++) {
          const parts = splitCsvLine(lines[i].trim());
          if (parts.length < 5) continue;
          if ((parts[col['activity_type']] || '').trim().toUpperCase() !== 'TRADE') continue;

          const rawAccountType = (parts[col['account_type']] || '').trim();
          const symbol = (parts[col['symbol']] || '').trim();
          const transactionDate = (parts[dateCol] || '').trim();
          const subType = (parts[col['activity_sub_type']] || '').trim().toLowerCase(); // buy/sell
          const quantity = (parts[col['quantity']] || '').trim();
          if (!symbol || !transactionDate || !subType || !quantity) continue;

          let accountType = 'Non-Reg';
          if (/tfsa/i.test(rawAccountType)) accountType = 'TFSA';
          else if (/rrsp/i.test(rawAccountType)) accountType = 'RRSP';
          else if (/fhsa/i.test(rawAccountType)) accountType = 'FHSA';

          const normQty = String(Math.abs(parseFloat(quantity))); // CSV sells are negative; trade.quantity is always positive
          lookup.set(`${filename}|${symbol}|${transactionDate.substring(0, 10)}|${subType}|${normQty}`, accountType);
        }
      } catch (e) {
        console.warn(`buildAccountTypeLookup (wealthsimple): could not read ${filename}:`, e.message);
      }
    }
  }

  return lookup;
}

function getExchangeFromSymbol(symbol, type) {
  if (type === 'c') return 'Crypto';
  if (symbol.endsWith('.TO') || symbol.endsWith('.V') || symbol.endsWith('.CN')) return 'TSX';
  return 'NYSE';
}

// Canadian stocks where eligible dividends + dividend tax credit favour non-reg over TFSA
// Known high-dividend Canadian stocks (eligible dividend tax credit benefits)
const HIGH_DIVIDEND_TSX = new Set([
  'BNS.TO', 'TD.TO', 'RY.TO', 'BMO.TO', 'CM.TO', 'NA.TO',
  'BCE.TO', 'T.TO', 'ENB.TO', 'TRP.TO', 'FTS.TO', 'EMA.TO',
  'PPL.TO', 'KEY.TO', 'ALA.TO', 'MFC.TO', 'SLF.TO', 'GWO.TO',
  'H.TO', 'AQN.TO', 'CPX.TO', 'NPI.TO', 'BIP.UN.TO', 'BAM.A.TO'
]);

// Dividend yield threshold: below this % → growth-oriented → TFSA preferred for NYSE stocks
const DIVIDEND_YIELD_TFSA_THRESHOLD = 1.0; // %

function getAccountRecommendation(symbol, exchange, dividendYield) {
  if (exchange === 'Crypto') {
    return {
      account: 'Non-Reg',
      reason: 'Crypto is not eligible for registered accounts — non-reg is the only option.'
    };
  }
  if (exchange === 'TSX') {
    if (HIGH_DIVIDEND_TSX.has(symbol)) {
      return {
        account: 'Non-Reg',
        reason: 'High-dividend Canadian stock — eligible dividends qualify for the Canadian dividend tax credit in non-reg, which often beats TFSA after tax.'
      };
    }
    return {
      account: 'TFSA',
      reason: 'Canadian growth stock — TFSA gives tax-free capital gains with no foreign withholding drag.'
    };
  }
  // NYSE / US stocks — use actual dividend yield to decide
  const yieldKnown = dividendYield != null;
  const isLowDividend = !yieldKnown || dividendYield < DIVIDEND_YIELD_TFSA_THRESHOLD;
  if (isLowDividend) {
    const yieldNote = yieldKnown
      ? `(yield ${dividendYield.toFixed(2)}% < ${DIVIDEND_YIELD_TFSA_THRESHOLD}%)`
      : '(no dividend data — assuming growth-oriented)';
    return {
      account: 'TFSA',
      reason: `Low/no dividend US stock ${yieldNote} — capital gains dominate, 15% withholding drag is minimal. TFSA tax-free growth wins out.`
    };
  }
  return {
    account: 'RRSP',
    reason: `Dividend-paying US stock (yield ${dividendYield.toFixed(2)}%) — Canada-US tax treaty eliminates the 15% withholding tax inside an RRSP. Unrecoverable in a TFSA.`
  };
}

function getPlacementStatus(currentAccount, recommendedAccount, exchange) {
  // FHSA is treaty-protected like RRSP for US content and registered like TFSA for Canadian
  if (currentAccount === 'FHSA') {
    if (exchange === 'NYSE' && recommendedAccount === 'RRSP') return 'ok';
    if (exchange === 'TSX' && recommendedAccount === 'TFSA') return 'ok';
    if (exchange === 'Crypto') return 'misplaced';
    return 'ok';
  }
  if (currentAccount === recommendedAccount) return 'ok';
  // Canadian stock in TFSA is acceptable (just not optimal for high-dividend names)
  if (exchange === 'TSX' && currentAccount === 'TFSA') return 'ok';
  // Canadian stock in RRSP wastes treaty space
  if (exchange === 'TSX' && currentAccount === 'RRSP') return 'suboptimal';
  // US stock in TFSA: withholding drag is unrecoverable
  if (exchange === 'NYSE' && currentAccount === 'TFSA') return 'suboptimal';
  // US stock in Non-Reg: taxed fully on dividends + no treaty
  if (exchange === 'NYSE' && currentAccount === 'Non-Reg') return 'suboptimal';
  return 'suboptimal';
}

async function calculateAccountPlacements(trades, positions) {
  // Build symbol → type map
  const symbolType = {};
  trades.forEach(t => {
    if (!symbolType[t.symbol]) symbolType[t.symbol] = t.type || 's';
  });

  // Build runtime lookup for older cached trades (Questrade + WS activities) that lack accountType
  const questradeAccountLookup = buildAccountTypeLookup();

  // Accumulate net shares per (symbol, account)
  const sharesMap = {};
  trades.forEach(trade => {
    const account = getAccountTypeFromTrade(trade, questradeAccountLookup);
    const key = `${trade.symbol}|${account}`;
    if (!sharesMap[key]) sharesMap[key] = { symbol: trade.symbol, account, shares: 0 };
    if (trade.action === 'buy') sharesMap[key].shares += trade.quantity;
    else if (trade.action === 'sell') sharesMap[key].shares -= trade.quantity;
  });

  // Build price lookup from aggregated positions
  const priceLookup = {};
  positions.forEach(p => { priceLookup[p.symbol] = p.currentPrice || 0; });

  // Compute total net shares per symbol across all accounts.
  // If a symbol is net-flat (buy in one account, sell miscategorised to another),
  // exclude ALL its per-account entries so it doesn't appear as a phantom holding.
  const symbolNetShares = {};
  for (const e of Object.values(sharesMap)) {
    symbolNetShares[e.symbol] = (symbolNetShares[e.symbol] || 0) + e.shares;
  }

  // Pre-fetch dividend yields for all active NYSE symbols (Finnhub, 24h cached)
  const activeEntries = Object.values(sharesMap).filter(
    e => e.shares > 0.01 && symbolNetShares[e.symbol] > 0.01
  );
  const nyseSymbols = [...new Set(
    activeEntries
      .filter(e => getExchangeFromSymbol(e.symbol, symbolType[e.symbol] || 's') === 'NYSE')
      .map(e => e.symbol)
  )];
  const dividendYieldMap = {};
  await Promise.allSettled(
    nyseSymbols.map(async sym => {
      try {
        const fundamentals = await getFundamentalsLazy(sym);
        if (fundamentals?.dividendYield != null) dividendYieldMap[sym] = fundamentals.dividendYield;
      } catch (_) {}
    })
  );

  const results = [];
  for (const entry of activeEntries) {
    const type = symbolType[entry.symbol] || 's';
    const exchange = getExchangeFromSymbol(entry.symbol, type);
    const dividendYield = dividendYieldMap[entry.symbol] ?? null;
    const { account: recommended, reason } = getAccountRecommendation(entry.symbol, exchange, dividendYield);
    const status = getPlacementStatus(entry.account, recommended, exchange);
    const marketValue = (priceLookup[entry.symbol] || 0) * entry.shares;

    results.push({
      symbol: entry.symbol,
      exchange,
      currentAccount: entry.account,
      recommendedAccount: recommended,
      reason,
      status,
      shares: Math.round(entry.shares * 10000) / 10000,
      marketValue,
      dividendYield
    });
  }

  // Sort: misplaced → suboptimal → ok, then by market value desc within each group
  const statusOrder = { misplaced: 0, suboptimal: 1, ok: 2 };
  results.sort((a, b) => {
    const sd = statusOrder[a.status] - statusOrder[b.status];
    return sd !== 0 ? sd : b.marketValue - a.marketValue;
  });

  return results;
}

// ── End Account Placement Analysis ────────────────────────────────────────────

// ── Dividend Yield Batch Endpoint ─────────────────────────────────────────────
// Returns dividend yields for all symbols that have been cached by the
// rebalancing-recommendations fundamentals fetcher (dividend-cache.json).
// Cached locally — no API calls here; zero latency.
module.exports = router;

// Export the cache function for startup initialization
module.exports.cacheStockPricesFromHoldings = cacheStockPricesFromHoldings;
module.exports.processUploadedFiles = processUploadedFiles;
module.exports.processUploadedFilesCore = processUploadedFilesCore;
module.exports.processQuestradeRow = processQuestradeRow;
/** The account each trade belongs to, for the summary card: reads the uploads once, then answers per trade. */
module.exports.accountLookup = () => {
  const lookup = buildAccountTypeLookup();
  return (trade) => getAccountTypeFromTrade(trade, lookup);
};
