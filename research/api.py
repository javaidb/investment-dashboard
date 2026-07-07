"""
Flask REST API for the Signal Validation research engine.
Runs on port 5001 — Express server proxies /api/research/* here.

Endpoints:
  GET  /health     — liveness check
  GET  /status     — analysis progress
  POST /run        — start analysis in background thread
  GET  /scorecards — return cached scorecards (with optional filters)
  GET  /universe   — list analysed tickers
"""

import json
import os
import threading
import time
from pathlib import Path

from flask import Flask, jsonify, request
from flask_cors import CORS

from data_layer import CACHE_DIR, load_all_data
from event_study import run_all_studies

app = Flask(__name__)
CORS(app)

SCORECARDS_FILE = CACHE_DIR / 'research-scorecards.json'

_status: dict = {
    'state': 'idle',       # idle | running | complete | error
    'progress': 0,
    'total': 0,
    'current_ticker': None,
    'started_at': None,
    'finished_at': None,
    'elapsed_seconds': None,
    'error': None,
}
_scorecards: dict | None = None
_lock = threading.Lock()


def _load_cached_scorecards():
    global _scorecards
    if SCORECARDS_FILE.exists():
        try:
            with open(SCORECARDS_FILE, 'r', encoding='utf-8') as f:
                _scorecards = json.load(f)
            meta = _scorecards.get('metadata', {})
            print(f'✅ Loaded cached scorecards ({meta.get("generated_at", "unknown date")})')
        except Exception as exc:
            print(f'⚠️  Could not load cached scorecards: {exc}')


def _run_background():
    global _scorecards, _status
    with _lock:
        _status.update({'state': 'running', 'started_at': time.time(),
                        'error': None, 'progress': 0, 'total': 0, 'current_ticker': None})
    try:
        result = run_all_studies(_status)
        with open(SCORECARDS_FILE, 'w', encoding='utf-8') as f:
            json.dump(result, f)
        with _lock:
            _scorecards = result
            _status.update({
                'state': 'complete',
                'finished_at': time.time(),
                'elapsed_seconds': result['metadata'].get('elapsed_seconds'),
                'current_ticker': None,
            })
        print('✅ Analysis saved to', SCORECARDS_FILE)
    except Exception as exc:
        import traceback
        traceback.print_exc()
        with _lock:
            _status.update({'state': 'error', 'error': str(exc), 'current_ticker': None})


# ── Load any existing cached results on startup ──────────────────────────────
_load_cached_scorecards()


# ── Routes ───────────────────────────────────────────────────────────────────

@app.route('/health')
def health():
    meta = _scorecards.get('metadata', {}) if _scorecards else {}
    return jsonify({
        'status': 'ok',
        'has_scorecards': _scorecards is not None,
        'generated_at': meta.get('generated_at'),
        'n_tickers': meta.get('n_tickers'),
    })


@app.route('/status')
def status():
    with _lock:
        s = dict(_status)
    return jsonify(s)


@app.route('/run', methods=['POST'])
def run():
    with _lock:
        if _status['state'] == 'running':
            return jsonify({'message': 'Analysis already running', 'status': 'running'}), 409
    t = threading.Thread(target=_run_background, daemon=True)
    t.start()
    return jsonify({'message': 'Analysis started', 'status': 'running'})


@app.route('/scorecards')
def scorecards():
    if _scorecards is None:
        return jsonify({'error': 'No scorecards yet. POST /run to start analysis.'}), 404

    asset_class = request.args.get('asset_class', 'all')
    regime = request.args.get('regime', 'ALL')

    cards = _scorecards.get('scorecards', [])

    if asset_class != 'all':
        cards = [c for c in cards if c.get('asset_class') == asset_class]
    if regime != 'ALL':
        cards = [c for c in cards if c.get('regime') == regime]

    return jsonify({
        'metadata': _scorecards.get('metadata', {}),
        'scorecards': cards,
        'filters': {'asset_class': asset_class, 'regime': regime},
    })


@app.route('/universe')
def universe():
    if _scorecards is None:
        return jsonify({'tickers': [], 'n_tickers': {}})
    meta = _scorecards.get('metadata', {})
    return jsonify({'n_tickers': meta.get('n_tickers', {})})


if __name__ == '__main__':
    print('🔬 Research API starting on port 5001 …')
    print(f'   Scorecards cache: {SCORECARDS_FILE}')
    app.run(host='0.0.0.0', port=5001, debug=False, threaded=True)
