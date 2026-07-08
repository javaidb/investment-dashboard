"""
Data layer: loads historical-cache.json, classifies tickers, computes all indicator
time series. Indicator implementations match the JS versions in
server/routes/rebalancing-recommendations.js so Phase 1 validates the same
signals the dashboard currently uses.

Array orientation: oldest-first (ascending date), matching pandas convention.
"""

import json
import numpy as np
import pandas as pd
from pathlib import Path

CACHE_DIR = Path(__file__).parent.parent / 'server' / 'data' / 'cache'
# Per-symbol cache files (current layout); the monolithic historical-cache.json
# is the legacy fallback for repos that haven't been migrated yet.
HIST_CACHE_DIR = CACHE_DIR / 'historical'
HIST_CACHE_FILE = CACHE_DIR / 'historical-cache.json'

# Must match JS KNOWN_CRYPTOS set
KNOWN_CRYPTOS = {
    'BTC', 'ETH', 'ADA', 'SOL', 'DOT', 'LINK', 'UNI', 'MATIC', 'AVAX',
    'ATOM', 'LTC', 'BCH', 'XRP', 'DOGE', 'SHIB', 'TRX', 'ETC', 'FIL',
    'NEAR', 'ALGO', 'TRUMP', 'ZEC', 'BNB',
}
CANADIAN_SUFFIXES = ('.TO', '.V', '.CN')
HORIZONS = [5, 10, 20, 60]
MIN_HISTORY = 210  # Need 200 for SMA200 + some buffer


def classify_symbol(symbol: str) -> str:
    s = symbol.upper().split('-')[0]
    if s in KNOWN_CRYPTOS:
        return 'crypto'
    for suf in CANADIAN_SUFFIXES:
        if symbol.upper().endswith(suf):
            return 'canadian'
    return 'us_equity'


# ── Indicator helpers (vectorised, oldest-first DataFrames) ─────────────────

def _ema(series: pd.Series, period: int) -> pd.Series:
    """EMA seeded with SMA of first period values — matches JS calculateEMAArray."""
    k = 2.0 / (period + 1)
    values = series.values.astype(float)
    result = np.full(len(values), np.nan)
    for start in range(len(values) - period + 1):
        window = values[start:start + period]
        if np.any(np.isnan(window)):
            continue
        result[start + period - 1] = window.mean()
        for i in range(start + period, len(values)):
            prev = result[i - 1]
            v = values[i]
            result[i] = v * k + prev * (1 - k) if not (np.isnan(v) or np.isnan(prev)) else prev
        break
    return pd.Series(result, index=series.index)


def _wilder_ma(series: pd.Series, period: int) -> pd.Series:
    """Wilder's moving average (k = 1/period), seeded with SMA."""
    return _ema(series, period * 2 - 1)  # Wilder ≈ EMA with span=2p-1


def compute_indicators(df: pd.DataFrame) -> pd.DataFrame:
    """
    Add all indicator columns to an OHLCV DataFrame (oldest-first, clean data).
    Columns added: rsi, sma20/50/200, d200, d50, mom5/20/50/252, boll_b,
    cmf, macd_line, macd_signal, macd_bullish, adx, fwd_5d/10d/20d/60d.
    """
    c = df['close']

    # RSI (14) — simple average of last 14 gains/losses, matching JS
    delta = c.diff()
    avg_gain = delta.clip(lower=0).rolling(14).mean()
    avg_loss = (-delta).clip(lower=0).rolling(14).mean()
    rs = avg_gain / avg_loss.replace(0, np.nan)
    df['rsi'] = (100 - (100 / (1 + rs))).fillna(100)

    # Moving averages
    df['sma20'] = c.rolling(20).mean()
    df['sma50'] = c.rolling(50).mean()
    df['sma200'] = c.rolling(200).mean()
    df['d200'] = (c - df['sma200']) / df['sma200'] * 100
    df['d50'] = (c - df['sma50']) / df['sma50'] * 100

    # Momentum — JS: (prices[0] - prices[period-1]) / prices[period-1] * 100
    # In oldest-first: shift(period-1) gives the value period-1 bars back
    df['mom5'] = (c - c.shift(4)) / c.shift(4) * 100
    df['mom20'] = (c - c.shift(19)) / c.shift(19) * 100
    df['mom50'] = (c - c.shift(49)) / c.shift(49) * 100
    df['mom252'] = (c - c.shift(251)) / c.shift(251) * 100

    # Bollinger %B (20, population std — matches JS Math.sqrt(variance/N))
    bm = c.rolling(20).mean()
    bs = c.rolling(20).std(ddof=0)
    upper = bm + 2 * bs
    lower = bm - 2 * bs
    df['boll_b'] = ((c - lower) / (upper - lower).replace(0, np.nan))

    # CMF (20) — Chaikin Money Flow
    hl = (df['high'] - df['low']).replace(0, np.nan)
    mfm = (2 * c - df['high'] - df['low']) / hl
    mfv = mfm * df['volume']
    vol20 = df['volume'].rolling(20).sum().replace(0, np.nan)
    df['cmf'] = mfv.rolling(20).sum() / vol20

    # MACD (12, 26, 9)
    ema12 = _ema(c, 12)
    ema26 = _ema(c, 26)
    macd_line = ema12 - ema26
    macd_sig = _ema(macd_line, 9)
    df['macd_line'] = macd_line
    df['macd_signal'] = macd_sig
    df['macd_bullish'] = (macd_line > macd_sig).astype(float)

    # ADX (14) — Wilder's smoothing matching JS
    df['adx'] = _compute_adx(df, 14)

    # Forward returns (look-forward; last h rows will be NaN — dropped in event study)
    for h in HORIZONS:
        df[f'fwd_{h}d'] = (c.shift(-h) - c) / c * 100

    return df


