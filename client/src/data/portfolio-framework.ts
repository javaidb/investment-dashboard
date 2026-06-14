export type PositionRole = 'Anchor' | 'Supporting' | 'Speculative';

export interface PositionFramework {
  sector: string;       // fallback for not-held positions; prefer API sector when available
  role: PositionRole;
  targetMin: number;    // % of stock sleeve
  targetMax: number;
  buildTarget?: number; // actively building toward this %
  verdict?: 'sell' | 'decide'; // sell = full exit; decide = binary choice (promote or cut)
  excludeFromSleeve?: boolean; // ETFs excluded from individual stock sleeve calc
}

export interface SectorTarget {
  min: number;
  max: number;
  intentionalOW?: boolean; // deliberately overweight — not a red flag
  maxAllowed?: number;     // upper bound before it becomes a real concern
  exitSector?: boolean;    // no allocation target; positions here are being exited
}

export const SIZING_RULES: Record<PositionRole, { min: number; max: number; color: string; bg: string; label: string }> = {
  Anchor:      { min: 8,  max: 12, color: '#818cf8', bg: 'rgba(99,102,241,0.15)',  label: 'Anchor' },
  Supporting:  { min: 4,  max: 6,  color: '#4ade80', bg: 'rgba(34,197,94,0.15)',   label: 'Supporting' },
  Speculative: { min: 2,  max: 3,  color: '#fbbf24', bg: 'rgba(245,158,11,0.15)',  label: 'Speculative' },
};

// Sector names match the cache values set in Cache Management
export const SECTOR_TARGETS: Record<string, SectorTarget> = {
  'Tech':               { min: 15, max: 20, intentionalOW: true,  maxAllowed: 32 },
  'Healthcare':         { min: 10, max: 14 },
  'Energy':             { min: 8,  max: 12, intentionalOW: true,  maxAllowed: 22 },
  'Financial Services': { min: 8,  max: 12 },
  'Consumer Cyclical':  { min: 5,  max: 8  },
  'Industrials':        { min: 6,  max: 10 },
  'Telecommunications': { min: 2,  max: 4  }, // [redacted] — single speculative position
  'Materials':          { min: 0,  max: 0,  exitSector: true },
  'Broad Market':       { min: 0,  max: 0,  exitSector: true },
  'Cryptocurrency':     { min: 0,  max: 0,  exitSector: true },
};

// sector field here is a fallback for not-held (planned) positions.
// For held positions the component prefers the sector stored in the portfolio cache.
export const POSITION_ROLES: Record<string, PositionFramework> = {
};

export const SECTOR_ORDER = [
  'Tech', 'Healthcare', 'Energy', 'Financial Services', 'Consumer Cyclical',
  'Industrials', 'Telecommunications', 'Materials', 'Broad Market', 'Cryptocurrency',
];

export const ROLE_ICONS: Record<PositionRole, string> = {
  Anchor:      '⚓',
  Supporting:  '◆',
  Speculative: '●',
};
