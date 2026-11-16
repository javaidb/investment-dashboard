import React, { useEffect } from 'react';
import { Routes, Route } from 'react-router-dom';
import { CacheProvider } from './contexts/CacheContext';
import { syncSettingsFromServer } from './utils/userSettings';
import Layout from './components/Layout';
import Dashboard from './pages/Dashboard';
import Breakdown from './pages/Breakdown';
import Watchlist from './pages/Watchlist';
import Analysis from './pages/Analysis';
import Ratios from './pages/Ratios';
import Portfolio from './pages/Portfolio';
import Search from './pages/Search';
import CacheManagement from './pages/CacheManagement';
import PnLTracker from './pages/PnLTracker';
import Insights from './pages/Insights';
import Market from './pages/Market';
import Allocation from './pages/Allocation';
import NewsBoard from './components/NewsBoard';
import Icons from './components/Icons';
import NotFound from './pages/NotFound';
import Tax from './pages/Tax';
import Fib from './pages/Fib';
import Timing from './pages/Timing';
import Research from './pages/Research';
import Fundamentals from './pages/Fundamentals';

function App() {
  // Pull the framework config (roles, sector overrides, locks, price targets)
  // down from the server so every browser sees the same targets
  useEffect(() => { syncSettingsFromServer(); }, []);

  return (
    <div className="App">
      <CacheProvider>
        <Layout>
          <Routes>
            <Route path="/" element={<Breakdown />} />
            <Route path="/breakdown" element={<Breakdown />} />
            <Route path="/watchlist" element={<Watchlist />} />
            <Route path="/analysis" element={<Analysis />} />
            <Route path="/ratios" element={<Ratios />} />
            <Route path="/insights" element={<Insights />} />
            <Route path="/market" element={<Market />} />
            <Route path="/fundamentals" element={<Fundamentals />} />
            <Route path="/allocation" element={<Allocation />} />
            <Route path="/portfolio" element={<Portfolio />} />
            <Route path="/pnl" element={<PnLTracker />} />
            <Route path="/newsboard" element={<NewsBoard />} />
            <Route path="/search" element={<Search />} />
            <Route path="/icons" element={<Icons />} />
            <Route path="/cache" element={<CacheManagement />} />
            <Route path="/tax" element={<Tax />} />
            <Route path="/fib" element={<Fib />} />
            <Route path="/timing" element={<Timing />} />
            <Route path="/research" element={<Research />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Layout>
      </CacheProvider>
    </div>
  );
}

export default App;