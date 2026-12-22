/**
 * Phone alerts from the Add / Trim / Sell board, over ntfy.
 *
 *   evening   weekdays 18:20, after the 18:00 Questrade sync: compute and log
 *             the board, then report what started or stopped asking since the
 *             last logged day — with shares, C$ and the reason.
 *   intraday  every BOARD_INTRADAY_MINUTES while the market is open: re-run the
 *             board on the latest prices and alert the moment a row starts
 *             asking that was not asking at last night's board.
 *   digest    weekdays 09:00: what is asking and what is one step from a
 *             trigger, before the open.
 *
 * Every alert carries an earnings warning when the position reports within
 * BOARD_EARNINGS_DAYS (an add just before earnings is a bet on the report).
 *
 * Nothing is sent unless NTFY_URL is set (server/.env); the board is still
 * computed and logged every weekday evening either way.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { computeBoard } = require('./headless-board');
const os = require('os');
const { isMarketOpen } = require('../utils/market-hours');
const { renderPng } = require('./board-card');

const DATA = path.join(__dirname, '../data/cache');
const LATEST_FILE = path.join(DATA, 'board-latest.json');
const STATE_FILE = path.join(DATA, 'board-alert-state.json');
const LOG_FILE = path.join(DATA, 'board-log.json');

const cfg = () => ({
  url: (process.env.NTFY_URL || '').trim(),
  token: (process.env.NTFY_TOKEN || '').trim(),
  kinds: new Set((process.env.BOARD_ALERTS || 'evening,intraday,digest').split(',').map((s) => s.trim()).filter(Boolean)),
  earningsDays: Number(process.env.BOARD_EARNINGS_DAYS ?? 5),
  intradayMinutes: Math.max(5, Number(process.env.BOARD_INTRADAY_MINUTES ?? 15)),
  images: (process.env.BOARD_IMAGES || 'on') !== 'off',
  // Tapping an alert opens the board; on your home network unless you use Tailscale
  link: (process.env.BOARD_LINK ?? `http://${os.hostname()}.local/allocation`).trim(),
});

const readJson = (f, fallback) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return fallback; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1)); };
const today = (d = new Date()) => d.toLocaleDateString('en-CA');

// ── wording ──────────────────────────────────────────────────────────────────
// Plain text, because the iOS app does not render Markdown: one line per
// position, the trade first, so the first lines a lock screen shows are the
// ones to act on. The detail (reasons, weight, P&L) is in the attached card.
const VERB = { sell: 'SELL', trim: 'TRIM', add: 'ADD' };
const DOT = { sell: '🔴', trim: '🟠', add: '🟢' };
const key = (r) => `${r.symbol}:${r.direction}`;
const asks = (rows) => (rows || []).filter((r) => r.state === 'ask' && !r.suppressed);
const near = (rows) => (rows || []).filter((r) => r.state === 'close' && !r.suppressed);
const money = (v) => `C$${Math.round(v).toLocaleString('en-CA')}`;
const fmtShares = (n) => (n >= 10 ? Math.round(n).toString() : n >= 1 ? n.toFixed(1).replace(/\.0$/, '') : n.toFixed(3));
const price = (r) => (r.priceCAD != null ? `@ ${Number(r.priceCAD).toFixed(2)}` : '');

function earningsNote(r, days) {
  const d = r.earningsInDays;
  if (d == null || d < 0 || d > days) return '';
  const when = d === 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`;
  return r.direction === 'add'
    ? `⚠️ Earnings ${when}: buying now is a bet on the report`
    : `Earnings ${when}`;
}
const earnShort = (r, days) => { const d = r.earningsInDays; return d != null && d >= 0 && d <= days ? ` ⚠️ER ${d === 0 ? 'today' : `${d}d`}` : ''; };

/** The trade on one line: "🟠 TRIM CVX · 3 sh ≈ C$925 @ 302.64". */
function tradeLine(r, { earningsDays = 5 } = {}) {
  const qty = r.shares > 0 ? `${fmtShares(r.shares)} sh` : '';
  const amt = r.amountCAD > 0 ? `≈ ${money(r.amountCAD)}` : '';
  const what = [qty, amt, price(r)].filter(Boolean).join(' ');
  return `${DOT[r.direction] || '•'} ${VERB[r.direction] || r.direction.toUpperCase()} ${r.symbol}${what ? ` · ${what}` : ''}${earnShort(r, earningsDays)}`;
}
/** A near-trigger row: "🔴 ASTS → sell · RISK 4/7 · WATCH". */
const watchLine = (r, { earningsDays = 5 } = {}) =>
  `${DOT[r.direction] || '•'} ${r.symbol} → ${r.direction}${r.tag ? ` · ${r.tag}` : ''}${earnShort(r, earningsDays)}`;

