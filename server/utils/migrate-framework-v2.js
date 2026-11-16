const fs = require('fs');
const path = require('path');

/**
 * One-shot migration of the framework settings to the two-tier v2 shape.
 *
 * Runs server-side at settings-route module load rather than in the browser:
 * user-settings.json is the durable truth every browser hydrates from, and a
 * client-side migration would run once per browser and race the fire-and-forget
 * PUTs in persistSetting().
 *
 * v2 keys are written ALONGSIDE the v1 keys, never over them. A `git revert` of
 * the client then still finds correct v1 data. The idempotency marker sits at
 * the top level of the file, not inside a settings map — a sentinel key inside
 * `portfolio-framework-overrides` would be read back as a phantom ticker by the
 * `Object.entries(overrides)` loops in the client.
 *
 * Position overrides are intentionally NOT carried across: the v2 seed in
 * portfolio-framework.ts was regenerated from the resolved v1 state, so copying
 * the overrides too would double-apply them.
 */

const V1_POSITIONS = 'portfolio-framework-overrides';
const V1_SECTORS   = 'portfolio-framework-sector-overrides';
const V2_POSITIONS = 'portfolio-framework-positions-v2';
const V2_SECTORS   = 'portfolio-framework-sectors-v2';
const SCHEMA_FIELD = 'frameworkSchemaVersion';
// v3 re-ran over v1 to carry exitCondition across (v2 dropped it, resetting every
// conditional exit to a bare "Exit NOW"). v4 re-runs again because a browser tab
// that had booted BEFORE the migration still held the pre-migration map in
// localStorage, and its next write PUT that stale map straight over the result.
// Hence the merge below: never replace a v2 entry that already exists.
const TARGET_VERSION = 5;

/**
 * Roles/sectors/verdicts/buildTargets are NOT carried across — the v2 seed was
 * regenerated from the resolved v1 state, so copying them would double-apply.
 *
 * `exitCondition` is different: it is a per-position user decision ("exit at
 * breakeven", "exit at +25%") that the seed does not and should not encode, so
 * it has to survive the migration or every conditional exit silently reverts to
 * "Exit NOW".
 */
function migratePositions(v1, existingV2) {
  // Start from whatever v2 already holds — a user may have made real edits
  // between migration runs, and those must win over anything reconstructed.
  const out = { ...(existingV2 || {}) };
  for (const [symbol, ov] of Object.entries(v1 || {})) {
    if (!ov || typeof ov !== 'object') continue;
    if (ov.exitCondition && typeof ov.exitCondition === 'object') {
      const current = out[symbol];
      if (current && 'exitCondition' in current) continue;   // already decided in v2
      out[symbol] = { ...current, exitCondition: ov.exitCondition };
    }
  }
  return out;
}

/** min/intentionalOW are dropped; max becomes cap. */
function migrateSectors(v1) {
  const out = {};
  for (const [sector, ov] of Object.entries(v1 || {})) {
    if (!ov || typeof ov !== 'object') continue;
    const next = {};
    if (typeof ov.max === 'number') next.cap = ov.max;
    if ('exitSector' in ov) next.exitSector = !!ov.exitSector;
    out[sector] = next;
  }
  return out;
}

function migrateFrameworkV2(settingsFile) {
  let all;
  try {
    all = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('[framework-v2] could not read settings, skipping migration:', err.message);
    }
    return { migrated: false, reason: 'unreadable' };
  }

  if ((all[SCHEMA_FIELD] || 0) >= TARGET_VERSION) {
    return { migrated: false, reason: 'already-current' };
  }

  // Keep a distinct pre-migration copy: saveSettings' rolling .backup is only
  // one deep, so a couple of ordinary writes would otherwise bury it.
  try {
    fs.copyFileSync(settingsFile, path.join(path.dirname(settingsFile), 'user-settings.pre-v2.json'));
  } catch (err) {
    console.warn('[framework-v2] could not write pre-migration backup:', err.message);
  }

  // Always rebuilt from the untouched v1 record, so re-running is idempotent.
  const sectorsV2   = migrateSectors(all[V1_SECTORS]);
  const positionsV2 = all[V2_POSITIONS] || {};   // seed owns exit conditions; never rebuild

  all[V2_POSITIONS] = positionsV2;
  all[V2_SECTORS]   = sectorsV2;
  all[SCHEMA_FIELD] = TARGET_VERSION;

  try {
    fs.writeFileSync(settingsFile, JSON.stringify(all, null, 2));
  } catch (err) {
    console.warn('[framework-v2] migration write failed:', err.message);
    return { migrated: false, reason: 'write-failed' };
  }

  console.log(
    `[framework-v2] migrated settings to v${TARGET_VERSION} — ` +
    `${Object.keys(sectorsV2).length} sector caps and ` +
    `${Object.keys(positionsV2).length} exit conditions carried over; ` +
    `${Object.keys(all[V1_POSITIONS] || {}).length} v1 position overrides left intact for rollback`
  );
  return { migrated: true, sectors: Object.keys(sectorsV2).length };
}

module.exports = { migrateFrameworkV2, V2_POSITIONS, V2_SECTORS, migrateSectors, migratePositions };
