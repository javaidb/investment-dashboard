/**
 * The end-of-day summary card, on demand (services/summary.js).
 *
 *   POST /api/summary/run            fetch the latest prices, build it and send it now
 *        ?notify=0                   …without sending
 *   GET  /api/summary/preview.png    the picture from the prices already here, to look at in a browser
 *   GET  /api/summary                the numbers behind it
 */
const express = require('express');
const summary = require('../services/summary');
const { renderPng } = require('../services/summary-card');

const router = express.Router();

router.post('/run', async (req, res) => {
  const notify = req.query.notify !== '0';
  const r = await summary.run({ notify });
  if (r.busy) return res.status(409).json({ error: 'A summary is already being built; try again in a minute.' });
  if (r.error) return res.status(500).json({ error: r.error });
  res.json({
    sent: r.sent, asOf: r.summary.asOf, title: r.message.title, body: r.message.body, notes: r.summary.notes,
    ...(notify && !r.sent ? { hint: 'Nothing was sent: set NTFY_URL in server/.env' } : {}),
  });
});

const preview = (reply) => async (req, res) => {
  try {
    const s = await summary.buildSummary();
    if (!s) return res.status(404).json({ error: 'No trades or prices to summarise yet' });
    reply(res, s);
  } catch (e) {
    console.error('[summary] preview failed:', e.message);
    res.status(500).json({ error: e.message });
  }
};
router.get('/preview.png', preview((res, s) => res.type('png').send(renderPng(s))));
router.get('/', preview((res, s) => res.json(s)));

module.exports = router;
