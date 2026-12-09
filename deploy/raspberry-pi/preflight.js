#!/usr/bin/env node
/**
 * Pre-flight for moving the dashboard from Windows to a Raspberry Pi (Linux).
 *
 * Run from anywhere:  node deploy/raspberry-pi/preflight.js
 *
 * Checks the things that work on Windows but break on Linux, plus the private
 * (gitignored) state the Pi needs and that a plain `git clone` would lose:
 *
 *   1. Import/require case — NTFS is case-insensitive, ext4 is not. A
 *      `require('./Cache')` that resolves to cache.js on Windows is a crash on
 *      the Pi. Every relative import in server/ and client/src/ is resolved
 *      against the real on-disk spelling.
 *   2. Windows-only code — absolute drive paths, backslash path literals,
 *      PowerShell/taskkill/netstat calls in server code.
 *   3. Private state — .env and its keys, portfolio caches, Questrade tokens,
 *      personal settings, personal TFSA/RRSP data, position seeds, uploaded CSVs.
 *
 * Exit code 1 if anything would break the Pi build or lose data; warnings
 * alone exit 0.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const errors = [];
const warnings = [];
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// ---------------------------------------------------------------- file walk
function walk(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'build' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.includes(path.extname(entry.name))) out.push(full);
  }
  return out;
}

// ------------------------------------------------------- 1. case-exact paths
const dirCache = new Map();
function listDir(dir) {
  if (!dirCache.has(dir)) {
    try { dirCache.set(dir, fs.readdirSync(dir)); } catch { dirCache.set(dir, null); }
  }
  return dirCache.get(dir);
}

/** True only if every segment below ROOT exists with exactly this spelling. */
function existsCaseExact(target) {
  const parts = path.relative(ROOT, target).split(path.sep);
  let cur = ROOT;
  for (const part of parts) {
    if (part === '..' || part === '') return fs.existsSync(target); // outside repo: don't judge
    const names = listDir(cur);
    if (!names || !names.includes(part)) return false;
    cur = path.join(cur, part);
  }
  return true;
}

const RESOLVE_SUFFIXES = ['', '.js', '.ts', '.tsx', '.jsx', '.json',
  '/index.js', '/index.ts', '/index.tsx', '/index.jsx'];

function checkImport(file, spec) {
  const base = path.resolve(path.dirname(file), spec);
  const candidates = RESOLVE_SUFFIXES.map((s) => base + s.split('/').join(path.sep));
  // Does it resolve at all (case-insensitively, as Windows does)?
  const loose = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
  if (!loose) {
    errors.push(`${rel(file)}: import '${spec}' does not resolve to any file`);
    return;
  }
  if (!candidates.some((c) => existsCaseExact(c) && fs.statSync(c).isFile())) {
    errors.push(`${rel(file)}: import '${spec}' only resolves case-insensitively — breaks on Linux`);
  }
}

const IMPORT_RE = /(?:require\s*\(\s*|import\s*\(\s*|from\s+|import\s+)['"`](\.{1,2}\/[^'"`]+)['"`]/g;
const sourceFiles = [
  ...walk(path.join(ROOT, 'server'), ['.js']),
  ...walk(path.join(ROOT, 'client', 'src'), ['.ts', '.tsx', '.js', '.jsx']),
];
let importCount = 0;
for (const file of sourceFiles) {
  const text = fs.readFileSync(file, 'utf8');
  for (const m of text.matchAll(IMPORT_RE)) {
    if (m[1].includes('${')) continue; // template-built path, can't check statically
    importCount++;
    checkImport(file, m[1]);
  }
}

// ------------------------------------------------------ 2. Windows-only code
const WIN_PATTERNS = [
  [/['"`][A-Za-z]:\\\\/, 'absolute Windows drive path'],
  [/\b(powershell|taskkill|netstat\s+-ano|cmd\.exe|cmd \/c)\b/i, 'Windows-only command'],
];
for (const file of walk(path.join(ROOT, 'server'), ['.js'])) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return; // comments
    for (const [re, label] of WIN_PATTERNS) {
      if (re.test(line)) warnings.push(`${rel(file)}:${i + 1}: ${label}: ${line.trim().slice(0, 100)}`);
    }
  });
}

// ------------------------------------------------------- 3. private state
const must = (p, why) => { if (!fs.existsSync(path.join(ROOT, p))) errors.push(`missing ${p} — ${why}`); };
const should = (p, why) => { if (!fs.existsSync(path.join(ROOT, p))) warnings.push(`missing ${p} — ${why}`); };

must('server/.env', 'API keys; the server cannot fetch prices without it');
must('client/src/data/tfsa-personal.ts', 'imported by the client; the build fails without it');
must('client/src/data/rrsp-personal.ts', 'imported by the client; the build fails without it');
must('client/src/data/position-seeds.ts', 'imported by the client; the build fails without it');
should('server/data/cache/portfolios.json', 'processed portfolios/trades (else re-upload CSVs)');
should('server/data/cache/pnl-cache.json', 'daily P&L history (else recalculated from scratch)');
should('server/data/cache/historical', 'per-symbol price history (else refetched, slow)');
should('server/data/user-settings.json', 'framework settings, price targets and rules');
should('server/data/recurring-investments.json', 'recurring contributions');
should('server/data/questrade/tokens.json', 'Questrade API sync (else re-authorise on the Pi)');
should('server/uploads', 'source CSVs (Wealthsimple / crypto / Questrade)');

const envPath = path.join(ROOT, 'server', '.env');
if (fs.existsSync(envPath)) {
  const env = Object.fromEntries(
    fs.readFileSync(envPath, 'utf8').split(/\r?\n/)
      .filter((l) => /^\s*[A-Z0-9_]+\s*=/.test(l))
      .map((l) => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
  );
  for (const key of ['FINNHUB_API_KEY', 'COINGECKO_API_KEY']) {
    if (!env[key] || /your_.*_here/.test(env[key])) warnings.push(`server/.env: ${key} is empty or a placeholder`);
  }
  if (env.PORT && env.PORT !== '5000') {
    errors.push(`server/.env: PORT=${env.PORT} — several routes call http://localhost:5000 internally; keep 5000`);
  }
}

// ----------------------------------------------------------------- report
console.log(`Pre-flight: ${sourceFiles.length} source files, ${importCount} relative imports checked`);
for (const w of warnings) console.log(`  WARN  ${w}`);
for (const e of errors) console.log(`  ERROR ${e}`);
if (errors.length) {
  console.log(`\n✖ ${errors.length} error(s) — fix before packing for the Pi.`);
  process.exit(1);
}
console.log(`\n✔ Ready for the Pi${warnings.length ? ` (${warnings.length} warning(s))` : ''}.`);