def _compute_adx(df: pd.DataFrame, period: int = 14) -> pd.Series:
    """ADX via Wilder's smoothing, matching JS calculateADX."""
    high = df['high'].values.astype(float)
    low = df['low'].values.astype(float)
    close = df['close'].values.astype(float)
    n = len(df)

    if n < period * 2 + 2:
        return pd.Series(np.full(n, np.nan), index=df.index)

    trs, plus_dms, minus_dms = [], [], []
    for i in range(1, n):
        tr = max(high[i] - low[i], abs(high[i] - close[i - 1]), abs(low[i] - close[i - 1]))
        up = high[i] - high[i - 1]
        dn = low[i - 1] - low[i]
        plus_dms.append(up if up > dn and up > 0 else 0.0)
        minus_dms.append(dn if dn > up and dn > 0 else 0.0)
        trs.append(tr)

    def wilder_sum_arr(arr):
        """Wilder's smoothed SUM (not average) — matches JS wilderSmooth."""
        if len(arr) < period:
            return [np.nan] * len(arr)
        out = [np.nan] * (period - 1)
        s = sum(arr[:period])
        out.append(s)
        for v in arr[period:]:
            s = s - s / period + v
            out.append(s)
        return out

    atr_s = wilder_sum_arr(trs)
    pdm_s = wilder_sum_arr(plus_dms)
    mdm_s = wilder_sum_arr(minus_dms)

    dx_vals = []
    for i in range(len(atr_s)):
        if np.isnan(atr_s[i]) or atr_s[i] == 0:
            dx_vals.append(np.nan)
            continue
        pdi = (pdm_s[i] / atr_s[i]) * 100
        mdi = (mdm_s[i] / atr_s[i]) * 100
        total = pdi + mdi
        dx_vals.append((abs(pdi - mdi) / total) * 100 if total > 0 else 0.0)

    # Second Wilder smoothing on dx, then divide by period (matches JS)
    valid_dx = [v for v in dx_vals if not np.isnan(v)]
    if len(valid_dx) < period:
        return pd.Series(np.full(n, np.nan), index=df.index)

    adx_smooth = wilder_sum_arr(valid_dx)
    adx_avgs = [v / period if not np.isnan(v) else np.nan for v in adx_smooth]

    # Map back: dx_vals[i] → df index i+1 (trs started at i=1)
    result = np.full(n, np.nan)
    valid_positions = [i + 1 for i, v in enumerate(dx_vals) if not np.isnan(v)]
    for rank, df_idx in enumerate(valid_positions):
        if rank < len(adx_avgs) and not np.isnan(adx_avgs[rank]):
            result[df_idx] = adx_avgs[rank]

    return pd.Series(result, index=df.index)


# ── Public loader ────────────────────────────────────────────────────────────

def _load_historical_cache() -> dict:
    """Return {symbol: entry} from the per-symbol cache dir, falling back to
    the legacy monolithic historical-cache.json."""
    if HIST_CACHE_DIR.is_dir():
        print(f'📂 Loading per-symbol cache from {HIST_CACHE_DIR} ...')
        raw = {}
        for file in sorted(HIST_CACHE_DIR.glob('*.json')):
            try:
                with open(file, 'r', encoding='utf-8') as f:
                    entry = json.load(f)
                raw[entry.get('symbol', file.stem)] = entry
            except (json.JSONDecodeError, OSError) as exc:
                print(f'⚠️  Skipping unreadable cache file {file.name}: {exc}')
        if raw:
            return raw
    print(f'📂 Loading {HIST_CACHE_FILE} ...')
    with open(HIST_CACHE_FILE, 'r', encoding='utf-8') as f:
        return json.load(f)



def load_all_data(status: dict = None) -> dict:
    """
    Load historical-cache.json, compute indicators for all tickers with
    sufficient history (≥ MIN_HISTORY days). Returns dict of
    {symbol: {'df': DataFrame, 'asset_class': str}}.
    """
    raw = _load_historical_cache()

    ticker_data = {}
    symbols = list(raw.keys())
    total = len(symbols)

    for i, symbol in enumerate(symbols):
        if status:
            status['progress'] = i
            status['total'] = total
            status['current_ticker'] = symbol

        entry = raw[symbol]
        rows = entry.get('data', [])
        if len(rows) < MIN_HISTORY:
            continue

        try:
            df = pd.DataFrame(rows)
            df['date'] = pd.to_datetime(df['date'])
            df = df.sort_values('date').reset_index(drop=True)
            needed = ['date', 'open', 'high', 'low', 'close', 'volume']
            for col in needed:
                if col not in df.columns:
                    df[col] = np.nan
            df = df[needed].copy()
            df = df.dropna(subset=['close'])
            df = df[df['close'] > 0].reset_index(drop=True)
            if len(df) < MIN_HISTORY:
                continue
            df = compute_indicators(df)
            ticker_data[symbol] = {
                'df': df,
                'asset_class': classify_symbol(symbol),
            }
        except Exception as exc:
            print(f'⚠️  {symbol}: {exc}')

    print(f'✅ Loaded {len(ticker_data)} tickers')
    return ticker_data