/** One position with its reason, for a single-position alert. */
function describe(r, { earningsDays = 5, withReason = true } = {}) {
  const lines = [r.state === 'ask' ? tradeLine(r, { earningsDays: -1 }) : watchLine(r, { earningsDays: -1 })];
  const why = [r.tag, r.label].filter(Boolean).join(' — ');
  if (withReason && why) lines.push(why.length > 160 ? `${why.slice(0, 157)}…` : why);
  const e = earningsNote(r, earningsDays);
  if (e) lines.push(e);
  return lines.join('\n');
}

const ORDER = { sell: 0, trim: 1, add: 2 };
const byUrgency = (a, b) => (ORDER[a.direction] ?? 9) - (ORDER[b.direction] ?? 9) || b.amountCAD - a.amountCAD || a.symbol.localeCompare(b.symbol);
/** ntfy priority: a sell can wake you, an add never does. */
const priorityOf = (rows) => (rows.some((r) => r.direction === 'sell') ? 4 : rows.some((r) => r.direction === 'trim') ? 3 : 2);
const tagsOf = (rows) => (rows.some((r) => r.direction === 'sell') ? 'rotating_light' : rows.some((r) => r.direction === 'trim') ? 'scissors' : 'seedling');
const lead = (rows) => (rows.length ? DOT[[...rows].sort(byUrgency)[0].direction] || '' : '');
const stamp = (iso) => new Date(iso || Date.now()).toLocaleString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// ── messages (pure: snapshot in, message out) ────────────────────────────────

/** What started and stopped asking against the previous logged day. */
function eveningMessage(snap, prevAskKeys, { earningsDays = 5 } = {}) {
  const now = asks(snap.rows).sort(byUrgency);
  const close = near(snap.rows).sort(byUrgency);
  const entered = now.filter((r) => !prevAskKeys.has(key(r)));
  const nowKeys = new Set(now.map(key));
  const cleared = [...prevAskKeys].filter((k) => !nowKeys.has(k));
  if (entered.length === 0 && cleared.length === 0) return null;
  const body = [];
  if (entered.length) body.push(`NEW\n${entered.map((r) => tradeLine(r, { earningsDays })).join('\n')}`);
  if (cleared.length) body.push(`NO LONGER ASKING\n${cleared.map((k) => { const [s, d] = k.split(':'); return `${s} (${d})`; }).join(', ')}`);
  const still = now.length - entered.length;
  if (still > 0) body.push(`${still} more still asking from before.`);
  return {
    replaces: 'board-evening',
    title: `${lead(entered)} Board: ${entered.length} new${cleared.length ? ` · ${cleared.length} cleared` : ''}`.trim(),
    body: body.join('\n\n'),
    priority: entered.length ? priorityOf(entered) : 2,
    tags: entered.length ? tagsOf(entered) : 'white_check_mark',
    card: {
      kicker: 'EVENING BOARD', when: stamp(snap.asOf),
      title: `${now.length} to act on · ${close.length} close`,
      act: now, watch: close, newKeys: new Set(entered.map(key)), earningsDays,
      note: cleared.length ? `No longer asking: ${cleared.map((k) => k.replace(':', ' ')).join(', ')}` : undefined,
    },
  };
}

