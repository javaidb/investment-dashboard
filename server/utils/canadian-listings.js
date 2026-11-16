/**
 * Registry of tickers known to be Canadian listings.
 *
 * Some Canadian tickers collide with unrelated US-listed companies: DLR is
 * the Global X (Horizons) US Dollar ETF on the TSX but Digital Realty Trust
 * on NYSE; CCO is Cameco on the TSX but Clear Channel Outdoor on NYSE.
 * Resolving a bare ticker must therefore never fall through to the US
 * listing when the position is known to be Canadian.
 *
 * Questrade (CSV exports and the activities API) reports Canadian symbols
 * with their exchange suffix (DLR.TO, TNZ.TO); Wealthsimple exports mostly
 * use bare tickers. Whenever a trade source provides an explicit .TO/.V/.CN
 * suffix, the base → suffix mapping is recorded here (persisted in
 * data/canadian-listings.json) so the same ticker arriving bare from another
 * source normalizes to the same suffixed symbol instead of the US collision.
 */
const fs = require('fs');
const path = require('path');

const STORE_FILE = path.join(__dirname, '..', 'data', 'canadian-listings.json');

// Known ambiguous tickers that predate the learned registry (kept as seeds
// so behavior doesn't depend on which files have been parsed yet)
const SEED = { XEQT: 'TO', CCO: 'TO' };

let mappings = null;

function load() {
  if (mappings) return mappings;
  mappings = { ...SEED };
  try {
    if (fs.existsSync(STORE_FILE)) {
      Object.assign(mappings, JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')));
    }
  } catch (error) {
    console.warn('⚠️ Could not read Canadian listings registry:', error.message);
  }
  return mappings;
}

function save() {
  try {
    fs.writeFileSync(STORE_FILE, JSON.stringify(mappings, null, 2));
  } catch (error) {
    console.error('❌ Could not save Canadian listings registry:', error.message);
  }
}

// Record that `base` (e.g. "DLR") is a Canadian listing with `suffix`
// (e.g. "TO"). No-ops when already known.
function register(base, suffix) {
  const m = load();
  if (m[base] === suffix) return;
  m[base] = suffix;
  save();
  console.log(`🍁 Registered Canadian listing: ${base}.${suffix}`);
}

// Returns the known exchange suffix ("TO" | "V" | "CN") for a bare ticker,
// or null when the ticker has never been seen with a Canadian suffix.
function getSuffix(base) {
  return load()[base] || null;
}

module.exports = { register, getSuffix };
