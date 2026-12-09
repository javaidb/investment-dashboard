/**
 * The server-side Add / Trim / Sell board and its phone alerts.
 *
 *   GET  /api/board/latest                 the last computed board
 *   GET  /api/board/preview?kind=digest    the message a job would send, without sending
 *        kind: evening | intraday | digest
 *   GET  /api/board/preview.png?kind=digest   its picture, to look at in a browser
 *   POST /api/board/run?kind=evening       run a job now (as the schedule would)
 *        &notify=0                         …without sending anything
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const alerts = require('../services/board-alerts');
const { computeBoard } = require('../services/headless-board');
const { renderPng } = require('../services/board-card');

const router = express.Router();
const LATEST_FILE = path.join(__dirname, '../data/cache/board-latest.json');
const KINDS = ['evening', 'intraday', 'digest'];

router.get('/latest', (req, res) => {
  try { res.json(JSON.parse(fs.readFileSync(LATEST_FILE, 'utf8'))); }
  catch { res.status(404).json({ error: 'No board computed yet. POST /api/board/run?kind=evening&notify=0 to make one.' }); }
});

async function previewMessages(kind) {
  const earningsDays = Number(process.env.BOARD_EARNINGS_DAYS ?? 5);
  let snap = null;
  try { snap = JSON.parse(fs.readFileSync(LATEST_FILE, 'utf8')); } catch {}
  if (!snap || kind === 'intraday') snap = await computeBoard({ log: false });
  if (!snap) return null;
  let messages;
  if (kind === 'digest') messages = [alerts.digestMessage(snap, { earningsDays })];
  else if (kind === 'evening') messages = [alerts.eveningMessage(snap, new Set(), { earningsDays })].filter(Boolean);
  else messages = alerts.intradayMessages(snap, new Set(), { earningsDays });
  return { snap, messages };
}

router.get('/preview', async (req, res) => {
  const kind = String(req.query.kind || 'digest');
  if (!KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` });
  try {
    const p = await previewMessages(kind);
    if (!p) return res.status(503).json({ error: 'Board inputs not ready (no positions or EMAs yet)' });
    res.json({ kind, asOf: p.snap.asOf, messages: p.messages.map(({ card, ...m }) => m),
      note: kind === 'digest' ? undefined : 'Preview compares against an empty board, so every asking row shows as new.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/preview.png', async (req, res) => {
  const kind = String(req.query.kind || 'digest');
  if (!KINDS.includes(kind)) return res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` });
  try {
    const p = await previewMessages(kind);
    const card = p?.messages?.[0]?.card;
    if (!card) return res.status(404).json({ error: 'Nothing to draw for that alert right now' });
    res.type('png').send(renderPng(card));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/run', async (req, res) => {
  const kind = String(req.query.kind || 'evening');
  const notify = req.query.notify !== '0';
  const job = { evening: alerts.runEvening, intraday: alerts.runIntraday, digest: alerts.runDigest }[kind];
  if (!job) return res.status(400).json({ error: `kind must be one of ${KINDS.join(', ')}` });
  const result = await job({ notify, force: true });
  if (!result) return res.status(409).json({ error: 'Another board run is in progress; try again in a minute.' });
  if (result.error) return res.status(500).json(result);
  const rows = result.snapshot?.rows || [];
  res.json({
    kind, notify, sent: result.sent ?? false,
    asking: rows.filter((r) => r.state === 'ask' && !r.suppressed).length,
    close: rows.filter((r) => r.state === 'close' && !r.suppressed).length,
    messages: (result.message ? [result.message] : result.messages || []).map(({ card, ...m }) => m),
  });
});

module.exports = router;