/** One message per row that started asking since the baseline. */
function intradayMessages(snap, seenKeys, { earningsDays = 5 } = {}) {
  return asks(snap.rows).filter((r) => !seenKeys.has(key(r))).sort(byUrgency).map((r) => ({
    key: key(r),
    replaces: `board-intraday-${key(r)}`,
    title: `${DOT[r.direction] || ''} ${VERB[r.direction]} now: ${r.symbol}`.trim(),
    body: `${describe(r, { earningsDays })}\nTriggered during the session; not on last night's board.`,
    priority: priorityOf([r]),
    tags: tagsOf([r]),
    card: { kicker: 'TRIGGERED DURING THE SESSION', when: stamp(snap.asOf), title: `${VERB[r.direction]} ${r.symbol} now`, act: [r], watch: [], newKeys: new Set([key(r)]), earningsDays },
  }));
}

/** The morning list: what is asking, then what is one step away. */
function digestMessage(snap, { earningsDays = 5 } = {}) {
  const a = asks(snap.rows).sort(byUrgency);
  const n = near(snap.rows).sort(byUrgency);
  const card = { kicker: 'MORNING BOARD', when: stamp(snap.asOf), title: `${a.length} to act on · ${n.length} close`, act: a, watch: n, earningsDays,
    note: `Prices as of the board of ${stamp(snap.asOf)}` };
  if (a.length === 0 && n.length === 0) {
    return { replaces: 'board-digest', title: 'Board: nothing to do', body: `Nothing asking and nothing close to a trigger (board of ${stamp(snap.asOf)})`, priority: 1, tags: 'sunrise', card };
  }
  const body = [];
  if (a.length) body.push(`ACT NOW\n${a.map((r) => tradeLine(r, { earningsDays })).join('\n')}`);
  if (n.length) body.push(`WATCH\n${n.map((r) => watchLine(r, { earningsDays })).join('\n')}`);
  return {
    replaces: 'board-digest',
    title: `${lead(a)} ${a.length} to act on · ${n.length} close`.trim(),
    body: body.join('\n\n'),
    priority: a.length ? Math.min(3, priorityOf(a)) : 2,
    tags: 'sunrise',
    card,
  };
}

// ── sending ──────────────────────────────────────────────────────────────────
/**
 * Everything goes as URL parameters (UTF-8 safe, unlike headers). With a card
 * the PNG is the request body and ntfy shows it inline; if the picture cannot
 * be made or sent, the same text goes alone.
 *
 * `replaces` is a fixed name per kind of alert, sent as ntfy's sequence ID: a
 * new alert takes the place of the last one with that name on the phone, so old
 * ones do not pile up. (The iOS app ignores ntfy's delete and clear requests,
 * so a timed delete would do nothing there.)
 */
async function send(msg) {
  const { url, token, images, link } = cfg();
  if (!url || !msg) return false;
  const params = { title: msg.title, message: msg.body, priority: String(msg.priority || 3), tags: msg.tags || '' };
  // ntfy rejects an ID with anything but letters, digits, - and _ (BRK.B, AAPL:add)
  if (msg.replaces) params['sequence-id'] = msg.replaces.replace(/[^\w-]/g, '-').slice(0, 64);
  if (link) { params.click = link; params.actions = `view, Open board, ${link}`; }
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (images && (msg.card || msg.picture)) {
    try {
      const png = msg.picture ? msg.picture() : renderPng(msg.card);
      await axios.put(url, png, {
        params: { ...params, filename: msg.filename || 'board.png' },
        headers: { ...headers, 'Content-Type': 'image/png' },
        timeout: 30000, maxBodyLength: Infinity, maxContentLength: Infinity,
      });
      return true;
    } catch (e) {
      console.warn(`[board] picture not sent (${e.response?.status || ''} ${e.message}); sending text only`);
    }
  }
  await axios.post(url, '', { params, headers, timeout: 15000 });
  return true;
}

// ── the three jobs ───────────────────────────────────────────────────────────
let running = false;
async function exclusive(name, fn) {
  if (running) { console.log(`[board] ${name} skipped: a board run is already in progress`); return null; }
  running = true;
  try { return await fn(); }
  catch (e) { console.error(`[board] ${name} failed:`, e.message); return { error: e.message }; }
  finally { running = false; }
}

