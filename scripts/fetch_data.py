#!/usr/bin/env python3
"""
Daily A-Share Morning Brief & Short-Term Stock Screener
=======================================================
Runs via GitHub Actions (Mon-Sat 08:15 CST) or locally to generate:
  - data/latest.json   (8 indices, market sentiment, 3 main-board short-term strategies)
  - data/history.json  (rolling 15-day recommendation ledger + 5-day win-rate backtest)

Overseas-Friendly Multi-Source Architecture (GitHub Actions Ready):
  - US & HK indices: yfinance (primary) -> Tencent / akshare fallback
  - CN indices (4):  Tencent QFQ K-line + qt.gtimg.cn (primary) -> Sina -> akshare -> yfinance
  - Full A-share spot snapshot:
      Sina Market_Center.getHQNodeData (overseas-reliable) / Eastmoney akshare / Tencent qt batch,
      enriched with Tencent qt.gtimg.cn for exact PE-TTM, Dynamic PE, volume ratio & limit prices.
  - Stock 95-day QFQ K-lines: Tencent web.ifzq.gtimg.cn (primary) -> akshare Eastmoney fallback
  - Industries: Sina newSinaHy.php (active mainline ranking) + Tencent plateNew (exact stock industry)

Hard Constraints:
  - Short-term screening is strictly restricted to Shanghai & Shenzhen Main Board A-shares
    (prefixes: 600, 601, 603, 605, 000, 001, 002, 003).
  - Excludes ST/*ST/delisting, suspended, <60 trading days listed, turnover <100M RMB,
    market cap <3B RMB, negative latest net profit, and daily gain >9.5% (limit-up).
  - Module-level retry + fallback to previous valid data/latest.json on partial failure.
"""

from __future__ import annotations

import json
import logging
import math
import os
import random
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import akshare as ak
import numpy as np
import pandas as pd
import requests
import yfinance as yf

# ---------------------------------------------------------------------------
# Configuration & Constants
# ---------------------------------------------------------------------------

BJ_TZ = timezone(timedelta(hours=8))
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
LATEST_PATH = DATA_DIR / "latest.json"
HISTORY_PATH = DATA_DIR / "history.json"
MARKET_INDEX_PATH = DATA_DIR / "market_index.json"

# Strictly Shanghai & Shenzhen Main Board prefixes only
SH_MAIN_PREFIXES = ("600", "601", "603", "605")
SZ_MAIN_PREFIXES = ("000", "001", "002", "003")
MAIN_BOARD_PREFIXES = SH_MAIN_PREFIXES + SZ_MAIN_PREFIXES

STRATEGY_META: Dict[str, Dict[str, str]] = {
    "trend_pullback": {
        "key": "trend_pullback",
        "name": "趋势回踩",
        "short_name": "趋势回踩",
        "description": "均线多头排列（站稳20日线且均线向上），近1~3日温和缩量回踩不破10日线，博弈趋势延续的稳健低吸。",
    },
    "volume_breakout": {
        "key": "volume_breakout",
        "name": "放量启动",
        "short_name": "放量启动",
        "description": "近5日温和放量（量比>1.3），股价刚刚突破近20日震荡区间或阶段新高，且当日未涨停透支，捕捉启动初段。",
    },
    "mainline_momentum": {
        "key": "mainline_momentum",
        "name": "主线动量",
        "short_name": "主线动量",
        "description": "聚焦近期资金活跃的强势主线行业，筛选近5日领涨且换手率健康（3%~15%）的纯主板活跃标的。",
    },
}

INDEX_CONFIGS = [
    # Domestic & Hong Kong (5 indices, cn_red_up)
    {"id": "sh", "code": "000001", "name": "上证指数", "market": "CN", "color_rule": "cn_red_up", "tx_symbol": "sh000001", "yf_ticker": "000001.SS", "prefer_yf": False},
    {"id": "sz", "code": "399001", "name": "深证成指", "market": "CN", "color_rule": "cn_red_up", "tx_symbol": "sz399001", "yf_ticker": "399001.SZ", "prefer_yf": False},
    {"id": "cyb", "code": "399006", "name": "创业板指", "market": "CN", "color_rule": "cn_red_up", "tx_symbol": "sz399006", "yf_ticker": "399006.SZ", "prefer_yf": False},
    {"id": "hs300", "code": "000300", "name": "沪深300", "market": "CN", "color_rule": "cn_red_up", "tx_symbol": "sh000300", "yf_ticker": "000300.SS", "prefer_yf": False},
    {"id": "hsi", "code": "HSI", "name": "恒生指数", "market": "HK", "color_rule": "cn_red_up", "tx_symbol": "hkHSI", "yf_ticker": "^HSI", "prefer_yf": True},
    # Overseas US (3 indices, us_green_up)
    {"id": "ixic", "code": "IXIC", "name": "纳斯达克综合指数", "market": "US", "color_rule": "us_green_up", "tx_symbol": None, "yf_ticker": "^IXIC", "prefer_yf": True},
    {"id": "spx", "code": "SPX", "name": "标普500", "market": "US", "color_rule": "us_green_up", "tx_symbol": None, "yf_ticker": "^GSPC", "prefer_yf": True},
    {"id": "dji", "code": "DJI", "name": "道琼斯工业平均指数", "market": "US", "color_rule": "us_green_up", "tx_symbol": None, "yf_ticker": "^DJI", "prefer_yf": True},
]

HTTP_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "*/*",
}

SESSION = requests.Session()
SESSION.headers.update(HTTP_HEADERS)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("morning_brief")


# ---------------------------------------------------------------------------
# Utility Helpers
# ---------------------------------------------------------------------------

def now_beijing() -> datetime:
    return datetime.now(BJ_TZ)


def safe_float(val: Any, default: Optional[float] = None) -> Optional[float]:
    try:
        if val is None or val == "" or val == "-":
            return default
        f = float(val)
        if math.isnan(f) or math.isinf(f):
            return default
        return f
    except (ValueError, TypeError):
        return default


def clamp(val: float, low: float, high: float) -> float:
    return max(low, min(high, val))


def retry_call(
    fn: Callable[[], Any],
    retries: int = 3,
    base_delay: float = 1.0,
    label: str = "request",
) -> Any:
    last_err: Optional[Exception] = None
    for attempt in range(1, retries + 1):
        try:
            return fn()
        except Exception as exc:
            last_err = exc
            logger.warning("%s failed (attempt %d/%d): %s", label, attempt, retries, exc)
            if attempt < retries:
                sleep_s = base_delay * (2 ** (attempt - 1)) + random.uniform(0.15, 0.65)
                time.sleep(sleep_s)
    raise RuntimeError(f"{label} failed after {retries} attempts: {last_err}") from last_err


def http_get_text(url: str, timeout: float = 12.0, encoding: Optional[str] = None, referer: Optional[str] = None) -> str:
    headers = dict(HTTP_HEADERS)
    if referer:
        headers["Referer"] = referer
    resp = SESSION.get(url, headers=headers, timeout=timeout)
    resp.raise_for_status()
    if encoding:
        resp.encoding = encoding
    return resp.text


def load_json_safe(path: Path) -> Optional[Dict[str, Any]]:
    if not path.exists():
        return None
    try:
        with path.open("r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception as exc:
        logger.warning("Failed to load existing JSON %s: %s", path, exc)
        return None


def atomic_write_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, path)
    logger.info("Saved %s (%d bytes)", path, path.stat().st_size)


def is_main_board_code(code: str) -> bool:
    code_s = str(code).strip().zfill(6)
    return len(code_s) == 6 and code_s.isdigit() and code_s.startswith(MAIN_BOARD_PREFIXES)


def get_board_info(code: str) -> Tuple[str, str, int]:
    """Return (market_code, board_label, eastmoney_market_id)."""
    if code.startswith(SH_MAIN_PREFIXES):
        return "SH", "沪市主板", 1
    return "SZ", "深市主板", 0


def code_to_tx_symbol(code: str) -> str:
    c = str(code).strip().zfill(6)
    if c.startswith(("6", "9")):
        return f"sh{c}"
    if c.startswith(("4", "8")):
        return f"bj{c}"
    return f"sz{c}"


# ---------------------------------------------------------------------------
# Tencent Finance Direct Helpers (Fast & Reliable on Overseas GitHub Runners)
# ---------------------------------------------------------------------------

def fetch_tx_kline(tx_symbol: str, count: int = 95) -> pd.DataFrame:
    """
    Fetch daily QFQ OHLCV bars from Tencent web.ifzq.gtimg.cn.
    Works reliably for CN indices (sh000001, sz399001, sz399006, sh000300),
    HK indices (hkHSI), and A-share stocks (sh600519, sz002475).
    """
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={tx_symbol},day,,,{count},qfq"
    raw = http_get_text(url, timeout=12.0, encoding="utf-8")
    payload = json.loads(raw)
    node = (payload.get("data") or {}).get(tx_symbol)
    if not isinstance(node, dict):
        raise ValueError(f"Missing Tencent kline data for {tx_symbol}")

    bars = node.get("qfqday") or node.get("day") or []
    if not bars or len(bars) < 2:
        raise ValueError(f"Insufficient Tencent kline bars for {tx_symbol}")

    rows = []
    for bar in bars:
        if not isinstance(bar, list) or len(bar) < 6:
            continue
        rows.append(
            {
                "date": str(bar[0])[:10],
                "open": safe_float(bar[1]),
                "close": safe_float(bar[2]),
                "high": safe_float(bar[3]),
                "low": safe_float(bar[4]),
                "volume": safe_float(bar[5], 0.0),
                "amount": np.nan,
            }
        )
    df = pd.DataFrame(rows).dropna(subset=["close"])
    if len(df) < 2:
        raise ValueError(f"Parsed too few Tencent kline rows for {tx_symbol}")
    return df.reset_index(drop=True)


