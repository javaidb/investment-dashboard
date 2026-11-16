/**
 * Account types and their colours.
 *
 * These colours were duplicated in the sidebar account tags (Layout) and the
 * per-account allocation cards; anything else that needs them should import
 * from here rather than adding a third copy.
 */
export interface AccountMeta {
  key: string;
  label: string;
  /** Tag/dot foreground — the colour the account reads as. */
  accent: string;
  bg: string;
  border: string;
}

/** Display order: TFSA · RRSP · FHSA · Non-Reg. */
export const ACCOUNTS: AccountMeta[] = [
  { key: 'TFSA',    label: 'TFSA',    accent: '#22c55e', bg: 'rgba(34,197,94,0.10)',   border: 'rgba(34,197,94,0.25)'   },
  { key: 'RRSP',    label: 'RRSP',    accent: '#4f8fff', bg: 'rgba(79,143,255,0.10)',  border: 'rgba(79,143,255,0.25)'  },
  { key: 'FHSA',    label: 'FHSA',    accent: '#f59e0b', bg: 'rgba(245,158,11,0.10)',  border: 'rgba(245,158,11,0.25)'  },
  { key: 'Non-Reg', label: 'Non-Reg', accent: '#e2e8f0', bg: 'rgba(226,232,240,0.08)', border: 'rgba(226,232,240,0.18)' },
];

export const ACCOUNT_BY_KEY: Record<string, AccountMeta> =
  Object.fromEntries(ACCOUNTS.map(a => [a.key, a]));

/**
 * Net share counts arrive from /api/portfolio/account-breakdown and carry
 * floating-point residue from summing buys and sells — a fully closed position
 * shows up as -8.9e-16 rather than 0. Anything under a whole share of dust is
 * not a holding.
 */
const SHARE_EPSILON = 1e-6;

/** Which accounts actually hold a symbol, in display order. */
export function accountKeysForSymbol(dist?: Record<string, number>): string[] {
  if (!dist) return [];
  return ACCOUNTS.filter(a => (dist[a.key] ?? 0) > SHARE_EPSILON).map(a => a.key);
}