/** The ask keys of the most recent logged day before `day`. */
function previousAskKeys(day) {
  const log = readJson(LOG_FILE, { days: {} });
  const prev = Object.keys(log.days || {}).filter((d) => d < day).sort().pop();
  // Rows held back by their track record were never on the board you saw
  return new Set(asks(prev ? log.days[prev] : []).filter((r) => !r.withheld).map(key));
}

async function runEvening({ notify = true } = {}) {
  return exclusive('evening', async () => {
    const c = cfg();
    const snap = await computeBoard({ log: true });
    if (!snap) { console.warn('[board] evening: inputs not ready; nothing logged'); return { snapshot: null }; }
    writeJson(LATEST_FILE, snap);
    const day = today();
    const msg = eveningMessage(snap, previousAskKeys(day), c);
    // Tonight's asks are tomorrow's intraday baseline
    writeJson(STATE_FILE, { date: null, baseline: asks(snap.rows).map(key), alerted: [], eveningOf: day });
    const sent = notify && c.kinds.has('evening') && msg ? await send(msg) : false;
    console.log(`[board] evening (${Math.round(snap.tookMs / 1000)}s): ${snap.rows.length} rows logged; ${msg ? (sent ? 'alert sent' : 'alert not sent') : 'no changes'}`);
    return { snapshot: snap, message: msg, sent };
  });
}

async function runIntraday({ notify = true, force = false } = {}) {
  if (!force && !isMarketOpen()) return null;
  return exclusive('intraday', async () => {
    const c = cfg();
    const snap = await computeBoard({ log: false });
    if (!snap) return { snapshot: null };
    const day = today();
    let state = readJson(STATE_FILE, {});
    if (state.date !== day) state = { date: day, baseline: state.baseline || [], alerted: [], eveningOf: state.eveningOf };
    const seen = new Set([...state.baseline, ...state.alerted]);
    const msgs = intradayMessages(snap, seen, c);
    let sent = 0;
    for (const m of msgs) {
      if (notify && c.kinds.has('intraday') && await send(m)) sent++;
      state.alerted.push(m.key);
    }
    writeJson(STATE_FILE, state);
    writeJson(LATEST_FILE, { ...snap, intraday: true });
    const secs = Math.round(snap.tookMs / 1000);
    if (msgs.length) console.log(`[board] intraday (${secs}s): ${msgs.length} new trigger(s), ${sent} sent`);
    else if (secs * 1000 > c.intradayMinutes * 60000 / 3) console.warn(`[board] intraday took ${secs}s; consider a longer BOARD_INTRADAY_MINUTES`);
    return { snapshot: snap, messages: msgs, sent };
  });
}

async function runDigest({ notify = true } = {}) {
  const c = cfg();
  let snap = readJson(LATEST_FILE, null);
  // No board yet (fresh install): compute one rather than say nothing
  if (!snap) snap = await exclusive('digest', () => computeBoard({ log: false }));
  if (!snap?.rows) return { snapshot: null };
  const msg = digestMessage(snap, c);
  const sent = notify && c.kinds.has('digest') ? await send(msg) : false;
  return { snapshot: snap, message: msg, sent };
}

/** Register the jobs. Local time: the service runs with TZ=America/Toronto. */
function schedule(cron) {
  if ((process.env.BOARD_SCHEDULE || 'on') === 'off') { console.log('⏰ Board schedule off (BOARD_SCHEDULE=off)'); return; }
  const c = cfg();
  cron.schedule('20 18 * * 1-5', () => { runEvening(); });
  cron.schedule(`*/${c.intradayMinutes} 9-16 * * 1-5`, () => { runIntraday(); });
  cron.schedule('0 9 * * 1-5', () => { runDigest().catch((e) => console.error('[board] digest failed:', e.message)); });
  console.log(`⏰ Board: computed weekdays 18:20; intraday every ${c.intradayMinutes} min in market hours; digest 09:00`
    + (c.url ? ` — alerts to ntfy (${[...c.kinds].join(', ')})` : ' — no NTFY_URL, so no alerts'));
}

module.exports = {
  schedule, runEvening, runIntraday, runDigest, send,
  // pure parts, for tests and previews
  describe, tradeLine, eveningMessage, intradayMessages, digestMessage,
};