def fetch_tx_quotes_batch(tx_symbols: List[str], chunk_size: int = 80) -> Dict[str, Dict[str, Any]]:
    """
    Batch-query Tencent qt.gtimg.cn for exact price, change_pct, amount (万元),
    turnover_rate, pe_ttm, pe_dynamic, total_mv (亿元), zt/dt prices, and volume_ratio.
    """
    result: Dict[str, Dict[str, Any]] = {}
    if not tx_symbols:
        return result

    chunks = [tx_symbols[i : i + chunk_size] for i in range(0, len(tx_symbols), chunk_size)]

    def _fetch_chunk(chunk: List[str]) -> Dict[str, Dict[str, Any]]:
        query = ",".join(chunk)
        try:
            txt = http_get_text(f"https://qt.gtimg.cn/q={query}", timeout=12.0, encoding="gbk")
        except Exception:
            txt = http_get_text(f"http://qt.gtimg.cn/q={query}", timeout=12.0, encoding="gbk")
        parsed: Dict[str, Dict[str, Any]] = {}
        for line in txt.strip().splitlines():
            if "~" not in line:
                continue
            parts = line.split("~")
            if len(parts) < 49:
                continue
            code = str(parts[2]).strip().zfill(6)
            price = safe_float(parts[3])
            prev_close = safe_float(parts[4])
            if price is None or price <= 0:
                continue
            amt_wan = safe_float(parts[37], 0.0) or 0.0
            parsed[code] = {
                "code": code,
                "name": str(parts[1]).strip(),
                "price": price,
                "prev_close": prev_close,
                "open": safe_float(parts[5]),
                "high": safe_float(parts[33]),
                "low": safe_float(parts[34]),
                "change_pct": safe_float(parts[32]),
                "amount": amt_wan * 1e4,  # RMB
                "amount_yi": amt_wan / 1e4,  # 亿元
                "turnover_rate": safe_float(parts[38]),
                "pe_ttm": safe_float(parts[39]),
                "total_mv_yi": safe_float(parts[45]),
                "total_mv": (safe_float(parts[45]) or 0.0) * 1e8,  # RMB
                "zt_price": safe_float(parts[47]),
                "dt_price": safe_float(parts[48]),
                "volume_ratio": safe_float(parts[49]) if len(parts) > 49 else None,
                "pe_dynamic": safe_float(parts[52]) if len(parts) > 52 else None,
                "pe_static": safe_float(parts[53]) if len(parts) > 53 else None,
            }
        return parsed

    with ThreadPoolExecutor(max_workers=4) as executor:
        futures = [
            executor.submit(retry_call, lambda c=ch: _fetch_chunk(c), 2, 0.8, "tx:qt_batch")
            for ch in chunks
        ]
        for fut in as_completed(futures):
            try:
                result.update(fut.result())
            except Exception as exc:
                logger.warning("Tencent qt batch chunk failed: %s", exc)
    return result


def fetch_tx_stock_industry(code: str) -> Optional[str]:
    """Lookup exact Shenwan/Tencent level-2 industry name via proxy.finance.qq.com."""
    sym = code_to_tx_symbol(code)
    url = f"https://proxy.finance.qq.com/ifzqgtimg/appstock/app/stockinfo/plateNew?code={sym}&app=wzq"
    try:
        raw = http_get_text(url, timeout=8.0, encoding="utf-8")
        data = (json.loads(raw).get("data") or {})
        plates = data.get("plate") or []
        # Prefer level-2 industry (more specific like 消费电子 / 半导体), fallback to level-1
        lvl2 = next((p.get("name") for p in plates if str(p.get("level")) == "2" and p.get("name")), None)
        if lvl2:
            return str(lvl2).strip()
        lvl1 = next((p.get("name") for p in plates if p.get("name")), None)
        if lvl1:
            return str(lvl1).strip()
    except Exception:
        pass
    return None


# ---------------------------------------------------------------------------
# Module 1: 8 Core Market Indices
# ---------------------------------------------------------------------------

def _fetch_yf_history(ticker: str, period: str = "2mo") -> pd.DataFrame:
    df = yf.Ticker(ticker).history(period=period, auto_adjust=False)
    if df is None or df.empty:
        raise ValueError(f"Empty yfinance history for {ticker}")
    df = df.dropna(subset=["Close"]).copy()
    if len(df) < 2:
        raise ValueError(f"Insufficient rows from yfinance for {ticker}")
    df.index = pd.to_datetime(df.index)
    out = pd.DataFrame(
        {
            "date": df.index.strftime("%Y-%m-%d"),
            "open": df["Open"].astype(float).values,
            "close": df["Close"].astype(float).values,
            "high": df["High"].astype(float).values,
            "low": df["Low"].astype(float).values,
            "volume": df["Volume"].astype(float).values,
            "amount": np.nan,
        }
    )
    return out.reset_index(drop=True)


def _fetch_sina_index_kline(tx_symbol: str, count: int = 45) -> pd.DataFrame:
    url = (
        f"https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_{tx_symbol}=/"
        f"CN_MarketDataService.getKLineData?symbol={tx_symbol}&scale=240&ma=no&datalen={count}"
    )
    raw = http_get_text(url, timeout=12.0, encoding="utf-8", referer="https://finance.sina.com.cn/")
    m = re.search(r"=\s*\((\[.*\])\)", raw, re.S)
    if not m:
        raise ValueError(f"Cannot parse Sina kline for {tx_symbol}")
    items = json.loads(m.group(1))
    rows = [
        {
            "date": str(x["day"])[:10],
            "open": safe_float(x.get("open")),
            "close": safe_float(x.get("close")),
            "high": safe_float(x.get("high")),
            "low": safe_float(x.get("low")),
            "volume": safe_float(x.get("volume"), 0.0),
            "amount": np.nan,
        }
        for x in items
    ]
    df = pd.DataFrame(rows).dropna(subset=["close"])
    if len(df) < 2:
        raise ValueError(f"Insufficient Sina kline rows for {tx_symbol}")
    return df.reset_index(drop=True)


def _fetch_ak_em_cn_index(tx_symbol: str) -> pd.DataFrame:
    df = ak.stock_zh_index_daily_em(symbol=tx_symbol)
    if df is None or df.empty:
        raise ValueError(f"Empty akshare EM index for {tx_symbol}")
    date_col = "date" if "date" in df.columns else df.columns[0]
    close_col = "close" if "close" in df.columns else "收盘"
    vol_col = "volume" if "volume" in df.columns else ("成交量" if "成交量" in df.columns else None)
    amt_col = "amount" if "amount" in df.columns else ("成交额" if "成交额" in df.columns else None)
    out = pd.DataFrame(
        {
            "date": pd.to_datetime(df[date_col]).dt.strftime("%Y-%m-%d"),
            "close": pd.to_numeric(df[close_col], errors="coerce"),
            "volume": pd.to_numeric(df[vol_col], errors="coerce") if vol_col else np.nan,
            "amount": pd.to_numeric(df[amt_col], errors="coerce") if amt_col else np.nan,
        }
    ).dropna(subset=["close"])
    return out.tail(45).reset_index(drop=True)


def _summarize_index_df(cfg: Dict[str, Any], df: pd.DataFrame) -> Dict[str, Any]:
    closes = df["close"].astype(float).values
    dates = df["date"].astype(str).values
    latest_close = float(closes[-1])
    prev_close = float(closes[-2])
    week_base = float(closes[-6]) if len(closes) >= 6 else float(closes[0])

    change = latest_close - prev_close
    change_pct = (change / prev_close) * 100.0 if prev_close else 0.0
    week_change_pct = ((latest_close - week_base) / week_base) * 100.0 if week_base else 0.0

    return {
        "id": cfg["id"],
        "code": cfg["code"],
        "name": cfg["name"],
        "market": cfg["market"],
        "color_rule": cfg["color_rule"],
        "price": round(latest_close, 2),
        "change": round(change, 2),
        "change_pct": round(change_pct, 2),
        "week_change_pct": round(week_change_pct, 2),
        "trade_date": str(dates[-1]),
    }


def fetch_all_indices(
    prev_latest: Optional[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], Dict[str, pd.DataFrame], List[str]]:
    prev_map: Dict[str, Dict[str, Any]] = {}
    if prev_latest and isinstance(prev_latest.get("indices"), list):
        for item in prev_latest["indices"]:
            if isinstance(item, dict) and item.get("id"):
                prev_map[item["id"]] = item

    results: List[Dict[str, Any]] = []
    raw_dfs: Dict[str, pd.DataFrame] = {}
    warnings: List[str] = []

    for cfg in INDEX_CONFIGS:
        idx_id = cfg["id"]
        df: Optional[pd.DataFrame] = None

        providers: List[Tuple[str, Callable[[], pd.DataFrame]]] = []
        if cfg["prefer_yf"]:
            providers.append((f"yfinance:{cfg['name']}", lambda t=cfg["yf_ticker"]: _fetch_yf_history(t)))
            if cfg.get("tx_symbol"):
                providers.append((f"tencent:{cfg['name']}", lambda s=cfg["tx_symbol"]: fetch_tx_kline(s, 45)))
        else:
            # CN indices: Tencent (fast + overseas-friendly) -> Sina -> Eastmoney -> yfinance
            if cfg.get("tx_symbol"):
                providers.append((f"tencent:{cfg['name']}", lambda s=cfg["tx_symbol"]: fetch_tx_kline(s, 45)))
                providers.append((f"sina:{cfg['name']}", lambda s=cfg["tx_symbol"]: _fetch_sina_index_kline(s, 45)))
                providers.append((f"eastmoney:{cfg['name']}", lambda s=cfg["tx_symbol"]: _fetch_ak_em_cn_index(s)))
            providers.append((f"yfinance:{cfg['name']}", lambda t=cfg["yf_ticker"]: _fetch_yf_history(t)))

        for label, fn in providers:
            try:
                retries = 2 if "eastmoney" not in label else 1
                df = retry_call(fn, retries=retries, base_delay=1.0, label=label)
                if df is not None and len(df) >= 2:
                    break
            except Exception:
                df = None

        if df is not None and len(df) >= 2:
            raw_dfs[idx_id] = df
            results.append(_summarize_index_df(cfg, df))
            logger.info(
                "Index %-10s: %.2f (1d %+.2f%%, 5d %+.2f%%) [%s]",
                cfg["name"],
                results[-1]["price"],
                results[-1]["change_pct"],
                results[-1]["week_change_pct"],
                results[-1]["trade_date"],
            )
        elif idx_id in prev_map:
            results.append(prev_map[idx_id])
            warnings.append(f"指数[{cfg['name']}]抓取失败，已保留上一版缓存数据")
        else:
            warnings.append(f"指数[{cfg['name']}]抓取失败且无历史缓存")

    return results, raw_dfs, warnings


# ---------------------------------------------------------------------------
# Module 2: Full-Market A-Share Spot Snapshot (Overseas Multi-Source Failover)
# ---------------------------------------------------------------------------

