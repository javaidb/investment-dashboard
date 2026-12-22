/**
 * User settings — server-side home for the framework configuration that used
 * to live only in browser localStorage.
 *
 * Position roles, sector overrides, locks and manual price targets drive the
 * Overweight / Trim / Exit alerts and therefore a large part of the sidebar
 * ranking. Keeping them per-browser meant a second device (or any server-side
 * analysis) silently fell back to the POSITION_ROLES file defaults.
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();

const { migrateFrameworkV2 } = require('../utils/migrate-framework-v2');

const SETTINGS_FILE = path.join(__dirname, '../data/user-settings.json');

// Runs once, before any client can read: a v2 client must never see v1 data.
migrateFrameworkV2(SETTINGS_FILE);

// Only these keys are accepted — an open key space would let any page write
// arbitrary blobs into the file.
//
// The v1 keys stay allowlisted for one release so a stale browser tab that is
// still running the old bundle does not start 400ing on every PUT.
const ALLOWED_KEYS = new Set([
  'portfolio-framework-positions-v2',
  'portfolio-framework-sectors-v2',
  'portfolio-framework-overrides',
  'portfolio-framework-sector-overrides',
  'portfolio-framework-locks',
  'timing-user-targets',
  'trim-policy-v1',
  'portfolio-framework-limits-v1',
  'board-backtests-v2:master-portfolio',
]);

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  } catch (e) {
    console.warn('⚠️ Could not read user settings:', e.message);
  }
  return {};
}

// One-deep backup before every write. This file is hand-curated configuration
// with no other copy once the client stops being the source of truth, so a bad
// write must always be recoverable.
function saveSettings(obj) {
  const dir = path.dirname(SETTINGS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(SETTINGS_FILE)) {
    try { fs.copyFileSync(SETTINGS_FILE, `${SETTINGS_FILE}.backup`); }
    catch (e) { console.warn('⚠️ Could not back up user settings:', e.message); }
  }
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(obj, null, 2));
}

// GET /api/settings — everything the client is allowed to sync
router.get('/', (req, res) => {
  const all = loadSettings();
  const out = {};
  for (const k of Array.from(ALLOWED_KEYS)) {
    if (all[k] !== undefined) out[k] = all[k];
  }
  res.json(out);
});

// PUT /api/settings/:key — replace one key's value
router.put('/:key', (req, res) => {
  const { key } = req.params;
  if (!ALLOWED_KEYS.has(key)) {
    return res.status(400).json({ success: false, error: `Unknown settings key: ${key}` });
  }
  if (!req.body || !('value' in req.body)) {
    return res.status(400).json({ success: false, error: 'body must be { value: ... }' });
  }
  try {
    const all = loadSettings();
    all[key] = req.body.value;
    all.updatedAt = new Date().toISOString();
    saveSettings(all);
    res.json({ success: true, key });
  } catch (e) {
    console.error('❌ Could not save user settings:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

module.exports = router;
module.exports.loadSettings = loadSettings;
