const historicalDataPreloader = require('./historical-data-preloader');
const portfolioAssetDiscovery = require('./portfolio-asset-discovery');
const portfolioValuePreloader = require('./portfolio-value-preloader');

/**
 * Warm the caches in the order the dashboard actually needs them.
 *
 * Phase 1 is everything the portfolio pages read: prices for assets you hold now
 * or have ever held, then the benchmarks and market dial they compare against,
 * then portfolio value, then daily P&L. Phase 2 is the long
 * tail — screener universe, watchlist-only names, symbols seen in CSVs but never
 * traded — which no portfolio page depends on and which used to be interleaved
 * with phase 1, so a startup spent ~70s fetching screener names before the P&L
 * the Targets tab was already serving stale.
 *
 * Phase order is sequential by necessity, not preference: P&L reads closes out of
 * the historical cache, so it cannot run before the prices it needs are there.
 * The preloader's own isPreloading guard also rejects overlapping calls.
 *
 * Shared by the server launch (index.js) and the headless boot sync
 * (scripts/boot-sync.js), which can skip phase 2 to keep boot short.
 */
async function runStartupPreload({ includeLongTail = true } = {}) {
  // Lazy: routes/pnl pulls in the whole route graph
  const pnlRoutes = require('./routes/pnl');
  const started = Date.now();
  try {
    // Phase 1 — assets that are ours, current or exited
    const portfolioSymbols = portfolioAssetDiscovery.getPortfolioSymbols();
    console.log(`📈 Phase 1: historical prices for ${portfolioSymbols.length} portfolio asset(s)...`);
    const priceResult = await historicalDataPreloader.prePopulateHistoricalCache({
      only: portfolioSymbols,
      label: 'portfolio assets',
    });
    if (priceResult.success) {
      console.log(`✅ Phase 1 prices: ${priceResult.symbolsProcessed} symbol(s) in ${priceResult.duration}ms`);
    } else {
      console.log(`⚠️ Phase 1 prices failed: ${priceResult.message}`);
    }

    // Benchmarks and the market dial are not portfolio assets, so the pass above
    // skips them; P&L's benchmark returns read them next, so refresh them first
    const marketData = require('./utils/market-data');
    const market = await marketData.refreshMarketSymbols();
    console.log(`✅ Phase 1 market symbols: ${market.symbols} checked, ${market.added} new bar(s)`
      + (market.failed.length ? `, failed: ${market.failed.map(f => `${f.symbol} (${f.error})`).join(', ')}` : ''));

    console.log('💰 Phase 1: portfolio value over time...');
    const portfolioValueResult = await portfolioValuePreloader.prePopulatePortfolioValue();
    console.log(portfolioValueResult.success
      ? `✅ Phase 1 portfolio value: ${portfolioValueResult.duration}ms`
      : `⚠️ Phase 1 portfolio value failed: ${portfolioValueResult.message}`);

    console.log('📊 Phase 1: daily P&L catch-up for open positions...');
    await pnlRoutes.runStartupCatchUp();
    console.log(`🎯 Dashboard data ready in ${Date.now() - started}ms — portfolio pages are current`);

    if (!includeLongTail) {
      // Symbols added to the watchlist: the holdings card reads their trend every day, and
      // without this only a restart would refresh them (the long tail below covers them then)
      const custom = require('./watchlist-cache').getWatchlist().custom;
      if (custom.length) {
        const r = await historicalDataPreloader.prePopulateHistoricalCache({ only: custom, label: 'added to watchlist' });
        console.log(r.success ? `✅ Watchlist prices: ${r.symbolsProcessed} symbol(s) in ${r.duration}ms` : `⚠️ Watchlist prices failed: ${r.message}`);
      }
    }

    if (includeLongTail) {
      // Phase 2 — the rest, in the background. Excluded rather than re-discovered
      // so anything phase 1 could not fetch is not silently retried here.
      console.log('🔭 Phase 2: backfilling screener / watchlist assets...');
      const restResult = await historicalDataPreloader.prePopulateHistoricalCache({
        exclude: portfolioSymbols,
        label: 'screener + watchlist',
      });
      console.log(restResult.success
        ? `✅ Phase 2: ${restResult.symbolsProcessed} symbol(s) in ${restResult.duration}ms`
        : `⚠️ Phase 2 failed: ${restResult.message}`);
    }

    console.log(`🏁 Startup preload complete in ${Date.now() - started}ms`);
  } catch (error) {
    console.error('❌ Startup preload failed:', error.message);
  }
}

module.exports = { runStartupPreload };