def _fetch_spot_sina() -> pd.DataFrame:
    """
    Fetch full A-share market snapshot via Sina Market_Center.getHQNodeData (node=hs_a).
    Reliably reachable from GitHub Actions overseas runners.
    """
    count_url = (
        "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
        "Market_Center.getHQNodeStockCount?node=hs_a"
    )
    count_txt = http_get_text(count_url, timeout=12.0, encoding="utf-8", referer="https://finance.sina.com.cn/")
    total_stocks = int(re.sub(r"[^\d]", "", count_txt) or "5500")
    page_size = 100
    total_pages = max(1, math.ceil(total_stocks / page_size))
    logger.info("Fetching Sina full A-share snapshot: ~%d stocks across %d pages", total_stocks, total_pages)

    def _fetch_page(page: int) -> List[Dict[str, Any]]:
        url = (
            "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            f"Market_Center.getHQNodeData?page={page}&num={page_size}&sort=symbol&asc=1&node=hs_a"
        )
        time.sleep(random.uniform(0.12, 0.28))
        raw = http_get_text(url, timeout=15.0, encoding="utf-8", referer="https://finance.sina.com.cn/")
        data = json.loads(raw)
        return data if isinstance(data, list) else []

    all_items: List[Dict[str, Any]] = []
    # Polite 2 workers to avoid Sina throttling
    with ThreadPoolExecutor(max_workers=2) as executor:
        futures = [
            executor.submit(retry_call, lambda p=pg: _fetch_page(p), 3, 1.0, f"sina:page_{pg}")
            for pg in range(1, total_pages + 1)
        ]
        for fut in as_completed(futures):
            try:
                all_items.extend(fut.result())
            except Exception as exc:
                logger.warning("Sina snapshot page skipped: %s", exc)

    if len(all_items) < 2500:
        raise RuntimeError(f"Sina snapshot incomplete: only {len(all_items)} items")

    rows = []
    seen = set()
    for x in all_items:
        code = str(x.get("code", "")).strip().zfill(6)
        if not code or code in seen:
            continue
        seen.add(code)
        mktcap_wan = safe_float(x.get("mktcap"), 0.0) or 0.0
        rows.append(
            {
                "代码": code,
                "名称": str(x.get("name", "")).strip(),
                "最新价": safe_float(x.get("trade")),
                "涨跌幅": safe_float(x.get("changepercent")),
                "成交额": safe_float(x.get("amount"), 0.0),
                "换手率": safe_float(x.get("turnoverratio"), 0.0),
                "量比": np.nan,  # Enriched later for Stage-1 candidates via Tencent qt
                "市盈率-动态": safe_float(x.get("per")),
                "总市值": mktcap_wan * 1e4,  # 万元 -> RMB
                "最高": safe_float(x.get("high")),
                "最低": safe_float(x.get("low")),
                "今开": safe_float(x.get("open")),
                "昨收": safe_float(x.get("settlement")),
            }
        )
    df = pd.DataFrame(rows)
    logger.info("Loaded %d unique A-shares from Sina snapshot", len(df))
    return df


def _fetch_spot_tencent_via_codelist() -> pd.DataFrame:
    """Fallback: fetch full A-share code list via akshare and batch-quote via Tencent qt.gtimg.cn."""
    code_df = ak.stock_info_a_code_name()
    if code_df is None or len(code_df) < 2500:
        raise ValueError("Empty code list from ak.stock_info_a_code_name")
    codes = code_df["code"].astype(str).str.strip().str.zfill(6).tolist()
    tx_syms = [code_to_tx_symbol(c) for c in codes]
    quotes = fetch_tx_quotes_batch(tx_syms, chunk_size=80)
    if len(quotes) < 2500:
        raise RuntimeError(f"Tencent full batch incomplete: {len(quotes)} quotes")

    rows = [
        {
            "代码": q["code"],
            "名称": q["name"],
            "最新价": q["price"],
            "涨跌幅": q["change_pct"],
            "成交额": q["amount"],
            "换手率": q["turnover_rate"],
            "量比": q["volume_ratio"],
            "市盈率-动态": q["pe_ttm"],
            "总市值": q["total_mv"],
            "涨停价": q["zt_price"],
            "跌停价": q["dt_price"],
        }
        for q in quotes.values()
    ]
    df = pd.DataFrame(rows)
    logger.info("Loaded %d A-shares from Tencent qt full batch", len(df))
    return df


def fetch_a_share_spot() -> Tuple[pd.DataFrame, str]:
    """
    Fetch full A-share market snapshot with overseas-friendly failover:
      1. Sina Market_Center (reliable on GitHub Actions overseas IP, fast)
      2. Tencent qt batch via stock_info_a_code_name
      3. Eastmoney ak.stock_zh_a_spot_em (great when running inside China)
    """
    providers: List[Tuple[str, Callable[[], pd.DataFrame]]] = [
        ("sina", _fetch_spot_sina),
        ("tencent_batch", _fetch_spot_tencent_via_codelist),
        ("eastmoney", lambda: ak.stock_zh_a_spot_em()),
    ]
    last_err: Optional[Exception] = None
    for name, fn in providers:
        try:
            df = fn()
            if df is not None and len(df) >= 2500:
                return df, name
        except Exception as exc:
            last_err = exc
            logger.warning("Spot provider [%s] failed: %s", name, exc)
    raise RuntimeError(f"All A-share spot providers failed: {last_err}")


# ---------------------------------------------------------------------------
# Module 2b: Market Sentiment Thermometer & Daily Strategy
# ---------------------------------------------------------------------------

def _compute_limit_counts(trade_date_str: str, spot_df: pd.DataFrame) -> Tuple[int, int]:
    # Try Eastmoney exact limit pool (single fast attempt, no multi-retry delay if blocked overseas)
    yyyymmdd = trade_date_str.replace("-", "")
    zt_count: Optional[int] = None
    dt_count: Optional[int] = None

    try:
        zt_df = ak.stock_zt_pool_em(date=yyyymmdd)
        if zt_df is not None and len(zt_df) > 0:
            zt_count = int(len(zt_df))
    except Exception:
        pass

    try:
        dt_df = ak.stock_zt_pool_dtgc_em(date=yyyymmdd)
        if dt_df is not None:
            dt_count = int(len(dt_df))
    except Exception:
        pass

    if zt_count is None or dt_count is None:
        est_zt, est_dt = 0, 0
        has_exact_limits = "涨停价" in spot_df.columns and "跌停价" in spot_df.columns
        for _, row in spot_df.iterrows():
            code = str(row.get("代码", "")).zfill(6)
            name = str(row.get("名称", ""))
            price = safe_float(row.get("最新价"))
            pct = safe_float(row.get("涨跌幅"))
            amt = safe_float(row.get("成交额"), 0.0) or 0.0
            if pct is None or price is None or amt <= 0:
                continue

            if has_exact_limits:
                zt_p = safe_float(row.get("涨停价"))
                dt_p = safe_float(row.get("跌停价"))
                if zt_p and zt_p > 0 and price >= zt_p - 0.005:
                    est_zt += 1
                    continue
                if dt_p and dt_p > 0 and price <= dt_p + 0.005:
                    est_dt += 1
                    continue

            is_st = "ST" in name.upper()
            if code.startswith(("300", "301", "688")):
                thresh = 19.75
            elif code.startswith(("4", "8", "92")):
                thresh = 29.5
            elif is_st:
                thresh = 4.85
            else:
                thresh = 9.85
            if pct >= thresh:
                est_zt += 1
            elif pct <= -thresh:
                est_dt += 1
        if zt_count is None:
            zt_count = est_zt
        if dt_count is None:
            dt_count = est_dt

    return int(zt_count), int(dt_count)


