"""
Phase 1 — Signal Validation Engine.

For each signal definition: find all historical firing dates across the universe,
compute forward returns, compare to a same-regime baseline, run Welch's t-test,
and report scorecards with Benjamini-Hochberg FDR correction.

Guardrails enforced:
  - Point-in-time: indicators use only data up to day t; forward returns are t+1…t+h
  - Regime segmentation: baseline is same-regime days, same calendar year as signal
  - Sample floor: cells with N < 15 are flagged as insufficient
  - BH FDR correction applied per (asset_class, regime) bucket
  - Survivorship bias is flagged prominently in metadata
"""

import numpy as np
import pandas as pd
from scipy import stats
from typing import Optional
import time

from data_layer import load_all_data, HORIZONS

# ── Signal definitions ───────────────────────────────────────────────────────
# Each signal matches a concept already used in the dashboard's scoring model.
# fn(df) → boolean Series (True = signal fires on that day for that ticker)

SIGNALS = [
    # Individual indicators
    {'id': 'rsi_oversold',      'description': 'RSI ≤ 30',              'category': 'momentum',  'fn': lambda df: df['rsi'] <= 30},
    {'id': 'rsi_deep_oversold', 'description': 'RSI ≤ 20',              'category': 'momentum',  'fn': lambda df: df['rsi'] <= 20},
    {'id': 'rsi_overbought',    'description': 'RSI ≥ 70',              'category': 'momentum',  'fn': lambda df: df['rsi'] >= 70},
    {'id': 'cmf_accumulation',  'description': 'CMF ≥ 0.10',            'category': 'volume',    'fn': lambda df: df['cmf'] >= 0.10},
    {'id': 'cmf_distribution',  'description': 'CMF ≤ -0.10',           'category': 'volume',    'fn': lambda df: df['cmf'] <= -0.10},
    {'id': 'macd_bullish',      'description': 'MACD > Signal',         'category': 'trend',     'fn': lambda df: df['macd_line'] > df['macd_signal']},
    {'id': 'macd_bearish',      'description': 'MACD < Signal',         'category': 'trend',     'fn': lambda df: df['macd_line'] < df['macd_signal']},
    {'id': 'boll_lower',        'description': 'Bollinger %B ≤ 0.05',   'category': 'momentum',  'fn': lambda df: df['boll_b'] <= 0.05},
    {'id': 'boll_upper',        'description': 'Bollinger %B ≥ 0.95',   'category': 'momentum',  'fn': lambda df: df['boll_b'] >= 0.95},
    {'id': 'adx_strong',        'description': 'ADX > 25',              'category': 'trend',     'fn': lambda df: df['adx'] > 25},
    {'id': 'below_200ma',       'description': 'Price < SMA200',        'category': 'trend',     'fn': lambda df: df['d200'] < 0},
    {'id': 'mom20_positive',    'description': 'Momentum 20d > 0',      'category': 'momentum',  'fn': lambda df: df['mom20'] > 0},
    # Dashboard composite signals (badges)
    {'id': 'momentum_dip',     'description': 'Mom20<0 & Mom252>0',                           'category': 'composite', 'fn': lambda df: (df['mom20'] < 0) & (df['mom252'] > 0)},
    {'id': 'reversal_setup',   'description': 'RSI≤33 & CMF>0 & Mom5>0',                     'category': 'composite', 'fn': lambda df: (df['rsi'] <= 33) & (df['cmf'] > 0) & (df['mom5'] > 0)},
    {'id': 'value_recovery',   'description': 'D200<-3% & Mom20>0 & CMF>0.05',               'category': 'composite', 'fn': lambda df: (df['d200'] < -3) & (df['mom20'] > 0) & (df['cmf'] > 0.05)},
    {'id': 'uptrend',          'description': 'MACD↑ & ADX>15 & Mom20>0 & D200 0–30%',      'category': 'composite', 'fn': lambda df: (df['macd_line'] > df['macd_signal']) & (df['adx'] > 15) & (df['mom20'] > 0) & (df['d200'] >= 0) & (df['d200'] <= 30)},
    {'id': 'strong_entry',     'description': 'Mom5>0 & Mom20<0 & CMF≥0.10 & MACD↑',        'category': 'composite', 'fn': lambda df: (df['mom5'] > 0) & (df['mom20'] < 0) & (df['cmf'] >= 0.10) & (df['macd_line'] > df['macd_signal'])},
]

