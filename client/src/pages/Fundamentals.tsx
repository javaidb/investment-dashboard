import React from 'react';
import FundamentalsScorecardPanel from '../components/FundamentalsScorecardPanel';

const mono = "'IBM Plex Mono','Courier New',monospace";

const Fundamentals: React.FC = () => (
  <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
    <div className="mb-6">
      <div style={{ fontFamily: mono, fontSize: '12px', fontWeight: 700, color: '#94a3b8', letterSpacing: '0.12em', textTransform: 'uppercase' }}>
        Fundamentals
      </div>
      <p style={{ fontSize: '11px', color: '#4a5568', fontFamily: mono, margin: '3px 0 12px' }}>
        Score each holding against the 12-point business checklist — returns on capital, cash conversion,
        balance sheet, moat, capital allocation, and price
      </p>
    </div>

    <FundamentalsScorecardPanel />
  </div>
);

export default Fundamentals;