def compute_market_sentiment(
    spot_df: pd.DataFrame,
    raw_index_dfs: Dict[str, pd.DataFrame],
    indices_list: List[Dict[str, Any]],
    a_share_trade_date: str,
    prev_latest: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    # 1. Market breadth from full A-share spot snapshot
    pct_series = pd.to_numeric(spot_df["涨跌幅"], errors="coerce")
    amt_series = pd.to_numeric(spot_df["成交额"], errors="coerce").fillna(0.0)
    active_mask = pct_series.notna() & (amt_series > 0)
    active_pct = pct_series[active_mask]

    up_count = int((active_pct > 0).sum())
    down_count = int((active_pct < 0).sum())
    flat_count = int((active_pct == 0).sum())
    total_active = max(up_count + down_count + flat_count, 1)
    up_ratio = up_count / max(up_count + down_count, 1)

    # 2. Limit-up / Limit-down counts
    limit_up_count, limit_down_count = _compute_limit_counts(a_share_trade_date, spot_df)

    # 3. Total Shanghai + Shenzhen turnover & day-over-day delta (in 亿元)
    total_turnover_yi: Optional[float] = None
    prev_turnover_yi: Optional[float] = None

    sh_df = raw_index_dfs.get("sh")
    sz_df = raw_index_dfs.get("sz")

    # Priority A: exact SH+SZ RMB turnover from Tencent index quotes
    try:
        idx_qt = fetch_tx_quotes_batch(["sh000001", "sz399001"], chunk_size=10)
        sh_amt = idx_qt.get("000001", {}).get("amount_yi")
        sz_amt = idx_qt.get("399001", {}).get("amount_yi")
        if sh_amt and sz_amt and (sh_amt + sz_amt) > 1000:
            total_turnover_yi = float(sh_amt + sz_amt)
    except Exception as exc:
        logger.debug("Tencent index turnover lookup skipped: %s", exc)

    # Priority B: index history DataFrame amounts (when Eastmoney succeeded)
    if (
        sh_df is not None
        and sz_df is not None
        and len(sh_df) >= 2
        and len(sz_df) >= 2
        and pd.notna(sh_df["amount"].iloc[-1])
        and pd.notna(sz_df["amount"].iloc[-1])
        and float(sh_df["amount"].iloc[-1]) > 1e10
        and float(sz_df["amount"].iloc[-1]) > 1e10
    ):
        if total_turnover_yi is None:
            total_turnover_yi = (float(sh_df["amount"].iloc[-1]) + float(sz_df["amount"].iloc[-1])) / 1e8
        if pd.notna(sh_df["amount"].iloc[-2]) and pd.notna(sz_df["amount"].iloc[-2]):
            prev_turnover_yi = (float(sh_df["amount"].iloc[-2]) + float(sz_df["amount"].iloc[-2])) / 1e8

    # Priority C: sum SH + SZ stocks from full spot table
    if total_turnover_yi is None:
        codes = spot_df["代码"].astype(str).str.zfill(6)
        sh_sz_mask = codes.str.startswith(("6", "0", "3"))
        total_turnover_yi = float(amt_series[sh_sz_mask].sum()) / 1e8

    # Yesterday's turnover: use previous real cached run if from an earlier trading day,
    # else estimate accurately from SH+SZ index volume ratio (day[-1] vs day[-2])
    if prev_turnover_yi is None:
        if (
            prev_latest
            and prev_latest.get("status") == "success"
            and prev_latest.get("a_share_trade_date")
            and prev_latest.get("a_share_trade_date") < a_share_trade_date
        ):
            prev_s = prev_latest.get("sentiment", {})
            cand_prev = safe_float(prev_s.get("total_turnover_yi"))
            if cand_prev and cand_prev > 1000:
                prev_turnover_yi = cand_prev

    if prev_turnover_yi is None and sh_df is not None and sz_df is not None and len(sh_df) >= 2 and len(sz_df) >= 2:
        v_today = (safe_float(sh_df["volume"].iloc[-1], 0.0) or 0.0) + (safe_float(sz_df["volume"].iloc[-1], 0.0) or 0.0)
        v_prev = (safe_float(sh_df["volume"].iloc[-2], 0.0) or 0.0) + (safe_float(sz_df["volume"].iloc[-2], 0.0) or 0.0)
        if v_today > 0 and v_prev > 0:
            prev_turnover_yi = total_turnover_yi * (v_prev / v_today)

    if prev_turnover_yi and prev_turnover_yi > 0:
        turnover_diff_yi = total_turnover_yi - prev_turnover_yi
        turnover_diff_pct = (turnover_diff_yi / prev_turnover_yi) * 100.0
    else:
        turnover_diff_yi = 0.0
        turnover_diff_pct = 0.0

    # 4. Shanghai Composite vs 20-day moving average
    sh_close = 0.0
    sh_ma20 = 0.0
    sh_vs_ma20_pct = 0.0
    above_ma20 = True
    ma20_slope_up = True

    if sh_df is not None and len(sh_df) >= 20:
        closes = sh_df["close"].astype(float)
        ma20_series = closes.rolling(20).mean()
        sh_close = float(closes.iloc[-1])
        sh_ma20 = float(ma20_series.iloc[-1])
        sh_vs_ma20_pct = ((sh_close - sh_ma20) / sh_ma20) * 100.0 if sh_ma20 else 0.0
        above_ma20 = sh_close >= sh_ma20
        if len(ma20_series.dropna()) >= 5:
            ma20_slope_up = float(ma20_series.iloc[-1]) >= float(ma20_series.iloc[-5])
    else:
        sh_idx = next((x for x in indices_list if x["id"] == "sh"), None)
        if sh_idx:
            sh_close = float(sh_idx["price"])
            sh_ma20 = sh_close

    # 5. Overnight Nasdaq change %
    ixic_idx = next((x for x in indices_list if x["id"] == "ixic"), None)
    nasdaq_change_pct = float(ixic_idx["change_pct"]) if ixic_idx else 0.0

    # ------------------------------------------------------------------
    # Transparent 0~100 Scoring Algorithm (5 components)
    # ------------------------------------------------------------------
    score_breadth = clamp((up_ratio - 0.20) / 0.60 * 30.0, 0.0, 30.0)

    zt_bonus = min(limit_up_count, 100) / 10.0
    dt_penalty = min(limit_down_count, 40) * 0.45
    score_limits = clamp(10.0 + zt_bonus - dt_penalty, 0.0, 20.0)

    abs_vol_score = clamp((total_turnover_yi - 5500.0) / 11500.0 * 12.0, 0.0, 12.0)
    delta_vol_score = clamp(4.0 + (turnover_diff_pct / 15.0) * 4.0, 0.0, 8.0)
    score_volume = clamp(abs_vol_score + delta_vol_score, 0.0, 20.0)

    if above_ma20 and ma20_slope_up:
        score_trend = clamp(16.0 + sh_vs_ma20_pct * 1.2, 16.0, 20.0)
    elif above_ma20:
        score_trend = clamp(12.0 + sh_vs_ma20_pct * 1.0, 11.0, 16.0)
    elif sh_vs_ma20_pct >= -2.0:
        score_trend = clamp(10.0 + sh_vs_ma20_pct * 2.5, 5.0, 10.0)
    else:
        score_trend = clamp(5.0 + (sh_vs_ma20_pct + 2.0) * 1.0, 0.0, 5.0)

    score_overseas = clamp(5.0 + (nasdaq_change_pct / 2.5) * 5.0, 0.0, 10.0)

    total_score = int(round(clamp(score_breadth + score_limits + score_volume + score_trend + score_overseas, 0.0, 100.0)))

    if total_score < 35:
        level = "冰点偏冷"
        action_advice = "建议空仓观望"
        position_hint = "0~1成 / 控风险"
        tone = "cold"
    elif total_score <= 55:
        level = "震荡分化"
        action_advice = "轻仓试错（2~3成）"
        position_hint = "2~3成轻仓"
        tone = "neutral"
    elif total_score <= 75:
        level = "温和偏暖"
        action_advice = "正常参与（半仓左右）"
        position_hint = "4~6成中仓"
        tone = "warm"
    else:
        level = "情绪高涨"
        action_advice = "情绪高涨（忌盲目追高）"
        position_hint = "去弱留强 / 忌追高"
        tone = "hot"

    reasons: List[str] = []
    if down_count >= 3500:
        reasons.append(f"下跌家数达{down_count:,}只，亏钱效应明显，短线承接偏弱")
    elif up_count >= 3200:
        reasons.append(f"上涨家数达{up_count:,}只（涨停{limit_up_count}只），市场赚钱效应较强")
    elif up_count > down_count:
        reasons.append(f"涨多跌少（涨{up_count:,} / 跌{down_count:,}），涨停{limit_up_count}家、跌停{limit_down_count}家")
    else:
        reasons.append(f"个股分化偏弱（涨{up_count:,} / 跌{down_count:,}），跌停{limit_down_count}家需防退潮")

    vol_trillion = total_turnover_yi / 10000.0
    vol_text = f"{vol_trillion:.2f}万亿" if total_turnover_yi >= 10000 else f"{total_turnover_yi:.0f}亿"
    if turnover_diff_yi >= 500:
        reasons.append(f"两市成交{vol_text}，较前日放量{abs(turnover_diff_yi):.0f}亿，增量资金活跃")
    elif turnover_diff_yi <= -500:
        reasons.append(f"两市成交{vol_text}，较前日缩量{abs(turnover_diff_yi):.0f}亿，追高意愿有所降温")
    else:
        reasons.append(f"两市成交{vol_text}（较前日{turnover_diff_yi:+.0f}亿），整体量能维持平稳")

    if above_ma20:
        ma_dir = "且均线向上" if ma20_slope_up else "短线震荡整固"
        reasons.append(f"上证站稳20日均线上方（{sh_vs_ma20_pct:+.2f}%，{ma_dir}），隔夜纳指{nasdaq_change_pct:+.2f}%")
    else:
        reasons.append(f"上证位于20日均线下方（{sh_vs_ma20_pct:+.2f}%）受均线压制，隔夜纳指{nasdaq_change_pct:+.2f}%")

    return {
        "score": total_score,
        "level": level,
        "action_advice": action_advice,
        "position_hint": position_hint,
        "tone": tone,
        "reasons": reasons[:3],
        "up_count": up_count,
        "down_count": down_count,
        "flat_count": flat_count,
        "total_active": total_active,
        "limit_up_count": limit_up_count,
        "limit_down_count": limit_down_count,
        "total_turnover_yi": round(total_turnover_yi, 1),
        "turnover_diff_yi": round(turnover_diff_yi, 1),
        "turnover_diff_pct": round(turnover_diff_pct, 2),
        "sh_close": round(sh_close, 2),
        "sh_ma20": round(sh_ma20, 2),
        "sh_vs_ma20_pct": round(sh_vs_ma20_pct, 2),
        "above_ma20": bool(above_ma20),
        "ma20_slope_up": bool(ma20_slope_up),
        "nasdaq_change_pct": round(nasdaq_change_pct, 2),
        "score_breakdown": {
            "breadth": round(score_breadth, 1),
            "limits": round(score_limits, 1),
            "volume": round(score_volume, 1),
            "trend": round(score_trend, 1),
            "overseas": round(score_overseas, 1),
        },
    }


# ---------------------------------------------------------------------------
# Module 3: Strict Main-Board Short-Term Stock Screener
# ---------------------------------------------------------------------------

def _recent_report_dates() -> List[str]:
    now = now_beijing()
    candidates: List[str] = []
    for year in (now.year, now.year - 1, now.year - 2):
        for mmdd in ("1231", "0930", "0630", "0331"):
            d_str = f"{year}{mmdd}"
            if d_str < now.strftime("%Y%m%d"):
                candidates.append(d_str)
    return candidates[:3]


def fetch_profit_status_sets() -> Tuple[Optional[set], Optional[set]]:
    """
    Attempt to load positive net profit set from akshare financial reports.
    If Eastmoney is unreachable (e.g. GitHub overseas IP), return (None, None)
    and enforce strict PE-TTM > 0 & Dynamic PE > 0 via Tencent qt enrichment.
    """
    for report_date in _recent_report_dates():
        try:
            df = ak.stock_yjbb_em(date=report_date)
            if df is None or len(df) < 3500:
                continue
            code_col = "股票代码" if "股票代码" in df.columns else None
            profit_col = next((c for c in df.columns if "净利润-净利润" in c or c == "净利润"), None)
            if not code_col or not profit_col:
                continue
            profits = pd.to_numeric(df[profit_col], errors="coerce")
            codes = df[code_col].astype(str).str.strip().str.zfill(6)
            valid = profits.notna()
            reported_codes = set(codes[valid].tolist())
            positive_codes = set(codes[valid & (profits > 0)].tolist())
            if len(positive_codes) >= 1500:
                logger.info(
                    "Loaded financial report %s: %d profitable / %d reported",
                    report_date,
                    len(positive_codes),
                    len(reported_codes),
                )
                return positive_codes, reported_codes
        except Exception:
            break  # Fail fast if Eastmoney endpoint is blocked
    logger.info("Using strict PE-TTM > 0 & Dynamic PE > 0 profit filter (Tencent/Sina)")
    return None, None


def fetch_active_industry_rank() -> Tuple[Dict[str, str], Dict[str, int]]:
    """
    Fetch top-performing active A-share industry boards.
    Primary: Sina newSinaHy.php (works cleanly on GitHub Actions overseas servers).
    Fallback: Eastmoney ak.stock_board_industry_name_em.
    """
    code_to_industry: Dict[str, str] = {}
    industry_rank: Dict[str, int] = {}

    # Primary: Sina Finance industry boards
    try:
        hy_raw = http_get_text(
            "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php",
            timeout=12.0,
            encoding="gbk",
            referer="https://finance.sina.com.cn/",
        )
        m = re.search(r"=\s*(\{.*\})", hy_raw)
        if m:
            hy_map = json.loads(m.group(1))
            parsed: List[Tuple[str, str, float]] = []
            for node_key, val in hy_map.items():
                parts = str(val).split(",")
                if len(parts) >= 6:
                    ind_name = parts[1].strip()
                    pct = safe_float(parts[5], -99.0) or -99.0
                    parsed.append((node_key, ind_name, pct))
            parsed.sort(key=lambda x: x[2], reverse=True)

            for rank_idx, (_, ind_name, _) in enumerate(parsed):
                industry_rank[ind_name] = rank_idx + 1

            for node_key, ind_name, _ in parsed[:15]:
                try:
                    cons_url = (
                        "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                        f"Market_Center.getHQNodeData?page=1&num=60&sort=amount&asc=0&node={node_key}"
                    )
                    cons = json.loads(
                        http_get_text(cons_url, timeout=10.0, encoding="utf-8", referer="https://finance.sina.com.cn/")
                    )
                    if isinstance(cons, list):
                        for item in cons:
                            c = str(item.get("code", "")).strip().zfill(6)
                            if c and c not in code_to_industry:
                                code_to_industry[c] = ind_name
                    time.sleep(0.15)
                except Exception:
                    continue
            if code_to_industry:
                logger.info(
                    "Loaded Sina active industries: %d stocks mapped across top 15 industries",
                    len(code_to_industry),
                )
                return code_to_industry, industry_rank
    except Exception as exc:
        logger.warning("Sina active industry fetch failed: %s", exc)

    # Fallback: Eastmoney industry boards
    try:
        board_df = ak.stock_board_industry_name_em()
        if board_df is not None and not board_df.empty and "涨跌幅" in board_df.columns and "板块名称" in board_df.columns:
            board_df = board_df.copy()
            board_df["_pct"] = pd.to_numeric(board_df["涨跌幅"], errors="coerce").fillna(-99.0)
            board_df = board_df.sort_values("_pct", ascending=False).reset_index(drop=True)
            for rank_idx, row in board_df.iterrows():
                industry_rank[str(row["板块名称"]).strip()] = rank_idx + 1
            for ind_name in board_df["板块名称"].head(15).tolist():
                try:
                    cons = ak.stock_board_industry_cons_em(symbol=ind_name)
                    if cons is not None and "代码" in cons.columns:
                        for c in cons["代码"].astype(str).str.strip().str.zfill(6):
                            if c not in code_to_industry:
                                code_to_industry[c] = str(ind_name)
                except Exception:
                    continue
    except Exception as exc:
        logger.debug("Eastmoney industry fallback skipped: %s", exc)

    return code_to_industry, industry_rank


def lookup_stock_industry(code: str, cached_map: Dict[str, str]) -> str:
    # Prefer exact Tencent level-2 industry name for clean display (e.g. 消费电子, 半导体, 电网设备)
    tx_ind = fetch_tx_stock_industry(code)
    if tx_ind:
        cached_map[code] = tx_ind
        return tx_ind
    if code in cached_map and cached_map[code]:
        return cached_map[code]
    try:
        info = ak.stock_individual_info_em(symbol=code)
        if info is not None and not info.empty and "item" in info.columns and "value" in info.columns:
            match = info.loc[info["item"] == "行业", "value"]
            if not match.empty and str(match.iloc[0]).strip() not in ("", "-", "None"):
                ind = str(match.iloc[0]).strip()
                cached_map[code] = ind
                return ind
    except Exception:
        pass
    return "沪深主板"


def filter_base_main_board_universe(
    spot_df: pd.DataFrame,
    profitable_codes: Optional[set],
    reported_codes: Optional[set],
) -> pd.DataFrame:
    """
    Apply strict hard constraints + base quality filter on the full spot snapshot:
      1. Strictly Shanghai & Shenzhen Main Board only (600/601/603/605/000/001/002/003)
      2. Exclude ST/*ST/PT/delisting
      3. Exclude suspended / NaN price
      4. Exclude daily gain > 9.5% (unreachable limit-up) and <= -9.5%
      5. Turnover >= 100M RMB (1亿元)
      6. Total market cap >= 3B RMB (30亿元)
      7. Positive latest net profit
    """
    df = spot_df.copy()
    df["code"] = df["代码"].astype(str).str.strip().str.zfill(6)
    df["name"] = df["名称"].astype(str).str.strip()
    df["price"] = pd.to_numeric(df["最新价"], errors="coerce")
    df["change_pct"] = pd.to_numeric(df["涨跌幅"], errors="coerce")
    df["amount"] = pd.to_numeric(df["成交额"], errors="coerce")
    df["turnover_rate"] = pd.to_numeric(df["换手率"], errors="coerce")
    df["volume_ratio"] = pd.to_numeric(df.get("量比", np.nan), errors="coerce").fillna(1.0)
    df["pe_ttm"] = pd.to_numeric(df.get("市盈率-动态", np.nan), errors="coerce")
    df["total_mv"] = pd.to_numeric(df.get("总市值", np.nan), errors="coerce")

    mask_main = df["code"].map(is_main_board_code)

    upper_name = df["name"].str.upper()
    mask_not_st = ~(
        upper_name.str.contains("ST", na=False)
        | upper_name.str.contains("退", na=False)
        | upper_name.str.contains("PT", na=False)
    )

    mask_quality = (
        df["price"].notna()
        & (df["price"] >= 3.0)
        & df["change_pct"].notna()
        & (df["change_pct"] <= 9.5)
        & (df["change_pct"] > -9.5)
        & df["amount"].notna()
        & (df["amount"] >= 1e8)
        & df["total_mv"].notna()
        & (df["total_mv"] >= 30e8)
        & df["turnover_rate"].notna()
        & (df["turnover_rate"] > 0.2)
    )

    pe_positive = df["pe_ttm"].notna() & (df["pe_ttm"] > 0)
    if profitable_codes is not None and reported_codes is not None:
        in_report = df["code"].isin(reported_codes)
        mask_profit = (in_report & df["code"].isin(profitable_codes)) | (~in_report & pe_positive)
    else:
        mask_profit = pe_positive

    filtered = df[mask_main & mask_not_st & mask_quality & mask_profit].copy()
    logger.info(
        "Base Main-Board Quality Filter: %d -> %d qualified stocks",
        len(df),
        len(filtered),
    )
    return filtered.reset_index(drop=True)


def select_kline_candidates(base_df: pd.DataFrame, active_ind_codes: set) -> pd.DataFrame:
    """
    Stage-1 funnel: select ~230 high-potential Main Board stocks across all 3 strategy profiles
    AND ensure sufficient representation of affordable <=10 RMB stocks (一手 <= ¥1000).
    """
    selected_codes: set = set()

    # Pool A: Pullback candidates (mild daily dip/consolidation, solid liquidity)
    pool_a = base_df[
        (base_df["change_pct"] >= -4.2) & (base_df["change_pct"] <= 2.5)
    ].sort_values("amount", ascending=False).head(70)
    selected_codes.update(pool_a["code"].tolist())

    # Pool B: Volume breakout candidates (strong daily move <= 9.5% + active turnover/liquidity)
    pool_b = base_df[
        (base_df["change_pct"] >= 1.0) & (base_df["change_pct"] <= 9.5)
    ].sort_values(["change_pct", "amount"], ascending=[False, False]).head(75)
    selected_codes.update(pool_b["code"].tolist())

    # Pool C: Mainline momentum candidates (healthy turnover 3%~15%, active industry boost)
    pool_c = base_df[
        (base_df["turnover_rate"] >= 3.0) & (base_df["turnover_rate"] <= 15.0) & (base_df["change_pct"] >= -1.5)
    ].copy()
    pool_c["_ind_boost"] = pool_c["code"].isin(active_ind_codes).astype(int)
    pool_c = pool_c.sort_values(["_ind_boost", "change_pct", "amount"], ascending=[False, False, False]).head(75)
    selected_codes.update(pool_c["code"].tolist())

    # Pool D: Affordable quality main-board stocks (price <= 10.0 RMB -> 一手 <= ¥1000)
    pool_low = base_df[base_df["price"] <= 10.0].sort_values("amount", ascending=False).head(60)
    selected_codes.update(pool_low["code"].tolist())

    candidates = base_df[base_df["code"].isin(selected_codes)].copy()

    # Enrich candidates with Tencent qt.gtimg.cn (only ~3 fast HTTP calls)
    # Gives exact volume_ratio, exact PE-TTM & Dynamic PE (profit double-check), exact total_mv
    tx_syms = [code_to_tx_symbol(c) for c in candidates["code"].tolist()]
    tx_map = fetch_tx_quotes_batch(tx_syms, chunk_size=80)
    if tx_map:
        keep_rows = []
        for _, row in candidates.iterrows():
            c = row["code"]
            q = tx_map.get(c)
            if q:
                # Double-check strict positive latest profit (both TTM & Dynamic PE > 0 when present)
                pe_ttm = q.get("pe_ttm")
                pe_dyn = q.get("pe_dynamic")
                if (pe_ttm is not None and pe_ttm <= 0) or (pe_dyn is not None and pe_dyn <= 0):
                    continue
                if q.get("total_mv") and q["total_mv"] < 30e8:
                    continue
                if q.get("change_pct") is not None and q["change_pct"] > 9.5:
                    continue
                row = row.copy()
                if q.get("volume_ratio") is not None:
                    row["volume_ratio"] = q["volume_ratio"]
                if q.get("total_mv") and q["total_mv"] > 0:
                    row["total_mv"] = q["total_mv"]
                if q.get("price") and q["price"] > 0:
                    row["price"] = q["price"]
            keep_rows.append(row)
        if keep_rows:
            candidates = pd.DataFrame(keep_rows)

    logger.info("Stage-1 K-line candidate pool size (after Tencent enrichment): %d stocks", len(candidates))
    return candidates.reset_index(drop=True)


def _fetch_stock_kline_df(code: str, start_date: str, end_date: str) -> Optional[pd.DataFrame]:
    """Primary: Tencent QFQ K-line (works globally). Fallback: akshare Eastmoney."""
    tx_sym = code_to_tx_symbol(code)
    for attempt in range(2):
        try:
            time.sleep(random.uniform(0.02, 0.06))
            df = fetch_tx_kline(tx_sym, count=95)
            if df is not None and len(df) >= 60:
                return df
        except Exception:
            if attempt == 0:
                time.sleep(0.35)

    # Fallback: akshare Eastmoney
    try:
        hist = ak.stock_zh_a_hist(
            symbol=code,
            period="daily",
            start_date=start_date,
            end_date=end_date,
            adjust="qfq",
        )
        if hist is not None and len(hist) >= 60:
            return pd.DataFrame(
                {
                    "date": pd.to_datetime(hist["日期"]).dt.strftime("%Y-%m-%d"),
                    "open": pd.to_numeric(hist["开盘"], errors="coerce"),
                    "close": pd.to_numeric(hist["收盘"], errors="coerce"),
                    "high": pd.to_numeric(hist["最高"], errors="coerce"),
                    "low": pd.to_numeric(hist["最低"], errors="coerce"),
                    "volume": pd.to_numeric(hist["成交量"], errors="coerce").fillna(0.0),
                }
            ).dropna(subset=["close"]).reset_index(drop=True)
    except Exception:
        pass
    return None


def _fetch_single_stock_metrics(
    row: Dict[str, Any],
    start_date: str,
    end_date: str,
    code_to_industry: Dict[str, str],
    industry_rank: Dict[str, int],
) -> Optional[Dict[str, Any]]:
    code = row["code"]
    try:
        hist = _fetch_stock_kline_df(code, start_date, end_date)
        if hist is None or len(hist) < 60:
            # Listed < 60 trading days -> strictly exclude!
            return None

        closes = hist["close"].astype(float).values
        highs = hist["high"].astype(float).values
        lows = hist["low"].astype(float).values
        vols = hist["volume"].fillna(0.0).astype(float).values

        if len(closes) < 60:
            return None

        latest_close = float(closes[-1])
        prev_close = float(closes[-2])
        if latest_close <= 0 or prev_close <= 0:
            return None

        hist_chg_1d = (latest_close - prev_close) / prev_close * 100.0
        spot_chg_1d = float(row["change_pct"])
        if hist_chg_1d > 9.5 or spot_chg_1d > 9.5:
            return None

        # Exclude one-word limit-up boards
        if len(highs) > 0 and len(lows) > 0 and float(highs[-1]) == float(lows[-1]) and hist_chg_1d > 5.0:
            return None

        # Moving averages
        ma5 = float(np.mean(closes[-5:]))
        ma10 = float(np.mean(closes[-10:]))
        ma20 = float(np.mean(closes[-20:]))
        ma20_prev5 = float(np.mean(closes[-25:-5]))
        ma60 = float(np.mean(closes[-60:]))

        ma20_slope_pct = ((ma20 - ma20_prev5) / ma20_prev5) * 100.0 if ma20_prev5 > 0 else 0.0
        bias20_pct = ((latest_close - ma20) / ma20) * 100.0 if ma20 > 0 else 0.0
        above_ma20 = latest_close > ma20
        ma20_up = ma20 > ma20_prev5

        # Consecutive down days check
        consec_down = 0
        for idx_back in range(len(closes) - 1, max(len(closes) - 6, 0), -1):
            if closes[idx_back] < closes[idx_back - 1]:
                consec_down += 1
            else:
                break

        # Multi-day returns
        chg_3d = ((latest_close - float(closes[-4])) / float(closes[-4])) * 100.0
        week_chg = ((latest_close - float(closes[-6])) / float(closes[-6])) * 100.0
        chg_20d = ((latest_close - float(closes[-21])) / float(closes[-21])) * 100.0

        # Volume metrics
        vol_3d_avg = float(np.mean(vols[-3:]))
        vol_5d_avg = float(np.mean(vols[-5:]))
        vol_10d_avg = float(np.mean(vols[-10:]))
        vol_20d_avg = float(np.mean(vols[-20:]))
        vol_shrink_ratio = vol_3d_avg / vol_10d_avg if vol_10d_avg > 0 else 1.0
        vol_expand_5_20 = vol_5d_avg / vol_20d_avg if vol_20d_avg > 0 else 1.0
        vol_today_vs_5 = float(vols[-1]) / vol_5d_avg if vol_5d_avg > 0 else 1.0
        spot_vr = safe_float(row.get("volume_ratio"), 1.0) or 1.0
        effective_vol_ratio = max(spot_vr, vol_expand_5_20, vol_today_vs_5)

        # 20-day range high (prior 20 trading days excluding today)
        prior_20_high = float(np.max(highs[-21:-1]))
        prior_20_close_high = float(np.max(closes[-21:-1]))
        dist_to_20_high_pct = (
            ((latest_close - prior_20_close_high) / prior_20_close_high) * 100.0
            if prior_20_close_high > 0
            else -10.0
        )
        breaks_20_range = latest_close >= prior_20_close_high * 0.995 or latest_close >= prior_20_high * 0.985

        sparkline = [round(float(x), 2) for x in closes[-10:]]
        market_code, board_label, em_market = get_board_info(code)
        industry = code_to_industry.get(code, "")
        ind_rank = industry_rank.get(industry, 999)

        price_val = round(latest_close, 2)
        return {
            "code": code,
            "name": str(row["name"]),
            "market": market_code,
            "eastmoney_market": em_market,
            "board": board_label,
            "industry": industry,
            "ind_rank": ind_rank,
            "price": price_val,
            "lot_price": int(round(price_val * 100)),
            "change_pct": round(spot_chg_1d, 2),
            "week_change_pct": round(week_chg, 2),
            "chg_3d": round(chg_3d, 2),
            "chg_20d": round(chg_20d, 2),
            "turnover_rate": round(float(row["turnover_rate"]), 2),
            "volume_ratio": round(effective_vol_ratio, 2),
            "vol_shrink_ratio": round(vol_shrink_ratio, 2),
            "vol_expand_5_20": round(vol_expand_5_20, 2),
            "amount_yi": round(float(row["amount"]) / 1e8, 2),
            "market_cap_yi": round(float(row["total_mv"]) / 1e8, 1),
            "pe_ttm": round(float(safe_float(row.get("pe_ttm"), 0.0) or 0.0), 1),
            "ma5": round(ma5, 2),
            "ma10": round(ma10, 2),
            "ma20": round(ma20, 2),
            "ma60": round(ma60, 2),
            "bias20_pct": round(bias20_pct, 2),
            "consec_down": consec_down,
            "above_ma20": above_ma20,
            "ma20_up": ma20_up,
            "ma20_slope_pct": ma20_slope_pct,
            "above_ma10": latest_close >= ma10 * 0.995,
            "bullish_ma": (latest_close > ma20) and (ma10 >= ma20 * 0.995) and ma20_up,
            "breaks_20_range": breaks_20_range,
            "dist_to_20_high_pct": dist_to_20_high_pct,
            "sparkline": sparkline,
        }
    except Exception:
        return None


def compute_recommend_and_risk(
    m: Dict[str, Any],
    strategy_key: str,
    strategy_fit_score: float,
    sentiment_score: int,
) -> Dict[str, Any]:
    """
    Transparent 0~100 Recommendation Index + Downside Risk Assessment.
    Balances trend strength, volume-price health, overbought BIAS20 risk-reward,
    liquidity/valuation safety, and overall market sentiment tailwind.
    """
    # 1. Trend Structure (0~30)
    trend_pts = 8.0
    if m["above_ma20"]:
        trend_pts += 8.0
    if m["ma20_up"]:
        trend_pts += 6.0
    if m["above_ma10"]:
        trend_pts += 5.0
    if m["price"] > m["ma60"]:
        trend_pts += 3.0

    # 2. Volume-Price & Strategy Fit (0~25)
    fit_norm = clamp((strategy_fit_score - 45.0) / 50.0, 0.0, 1.0) * 18.0
    turn = float(m["turnover_rate"])
    if 2.0 <= turn <= 12.0:
        turn_pts = 7.0
    elif 1.0 <= turn <= 16.0:
        turn_pts = 4.5
    elif turn > 22.0:
        turn_pts = -6.0  # Heavy penalty for ultra-high speculative turnover
    elif turn > 16.0:
        turn_pts = 0.0
    else:
        turn_pts = 2.5
    vp_pts = clamp(fit_norm + turn_pts, 0.0, 25.0)

    # 3. Position & Overbought Risk-Reward (0~25)
    bias20 = float(m["bias20_pct"])
    wk = float(m["week_change_pct"])
    if 0.0 <= bias20 <= 8.0:
        bias_pts = 16.0
    elif -2.0 <= bias20 < 0.0:
        bias_pts = 10.0
    elif 8.0 < bias20 <= 13.0:
        bias_pts = 11.0
    elif 13.0 < bias20 <= 18.0:
        bias_pts = 5.0
    elif bias20 > 18.0:
        bias_pts = 0.0  # Severely overbought
    else:
        bias_pts = 3.0

    if 0.0 <= wk <= 12.0:
        wk_pts = 9.0
    elif -3.0 <= wk < 0.0:
        wk_pts = 6.0
    elif 12.0 < wk <= 18.0:
        wk_pts = 4.0
    else:
        wk_pts = 0.0
    pos_pts = clamp(bias_pts + wk_pts, 0.0, 25.0)

    # 4. Liquidity & Valuation Safety (0~10)
    liq_pts = 5.0 if m["amount_yi"] >= 5.0 else (3.5 if m["amount_yi"] >= 2.0 else 2.0)
    pe = float(m.get("pe_ttm") or 0.0)
    pe_pts = 5.0 if (0 < pe <= 60) else (3.0 if (60 < pe <= 150) else 1.5)
    safe_pts = liq_pts + pe_pts

    # 5. Market Sentiment Tailwind (0~10)
    mkt_pts = clamp(sentiment_score / 10.0, 0.0, 10.0)

    raw_total = trend_pts + vp_pts + pos_pts + safe_pts + mkt_pts

    # Extra risk flags & deductions
    risk_notes: List[str] = []
    risk_points = 0

    if bias20 > 15.0:
        risk_notes.append(f"偏离20日线+{bias20:.1f}%，短线超买谨防回调")
        risk_points += 25
        raw_total -= 8.0
    if turn > 18.0:
        risk_notes.append(f"换手率偏高({turn:.1f}%)，注意资金分歧")
        risk_points += 30
        raw_total -= 9.0
    if wk > 18.0:
        risk_notes.append(f"近5日大涨+{wk:.1f}%，忌盲目追高")
        risk_points += 20
        raw_total -= 6.0
    if not m["above_ma20"]:
        risk_notes.append("暂处20日均线下方，上方存在均线压制")
        risk_points += 35
        raw_total -= 10.0
    if m["change_pct"] <= -4.0:
        risk_notes.append(f"当日跌幅较大({m['change_pct']:.1f}%)，观察止跌企稳")
        risk_points += 25
        raw_total -= 6.0

    rec_score = int(round(clamp(raw_total, 15.0, 96.0)))

    if rec_score >= 80:
        rec_label = "强烈关注"
    elif rec_score >= 68:
        rec_label = "值得关注"
    elif rec_score >= 55:
        rec_label = "谨慎观察"
    else:
        rec_label = "暂不建议"

    risk_level = "high" if risk_points >= 45 else ("medium" if risk_points >= 20 else "low")
    return {
        "recommend_score": rec_score,
        "recommend_label": rec_label,
        "risk_level": risk_level,
        "risk_notes": risk_notes[:2],
        "support_price": round(float(m["ma10"]), 2),
        "ma20": round(float(m["ma20"]), 2),
        "bias20_pct": round(bias20, 2),
    }


def _finalize_stock_output(
    item: Dict[str, Any],
    tags: List[str],
    strategy_score: float,
    rec_info: Dict[str, Any],
    cached_ind: Dict[str, str],
) -> Dict[str, Any]:
    industry = lookup_stock_industry(item["code"], cached_ind)
    return {
        "code": item["code"],
        "name": item["name"],
        "market": item["market"],
        "eastmoney_market": item["eastmoney_market"],
        "board": item["board"],
        "industry": industry,
        "price": item["price"],
        "lot_price": item["lot_price"],
        "change_pct": item["change_pct"],
        "week_change_pct": item["week_change_pct"],
        "turnover_rate": item["turnover_rate"],
        "volume_ratio": item["volume_ratio"],
        "amount_yi": item["amount_yi"],
        "market_cap_yi": item["market_cap_yi"],
        "pe_ttm": item.get("pe_ttm", 0.0),
        "ma10": item["ma10"],
        "ma20": item["ma20"],
        "bias20_pct": rec_info["bias20_pct"],
        "support_price": rec_info["support_price"],
        "recommend_score": rec_info["recommend_score"],
        "recommend_label": rec_info["recommend_label"],
        "risk_level": rec_info["risk_level"],
        "risk_notes": rec_info["risk_notes"],
        "tags": tags[:3],
        "sparkline": item["sparkline"],
        "score": round(strategy_score, 1),
    }


def build_three_strategies(
    spot_df: pd.DataFrame,
    code_to_industry: Dict[str, str],
    industry_rank: Dict[str, int],
    sentiment_score: int = 60,
) -> Dict[str, Dict[str, Any]]:
    profitable_codes, reported_codes = fetch_profit_status_sets()
    base_df = filter_base_main_board_universe(spot_df, profitable_codes, reported_codes)
    if base_df.empty:
        raise RuntimeError("No stocks survived base Main-Board quality filter")

    candidates_df = select_kline_candidates(base_df, set(code_to_industry.keys()))

    end_date = now_beijing().strftime("%Y%m%d")
    start_date = (now_beijing() - timedelta(days=135)).strftime("%Y%m%d")

    enriched: List[Dict[str, Any]] = []
    rows = candidates_df.to_dict("records")
    with ThreadPoolExecutor(max_workers=6) as executor:
        futures = [
            executor.submit(_fetch_single_stock_metrics, r, start_date, end_date, code_to_industry, industry_rank)
            for r in rows
        ]
        for fut in as_completed(futures):
            res = fut.result()
            if res is not None:
                enriched.append(res)

    logger.info("Successfully computed K-line metrics for %d qualified Main-Board stocks", len(enriched))
    if len(enriched) < 8:
        raise RuntimeError(f"Too few Main-Board stocks with valid K-lines: {len(enriched)}")

    target_count = 10  # Top 8~12 stocks per strategy

    # Strategy A: 趋势回踩 (Trend Pullback) — enforce healthy turnover <=15% (avoid crowded distribution)
    def score_trend_pullback(m: Dict[str, Any]) -> Tuple[int, float, List[str]]:
        strict = (
            m["bullish_ma"]
            and m["above_ma10"]
            and (-4.5 <= m["chg_3d"] <= 2.0)
            and (-3.8 <= m["change_pct"] <= 3.0)
            and (m["vol_shrink_ratio"] <= 0.98)
            and (m["week_change_pct"] <= 13.0)
            and (m["turnover_rate"] <= 15.0)
            and (m["bias20_pct"] <= 12.0)
        )
        relaxed = (
            m["above_ma20"]
            and (-5.5 <= m["chg_3d"] <= 3.5)
            and (-4.5 <= m["change_pct"] <= 4.0)
            and (m["turnover_rate"] <= 18.0)
        )
        tier = 2 if strict else (1 if relaxed else 0)
        ma10_dist = abs((m["price"] - m["ma10"]) / m["ma10"] * 100.0) if m["ma10"] else 5.0
        turn_penalty = max(0.0, (m["turnover_rate"] - 14.0) * 1.5)
        score = (
            50.0
            + clamp(m["ma20_slope_pct"] * 4.5, -8.0, 18.0)
            + clamp((1.05 - m["vol_shrink_ratio"]) * 28.0, -5.0, 14.0)
            + clamp(10.0 - ma10_dist * 2.2, 0.0, 10.0)
            + (6.0 if m["above_ma10"] else 0.0)
            + (4.0 if m["price"] > m["ma60"] else 0.0)
            - turn_penalty
        )
        tags = ["站上20日线"]
        if m["vol_shrink_ratio"] < 0.95:
            tags.append("缩量回踩")
        elif m["above_ma10"]:
            tags.append("回踩10日线")
        else:
            tags.append("均线多头")
        tags.append("净利为正")
        return tier, score, tags

    # Strategy B: 放量启动 (Volume Breakout) — avoid peak chasing & extreme turnover
    def score_volume_breakout(m: Dict[str, Any]) -> Tuple[int, float, List[str]]:
        strict = (
            m["volume_ratio"] > 1.3
            and m["breaks_20_range"]
            and (1.0 <= m["change_pct"] <= 9.5)
            and (m["week_change_pct"] <= 16.0)
            and (m["turnover_rate"] <= 20.0)
            and (m["bias20_pct"] <= 14.0)
            and m["above_ma20"]
        )
        relaxed = (
            m["volume_ratio"] >= 1.15
            and m["dist_to_20_high_pct"] >= -4.5
            and (0.5 <= m["change_pct"] <= 9.5)
            and (m["week_change_pct"] <= 20.0)
            and (m["turnover_rate"] <= 22.0)
        )
        tier = 2 if strict else (1 if relaxed else 0)
        overheat_pen = max(0.0, (m["bias20_pct"] - 12.0) * 1.8)
        score = (
            48.0
            + clamp((m["volume_ratio"] - 1.0) * 16.0, 0.0, 22.0)
            + clamp((m["dist_to_20_high_pct"] + 3.0) * 3.5, 0.0, 16.0)
            + clamp(m["change_pct"] * 1.8, 0.0, 11.0)
            + (4.0 if m["above_ma20"] and m["ma20_up"] else 0.0)
            - overheat_pen
        )
        tags = ["温和放量" if m["volume_ratio"] <= 2.8 else "放量突破"]
        tags.append("突破20日高" if m["breaks_20_range"] else "临近前高")
        tags.append("净利为正")
        return tier, score, tags

    # Strategy C: 主线动量 (Mainline Momentum) — cap 5d surge <=20% to avoid exhausted parabolic tops
    def score_mainline_momentum(m: Dict[str, Any]) -> Tuple[int, float, List[str]]:
        strict = (
            (3.0 <= m["turnover_rate"] <= 15.0)
            and (2.0 <= m["week_change_pct"] <= 20.0)
            and (m["bias20_pct"] <= 15.0)
            and m["above_ma20"]
            and (-2.5 <= m["change_pct"] <= 9.5)
        )
        relaxed = (
            (2.2 <= m["turnover_rate"] <= 17.0)
            and (0.0 <= m["week_change_pct"] <= 24.0)
            and (m["change_pct"] <= 9.5)
        )
        tier = 2 if strict else (1 if relaxed else 0)
        ind_bonus = 14.0 if m["ind_rank"] <= 8 else (8.0 if m["ind_rank"] <= 15 else 0.0)
        liq_bonus = clamp(math.log10(max(m["amount_yi"], 1.0)) * 7.0, 0.0, 14.0)
        overheat_pen = max(0.0, (m["bias20_pct"] - 13.0) * 2.0)
        score = (
            42.0
            + clamp(m["week_change_pct"] * 1.9, -6.0, 24.0)
            + ind_bonus
            + liq_bonus
            + (6.0 if 4.0 <= m["turnover_rate"] <= 12.0 else 2.0)
            - overheat_pen
        )
        tags = ["主线活跃" if m["ind_rank"] <= 15 else "资金活跃"]
        tags.append("换手健康" if 3.0 <= m["turnover_rate"] <= 15.0 else "交投活跃")
        tags.append("净利为正")
        return tier, score, tags

    scorers = {
        "trend_pullback": score_trend_pullback,
        "volume_breakout": score_volume_breakout,
        "mainline_momentum": score_mainline_momentum,
    }

    strategies_output: Dict[str, Dict[str, Any]] = {}
    for key, scorer in scorers.items():
        ranked = []
        for m in enriched:
            tier, sc, tags = scorer(m)
            rec_info = compute_recommend_and_risk(m, key, sc, sentiment_score)
            ranked.append((tier, rec_info["recommend_score"], sc, tags, rec_info, m))
        ranked.sort(key=lambda x: (x[0], x[1], x[2]), reverse=True)

        picked_items: List[Dict[str, Any]] = []
        for tier, _, sc, tags, rec_info, m in ranked[:target_count]:
            picked_items.append(_finalize_stock_output(m, tags, sc, rec_info, code_to_industry))

        # Sort final picks cleanly by recommend_score descending
        picked_items.sort(key=lambda s: (s["recommend_score"], s["score"]), reverse=True)

        meta = STRATEGY_META[key]
        strategies_output[key] = {
            "key": meta["key"],
            "name": meta["name"],
            "short_name": meta["short_name"],
            "description": meta["description"],
            "count": len(picked_items),
            "stocks": picked_items,
        }
        logger.info(
            "Strategy %-18s: selected %d Main-Board stocks (top rec=%d, low-price<=10=%d)",
            meta["name"],
            len(picked_items),
            picked_items[0]["recommend_score"] if picked_items else 0,
            sum(1 for s in picked_items if s["price"] <= 10.0),
        )

    return strategies_output


# ---------------------------------------------------------------------------
# Module 4: Historical Recommendation Ledger & 5-Day Backtest (history.json)
# ---------------------------------------------------------------------------

def update_history_and_backtest(
    prev_history: Optional[Dict[str, Any]],
    strategies: Dict[str, Dict[str, Any]],
    spot_df: Optional[pd.DataFrame],
    a_share_trade_date: str,
    update_date: str,
    updated_at: str,
) -> Dict[str, Any]:
    latest_prices: Dict[str, float] = {}
    if spot_df is not None and not spot_df.empty:
        for _, row in spot_df.iterrows():
            c = str(row.get("代码", "")).strip().zfill(6)
            p = safe_float(row.get("最新价"))
            if p and p > 0:
                latest_prices[c] = round(p, 2)

    for strat in strategies.values():
        for s in strat.get("stocks", []):
            latest_prices.setdefault(s["code"], float(s["price"]))

    records: List[Dict[str, Any]] = []
    if prev_history and isinstance(prev_history.get("records"), list):
        records = [r for r in prev_history["records"] if isinstance(r, dict) and r.get("trade_date")]

    today_picks: Dict[str, List[Dict[str, Any]]] = {}
    for key, strat in strategies.items():
        today_picks[key] = [
            {
                "code": s["code"],
                "name": s["name"],
                "board": s["board"],
                "industry": s["industry"],
                "eastmoney_market": s["eastmoney_market"],
                "rec_price": s["price"],
                "latest_price": s["price"],
                "return_pct": 0.0,
            }
            for s in strat.get("stocks", [])
        ]

    today_record = {
        "trade_date": a_share_trade_date,
        "update_date": update_date,
        "picks": today_picks,
    }

    records = [r for r in records if r.get("trade_date") != a_share_trade_date]
    records.append(today_record)
    records.sort(key=lambda r: str(r.get("trade_date", "")), reverse=True)
    records = records[:15]

    for rec in records:
        picks_map = rec.get("picks", {})
        if not isinstance(picks_map, dict):
            continue
        for _, items in picks_map.items():
            if not isinstance(items, list):
                continue
            for item in items:
                code = str(item.get("code", "")).zfill(6)
                rec_price = safe_float(item.get("rec_price"), 0.0) or 0.0
                cur_price = latest_prices.get(code)
                if cur_price and rec_price > 0:
                    item["latest_price"] = round(cur_price, 2)
                    item["return_pct"] = round((cur_price - rec_price) / rec_price * 100.0, 2)

    past_records = [r for r in records if r.get("trade_date") < a_share_trade_date][:5]
    eval_dates = [r["trade_date"] for r in past_records]

    strategy_summary: Dict[str, Dict[str, Any]] = {}
    overall_returns: List[float] = []

    for key, meta in STRATEGY_META.items():
        strat_returns: List[float] = []
        best_pick: Optional[Dict[str, Any]] = None

        for rec in past_records:
            for item in rec.get("picks", {}).get(key, []):
                ret = safe_float(item.get("return_pct"))
                if ret is None:
                    continue
                strat_returns.append(ret)
                overall_returns.append(ret)
                if best_pick is None or ret > best_pick["return_pct"]:
                    best_pick = {
                        "code": item["code"],
                        "name": item["name"],
                        "trade_date": rec["trade_date"],
                        "return_pct": round(ret, 2),
                    }

        total_n = len(strat_returns)
        win_n = sum(1 for r in strat_returns if r > 0)
        win_rate = round((win_n / total_n) * 100.0, 1) if total_n > 0 else None
        avg_ret = round(float(np.mean(strat_returns)), 2) if total_n > 0 else None

        strategy_summary[key] = {
            "key": key,
            "name": meta["name"],
            "evaluated_days": len(past_records),
            "total_count": total_n,
            "win_count": win_n,
            "win_rate": win_rate,
            "avg_return_pct": avg_ret,
            "best_pick": best_pick,
        }

    overall_total = len(overall_returns)
    overall_wins = sum(1 for r in overall_returns if r > 0)

    return {
        "updated_at": updated_at,
        "a_share_trade_date": a_share_trade_date,
        "lookback_days": 5,
        "evaluated_dates": eval_dates,
        "summary": {
            "overall": {
                "total_count": overall_total,
                "win_count": overall_wins,
                "win_rate": round((overall_wins / overall_total) * 100.0, 1) if overall_total > 0 else None,
                "avg_return_pct": round(float(np.mean(overall_returns)), 2) if overall_total > 0 else None,
            },
            "strategies": strategy_summary,
        },
        "records": records,
    }


def build_market_index_payload(
    spot_df: pd.DataFrame,
    a_share_trade_date: str,
    updated_at: str,
) -> Dict[str, Any]:
    """
    Build a compact full A-share lookup index (data/market_index.json) so the static frontend can:
      1. Search any A-share by Chinese name or 6-digit code with instant autocomplete
      2. Sync latest prices & downside risk alerts for all watchlisted stocks (even off-list ones)
    Row schema: [code, name, price, chg_pct, turnover_rate, amount_yi, pe, market_cap_yi, is_main_board]
    """
    rows: List[List[Any]] = []
    for _, r in spot_df.iterrows():
        code = str(r.get("代码", "")).strip().zfill(6)
        name = str(r.get("名称", "")).strip()
        price = safe_float(r.get("最新价"))
        if not code or not name or price is None or price <= 0:
            continue
        chg = round(safe_float(r.get("涨跌幅"), 0.0) or 0.0, 2)
        turn = round(safe_float(r.get("换手率"), 0.0) or 0.0, 2)
        amt_yi = round((safe_float(r.get("成交额"), 0.0) or 0.0) / 1e8, 2)
        pe = round(safe_float(r.get("市盈率-动态"), 0.0) or 0.0, 1)
        mv_yi = round((safe_float(r.get("总市值"), 0.0) or 0.0) / 1e8, 1)
        mb = 1 if is_main_board_code(code) else 0
        rows.append([code, name, round(price, 2), chg, turn, amt_yi, pe, mv_yi, mb])

    return {
        "trade_date": a_share_trade_date,
        "updated_at": updated_at,
        "count": len(rows),
        "fields": ["code", "name", "price", "chg", "turn", "amt_yi", "pe", "mv_yi", "mb"],
        "stocks": rows,
    }


def atomic_write_compact_json(path: Path, payload: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with tmp_path.open("w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp_path, path)
    logger.info("Saved compact %s (%d bytes)", path, path.stat().st_size)


# ---------------------------------------------------------------------------
# Main Orchestrator
# ---------------------------------------------------------------------------

def main() -> None:
    now_bj = now_beijing()
    updated_at = now_bj.strftime("%Y-%m-%d %H:%M")
    update_date = now_bj.strftime("%Y-%m-%d")

    logger.info("=== Starting Daily Morning Brief Update (%s CST) ===", updated_at)

    prev_latest = load_json_safe(LATEST_PATH)
    prev_history = load_json_safe(HISTORY_PATH)

    # Backup cron deduplication: skip redundant run if primary 07:37 cron already succeeded today
    if (
        os.environ.get("SKIP_IF_TODAY_SUCCESS", "").lower() == "true"
        and prev_latest
        and prev_latest.get("update_date") == update_date
        and prev_latest.get("status") == "success"
    ):
        logger.info(
            "Backup cron skipped: today (%s) already updated cleanly at %s.",
            update_date,
            prev_latest.get("updated_at"),
        )
        return

    warnings: List[str] = []
    module_status: Dict[str, str] = {}

    # 1. Fetch 8 Core Market Indices
    indices, raw_index_dfs, idx_warnings = fetch_all_indices(prev_latest)
    warnings.extend(idx_warnings)
    module_status["indices"] = "partial" if idx_warnings else "success"

    sh_idx = next((x for x in indices if x.get("id") == "sh"), None)
    a_share_trade_date = (
        sh_idx["trade_date"]
        if sh_idx and sh_idx.get("trade_date")
        else (prev_latest.get("a_share_trade_date") if prev_latest else update_date)
    )

    # 2. Fetch full A-share spot snapshot (Sina -> Tencent batch -> Eastmoney)
    spot_df: Optional[pd.DataFrame] = None
    try:
        spot_df, spot_source = fetch_a_share_spot()
        logger.info("Using A-share spot source: %s (%d rows)", spot_source, len(spot_df))
    except Exception as exc:
        logger.error("Full A-share spot fetch failed: %s", exc)
        warnings.append("A股全市场快照抓取失败，情绪与选股模块沿用上一版缓存")

    # 3. Market Sentiment Thermometer
    sentiment: Optional[Dict[str, Any]] = None
    if spot_df is not None:
        try:
            sentiment = compute_market_sentiment(
                spot_df=spot_df,
                raw_index_dfs=raw_index_dfs,
                indices_list=indices,
                a_share_trade_date=a_share_trade_date,
                prev_latest=prev_latest,
            )
            module_status["sentiment"] = "success"
            logger.info(
                "Sentiment Score: %d (%s) -> %s",
                sentiment["score"],
                sentiment["level"],
                sentiment["action_advice"],
            )
        except Exception as exc:
            logger.error("Sentiment computation failed: %s", exc)
            warnings.append("大盘情绪计算异常，已保留上一版数据")

    if sentiment is None:
        if prev_latest and isinstance(prev_latest.get("sentiment"), dict):
            sentiment = prev_latest["sentiment"]
            module_status["sentiment"] = "cached"
        else:
            raise RuntimeError("Sentiment failed and no previous cache exists.")

    # 4. Strict Main-Board 3-Strategy Screener
    strategies: Optional[Dict[str, Dict[str, Any]]] = None
    if spot_df is not None:
        try:
            code_to_industry, industry_rank = fetch_active_industry_rank()
            strategies = build_three_strategies(
                spot_df=spot_df,
                code_to_industry=code_to_industry,
                industry_rank=industry_rank,
                sentiment_score=int(sentiment.get("score", 60)) if sentiment else 60,
            )
            module_status["strategies"] = "success"
        except Exception as exc:
            logger.error("Strategy screening failed: %s", exc)
            warnings.append("短线选股模块抓取受限，已保留上一版策略列表")

    if strategies is None:
        if prev_latest and isinstance(prev_latest.get("strategies"), dict):
            strategies = prev_latest["strategies"]
            module_status["strategies"] = "cached"
        else:
            raise RuntimeError("Strategy screening failed and no previous cache exists.")

    # 5. Update History Ledger & 5-Day Win-Rate Backtest
    history_payload = update_history_and_backtest(
        prev_history=prev_history,
        strategies=strategies,
        spot_df=spot_df,
        a_share_trade_date=a_share_trade_date,
        update_date=update_date,
        updated_at=updated_at,
    )

    overall_status = "success" if not warnings else "partial"

    latest_payload = {
        "updated_at": updated_at,
        "update_date": update_date,
        "a_share_trade_date": a_share_trade_date,
        "status": overall_status,
        "module_status": module_status,
        "warnings": warnings,
        "universe_rule": "仅限沪深主板（600/601/603/605/000/001/002/003），已剔除ST/亏损/微盘/低流动性/涨停股",
        "indices": indices,
        "sentiment": sentiment,
        "strategies": strategies,
    }

    atomic_write_json(LATEST_PATH, latest_payload)
    atomic_write_json(HISTORY_PATH, history_payload)
    if spot_df is not None and not spot_df.empty:
        market_index_payload = build_market_index_payload(spot_df, a_share_trade_date, updated_at)
        atomic_write_compact_json(MARKET_INDEX_PATH, market_index_payload)
    logger.info("=== Update Finished (status=%s, warnings=%d) ===", overall_status, len(warnings))


if __name__ == "__main__":
    main()