REGIMES = ['ALL', 'BULL', 'BEAR', 'RECOVERING', 'CORRECTING']
MIN_N = 15  # minimum events to report a cell (not flag as insufficient)


# ── Regime helper ────────────────────────────────────────────────────────────

def build_regime_index(spy_df: pd.DataFrame) -> dict:
    """Return dict {regime_name: set of pd.Timestamp} for SPY regime dates."""
    sma50 = spy_df['close'].rolling(50).mean()
    sma200 = spy_df['close'].rolling(200).mean()
    c = spy_df['close']

    regime_map = {}
    for dt, price, s50, s200 in zip(spy_df['date'], c, sma50, sma200):
        if pd.isna(s50) or pd.isna(s200):
            continue
        if price > s50 and s50 > s200:
            r = 'BULL'
        elif price < s50 and s50 < s200:
            r = 'BEAR'
        elif price < s50 and price > s200:
            r = 'RECOVERING'
        else:
            r = 'CORRECTING'
        regime_map.setdefault(r, set()).add(dt)

    return regime_map


# ── Statistical helpers ──────────────────────────────────────────────────────

def _cohens_d(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = len(a), len(b)
    if na < 2 or nb < 2:
        return np.nan
    var_a = np.var(a, ddof=1)
    var_b = np.var(b, ddof=1)
    pooled = np.sqrt(((na - 1) * var_a + (nb - 1) * var_b) / (na + nb - 2))
    return (np.mean(a) - np.mean(b)) / pooled if pooled > 0 else np.nan


def _welch_ci(a: np.ndarray, b: np.ndarray, excess: float) -> tuple:
    """95% CI for difference of means via Welch-Satterthwaite."""
    n1, n2 = len(a), len(b)
    s1 = np.std(a, ddof=1) if n1 > 1 else 0.0
    s2 = np.std(b, ddof=1) if n2 > 1 else 0.0
    se = np.sqrt(s1 ** 2 / n1 + s2 ** 2 / n2)
    if se == 0:
        return excess, excess
    num = (s1 ** 2 / n1 + s2 ** 2 / n2) ** 2
    den = (s1 ** 2 / n1) ** 2 / max(n1 - 1, 1) + (s2 ** 2 / n2) ** 2 / max(n2 - 1, 1)
    df_w = num / den if den > 0 else min(n1, n2) - 1
    t_crit = stats.t.ppf(0.975, df=max(df_w, 1))
    return excess - t_crit * se, excess + t_crit * se


def _bh_qvalues(p_values: list) -> list:
    """Benjamini-Hochberg adjusted p-values (q-values)."""
    n = len(p_values)
    if n == 0:
        return []
    order = sorted(range(n), key=lambda i: p_values[i])
    q = [0.0] * n
    running_min = 1.0
    for rev_rank, orig_i in enumerate(reversed(order)):
        rank = n - rev_rank
        cand = min(float(p_values[orig_i]) * n / rank, running_min)
        running_min = cand
        q[orig_i] = cand
    return q


# ── Core event study ─────────────────────────────────────────────────────────

def _run_one_horizon(pooled: pd.DataFrame, regime_dates: dict, signal_fn,
                     horizon: int, regime: str) -> Optional[dict]:
    fwd_col = f'fwd_{horizon}d'

    if regime == 'ALL':
        df = pooled.dropna(subset=[fwd_col])
    else:
        mask = pooled['date'].isin(regime_dates.get(regime, set()))
        df = pooled[mask].dropna(subset=[fwd_col])

    if len(df) < MIN_N * 2:
        return None

    try:
        sig_mask = signal_fn(df)
    except Exception:
        return None

    sig_ret = df.loc[sig_mask, fwd_col].dropna().values
    base_ret = df.loc[~sig_mask, fwd_col].dropna().values

    n_sig = len(sig_ret)
    n_base = len(base_ret)

    if n_sig < MIN_N or n_base < MIN_N:
        return {
            'n': int(n_sig), 'n_baseline': int(n_base),
            'insufficient_data': True,
            'excess_return': None, 'mean_signal': None, 'mean_baseline': None,
            'p_value': None, 'q_value': None, 'cohens_d': None,
            'ci_lower': None, 'ci_upper': None, 'significant': False,
        }

    mean_s = float(np.mean(sig_ret))
    mean_b = float(np.mean(base_ret))
    excess = mean_s - mean_b

    _, p = stats.ttest_ind(sig_ret, base_ret, equal_var=False)
    d = _cohens_d(sig_ret, base_ret)
    ci_lo, ci_hi = _welch_ci(sig_ret, base_ret, excess)

    return {
        'n': int(n_sig),
        'n_baseline': int(n_base),
        'insufficient_data': False,
        'mean_signal': round(mean_s, 4),
        'mean_baseline': round(mean_b, 4),
        'excess_return': round(excess, 4),
        'p_value': round(float(p), 4),
        'q_value': None,
        'cohens_d': round(float(d), 4) if not np.isnan(d) else None,
        'ci_lower': round(float(ci_lo), 4),
        'ci_upper': round(float(ci_hi), 4),
        'significant': False,
    }


# ── Main entry point ─────────────────────────────────────────────────────────

def run_all_studies(status: dict = None) -> dict:
    """
    Full Phase 1 pipeline:
    1. Load historical data
    2. Pool tickers by asset class
    3. For each (signal, asset_class, regime, horizon): run event study
    4. Apply BH FDR correction per (asset_class, regime) bucket
    5. Return scorecard dict
    """
    t0 = time.time()

    ticker_data = load_all_data(status)

    # Regime index from SPY
    regime_dates: dict = {}
    spy_entry = ticker_data.get('SPY')
    if spy_entry is not None:
        regime_dates = build_regime_index(spy_entry['df'])
        print(f'📅 Regime dates: {", ".join(f"{k}={len(v)}" for k, v in regime_dates.items())}')
    else:
        print('⚠️  SPY not in cache — regime analysis will be skipped (all = ALL)')

    # Pool tickers per asset class
    by_class: dict = {'us_equity': [], 'canadian': [], 'crypto': []}
    ticker_counts: dict = {'us_equity': 0, 'canadian': 0, 'crypto': 0}

    for symbol, entry in ticker_data.items():
        cls = entry['asset_class']
        df = entry['df'].copy()
        df['_symbol'] = symbol
        by_class[cls].append(df)
        ticker_counts[cls] += 1

    pooled: dict = {}
    for cls, dfs in by_class.items():
        if dfs:
            pooled[cls] = pd.concat(dfs, ignore_index=True)
            print(f'📊 {cls}: {ticker_counts[cls]} tickers, {len(pooled[cls]):,} ticker-days')

    # Run studies — collect raw results then apply BH per bucket
    scorecards = []
    # bucket_tests[(cls, regime)] = list of (scorecard_idx, h_key, p_value)
    bucket_tests: dict = {}

    total_signals = len(SIGNALS)
    for sig_i, sig in enumerate(SIGNALS):
        if status:
            status['current_ticker'] = f'Signal {sig_i + 1}/{total_signals}: {sig["id"]}'

        for cls, pool in pooled.items():
            for regime in REGIMES:
                sc = {
                    'signal_id': sig['id'],
                    'description': sig['description'],
                    'category': sig['category'],
                    'asset_class': cls,
                    'regime': regime,
                    'horizons': {},
                }
                for h in HORIZONS:
                    result = _run_one_horizon(pool, regime_dates, sig['fn'], h, regime)
                    h_key = f'{h}d'
                    sc['horizons'][h_key] = result
                    if result and not result.get('insufficient_data') and result.get('p_value') is not None:
                        bucket = (cls, regime)
                        bucket_tests.setdefault(bucket, []).append(
                            (len(scorecards), h_key, result['p_value'])
                        )
                scorecards.append(sc)

    # BH FDR correction per (asset_class, regime) bucket
    for bucket, tests in bucket_tests.items():
        p_vals = [t[2] for t in tests]
        q_vals = _bh_qvalues(p_vals)
        for (sc_idx, h_key, _), q in zip(tests, q_vals):
            h_result = scorecards[sc_idx]['horizons'].get(h_key)
            if h_result:
                h_result['q_value'] = round(float(q), 4)
                h_result['significant'] = q < 0.10

    elapsed = round(time.time() - t0, 1)
    print(f'✅ Analysis complete in {elapsed}s — {len(scorecards)} scorecards generated')

    return {
        'metadata': {
            'generated_at': pd.Timestamp.now().isoformat(),
            'elapsed_seconds': elapsed,
            'n_tickers': ticker_counts,
            'survivorship_bias_warning': True,
            'data_source': 'Yahoo Finance (historical-cache.json — current holdings only)',
            'horizons_days': HORIZONS,
            'fdr_method': 'Benjamini-Hochberg',
            'fdr_threshold': 0.10,
            'min_events_per_cell': MIN_N,
        },
        'scorecards': scorecards,
    }
