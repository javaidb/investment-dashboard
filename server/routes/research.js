/**
 * Proxy route: forwards all /api/research/* requests to the Python
 * Flask research server on port 5001.
 *
 * If the Python server is not running, returns a 503 with instructions
 * rather than crashing the main Express process.
 */
const express = require('express');
const axios = require('axios');

const router = express.Router();
const PYTHON_URL = 'http://localhost:5001';
const CONNECT_TIMEOUT = 4000;   // fast fail when server is down
const REQUEST_TIMEOUT = 120000; // long ops (run analysis) can take time

async function proxy(req, res) {
  try {
    const response = await axios({
      method: req.method,
      url: `${PYTHON_URL}${req.path}`,
      params: req.query,
      data: req.body,
      timeout: req.path === '/run' ? REQUEST_TIMEOUT : CONNECT_TIMEOUT,
      validateStatus: () => true, // forward non-2xx statuses as-is
    });
    res.status(response.status).json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT') {
      res.status(503).json({
        error: 'Research server not running',
        message: 'Start it with: cd research && python api.py',
        instructions: [
          '1. Open a terminal in the project root',
          '2. cd research',
          '3. pip install -r requirements.txt  (first time only)',
          '4. python api.py',
        ],
      });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
}

// Forward everything under /api/research/* to the Python server
router.all('/*', proxy);

module.exports = router;
