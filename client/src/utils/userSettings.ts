import axios from 'axios';

/**
 * Framework configuration sync.
 *
 * These keys drive the Overweight / Trim / Exit alerts and therefore much of
 * the sidebar ranking. They used to live only in browser localStorage, so a
 * second browser or device silently fell back to the POSITION_ROLES file
 * defaults — a position re-roled to Supporting still showed as Speculative
 * (and therefore overweight) everywhere else.
 *
 * localStorage stays the synchronous read path so components keep reading it
 * during render; the server is the durable, cross-device source of truth.
 */
export const SYNCED_KEYS = [
  'portfolio-framework-positions-v2',
  'portfolio-framework-sectors-v2',
  'portfolio-framework-locks',
  'timing-user-targets',
  'trim-policy-v1',
  'portfolio-framework-limits-v1',
  // The audit's last results: the server's board needs them to hold back the same rows as the page
  'board-backtests-v2:master-portfolio',
] as const;

/** Views already listen for this to re-read localStorage. */
export const FRAMEWORK_CHANGED_EVENT = 'investment-dashboard:targets-wrote-framework';

export function notifyFrameworkChanged() {
  window.dispatchEvent(new Event(FRAMEWORK_CHANGED_EVENT));
}

/**
 * Write locally (immediate, synchronous) and push to the server (best effort).
 * A failed push leaves localStorage correct, so the UI never blocks on it.
 */
export function persistSetting(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  axios.put(`/api/settings/${encodeURIComponent(key)}`, { value })
    .catch(err => console.warn(`Could not sync ${key} to server:`, err?.message));
}

/**
 * Pull server state into localStorage on boot. When the server has nothing for
 * a key but this browser does, the local copy is migrated up — so existing
 * setups are preserved the first time this runs rather than being wiped.
 */
export async function syncSettingsFromServer(): Promise<void> {
  let remote: Record<string, unknown>;
  try {
    remote = (await axios.get('/api/settings')).data ?? {};
  } catch (err: any) {
    console.warn('Could not load settings from server:', err?.message);
    return; // stay on whatever localStorage already has
  }

  let hydrated = false;
  for (const key of SYNCED_KEYS) {
    const serverVal = remote[key];
    if (serverVal !== undefined) {
      const next = JSON.stringify(serverVal);
      if (localStorage.getItem(key) !== next) {
        try { localStorage.setItem(key, next); hydrated = true; } catch {}
      }
    } else {
      // First run against a fresh server — push this browser's copy up
      const local = localStorage.getItem(key);
      if (local) {
        try {
          axios.put(`/api/settings/${encodeURIComponent(key)}`, { value: JSON.parse(local) })
            .catch(() => {});
        } catch {}
      }
    }
  }

  if (hydrated) notifyFrameworkChanged();
}
