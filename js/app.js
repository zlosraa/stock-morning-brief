/**
 * 早盘短线看板 · Native ES6 Frontend Controller
 * Features:
 *  - Beijing-time freshness verification
 *  - 8 Core Indices (strict CN red-up vs US green-up)
 *  - Market Sentiment Gauge & Action Advice
 *  - Pure Main-Board 3-Strategy Screener with 0~100 Recommend Index & SVG Sparklines
 *  - Any-Stock Search & Quant Diagnosis (market_index.json + live Tencent JSONP K-line)
 *  - Watchlist Multi-Factor Downside Risk Warning System
 *  - 5-Day Historical Backtest Review
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    THEME: 'stock_brief_theme',
    FAVORITES: 'stock_brief_favorites_v1',
    GH_PAT: 'stock_brief_gh_pat_v1',
  };

  function detectGithubRepo() {
    const fallback = { owner: 'zlosraa', repo: 'stock-morning-brief', branch: 'main', workflow: 'daily_update.yml' };
    try {
      const host = window.location.hostname || '';
      const pathParts = (window.location.pathname || '').split('/').filter(Boolean);
      if (host.endsWith('.github.io') && pathParts.length >= 1) {
        return {
          owner: host.replace('.github.io', ''),
          repo: pathParts[0],
          branch: 'main',
          workflow: 'daily_update.yml',
        };
      }
    } catch (_) {}
    return fallback;
  }

  const GITHUB_REPO = detectGithubRepo();

  const INDEX_TX_MAP = {
    sh: 'sh000001',
    sz: 'sz399001',
    cyb: 'sz399006',
    hs300: 'sh000300',
    hsi: 'hkHSI',
    ixic: 'usIXIC',
    spx: 'usINX',
    dji: 'usDJI',
  };

  const STRATEGY_ORDER = ['trend_pullback', 'volume_breakout', 'mainline_momentum'];
  const STRATEGY_LABELS = {
    trend_pullback: '趋势回踩',
    volume_breakout: '放量启动',
    mainline_momentum: '主线动量',
  };

  const MAIN_BOARD_PREFIXES = ['600', '601', '603', '605', '000', '001', '002', '003'];

  const PRICE_BUCKETS = [
    { key: 'under10', label: '10元以下', groupTitle: '10元以下（一手 ≤ ¥1000）', match: (p) => p <= 10 },
    { key: '10to20', label: '10~20元', groupTitle: '10 ~ 20元', match: (p) => p > 10 && p <= 20 },
    { key: '20to50', label: '20~50元', groupTitle: '20 ~ 50元', match: (p) => p > 20 && p <= 50 },
    { key: 'over50', label: '50元以上', groupTitle: '50元以上', match: (p) => p > 50 },
  ];

  const state = {
    activeTab: 'overview',
    activeStrategy: 'trend_pullback',
    onlyLotUnder1000: false,
    priceFilter: 'all',
    sortBy: 'default',
    groupByPrice: false,
    historyStrategyFilter: 'all',
    latestData: null,
    historyData: null,
    marketList: [],
    marketByCode: {},
    favorites: {},
    stockIndexByCode: {},
    liveDataCache: {},     // { [code]: { klineBars, quote, fetchedAt, source } }
    scanningWatchlist: false,
    isRefreshingLive: false,
    liveRefreshedAt: null,
    cloudPolling: false,
    cloudPollTimer: null,
    currentDiagCode: null,
    usedFileFallback: false,
    toastTimer: null,
    jsonpSeq: 0,
  };

  // -------------------------------------------------------------------------
  // Utilities: Escaping, Formatting, Beijing Date, Semantic Colors
  // -------------------------------------------------------------------------

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function clamp(val, lo, hi) {
    return Math.max(lo, Math.min(hi, val));
  }

  function isMainBoardCode(code) {
    const c = String(code || '').trim().padStart(6, '0');
    return /^\d{6}$/.test(c) && MAIN_BOARD_PREFIXES.some((p) => c.startsWith(p));
  }

  function getBoardLabel(code) {
    const c = String(code || '').trim().padStart(6, '0');
    if (/^(600|601|603|605)/.test(c)) return '沪市主板';
    if (/^(000|001|002|003)/.test(c)) return '深市主板';
    if (/^(300|301)/.test(c)) return '创业板';
    if (c.startsWith('688')) return '科创板';
    if (/^(4|8|92)/.test(c)) return '北交所';
    return 'A股';
  }

  function codeToTxSymbol(code) {
    const c = String(code || '').trim().padStart(6, '0');
    if (c.startsWith('6') || c.startsWith('9')) return `sh${c}`;
    if (c.startsWith('4') || c.startsWith('8')) return `bj${c}`;
    return `sz${c}`;
  }

  function getBeijingTodayStr() {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch (_) {}
    const bj = new Date(Date.now() + 8 * 3600 * 1000);
    const y = bj.getUTCFullYear();
    const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
    const d = String(bj.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function getBeijingNowStr() {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(new Date());
      const get = (t) => parts.find((p) => p.type === t)?.value || '00';
      return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
    } catch (_) {}
    const bj = new Date(Date.now() + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}`;
  }

  function formatShortDateTime(updatedAt) {
    if (!updatedAt) return '--';
    const match = String(updatedAt).match(/^\d{4}-(\d{2}-\d{2}\s+\d{2}:\d{2})/);
    return match ? match[1] : String(updatedAt);
  }

  function formatShortDate(dateStr) {
    if (!dateStr) return '--';
    const match = String(dateStr).match(/^\d{4}-(\d{2}-\d{2})/);
    return match ? match[1] : String(dateStr);
  }

  function formatNumber(val, decimals = 2) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '--';
    return n.toLocaleString('zh-CN', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
  }

  function formatSignedPct(val, decimals = 2) {
    const n = Number(val);
    if (!Number.isFinite(n)) return '--';
    const sign = n > 0 ? '+' : '';
    return `${sign}${n.toFixed(decimals)}%`;
  }

  function formatTurnover(yi) {
    const n = Number(yi);
    if (!Number.isFinite(n)) return '--';
    if (n >= 10000) return `${(n / 10000).toFixed(2)}万亿`;
    return `${Math.round(n).toLocaleString('zh-CN')}亿`;
  }

  function getDirectionColor(value, colorRule = 'cn_red_up') {
    const n = Number(value);
    if (!Number.isFinite(n) || n === 0) return 'neutral';
    if (colorRule === 'us_green_up') {
      return n > 0 ? 'green' : 'red';
    }
    return n > 0 ? 'red' : 'green';
  }

  function buildEastmoneyUrl(code, emMarket) {
    const c = String(code || '').trim().padStart(6, '0');
    const market =
      emMarket === 1 || emMarket === 0
        ? emMarket
        : c.startsWith('6')
          ? 1
          : 0;
    return `https://wap.eastmoney.com/quote/stock/${market}.${c}.html`;
  }

  function getRecommendTierMeta(score) {
    const s = Number(score) || 0;
    if (s >= 80) return { label: '强烈关注', pillCls: 'tier-strong', fillCls: 'fill-strong', numCls: 'color-red' };
    if (s >= 68) return { label: '值得关注', pillCls: 'tier-good', fillCls: 'fill-good', numCls: '' };
    if (s >= 55) return { label: '谨慎观察', pillCls: 'tier-caution', fillCls: 'fill-caution', numCls: '' };
    return { label: '暂不建议', pillCls: 'tier-avoid', fillCls: 'fill-avoid', numCls: 'color-neutral' };
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, 1800);
  }

  // -------------------------------------------------------------------------
  // Theme Switching
  // -------------------------------------------------------------------------

  function applyTheme(theme, persist = false) {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.getElementById('meta-theme-color');
    if (meta) {
      meta.setAttribute('content', theme === 'dark' ? '#0B0F17' : '#F3F5F9');
    }
    if (persist) {
      try {
        localStorage.setItem(STORAGE_KEYS.THEME, theme);
      } catch (_) {}
    }
  }

  function initThemeToggle() {
    const btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.addEventListener('click', () => {
        const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
        const next = cur === 'dark' ? 'light' : 'dark';
        applyTheme(next, true);
        showToast(next === 'dark' ? '已切换至暗黑模式' : '已切换至亮色模式');
      });
    }
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = (e) => {
        try {
          if (!localStorage.getItem(STORAGE_KEYS.THEME)) {
            applyTheme(e.matches ? 'dark' : 'light', false);
          }
        } catch (_) {}
      };
      if (mq.addEventListener) mq.addEventListener('change', onChange);
    }
  }

  // -------------------------------------------------------------------------
  // LocalStorage Favorites (Watchlist)
  // -------------------------------------------------------------------------

  function loadFavorites() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.FAVORITES);
      const parsed = raw ? JSON.parse(raw) : {};
      state.favorites = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      state.favorites = {};
    }
    updateWatchlistBadges();
  }

  function saveFavorites() {
    try {
      localStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(state.favorites));
    } catch (_) {}
    updateWatchlistBadges();
  }

  function isFavorite(code) {
    return Boolean(state.favorites[String(code).padStart(6, '0')]);
  }

  function toggleFavorite(stock) {
    const code = String(stock.code).padStart(6, '0');
    if (state.favorites[code]) {
      delete state.favorites[code];
      saveFavorites();
      showToast(`已取消收藏 ${stock.name}`);
      return false;
    }
    const price = Number(stock.price) || 0;
    state.favorites[code] = {
      code,
      name: stock.name || code,
      board: stock.board || getBoardLabel(code),
      industry: stock.industry || getBoardLabel(code),
      eastmoney_market: stock.eastmoney_market ?? (code.startsWith('6') ? 1 : 0),
      price,
      saved_price: price,
      lot_price: stock.lot_price || Math.round(price * 100),
      change_pct: Number(stock.change_pct) || 0,
      week_change_pct: Number(stock.week_change_pct) || 0,
      saved_at: getBeijingTodayStr(),
    };
    saveFavorites();
    showToast(`已加入自选并开启风控监控：${stock.name || code}`);
    return true;
  }

  function updateWatchlistBadges() {
    const count = Object.keys(state.favorites).length;
    const navBadge = document.getElementById('nav-watchlist-badge');
    const chip = document.getElementById('watchlist-count-chip');
    const clearBtn = document.getElementById('clear-watchlist-btn');
    const refreshBtn = document.getElementById('refresh-risk-btn');

    if (navBadge) {
      navBadge.textContent = String(count);
      navBadge.classList.toggle('hidden', count === 0);
    }
    if (chip) chip.textContent = String(count);
    if (clearBtn) clearBtn.classList.toggle('hidden', count === 0);
    if (refreshBtn) refreshBtn.classList.toggle('hidden', count === 0);
  }

  // -------------------------------------------------------------------------
  // Browser-Side Live Stock Data Fetcher (Tencent JSONP, Zero CORS Issues)
  // -------------------------------------------------------------------------

  function loadScriptTag(url, charset, timeoutMs = 4500) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let finished = false;
      const cleanup = () => {
        if (script.parentNode) script.parentNode.removeChild(script);
      };
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(new Error('timeout'));
      }, timeoutMs);

      script.async = true;
      if (charset) script.charset = charset;
      script.src = url;
      script.onload = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        resolve();
      };
      script.onerror = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cleanup();
        reject(new Error('script_error'));
      };
      document.head.appendChild(script);
    });
  }

  async function fetchTencentQuoteJSONP(code) {
    const txSym = codeToTxSymbol(code);
    const varKey = `v_${txSym}`;
    const url = `https://qt.gtimg.cn/q=${txSym}&_t=${Date.now()}`;
    await loadScriptTag(url, 'gbk', 4200);
    const raw = window[varKey];
    if (typeof raw !== 'string' || !raw.includes('~')) {
      throw new Error('empty_quote');
    }
    const p = raw.split('~');
    if (p.length < 49) throw new Error('short_quote');
    const price = Number(p[3]);
    if (!Number.isFinite(price) || price <= 0) throw new Error('invalid_price');
    const amtWan = Number(p[37]) || 0;
    return {
      code: String(p[2] || code).padStart(6, '0'),
      name: String(p[1] || '').trim(),
      price,
      prev_close: Number(p[4]) || price,
      open: Number(p[5]) || price,
      high: Number(p[33]) || price,
      low: Number(p[34]) || price,
      change_pct: Number(p[32]) || 0,
      amount_yi: Number((amtWan / 1e4).toFixed(2)),
      turnover_rate: Number(p[38]) || 0,
      pe_ttm: Number(p[39]) || 0,
      market_cap_yi: Number(p[45]) || 0,
      zt_price: Number(p[47]) || 0,
      dt_price: Number(p[48]) || 0,
      volume_ratio: p.length > 49 ? Number(p[49]) || 0 : 0,
      pe_dynamic: p.length > 52 ? Number(p[52]) || 0 : 0,
    };
  }

  async function fetchTencentKlineJSONP(code, count = 65) {
    const txSym = codeToTxSymbol(code);
    const varName = `_tx_kl_${++state.jsonpSeq}_${Date.now()}`;
    const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?_var=${varName}&param=${txSym},day,,,${count},qfq`;
    try {
      await loadScriptTag(url, 'utf-8', 4800);
      const payload = window[varName];
      const node = payload?.data?.[txSym];
      const rawBars = node?.qfqday || node?.day || [];
      if (!Array.isArray(rawBars) || rawBars.length < 5) {
        throw new Error('empty_kline');
      }
      return rawBars
        .filter((b) => Array.isArray(b) && b.length >= 6)
        .map((b) => ({
          date: String(b[0]).slice(0, 10),
          open: Number(b[1]),
          close: Number(b[2]),
          high: Number(b[3]),
          low: Number(b[4]),
          volume: Number(b[5]) || 0,
        }))
        .filter((b) => Number.isFinite(b.close) && b.close > 0);
    } finally {
      try {
        delete window[varName];
      } catch (_) {
        window[varName] = undefined;
      }
    }
  }

  async function getLiveStockBundle(code, forceRefresh = false) {
    const c = String(code).trim().padStart(6, '0');
    const cached = state.liveDataCache[c];
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return cached;
    }

    const [quoteRes, klineRes] = await Promise.allSettled([
      fetchTencentQuoteJSONP(c),
      fetchTencentKlineJSONP(c, 65),
    ]);

    const quote = quoteRes.status === 'fulfilled' ? quoteRes.value : null;
    const klineBars = klineRes.status === 'fulfilled' ? klineRes.value : null;

    const bundle = {
      code: c,
      quote,
      klineBars,
      hasLive: Boolean(quote || klineBars),
      fetchedAt: Date.now(),
    };
    if (bundle.hasLive) {
      state.liveDataCache[c] = bundle;
    }
    return bundle;
  }

  // -------------------------------------------------------------------------
  // Unified 0~100 Recommendation Index & 7-Factor Downside Risk Warning Engine
  // -------------------------------------------------------------------------

  function meanOf(arr) {
    if (!arr || arr.length === 0) return 0;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }

  /**
   * Analyze any stock using best available data:
   *   liveBundle (Tencent 65d K-line + live quote) > latest.json Top30 > market_index.json > saved snapshot.
   * Returns complete diagnosis: 0~100 recommend_score, verdict, risk_level, risk_triggers, positives, support levels.
   */
  function evaluateStock(code, options = {}) {
    const c = String(code).trim().padStart(6, '0');
    const live = options.liveBundle || state.liveDataCache[c] || null;
    const inLatest = state.stockIndexByCode[c] || null;
    const inMarket = state.marketByCode[c] || null;
    const saved = options.savedEntry || state.favorites[c] || null;
    const sentimentScore = Number(state.latestData?.sentiment?.score ?? 60);

    const quote = live?.quote || null;
    const bars = Array.isArray(live?.klineBars) && live.klineBars.length >= 10 ? live.klineBars : null;

    const name =
      (quote && quote.name) ||
      (inLatest && inLatest.name) ||
      (inMarket && inMarket.name) ||
      (saved && saved.name) ||
      c;

    const price =
      (quote && quote.price) ||
      (bars && bars[bars.length - 1].close) ||
      (inLatest && Number(inLatest.price)) ||
      (inMarket && Number(inMarket.price)) ||
      (saved && Number(saved.price)) ||
      0;

    const changePct =
      quote != null
        ? quote.change_pct
        : inLatest != null
          ? Number(inLatest.change_pct)
          : inMarket != null
            ? Number(inMarket.chg)
            : saved != null
              ? Number(saved.change_pct)
              : 0;

    const turnover =
      quote != null
        ? quote.turnover_rate
        : inLatest != null
          ? Number(inLatest.turnover_rate)
          : inMarket != null
            ? Number(inMarket.turn)
            : 0;

    const amountYi =
      quote != null
        ? quote.amount_yi
        : inLatest != null
          ? Number(inLatest.amount_yi)
          : inMarket != null
            ? Number(inMarket.amt_yi)
            : 0;

    const peTtm =
      quote != null
        ? quote.pe_ttm
        : inLatest != null && inLatest.pe_ttm
          ? Number(inLatest.pe_ttm)
          : inMarket != null
            ? Number(inMarket.pe)
            : 0;

    const peDynamic = quote != null ? quote.pe_dynamic : peTtm;
    const marketCapYi =
      quote != null
        ? quote.market_cap_yi
        : inLatest != null
          ? Number(inLatest.market_cap_yi)
          : inMarket != null
            ? Number(inMarket.mv_yi)
            : 0;

    const board = (inLatest && inLatest.board) || getBoardLabel(c);
    const industry = (inLatest && inLatest.industry) || board;
    const isMB = isMainBoardCode(c);
    const isST = /ST|退|PT/i.test(name);

    // Technical calculations from 65-day K-line (or fallback from latest.json sparkline)
    let ma5 = null;
    let ma10 = null;
    let ma20 = null;
    let ma60 = null;
    let ma20Up = null;
    let weekChg = inLatest != null ? Number(inLatest.week_change_pct) : null;
    let chg20d = null;
    let bias20 = inLatest?.bias20_pct != null ? Number(inLatest.bias20_pct) : null;
    let volRatio = quote?.volume_ratio || (inLatest ? Number(inLatest.volume_ratio) : null);
    let consecDown = 0;
    let upperShadowRatio = 0;
    let sparkline = inLatest?.sparkline || [];

    if (bars && bars.length >= 10) {
      const closes = bars.map((b) => b.close);
      const vols = bars.map((b) => b.volume);
      const n = closes.length;
      const lastBar = bars[n - 1];
      sparkline = closes.slice(-10).map((v) => Number(v.toFixed(2)));

      ma5 = meanOf(closes.slice(-5));
      ma10 = meanOf(closes.slice(-10));
      if (n >= 20) {
        ma20 = meanOf(closes.slice(-20));
        bias20 = ma20 > 0 ? ((price - ma20) / ma20) * 100 : 0;
      }
      if (n >= 25) {
        const ma20Prev5 = meanOf(closes.slice(-25, -5));
        ma20Up = ma20 >= ma20Prev5;
      }
      if (n >= 60) {
        ma60 = meanOf(closes.slice(-60));
      }
      if (n >= 6) {
        weekChg = ((price - closes[n - 6]) / closes[n - 6]) * 100;
      }
      if (n >= 21) {
        chg20d = ((price - closes[n - 21]) / closes[n - 21]) * 100;
      }
      if (n >= 20) {
        const v5 = meanOf(vols.slice(-5));
        const v20 = meanOf(vols.slice(-20));
        if (v20 > 0 && (!volRatio || volRatio <= 0)) {
          volRatio = v5 / v20;
        }
      }
      for (let i = n - 1; i >= Math.max(1, n - 5); i--) {
        if (closes[i] < closes[i - 1]) consecDown += 1;
        else break;
      }
      const barRange = lastBar.high - lastBar.low;
      if (barRange > 0) {
        const bodyTop = Math.max(lastBar.open, lastBar.close);
        upperShadowRatio = (lastBar.high - bodyTop) / barRange;
      }
    } else if (inLatest) {
      ma10 = Number(inLatest.ma10) || (sparkline.length ? meanOf(sparkline) : null);
      ma20 = Number(inLatest.ma20) || null;
      ma20Up = true;
    }

    // ------------------------------------------------------------------
    // Compute 0~100 Recommendation Index + Positives + Downside Risk Triggers
    // ------------------------------------------------------------------
    const positives = [];
    const riskTriggers = [];
    let riskPoints = 0;

    // Calibrated baseline so live 65-day K-line scores align cleanly with Tab 2 (0~100)
    let score = 38;

    // 1. Trend Structure (-22 ~ +28)
    if (ma20 != null) {
      if (price >= ma20) {
        score += 12;
        if (ma20Up) {
          score += 8;
          positives.push(`站稳20日均线（¥${ma20.toFixed(2)}）且均线向上，中期趋势偏多`);
        } else {
          score += 3;
          positives.push(`位于20日均线（¥${ma20.toFixed(2)}）上方运行`);
        }
      } else {
        score -= 14;
        if (ma20Up === false) {
          score -= 8;
          riskPoints += 42;
          riskTriggers.push(`已跌破20日生命线（¥${ma20.toFixed(2)}）且均线拐头向下，趋势走弱谨防惯性下杀`);
        } else {
          riskPoints += 28;
          riskTriggers.push(`处于20日均线（¥${ma20.toFixed(2)}）下方，上方存在均线压制`);
        }
      }
    }

    if (ma10 != null) {
      if (price >= ma10 * 0.995) {
        score += 6;
        if (ma5 != null && ma5 >= ma10) {
          score += 3;
        }
      } else {
        score -= 6;
        riskPoints += 20;
        riskTriggers.push(`跌破10日短线防守线（¥${ma10.toFixed(2)}），短线节奏偏弱`);
      }
    }

    if (ma60 != null) {
      if (price > ma60) score += 3;
      else score -= 3;
    }

    // 2. Position & Overbought Control (BIAS20 & 5d surge)
    if (bias20 != null) {
      if (bias20 >= 0 && bias20 <= 8.5) {
        score += 10;
        positives.push(`20日乖离率适中（+${bias20.toFixed(1)}%），性价比相对健康`);
      } else if (bias20 > 8.5 && bias20 <= 14.5) {
        score += 4;
      } else if (bias20 > 14.5) {
        score -= 12;
        riskPoints += 30;
        riskTriggers.push(`偏离20日线高达 +${bias20.toFixed(1)}%，短线严重超买，回调风险显著放大`);
      }
    }

    if (weekChg != null) {
      if (weekChg > 20) {
        score -= 9;
        riskPoints += 25;
        riskTriggers.push(`近5日累计大涨 +${weekChg.toFixed(1)}%，短期获利盘丰厚易引发急跌回吐`);
      } else if (weekChg >= 1 && weekChg <= 12) {
        score += 5;
      } else if (weekChg <= -8) {
        score -= 8;
        riskPoints += 28;
        riskTriggers.push(`近5日累计下跌 ${weekChg.toFixed(1)}%，弱势阴跌格局未止`);
      }
    }

    // 3. Volume-Price & Distribution Detection
    if (turnover >= 2.0 && turnover <= 12.0) {
      score += 6;
      positives.push(`换手率健康（${turnover.toFixed(2)}%），资金活跃且筹码稳定`);
    } else if (turnover > 18.0) {
      if (changePct < 0 || upperShadowRatio > 0.45) {
        score -= 15;
        riskPoints += 42;
        riskTriggers.push(`高换手 ${turnover.toFixed(1)}% 伴随收阴/长上影，疑似主力高位派发，警惕大跌`);
      } else {
        score -= 7;
        riskPoints += 22;
        riskTriggers.push(`换手率偏高（${turnover.toFixed(1)}%），筹码分歧加剧，次日波动易放大`);
      }
    } else if (turnover > 0 && turnover < 0.6 && marketCapYi < 500) {
      score -= 4;
    }

    if (changePct <= -4.5) {
      score -= 12;
      riskPoints += 38;
      riskTriggers.push(`单日大跌 ${changePct.toFixed(2)}%，空头宣泄明显，谨防惯性低开下探`);
    } else if (changePct >= 9.6) {
      score -= 8;
      riskPoints += 16;
      riskTriggers.push(`当日触及涨停（+${changePct.toFixed(2)}%），短线买点受限且次日易分化`);
    }

    if (consecDown >= 3) {
      score -= 8;
      riskPoints += 26;
      riskTriggers.push(`已连续 ${consecDown} 个交易日收跌，重心持续下移，切忌盲目抄底`);
    }

    // 4. Fundamentals, Liquidity & Guardrails
    if (isST) {
      score -= 30;
      riskPoints += 55;
      riskTriggers.push('ST / 退市风险警示股，存在极端连续跌停风险，严禁短线博弈');
    }
    if ((peTtm !== 0 && peTtm < 0) || (peDynamic !== 0 && peDynamic < 0)) {
      score -= 14;
      riskPoints += 24;
      riskTriggers.push('最新业绩处于亏损状态（市盈率为负），缺乏基本面安全垫');
    } else if (peTtm > 0 && peTtm <= 60) {
      score += 5;
      positives.push(`动态盈利为正（PE ${peTtm.toFixed(1)}），基本面无明显业绩雷`);
    }
    if (amountYi > 0 && amountYi < 0.8) {
      score -= 10;
      riskPoints += 18;
      riskTriggers.push(`日成交额仅 ${amountYi.toFixed(2)} 亿，流动性偏低易出现冲击滑点`);
    } else if (amountYi >= 3.0) {
      score += 4;
    }
    if (price > 0 && price < 3.0) {
      score -= 10;
      riskPoints += 20;
      riskTriggers.push(`低价股（¥${price.toFixed(2)}），需防范面值退市及情绪踩踏风险`);
    }
    if (!isMB) {
      riskTriggers.push(`属于${board}（非沪深主板），涨跌幅20%/30%波动更大且需确认账户权限`);
    }

    // 5. Watchlist Drawdown Alert (compared to price when user bookmarked it!)
    let savedDrawdownPct = null;
    const savedPrice = saved ? Number(saved.saved_price || saved.price) : 0;
    if (savedPrice > 0 && price > 0) {
      savedDrawdownPct = ((price - savedPrice) / savedPrice) * 100;
      if (savedDrawdownPct <= -8.0) {
        riskPoints += 45;
        riskTriggers.unshift(`较收藏价（¥${savedPrice.toFixed(2)}）已回撤 ${savedDrawdownPct.toFixed(2)}%，触及硬止损警戒区！`);
      } else if (savedDrawdownPct <= -5.0) {
        riskPoints += 25;
        riskTriggers.unshift(`较收藏价（¥${savedPrice.toFixed(2)}）已回撤 ${savedDrawdownPct.toFixed(2)}%，接近短线风控止损线`);
      }
    }

    // 6. Market Sentiment Alignment
    if (sentimentScore < 35) {
      score -= 8;
      if (riskPoints >= 20) {
        riskPoints += 15;
        riskTriggers.push(`大盘情绪仅 ${sentimentScore} 分偏冷，个股补跌风险进一步放大`);
      }
    } else if (sentimentScore >= 60) {
      score += 4;
    }

    // Bonus if stock is selected in today's strategies
    if (inLatest && !isST) {
      positives.unshift(`已入选今日量化短线池（推荐指数 ${inLatest.recommend_score ?? '--'}）`);
      if (!bars && inLatest.recommend_score != null) {
        score = Number(inLatest.recommend_score);
      }
    }

    const finalScore = Math.round(clamp(score, 10, 96));
    const tier = getRecommendTierMeta(finalScore);
    const riskLevel = riskPoints >= 45 ? 'high' : riskPoints >= 20 ? 'medium' : 'low';

    let verdict = '';
    if (isST) {
      verdict = '存在退市或风险警示，明确不建议买入。';
    } else if (finalScore >= 80 && riskLevel === 'low') {
      verdict = '量价与均线形态俱佳，短线性价比高，可结合大盘仓位重点关注。';
    } else if (finalScore >= 68 && riskLevel !== 'high') {
      verdict = '整体趋势偏强，可纳入观察或轻仓分批试错，注意严守下方防守位。';
    } else if (finalScore >= 55) {
      verdict = '多空存在分歧或短线位置一般，建议观望等待回踩企稳信号，忌盲目追高。';
    } else {
      verdict = '技术走势偏弱或存在明显回调/破位风险，当前不建议买入。';
    }

    let riskAdvice = '';
    if (riskLevel === 'high') {
      riskAdvice = '高跌预警：已触发破位、高位放量派发或止损信号，后续惯性下探概率较高，建议严控仓位或果断止损离场。';
    } else if (riskLevel === 'medium') {
      riskAdvice = ma10
        ? `中度风险：短线出现超买或回踩信号，忌盲目加仓；若跌破防守位 ¥${ma10.toFixed(2)} 建议及时减仓。`
        : '中度风险：波动或回调压力上升，注意控制仓位并设好止损线。';
    } else {
      riskAdvice = ma10
        ? `趋势暂稳：未见明显破位或派发迹象，短线参考防守位 ¥${ma10.toFixed(2)}。`
        : '趋势暂稳：当前未触发明显大跌预警信号。';
    }

    return {
      code: c,
      name,
      board,
      industry,
      is_main_board: isMB,
      eastmoney_market: c.startsWith('6') ? 1 : 0,
      price,
      lot_price: Math.round(price * 100),
      change_pct: changePct,
      week_change_pct: weekChg,
      chg_20d: chg20d,
      turnover_rate: turnover,
      amount_yi: amountYi,
      pe_ttm: peTtm,
      market_cap_yi: marketCapYi,
      ma5,
      ma10,
      ma20,
      ma60,
      bias20_pct: bias20,
      volume_ratio: volRatio,
      sparkline,
      recommend_score: finalScore,
      recommend_label: tier.label,
      tier,
      verdict,
      positives: positives.slice(0, 3),
      risk_level: riskLevel,
      risk_points: riskPoints,
      risk_triggers: riskTriggers.slice(0, 4),
      risk_advice: riskAdvice,
      saved_price: savedPrice || null,
      saved_drawdown_pct: savedDrawdownPct,
      data_mode: bars ? '实时65日K线深度诊断' : inLatest ? '今日量化池快照诊断' : '收盘快照基础诊断',
    };
  }

  // -------------------------------------------------------------------------
  // Pure SVG 10-Day Sparkline Renderer
  // -------------------------------------------------------------------------

  function renderSparklineSVG(points, uniqueId) {
    const arr = Array.isArray(points)
      ? points.map(Number).filter((v) => Number.isFinite(v))
      : [];
    if (arr.length < 2) {
      return '<svg class="sparkline-svg" viewBox="0 0 88 36" aria-hidden="true"></svg>';
    }

    const w = 88;
    const h = 36;
    const padX = 4;
    const padY = 5;
    const min = Math.min(...arr);
    const max = Math.max(...arr);
    const span = max - min || 1;

    const coords = arr.map((val, idx) => {
      const x = padX + (idx / (arr.length - 1)) * (w - padX * 2);
      const y = h - padY - ((val - min) / span) * (h - padY * 2);
      return [Number(x.toFixed(1)), Number(y.toFixed(1))];
    });

    const linePath = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${y}`).join(' ');
    const areaPath = `${linePath} L${coords[coords.length - 1][0]},${h - 1} L${coords[0][0]},${h - 1} Z`;

    const firstY = coords[0][1];
    const last = coords[coords.length - 1];
    const isUp = arr[arr.length - 1] >= arr[0];
    const strokeVar = isUp ? 'var(--red)' : 'var(--green)';
    const gradId = `spk-${uniqueId}`;

    return `
      <svg class="sparkline-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="近10日收盘价走势图">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${strokeVar}" stop-opacity="0.24"/>
            <stop offset="100%" stop-color="${strokeVar}" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        <line x1="${padX}" y1="${firstY}" x2="${w - padX}" y2="${firstY}" stroke="var(--border-strong)" stroke-width="0.9" stroke-dasharray="2 2"/>
        <path d="${areaPath}" fill="url(#${gradId})"/>
        <path d="${linePath}" fill="none" stroke="${strokeVar}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${last[0]}" cy="${last[1]}" r="2.6" fill="${strokeVar}"/>
      </svg>
    `;
  }

  // -------------------------------------------------------------------------
  // Rendering: Freshness, Sentiment, 8 Core Indices (Tab 1)
  // -------------------------------------------------------------------------

  function renderFreshness(latest) {
    const todayBJ = getBeijingTodayStr();
    const updateDate = latest.update_date || '';
    const updatedAt = latest.updated_at || '--';
    const tradeDate = latest.a_share_trade_date || '--';
    const status = latest.status || 'success';
    const warnings = Array.isArray(latest.warnings) ? latest.warnings : [];
    const isCloudToday = updateDate === todayBJ;
    const isLiveRefreshedToday = Boolean(state.liveRefreshedAt && state.liveRefreshedAt.startsWith(todayBJ));
    const isFresh = isCloudToday || isLiveRefreshedToday;
    const shortTime = formatShortDateTime(updatedAt);
    const liveHM = isLiveRefreshedToday ? state.liveRefreshedAt.slice(11, 16) : '';

    const headerPill = document.getElementById('header-freshness-pill');
    if (headerPill) {
      headerPill.classList.toggle('is-fresh', isFresh);
      headerPill.classList.toggle('is-stale', !isFresh);
      const txt = headerPill.querySelector('.status-pill-text');
      if (txt) {
        txt.textContent = isCloudToday
          ? '今日已更新'
          : isLiveRefreshedToday
            ? `实时 ${liveHM}`
            : `非今日(${formatShortDate(updateDate)})`;
      }
    }

    const banner = document.getElementById('freshness-banner');
    const label = document.getElementById('freshness-label');
    const tradeEl = document.getElementById('freshness-trade-date');
    const metaEl = document.getElementById('freshness-meta');
    const warnEl = document.getElementById('freshness-warning');

    if (banner) {
      banner.classList.toggle('is-fresh', isFresh);
      banner.classList.toggle('is-stale', !isFresh);
    }
    if (label) {
      if (isCloudToday && isLiveRefreshedToday) {
        label.textContent = `今日已更新 · 实时行情 ${liveHM}`;
      } else if (isCloudToday) {
        label.textContent = '今日已更新';
      } else if (isLiveRefreshedToday) {
        label.textContent = `已刷新当日实时行情（${liveHM}）`;
      } else {
        label.textContent = `非今日数据（上次更新：${shortTime}）`;
      }
    }
    if (tradeEl) tradeEl.textContent = `A股交易日 ${tradeDate}`;
    if (metaEl) {
      const statusBadge = isLiveRefreshedToday && !isCloudToday
        ? '<span>指数/个股/自选已实时同步 · 全市场重筛可点右侧云端重算</span>'
        : status === 'partial'
          ? '<span>状态：部分模块沿用缓存</span>'
          : state.usedFileFallback
            ? '<span>本地直接打开预览模式</span>'
            : '<span>每日 07:37 / 08:33 自动同步</span>';
      const tsDisplay = isLiveRefreshedToday ? state.liveRefreshedAt : updatedAt;
      metaEl.innerHTML = `<span class="tabular">北京时间更新：${escapeHtml(tsDisplay)}</span>${statusBadge}`;
    }
    if (warnEl) {
      if (status === 'partial' && warnings.length > 0) {
        warnEl.textContent = `提示：${warnings.join('；')}`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
    }
  }

  function renderSentiment(sentiment) {
    if (!sentiment) return;
    const score = Math.max(0, Math.min(100, Number(sentiment.score) || 0));
    const tone = sentiment.tone || (score < 35 ? 'cold' : score <= 55 ? 'neutral' : score <= 75 ? 'warm' : 'hot');
    const toneColorMap = {
      cold: 'var(--tone-cold)',
      neutral: 'var(--tone-neutral)',
      warm: 'var(--tone-warm)',
      hot: 'var(--tone-hot)',
    };
    const gaugeColor = toneColorMap[tone] || 'var(--accent)';

    const circumference = 2 * Math.PI * 50;
    const arc = document.getElementById('gauge-arc');
    if (arc) {
      arc.style.stroke = gaugeColor;
      arc.style.strokeDasharray = circumference.toFixed(2);
      requestAnimationFrame(() => {
        arc.style.strokeDashoffset = (circumference * (1 - score / 100)).toFixed(2);
      });
    }

    const scoreEl = document.getElementById('sentiment-score');
    if (scoreEl) {
      scoreEl.textContent = String(score);
      scoreEl.style.color = gaugeColor;
    }
    const levelEl = document.getElementById('sentiment-level');
    if (levelEl) levelEl.textContent = sentiment.level || '--';
    const adviceEl = document.getElementById('sentiment-advice');
    if (adviceEl) adviceEl.textContent = sentiment.action_advice || '--';
    const posPill = document.getElementById('sentiment-position-pill');
    if (posPill) posPill.textContent = sentiment.position_hint || '--';

    const callout = document.getElementById('sentiment-callout');
    if (callout) {
      callout.className = `action-callout tone-${tone}`;
      callout.querySelectorAll('.scale-seg').forEach((seg) => {
        seg.classList.toggle('active', seg.dataset.range === tone);
      });
    }

    const up = Number(sentiment.up_count) || 0;
    const down = Number(sentiment.down_count) || 0;
    const flat = Number(sentiment.flat_count) || 0;
    const total = Math.max(up + down + flat, 1);

    const upText = document.getElementById('breadth-up-text');
    const flatText = document.getElementById('breadth-flat-text');
    const downText = document.getElementById('breadth-down-text');
    if (upText) upText.textContent = `上涨 ${up.toLocaleString('zh-CN')}`;
    if (flatText) flatText.textContent = `平 ${flat.toLocaleString('zh-CN')}`;
    if (downText) downText.textContent = `下跌 ${down.toLocaleString('zh-CN')}`;

    const upPct = (up / total) * 100;
    const flatPct = (flat / total) * 100;
    const downPct = Math.max(0, 100 - upPct - flatPct);
    const barUp = document.getElementById('breadth-bar-up');
    const barFlat = document.getElementById('breadth-bar-flat');
    const barDown = document.getElementById('breadth-bar-down');
    if (barUp) barUp.style.width = `${upPct.toFixed(1)}%`;
    if (barFlat) barFlat.style.width = `${flatPct.toFixed(1)}%`;
    if (barDown) barDown.style.width = `${downPct.toFixed(1)}%`;

    const limitsEl = document.getElementById('metric-limits');
    if (limitsEl) {
      limitsEl.innerHTML = `<span class="color-red">${sentiment.limit_up_count ?? '--'}</span> / <span class="color-green">${sentiment.limit_down_count ?? '--'}</span>`;
    }

    const turnoverEl = document.getElementById('metric-turnover');
    const turnoverDiffEl = document.getElementById('metric-turnover-diff');
    if (turnoverEl) turnoverEl.textContent = formatTurnover(sentiment.total_turnover_yi);
    if (turnoverDiffEl) {
      const diffYi = Number(sentiment.turnover_diff_yi);
      if (Number.isFinite(diffYi) && diffYi !== 0) {
        const prefix = diffYi > 0 ? '放量 +' : '缩量 ';
        const dirCls = diffYi > 0 ? 'color-red' : 'color-green';
        turnoverDiffEl.className = `metric-sub tabular ${dirCls}`;
        turnoverDiffEl.textContent = `${prefix}${Math.round(diffYi)}亿`;
      } else {
        turnoverDiffEl.className = 'metric-sub tabular';
        turnoverDiffEl.textContent = '较前日持平';
      }
    }

    const ma20El = document.getElementById('metric-ma20');
    const ma20SubEl = document.getElementById('metric-ma20-sub');
    if (ma20El) {
      const vsPct = Number(sentiment.sh_vs_ma20_pct);
      ma20El.className = `metric-value tabular color-${getDirectionColor(vsPct, 'cn_red_up')}`;
      ma20El.textContent = formatSignedPct(vsPct);
    }
    if (ma20SubEl) {
      ma20SubEl.textContent = sentiment.above_ma20
        ? (sentiment.ma20_slope_up ? '站稳均线 · 向上' : '站上均线 · 走平')
        : '位于均线下方';
    }

    const nasdaqEl = document.getElementById('metric-nasdaq');
    if (nasdaqEl) {
      const nPct = Number(sentiment.nasdaq_change_pct);
      nasdaqEl.className = `metric-value tabular color-${getDirectionColor(nPct, 'us_green_up')}`;
      nasdaqEl.textContent = formatSignedPct(nPct);
    }

    const reasonsEl = document.getElementById('sentiment-reasons');
    if (reasonsEl) {
      reasonsEl.innerHTML = (sentiment.reasons || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('');
    }

    const bdEl = document.getElementById('sentiment-breakdown');
    if (bdEl && sentiment.score_breakdown) {
      const bd = sentiment.score_breakdown;
      const rows = [
        { name: '赚钱效应', val: bd.breadth, max: 30 },
        { name: '涨跌停热度', val: bd.limits, max: 20 },
        { name: '两市量能', val: bd.volume, max: 20 },
        { name: '20日线趋势', val: bd.trend, max: 20 },
        { name: '隔夜外盘', val: bd.overseas, max: 10 },
      ];
      bdEl.innerHTML = rows
        .map((r) => {
          const v = Number(r.val) || 0;
          const pct = clamp((v / r.max) * 100, 0, 100);
          return `
            <div class="breakdown-row">
              <span class="breakdown-name">${r.name}</span>
              <div class="breakdown-bar-bg"><div class="breakdown-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
              <span class="breakdown-val tabular">${v.toFixed(1)}/${r.max}</span>
            </div>
          `;
        })
        .join('');
    }
  }

  function renderIndexCard(idx) {
    const rule = idx.color_rule || (idx.market === 'US' ? 'us_green_up' : 'cn_red_up');
    const dayColor = getDirectionColor(idx.change_pct, rule);
    const weekColor = getDirectionColor(idx.week_change_pct, rule);
    const market = idx.market || 'CN';

    return `
      <article class="index-card">
        <div class="index-top">
          <span class="index-name">${escapeHtml(idx.name)}</span>
          <span class="market-badge market-${escapeHtml(market)}">${escapeHtml(market)}</span>
        </div>
        <div class="index-body">
          <div class="index-price tabular color-${dayColor}">${formatNumber(idx.price, 2)}</div>
          <div class="index-metrics">
            <span class="index-pct-pill tabular pill-${dayColor}">日 ${formatSignedPct(idx.change_pct)}</span>
            <span class="index-week-pct tabular color-${weekColor}">周 ${formatSignedPct(idx.week_change_pct)}</span>
          </div>
        </div>
        <div class="index-date tabular">数据日 ${escapeHtml(formatShortDate(idx.trade_date))}</div>
      </article>
    `;
  }

  function renderIndices(indices) {
    const list = Array.isArray(indices) ? indices : [];
    const cnContainer = document.getElementById('indices-cn-hk');
    const usContainer = document.getElementById('indices-us');
    if (cnContainer) cnContainer.innerHTML = list.filter((i) => i.market === 'CN' || i.market === 'HK').map(renderIndexCard).join('');
    if (usContainer) usContainer.innerHTML = list.filter((i) => i.market === 'US').map(renderIndexCard).join('');
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 2 Short-Term Screener (with 0~100 Recommend Index Bar)
  // -------------------------------------------------------------------------

  function getActiveStrategyObj() {
    const strats = state.latestData?.strategies || {};
    return strats[state.activeStrategy] || { name: '--', description: '--', stocks: [] };
  }

  function getStockRecommendScore(stock) {
    if (stock.recommend_score != null && Number.isFinite(Number(stock.recommend_score))) {
      return Math.round(clamp(Number(stock.recommend_score), 0, 100));
    }
    // Fallback derivation for older JSON snapshots without recommend_score
    const sc = Number(stock.score) || 70;
    return Math.round(clamp(sc, 35, 95));
  }

  function updateStrategyTabCounts() {
    const strats = state.latestData?.strategies || {};
    STRATEGY_ORDER.forEach((key) => {
      const el = document.querySelector(`[data-count-for="${key}"]`);
      if (el) el.textContent = String(strats[key]?.stocks?.length || 0);
    });
  }

  function updatePricePillCounts(rawStocks) {
    const pills = document.querySelectorAll('#price-pills .price-pill');
    const counts = {
      all: rawStocks.length,
      under10: rawStocks.filter((s) => Number(s.price) <= 10).length,
      '10to20': rawStocks.filter((s) => Number(s.price) > 10 && Number(s.price) <= 20).length,
      '20to50': rawStocks.filter((s) => Number(s.price) > 20 && Number(s.price) <= 50).length,
      over50: rawStocks.filter((s) => Number(s.price) > 50).length,
    };
    const labels = {
      all: '全部',
      under10: '10元以下',
      '10to20': '10~20元',
      '20to50': '20~50元',
      over50: '50元以上',
    };

    pills.forEach((btn) => {
      const k = btn.dataset.price;
      btn.textContent = `${labels[k]} (${counts[k] ?? 0})`;
      if (state.onlyLotUnder1000) {
        const isAllowed = k === 'under10';
        btn.disabled = !isAllowed;
        btn.classList.toggle('active', isAllowed);
      } else {
        btn.disabled = false;
        btn.classList.toggle('active', state.priceFilter === k);
      }
    });

    const groupBtn = document.getElementById('toggle-price-group');
    if (groupBtn) {
      const disableGroup = state.onlyLotUnder1000 || state.priceFilter !== 'all';
      groupBtn.disabled = disableGroup;
      groupBtn.style.opacity = disableGroup ? '0.45' : '1';
      groupBtn.classList.toggle('active', state.groupByPrice && !disableGroup);
      groupBtn.setAttribute('aria-pressed', String(state.groupByPrice && !disableGroup));
    }
  }

  function applySort(stocks) {
    const arr = stocks.slice();
    if (state.sortBy === 'lot_asc') {
      arr.sort((a, b) => a.lot_price - b.lot_price || getStockRecommendScore(b) - getStockRecommendScore(a));
    } else if (state.sortBy === 'week_desc') {
      arr.sort((a, b) => Number(b.week_change_pct) - Number(a.week_change_pct) || a._origIdx - b._origIdx);
    } else {
      arr.sort((a, b) => getStockRecommendScore(b) - getStockRecommendScore(a) || a._origIdx - b._origIdx);
    }
    return arr;
  }

  function renderStockCard(stock, idxKey) {
    const starred = isFavorite(stock.code);
    const dayColor = getDirectionColor(stock.change_pct, 'cn_red_up');
    const weekColor = getDirectionColor(stock.week_change_pct, 'cn_red_up');
    const lotPrice = Number(stock.lot_price) || Math.round(Number(stock.price || 0) * 100);
    const affordableCls = lotPrice <= 1000 ? 'is-affordable' : '';
    const emUrl = buildEastmoneyUrl(stock.code, stock.eastmoney_market);
    const tags = Array.isArray(stock.tags) ? stock.tags : [];

    const recScore = getStockRecommendScore(stock);
    const tier = getRecommendTierMeta(recScore);
    const recLabel = stock.recommend_label || tier.label;
    const supportPrice = stock.support_price || stock.ma10;
    const riskNote = Array.isArray(stock.risk_notes) && stock.risk_notes.length > 0 ? stock.risk_notes[0] : '';

    return `
      <a class="stock-card" href="${escapeHtml(emUrl)}" target="_blank" rel="noopener noreferrer" data-stock-code="${escapeHtml(stock.code)}">
        <div class="stock-card-top">
          <div class="stock-identity">
            <div class="stock-name-row">
              <span class="stock-name">${escapeHtml(stock.name)}</span>
              <span class="stock-code tabular">${escapeHtml(stock.code)}</span>
            </div>
            <div class="stock-meta-pills">
              <span class="board-pill">${escapeHtml(stock.board || '沪深主板')}</span>
              <span class="industry-pill">${escapeHtml(stock.industry || '主板')}</span>
            </div>
          </div>

          <button type="button" class="star-btn ${starred ? 'is-starred' : ''}" data-star-code="${escapeHtml(stock.code)}" aria-label="${starred ? '取消收藏' : '加入自选'}" title="${starred ? '取消收藏' : '加入自选'}">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
            </svg>
          </button>
        </div>

        <div class="stock-card-mid">
          <div class="stock-price-col">
            <span class="stock-price tabular color-${dayColor}">¥${formatNumber(stock.price, 2)}</span>
            <span class="lot-badge tabular ${affordableCls}">一手约 ¥${lotPrice.toLocaleString('zh-CN')}</span>
          </div>

          <div class="stock-perf-col">
            <div class="perf-line">
              <span class="perf-label">${state.liveRefreshedAt ? '当日' : '昨日'}</span>
              <span class="perf-val tabular color-${dayColor}">${formatSignedPct(stock.change_pct)}</span>
            </div>
            <div class="perf-line">
              <span class="perf-label">近5日</span>
              <span class="perf-val tabular color-${weekColor}">${formatSignedPct(stock.week_change_pct)}</span>
            </div>
            <div class="perf-line">
              <span class="perf-label">换手</span>
              <span class="perf-val tabular">${formatNumber(stock.turnover_rate, 2)}%</span>
            </div>
          </div>

          <div class="sparkline-col">
            ${renderSparklineSVG(stock.sparkline, `${state.activeStrategy}-${stock.code}-${idxKey}`)}
            <span class="sparkline-caption">近10日走势</span>
          </div>
        </div>

        <div class="stock-card-bottom">
          <div class="reason-tags">
            ${tags.map((t) => `<span class="reason-tag">${escapeHtml(t)}</span>`).join('')}
          </div>
          <span class="quote-hint">东方财富 ›</span>
        </div>

        <!-- 0~100 Recommend Index Strip -->
        <div class="recommend-strip">
          <div class="recommend-strip-top">
            <div class="recommend-score-group">
              <span class="recommend-label-text">推荐指数</span>
              <span class="recommend-score-val tabular ${tier.numCls}">${recScore}</span>
              <span class="recommend-score-max tabular">/ 100</span>
              <span class="recommend-tier-pill ${tier.pillCls}">${escapeHtml(recLabel)}</span>
            </div>
            ${supportPrice ? `<span class="recommend-support-hint tabular">防守位 ¥${formatNumber(supportPrice, 2)}</span>` : ''}
          </div>
          <div class="recommend-bar-track">
            <div class="recommend-bar-fill ${tier.fillCls}" style="width:${recScore}%"></div>
          </div>
          ${riskNote ? `<div class="recommend-risk-mini">⚠ ${escapeHtml(riskNote)}</div>` : ''}
        </div>
      </a>
    `;
  }

  function renderScreener() {
    const strat = getActiveStrategyObj();
    const rawStocks = (strat.stocks || []).map((s, idx) => ({ ...s, _origIdx: idx }));

    const descEl = document.getElementById('strategy-desc-text');
    if (descEl) descEl.textContent = strat.description || '--';

    document.querySelectorAll('#strategy-tabs .strategy-pill').forEach((pill) => {
      const isActive = pill.dataset.strategy === state.activeStrategy;
      pill.classList.toggle('active', isActive);
      pill.setAttribute('aria-selected', String(isActive));
    });

    updatePricePillCounts(rawStocks);

    let filtered = rawStocks;
    if (state.onlyLotUnder1000) {
      filtered = filtered.filter((s) => Number(s.price) <= 10 || Number(s.lot_price) <= 1000);
    } else if (state.priceFilter !== 'all') {
      const bucket = PRICE_BUCKETS.find((b) => b.key === state.priceFilter);
      if (bucket) filtered = filtered.filter((s) => bucket.match(Number(s.price)));
    }

    const sorted = applySort(filtered);
    const countEl = document.getElementById('screener-result-count');
    if (countEl) {
      const extra = state.onlyLotUnder1000 ? '（一手 ≤ ¥1000）' : '';
      countEl.textContent = `共 ${sorted.length} 只主板候选${extra}`;
    }

    const listEl = document.getElementById('stock-list');
    if (!listEl) return;

    if (sorted.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">🔍</div>
          <p>当前筛选条件下暂无符合条件的候选标的</p>
          <button type="button" class="btn-secondary" id="btn-reset-filters">重置筛选条件</button>
        </div>
      `;
      const resetBtn = document.getElementById('btn-reset-filters');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          state.onlyLotUnder1000 = false;
          state.priceFilter = 'all';
          const chk = document.getElementById('toggle-lot-1000');
          if (chk) chk.checked = false;
          renderScreener();
        });
      }
      return;
    }

    const shouldGroup = state.groupByPrice && !state.onlyLotUnder1000 && state.priceFilter === 'all';
    if (shouldGroup) {
      listEl.innerHTML = PRICE_BUCKETS.map((bucket) => {
        const items = applySort(filtered.filter((s) => bucket.match(Number(s.price))));
        if (items.length === 0) return '';
        return `
          <div class="price-group-header">
            <span>${bucket.groupTitle}</span>
            <span class="price-group-badge tabular">${items.length} 只</span>
          </div>
          ${items.map((s, i) => renderStockCard(s, `g-${bucket.key}-${i}`)).join('')}
        `;
      }).join('');
    } else {
      listEl.innerHTML = sorted.map((s, i) => renderStockCard(s, `f-${i}`)).join('');
    }
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 3 — Stock Search & Diagnosis Report
  // -------------------------------------------------------------------------

  function searchMarketStocks(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    const qUpper = q.toUpperCase();
    const matches = [];

    for (let i = 0; i < state.marketList.length; i++) {
      const s = state.marketList[i];
      const code = s.code;
      const nameUpper = s.name.toUpperCase();
      let rank = 99;
      if (code === q) rank = 0;
      else if (nameUpper === qUpper) rank = 1;
      else if (code.startsWith(q)) rank = 2;
      else if (nameUpper.startsWith(qUpper)) rank = 3;
      else if (code.includes(q) || nameUpper.includes(qUpper)) rank = 4;

      if (rank < 99) {
        matches.push({ rank, stock: s });
      }
    }

    matches.sort((a, b) => a.rank - b.rank || (b.stock.mb - a.stock.mb) || (b.stock.amt_yi - a.stock.amt_yi));
    return matches.slice(0, 8).map((x) => x.stock);
  }

  function renderSearchDropdown(query) {
    const dd = document.getElementById('search-dropdown');
    if (!dd) return;
    const q = String(query || '').trim();
    if (!q) {
      dd.classList.add('hidden');
      dd.innerHTML = '';
      return;
    }

    const items = searchMarketStocks(q);
    const isDirectCode = /^\d{6}$/.test(q);

    if (items.length === 0 && !isDirectCode) {
      dd.innerHTML = '<div class="diag-loading">未找到匹配股票，请输入完整6位代码或规范简称</div>';
      dd.classList.remove('hidden');
      return;
    }

    let html = items
      .map((s) => {
        const cls = getDirectionColor(s.chg, 'cn_red_up');
        return `
          <button type="button" class="search-option" data-pick-code="${escapeHtml(s.code)}">
            <span class="search-opt-left">
              <span class="search-opt-name">${escapeHtml(s.name)}</span>
              <span class="stock-code tabular">${escapeHtml(s.code)}</span>
              <span class="board-pill">${escapeHtml(getBoardLabel(s.code))}</span>
            </span>
            <span class="search-opt-right tabular color-${cls}">
              <span>¥${formatNumber(s.price, 2)}</span>
              <span>${formatSignedPct(s.chg)}</span>
            </span>
          </button>
        `;
      })
      .join('');

    if (isDirectCode && !items.some((s) => s.code === q)) {
      html += `
        <button type="button" class="search-option" data-pick-code="${escapeHtml(q)}">
          <span class="search-opt-left">
            <span class="search-opt-name">实时联网诊断代码 ${escapeHtml(q)}</span>
            <span class="board-pill">${escapeHtml(getBoardLabel(q))}</span>
          </span>
          <span class="search-opt-right">诊断 ›</span>
        </button>
      `;
    }

    dd.innerHTML = html;
    dd.classList.remove('hidden');
  }

  function renderDiagnosisCard(diag) {
    const box = document.getElementById('diagnosis-result');
    if (!box) return;

    const starred = isFavorite(diag.code);
    const dayColor = getDirectionColor(diag.change_pct, 'cn_red_up');
    const weekColor = getDirectionColor(diag.week_change_pct, 'cn_red_up');
    const emUrl = buildEastmoneyUrl(diag.code, diag.eastmoney_market);

    const riskBadgeText =
      diag.risk_level === 'high'
        ? '🔴 大跌风险高'
        : diag.risk_level === 'medium'
          ? '🟠 注意回调'
          : '🟢 形态暂稳';

    const pointsHtml = [
      ...diag.positives.map((p) => `<div class="diag-point pos">✓ ${escapeHtml(p)}</div>`),
      ...diag.risk_triggers.map(
        (r) => `<div class="diag-point ${diag.risk_level === 'high' ? 'danger' : 'warn'}">⚠ ${escapeHtml(r)}</div>`
      ),
    ].join('');

    box.innerHTML = `
      <div class="diag-head">
        <div>
          <div class="diag-title-row">
            <span class="diag-name">${escapeHtml(diag.name)}</span>
            <span class="stock-code tabular">${escapeHtml(diag.code)}</span>
            <span class="board-pill">${escapeHtml(diag.board)}</span>
            <span class="risk-badge risk-${diag.risk_level}">${riskBadgeText}</span>
          </div>
          <div class="card-subtitle">${escapeHtml(diag.data_mode)} · 一手约 ¥${diag.lot_price.toLocaleString('zh-CN')}</div>
        </div>
        <button type="button" class="diag-close-btn" id="diag-close-btn" aria-label="关闭诊断">×</button>
      </div>

      <div class="diag-score-box">
        <div class="diag-score-top">
          <div class="recommend-score-group">
            <span class="recommend-label-text">综合推荐指数</span>
            <span class="diag-score-num tabular ${diag.tier.numCls}">${diag.recommend_score}</span>
            <span class="recommend-score-max tabular">/ 100</span>
          </div>
          <span class="recommend-tier-pill ${diag.tier.pillCls}">${escapeHtml(diag.recommend_label)}</span>
        </div>
        <div class="recommend-bar-track">
          <div class="recommend-bar-fill ${diag.tier.fillCls}" style="width:${diag.recommend_score}%"></div>
        </div>
        <div class="diag-verdict">${escapeHtml(diag.verdict)}</div>
      </div>

      <div class="diag-kline-row">
        <div>
          <div class="stock-price tabular color-${dayColor}">¥${formatNumber(diag.price, 2)}</div>
          <div style="display:flex;align-items:center;gap:6px;margin-top:5px;flex-wrap:wrap">
            <span class="index-pct-pill tabular pill-${dayColor}" style="white-space:nowrap">日 ${formatSignedPct(diag.change_pct)}</span>
            ${diag.week_change_pct != null ? `<span class="index-week-pct tabular color-${weekColor}" style="white-space:nowrap">5日 ${formatSignedPct(diag.week_change_pct)}</span>` : ''}
          </div>
        </div>
        <div class="sparkline-col">
          ${renderSparklineSVG(diag.sparkline, `diag-${diag.code}`)}
          <span class="sparkline-caption">${diag.sparkline.length >= 2 ? '近10日走势' : '暂无K线'}</span>
        </div>
      </div>

      <div class="diag-metrics-grid">
        <div class="diag-metric">
          <span class="diag-metric-label">10日防守位</span>
          <span class="diag-metric-val tabular">${diag.ma10 ? `¥${formatNumber(diag.ma10, 2)}` : '--'}</span>
        </div>
        <div class="diag-metric">
          <span class="diag-metric-label">20日生命线</span>
          <span class="diag-metric-val tabular">${diag.ma20 ? `¥${formatNumber(diag.ma20, 2)}` : '--'}</span>
        </div>
        <div class="diag-metric">
          <span class="diag-metric-label">20日乖离率</span>
          <span class="diag-metric-val tabular">${diag.bias20_pct != null ? formatSignedPct(diag.bias20_pct, 1) : '--'}</span>
        </div>
        <div class="diag-metric">
          <span class="diag-metric-label">换手率</span>
          <span class="diag-metric-val tabular">${diag.turnover_rate ? `${formatNumber(diag.turnover_rate, 2)}%` : '--'}</span>
        </div>
        <div class="diag-metric">
          <span class="diag-metric-label">成交额</span>
          <span class="diag-metric-val tabular">${diag.amount_yi ? `${formatNumber(diag.amount_yi, 2)}亿` : '--'}</span>
        </div>
        <div class="diag-metric">
          <span class="diag-metric-label">市盈率 PE</span>
          <span class="diag-metric-val tabular">${diag.pe_ttm ? formatNumber(diag.pe_ttm, 1) : '--'}</span>
        </div>
      </div>

      <div class="diag-points">${pointsHtml}</div>

      <div class="diag-actions">
        <button type="button" class="diag-btn-primary ${starred ? 'is-saved' : ''}" id="diag-toggle-star" data-code="${escapeHtml(diag.code)}">
          ${starred ? '★ 已在自选监控中' : '☆ 加入自选并监控风险'}
        </button>
        <a class="diag-btn-outline" href="${escapeHtml(emUrl)}" target="_blank" rel="noopener noreferrer">
          查看东方财富行情 ›
        </a>
      </div>
    `;
    box.classList.remove('hidden');

    const closeBtn = document.getElementById('diag-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        state.currentDiagCode = null;
        box.classList.add('hidden');
      });
    }

    const starBtn = document.getElementById('diag-toggle-star');
    if (starBtn) {
      starBtn.addEventListener('click', () => {
        toggleFavorite(diag);
        renderDiagnosisCard(diag);
        renderWatchlist();
        renderScreener();
      });
    }
  }

  async function runStockDiagnosis(code) {
    const c = String(code || '').trim().padStart(6, '0');
    if (!/^\d{6}$/.test(c)) {
      showToast('请输入有效的6位股票代码或从下拉列表选择');
      return;
    }

    state.currentDiagCode = c;
    const dd = document.getElementById('search-dropdown');
    if (dd) dd.classList.add('hidden');

    const box = document.getElementById('diagnosis-result');
    if (box) {
      box.classList.remove('hidden');
      box.innerHTML = `<div class="diag-loading">正在拉取 ${escapeHtml(c)} 近65日K线与实时量价进行深度诊断...</div>`;
    }

    const liveBundle = await getLiveStockBundle(c, false);
    const hasAnyData =
      liveBundle.hasLive || Boolean(state.stockIndexByCode[c]) || Boolean(state.marketByCode[c]) || Boolean(state.favorites[c]);

    if (!hasAnyData) {
      if (box) {
        box.innerHTML = `<div class="diag-loading">未查询到代码 ${escapeHtml(c)} 的有效行情，请确认是否为正确的沪深A股代码。</div>`;
      }
      return;
    }

    const diag = evaluateStock(c, { liveBundle });
    renderDiagnosisCard(diag);
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 3 — Watchlist + Downside Risk Warning Scanner
  // -------------------------------------------------------------------------

  async function scanWatchlistLiveRisks(forceRefresh = false) {
    const codes = Object.keys(state.favorites);
    if (codes.length === 0 || state.scanningWatchlist) return;

    state.scanningWatchlist = true;
    const refreshBtn = document.getElementById('refresh-risk-btn');
    if (refreshBtn) refreshBtn.textContent = '扫描中...';

    try {
      await Promise.allSettled(codes.map((c) => getLiveStockBundle(c, forceRefresh)));
    } finally {
      state.scanningWatchlist = false;
      if (refreshBtn) refreshBtn.textContent = '扫描预警';
      renderWatchlist();
    }
  }

  function renderWatchlist() {
    const container = document.getElementById('watchlist-container');
    const riskBanner = document.getElementById('watchlist-risk-banner');
    if (!container) return;

    const favEntries = Object.values(state.favorites);
    updateWatchlistBadges();

    if (favEntries.length === 0) {
      if (riskBanner) riskBanner.classList.add('hidden');
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">☆</div>
          <p>还没有收藏自选股。可在上方搜索个股诊断后加入，或前往「短线选股」点击星标收藏，系统将自动监测大跌破位预警。</p>
          <button type="button" class="btn-secondary" id="btn-go-screener">去挑短线标的</button>
        </div>
      `;
      const goBtn = document.getElementById('btn-go-screener');
      if (goBtn) goBtn.addEventListener('click', () => switchTab('screener'));
      return;
    }

    // Evaluate downside risk for every watchlisted stock & sort highest-risk first!
    const evaluated = favEntries.map((saved) => ({
      saved,
      diag: evaluateStock(saved.code, { savedEntry: saved }),
    }));
    const riskRank = { high: 0, medium: 1, low: 2 };
    evaluated.sort((a, b) => riskRank[a.diag.risk_level] - riskRank[b.diag.risk_level] || b.diag.risk_points - a.diag.risk_points);

    const highCount = evaluated.filter((x) => x.diag.risk_level === 'high').length;
    const medCount = evaluated.filter((x) => x.diag.risk_level === 'medium').length;

    if (riskBanner) {
      riskBanner.classList.remove('hidden', 'risk-high', 'risk-medium', 'risk-safe');
      if (highCount > 0) {
        riskBanner.classList.add('risk-high');
        riskBanner.innerHTML = `<span>⚠️</span><span><strong>下跌风险预警：</strong>自选中有 <strong>${highCount} 只高跌风险</strong>${medCount > 0 ? `、${medCount} 只中度回调风险` : ''}，已置顶展示，请重点检查破位与止损位。</span>`;
      } else if (medCount > 0) {
        riskBanner.classList.add('risk-medium');
        riskBanner.innerHTML = `<span>⚡</span><span><strong>波动提醒：</strong>自选中有 <strong>${medCount} 只标的</strong>触发回调/超买留意信号，请注意控制仓位与防守位。</span>`;
      } else {
        riskBanner.classList.add('risk-safe');
        riskBanner.innerHTML = `<span>✓</span><span><strong>风控状态正常：</strong>当前 ${evaluated.length} 只自选股暂未触发明显破位、派发或止损预警。</span>`;
      }
    }

    container.innerHTML = evaluated
      .map(({ saved, diag }) => {
        const dayColor = getDirectionColor(diag.change_pct, 'cn_red_up');
        const url = buildEastmoneyUrl(diag.code, diag.eastmoney_market);
        const ddPct = diag.saved_drawdown_pct;
        const ddColor = ddPct != null ? getDirectionColor(ddPct, 'cn_red_up') : 'neutral';

        const riskBadgeText =
          diag.risk_level === 'high'
            ? '🔴 大跌预警'
            : diag.risk_level === 'medium'
              ? '🟠 回调注意'
              : '🟢 趋势暂稳';

        const alertDrawerHtml =
          diag.risk_level === 'high' || diag.risk_level === 'medium'
            ? `
              <div class="watch-alert-box risk-${diag.risk_level}">
                <div class="watch-alert-title">
                  ${diag.risk_level === 'high' ? '⚠ 高跌风险信号：' : '⚡ 回调留意信号：'}${escapeHtml(diag.risk_triggers.slice(0, 2).join('；'))}
                </div>
                <div class="watch-alert-advice">${escapeHtml(diag.risk_advice)}</div>
              </div>
            `
            : '';

        return `
          <article class="watch-card watch-risk-${diag.risk_level}">
            <div class="watch-main-row">
              <a class="watch-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
                <div class="watch-left">
                  <div class="watch-name-row">
                    <span class="watch-name">${escapeHtml(diag.name)}</span>
                    <span class="stock-code tabular">${escapeHtml(diag.code)}</span>
                  </div>
                  <div class="watch-sub">
                    <span>${escapeHtml(diag.industry || diag.board)}</span>
                    <span>·</span>
                    <span class="tabular">收藏¥${formatNumber(saved.saved_price || saved.price, 2)}</span>
                    ${ddPct != null ? `<span class="tabular color-${ddColor}">(${formatSignedPct(ddPct, 1)})</span>` : ''}
                  </div>
                </div>
                <div class="watch-right">
                  <div class="watch-price tabular color-${dayColor}">¥${formatNumber(diag.price, 2)}</div>
                  <div class="watch-chg tabular color-${dayColor}">日 ${formatSignedPct(diag.change_pct)}</div>
                </div>
              </a>
            </div>

            <div class="watch-meta-row">
              <div class="watch-badges">
                <span class="risk-badge risk-${diag.risk_level}">${riskBadgeText}</span>
                <span class="recommend-tier-pill ${diag.tier.pillCls} tabular">推荐 ${diag.recommend_score}/100</span>
              </div>
              <div class="watch-card-actions">
                <button type="button" class="watch-mini-btn" data-diag-code="${escapeHtml(diag.code)}">深度诊断</button>
                <button type="button" class="unstar-btn" data-unstar-code="${escapeHtml(diag.code)}">取消</button>
              </div>
            </div>

            ${alertDrawerHtml}
          </article>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 3 — Historical 5-Day Backtest Review
  // -------------------------------------------------------------------------

  function renderBacktestReview() {
    const history = state.historyData;
    const winrateGrid = document.getElementById('winrate-grid');
    const historyList = document.getElementById('history-list');
    const overallPill = document.getElementById('overall-winrate-pill');
    const periodSub = document.getElementById('backtest-period-subtitle');

    if (!history || !history.summary) {
      if (winrateGrid) winrateGrid.innerHTML = '';
      if (historyList) {
        historyList.innerHTML = '<div class="empty-state"><p>暂无历史推荐复盘记录，每日自动更新后将逐步累积。</p></div>';
      }
      return;
    }

    const overall = history.summary.overall || {};
    if (overallPill) {
      overallPill.textContent =
        overall.win_rate != null
          ? `综合胜率 ${overall.win_rate}% · 均${formatSignedPct(overall.avg_return_pct)}`
          : '首期已建档 · 次日开始统计';
    }

    const evalDates = Array.isArray(history.evaluated_dates) ? history.evaluated_dates : [];
    if (periodSub) {
      if (evalDates.length > 0) {
        periodSub.textContent = `追踪 ${formatShortDate(evalDates[evalDates.length - 1])} 至 ${formatShortDate(evalDates[0])}（共${evalDates.length}个交易日）推荐至今区间涨跌`;
      } else {
        periodSub.textContent = '已记录首日实盘基准，次个交易日 08:15 起自动回算近5日胜率';
      }
    }

    const stratSummaries = history.summary.strategies || {};
    if (winrateGrid) {
      winrateGrid.innerHTML = STRATEGY_ORDER.map((key) => {
        const s = stratSummaries[key] || { name: STRATEGY_LABELS[key] };
        const wr = s.win_rate;
        const avg = s.avg_return_pct;
        const avgColor = getDirectionColor(avg, 'cn_red_up');
        const wrBarWidth = wr != null ? clamp(Number(wr), 0, 100) : 0;
        const wrColor = wr != null && wr >= 50 ? 'color-red' : 'color-green';

        const bestHtml = s.best_pick
          ? `<div class="winrate-best">
               <span class="winrate-best-name">佳 · ${escapeHtml(s.best_pick.name)}</span>
               <span class="winrate-best-ret tabular color-${getDirectionColor(s.best_pick.return_pct, 'cn_red_up')}">${formatSignedPct(s.best_pick.return_pct)}</span>
             </div>`
          : '<div class="winrate-best"><span class="winrate-best-name">等待次日收盘统计</span></div>';

        return `
          <div class="winrate-card">
            <div class="winrate-title">${escapeHtml(s.name || STRATEGY_LABELS[key])}</div>
            <div class="winrate-num tabular ${wr != null ? wrColor : ''}">${wr != null ? `${wr}%` : '--'}</div>
            <div class="winrate-bar-bg">
              <div class="winrate-bar-fill" style="width:${wrBarWidth}%; background:${wr != null && wr >= 50 ? 'var(--red)' : 'var(--green)'}"></div>
            </div>
            <div class="winrate-meta">
              <span class="winrate-avg tabular color-${avgColor}">均 ${avg != null ? formatSignedPct(avg) : '--'}</span>
              <span class="tabular">${s.win_count ?? 0}/${s.total_count ?? 0}只上涨</span>
              ${bestHtml}
            </div>
          </div>
        `;
      }).join('');
    }

    document.querySelectorAll('#history-filter-pills .mini-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.hstrategy === state.historyStrategyFilter);
    });

    const records = Array.isArray(history.records) ? history.records : [];
    const latestTradeDate = history.a_share_trade_date || state.latestData?.a_share_trade_date || '';
    const pastFive = records.filter((r) => r.trade_date && r.trade_date < latestTradeDate).slice(0, 5);
    const displayRecords = pastFive.length > 0 ? pastFive : records.slice(0, 5);

    if (!historyList) return;
    if (displayRecords.length === 0) {
      historyList.innerHTML = '<div class="empty-state"><p>首期数据已记录，下个交易日起自动计算区间收益。</p></div>';
      return;
    }

    historyList.innerHTML = displayRecords
      .map((rec) => {
        const rows = [];
        const keysToShow = state.historyStrategyFilter === 'all' ? STRATEGY_ORDER : [state.historyStrategyFilter];
        keysToShow.forEach((sKey) => {
          (rec.picks?.[sKey] || []).forEach((item) => {
            rows.push({ ...item, strategy_key: sKey, strategy_name: STRATEGY_LABELS[sKey] || sKey });
          });
        });
        if (rows.length === 0) return '';

        const wins = rows.filter((x) => Number(x.return_pct) > 0).length;
        const avgDay = rows.reduce((acc, x) => acc + (Number(x.return_pct) || 0), 0) / rows.length;
        const avgDayColor = getDirectionColor(avgDay, 'cn_red_up');

        const rowsHtml = rows
          .map((item) => {
            const retColor = getDirectionColor(item.return_pct, 'cn_red_up');
            const url = buildEastmoneyUrl(item.code, item.eastmoney_market);
            return `
              <a class="history-row" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
                <div class="history-row-left">
                  <div class="history-stock-top">
                    <span class="history-stock-name">${escapeHtml(item.name)}</span>
                    <span class="stock-code tabular">${escapeHtml(item.code)}</span>
                    <span class="history-strat-tag">${escapeHtml(item.strategy_name)}</span>
                  </div>
                  <div class="history-price-trace tabular">
                    入选 ¥${formatNumber(item.rec_price, 2)} → 最新 ¥${formatNumber(item.latest_price, 2)}
                  </div>
                </div>
                <span class="history-ret-pill tabular pill-${retColor}">${formatSignedPct(item.return_pct)}</span>
              </a>
            `;
          })
          .join('');

        return `
          <article class="history-day-card">
            <div class="history-day-head">
              <span class="tabular">${escapeHtml(rec.trade_date)} 推荐</span>
              <span class="history-day-stat tabular">
                ${wins}/${rows.length} 涨 · 均 <span class="color-${avgDayColor}">${formatSignedPct(avgDay)}</span>
              </span>
            </div>
            <div class="history-rows">${rowsHtml}</div>
          </article>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Indexing & Full Render
  // -------------------------------------------------------------------------

  function buildMarketIndex(marketData, latest) {
    const byCode = {};
    if (marketData && Array.isArray(marketData.stocks)) {
      marketData.stocks.forEach((row) => {
        if (!Array.isArray(row) || row.length < 4) return;
        const code = String(row[0]).padStart(6, '0');
        byCode[code] = {
          code,
          name: String(row[1] || ''),
          price: Number(row[2]) || 0,
          chg: Number(row[3]) || 0,
          turn: Number(row[4]) || 0,
          amt_yi: Number(row[5]) || 0,
          pe: Number(row[6]) || 0,
          mv_yi: Number(row[7]) || 0,
          mb: Number(row[8]) ? 1 : 0,
        };
      });
    }

    // Ensure all latest.json strategy stocks are always searchable too
    const strategies = latest?.strategies || {};
    STRATEGY_ORDER.forEach((key) => {
      (strategies[key]?.stocks || []).forEach((s) => {
        const code = String(s.code).padStart(6, '0');
        if (!byCode[code]) {
          byCode[code] = {
            code,
            name: s.name,
            price: Number(s.price) || 0,
            chg: Number(s.change_pct) || 0,
            turn: Number(s.turnover_rate) || 0,
            amt_yi: Number(s.amount_yi) || 0,
            pe: Number(s.pe_ttm) || 0,
            mv_yi: Number(s.market_cap_yi) || 0,
            mb: 1,
          };
        }
      });
    });

    state.marketByCode = byCode;
    state.marketList = Object.values(byCode);
  }

  function buildStockLookupIndex(latest) {
    const map = {};
    const strategies = latest?.strategies || {};
    STRATEGY_ORDER.forEach((key) => {
      (strategies[key]?.stocks || []).forEach((s) => {
        if (!map[s.code]) map[s.code] = s;
      });
    });
    state.stockIndexByCode = map;
  }

  function renderAll() {
    if (!state.latestData) return;
    buildStockLookupIndex(state.latestData);
    renderFreshness(state.latestData);
    renderSentiment(state.latestData.sentiment);
    renderIndices(state.latestData.indices);
    updateStrategyTabCounts();
    renderScreener();
    renderWatchlist();
    renderBacktestReview();
  }

  // -------------------------------------------------------------------------
  // Navigation & Event Binding
  // -------------------------------------------------------------------------

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.dataset.tab === tabName);
    });
    document.querySelectorAll('.bottom-nav .nav-item').forEach((item) => {
      const active = item.dataset.nav === tabName;
      item.classList.toggle('active', active);
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (tabName === 'review') {
      renderWatchlist();
      renderBacktestReview();
      scanWatchlistLiveRisks(false);
    }
  }

  function bindEvents() {
    document.querySelectorAll('.bottom-nav .nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.nav));
    });

    const headerPill = document.getElementById('header-freshness-pill');
    if (headerPill) headerPill.addEventListener('click', () => switchTab('overview'));

    const bdBtn = document.getElementById('toggle-breakdown-btn');
    const bdPanel = document.getElementById('sentiment-breakdown');
    if (bdBtn && bdPanel) {
      bdBtn.addEventListener('click', () => {
        const isHidden = bdPanel.classList.toggle('hidden');
        bdBtn.setAttribute('aria-expanded', String(!isHidden));
        bdBtn.textContent = isHidden ? '打分明细 ▾' : '收起明细 ▴';
      });
    }

    document.querySelectorAll('#strategy-tabs .strategy-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeStrategy = btn.dataset.strategy;
        renderScreener();
      });
    });

    const lotToggle = document.getElementById('toggle-lot-1000');
    if (lotToggle) {
      lotToggle.addEventListener('change', () => {
        state.onlyLotUnder1000 = lotToggle.checked;
        renderScreener();
      });
    }

    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        state.sortBy = sortSelect.value;
        renderScreener();
      });
    }

    document.querySelectorAll('#price-pills .price-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        state.priceFilter = btn.dataset.price;
        renderScreener();
      });
    });

    const groupBtn = document.getElementById('toggle-price-group');
    if (groupBtn) {
      groupBtn.addEventListener('click', () => {
        if (groupBtn.disabled) return;
        state.groupByPrice = !state.groupByPrice;
        renderScreener();
      });
    }

    // Tab 2 Star clicks
    const stockList = document.getElementById('stock-list');
    if (stockList) {
      stockList.addEventListener('click', (e) => {
        const starBtn = e.target.closest('.star-btn');
        if (!starBtn) return;
        e.preventDefault();
        e.stopPropagation();
        const code = starBtn.dataset.starCode;
        const stock = state.stockIndexByCode[code];
        if (!stock) return;
        const nowStarred = toggleFavorite(stock);
        starBtn.classList.toggle('is-starred', nowStarred);
        starBtn.setAttribute('aria-label', nowStarred ? '取消收藏' : '加入自选');
        renderWatchlist();
      });
    }

    // Tab 3 Search Box & Autocomplete
    const searchInput = document.getElementById('stock-search-input');
    const searchClear = document.getElementById('stock-search-clear');
    const searchForm = document.getElementById('stock-search-form');
    const searchDropdown = document.getElementById('search-dropdown');

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        const v = searchInput.value.trim();
        if (searchClear) searchClear.classList.toggle('hidden', v.length === 0);
        renderSearchDropdown(v);
      });
      searchInput.addEventListener('focus', () => {
        const v = searchInput.value.trim();
        if (v) renderSearchDropdown(v);
      });
    }

    if (searchClear && searchInput) {
      searchClear.addEventListener('click', () => {
        searchInput.value = '';
        searchClear.classList.add('hidden');
        if (searchDropdown) searchDropdown.classList.add('hidden');
        searchInput.focus();
      });
    }

    if (searchForm && searchInput) {
      searchForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const q = searchInput.value.trim();
        if (!q) return;
        if (/^\d{6}$/.test(q)) {
          runStockDiagnosis(q);
          return;
        }
        const matches = searchMarketStocks(q);
        if (matches.length > 0) {
          searchInput.value = `${matches[0].name} (${matches[0].code})`;
          if (searchClear) searchClear.classList.remove('hidden');
          runStockDiagnosis(matches[0].code);
        } else {
          showToast('未匹配到该简称，请尝试输入完整6位股票代码');
        }
      });
    }

    if (searchDropdown && searchInput) {
      searchDropdown.addEventListener('click', (e) => {
        const opt = e.target.closest('.search-option');
        if (!opt) return;
        const code = opt.dataset.pickCode;
        const item = state.marketByCode[code];
        searchInput.value = item ? `${item.name} (${code})` : code;
        if (searchClear) searchClear.classList.remove('hidden');
        runStockDiagnosis(code);
      });
    }

    document.addEventListener('click', (e) => {
      if (searchDropdown && !e.target.closest('.search-card')) {
        searchDropdown.classList.add('hidden');
      }
    });

    // Tab 3 Watchlist actions (Unstar + Deep Diagnosis)
    const watchlistContainer = document.getElementById('watchlist-container');
    if (watchlistContainer) {
      watchlistContainer.addEventListener('click', (e) => {
        const unstarBtn = e.target.closest('.unstar-btn');
        if (unstarBtn) {
          const code = unstarBtn.dataset.unstarCode;
          const item = state.favorites[code];
          if (item) {
            delete state.favorites[code];
            saveFavorites();
            showToast(`已移除 ${item.name}`);
            renderWatchlist();
            renderScreener();
            if (state.currentDiagCode === code) {
              renderDiagnosisCard(evaluateStock(code));
            }
          }
          return;
        }

        const diagBtn = e.target.closest('[data-diag-code]');
        if (diagBtn) {
          const code = diagBtn.dataset.diagCode;
          const item = state.favorites[code] || state.marketByCode[code];
          if (searchInput) {
            searchInput.value = item ? `${item.name} (${code})` : code;
            if (searchClear) searchClear.classList.remove('hidden');
          }
          window.scrollTo({ top: 0, behavior: 'smooth' });
          runStockDiagnosis(code);
        }
      });
    }

    const refreshRiskBtn = document.getElementById('refresh-risk-btn');
    if (refreshRiskBtn) {
      refreshRiskBtn.addEventListener('click', () => {
        scanWatchlistLiveRisks(true);
        showToast('正在刷新自选股实时风控预警...');
      });
    }

    const clearBtn = document.getElementById('clear-watchlist-btn');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        if (Object.keys(state.favorites).length === 0) return;
        if (window.confirm('确定清空全部自选关注股票吗？')) {
          state.favorites = {};
          saveFavorites();
          showToast('已清空自选列表');
          renderWatchlist();
          renderScreener();
        }
      });
    }

    document.querySelectorAll('#history-filter-pills .mini-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.historyStrategyFilter = btn.dataset.hstrategy;
        renderBacktestReview();
      });
    });

    const retryBtn = document.getElementById('btn-retry-load');
    if (retryBtn) retryBtn.addEventListener('click', () => loadData());

    // Instant Live Refresh Buttons (Top Header + Tab 1 Banner)
    const headerRefreshBtn = document.getElementById('btn-header-refresh');
    if (headerRefreshBtn) {
      headerRefreshBtn.addEventListener('click', () => refreshLiveMarketData());
    }
    const instantRefreshBtn = document.getElementById('btn-instant-refresh');
    if (instantRefreshBtn) {
      instantRefreshBtn.addEventListener('click', () => refreshLiveMarketData());
    }

    // Cloud Full Re-Run Modal & GitHub Actions Trigger
    const cloudBtn = document.getElementById('btn-cloud-update');
    if (cloudBtn) {
      cloudBtn.addEventListener('click', () => openCloudModal());
    }
    const modalClose = document.getElementById('cloud-modal-close');
    if (modalClose) {
      modalClose.addEventListener('click', () => closeCloudModal());
    }
    const cloudModal = document.getElementById('cloud-modal');
    if (cloudModal) {
      cloudModal.addEventListener('click', (e) => {
        if (e.target === cloudModal) closeCloudModal();
      });
    }
    const triggerCloudNow = document.getElementById('btn-trigger-cloud-now');
    if (triggerCloudNow) {
      triggerCloudNow.addEventListener('click', () => triggerCloudWorkflow());
    }
    const saveAndRunBtn = document.getElementById('btn-save-and-run-token');
    if (saveAndRunBtn) {
      saveAndRunBtn.addEventListener('click', () => {
        const input = document.getElementById('gh-token-input');
        const pat = (input?.value || '').trim();
        if (pat.length < 15) {
          showToast('请粘贴有效的 GitHub Personal Access Token');
          return;
        }
        try {
          localStorage.setItem(STORAGE_KEYS.GH_PAT, pat);
        } catch (_) {}
        if (input) input.value = '';
        triggerCloudWorkflow();
      });
    }
    const changeTokenBtn = document.getElementById('btn-change-token');
    if (changeTokenBtn) {
      changeTokenBtn.addEventListener('click', () => {
        document.getElementById('cloud-token-ready')?.classList.add('hidden');
        document.getElementById('cloud-token-setup')?.classList.remove('hidden');
      });
    }
    const clearTokenBtn = document.getElementById('btn-clear-token');
    if (clearTokenBtn) {
      clearTokenBtn.addEventListener('click', () => {
        try {
          localStorage.removeItem(STORAGE_KEYS.GH_PAT);
        } catch (_) {}
        showToast('已清除本机保存的 Token');
        syncCloudModalView();
      });
    }
  }

  // -------------------------------------------------------------------------
  // Instant Live Market Refresh (Zero-Config Tencent Batch JSONP + Raw Sync)
  // -------------------------------------------------------------------------

  function parseTxTimestampToDate(rawTs, fallbackDate) {
    const s = String(rawTs || '').trim();
    // Matches "20261204132500" or "2026/12/04 ..." or "2026-12-03 ..."
    const m1 = s.match(/^(\d{4})(\d{2})(\d{2})/);
    if (m1) return `${m1[1]}-${m1[2]}-${m1[3]}`;
    const m2 = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
    if (m2) return `${m2[1]}-${m2[2]}-${m2[3]}`;
    return fallbackDate;
  }

  async function fetchTencentBatchQuotesJSONP(txSymbols) {
    const uniq = Array.from(new Set(txSymbols.filter(Boolean)));
    if (uniq.length === 0) return {};

    const chunkSize = 40;
    const chunks = [];
    for (let i = 0; i < uniq.length; i += chunkSize) {
      chunks.push(uniq.slice(i, i + chunkSize));
    }

    await Promise.allSettled(
      chunks.map((ch) =>
        loadScriptTag(`https://qt.gtimg.cn/q=${ch.join(',')}&_t=${Date.now()}`, 'gbk', 5500)
      )
    );

    const parsed = {};
    uniq.forEach((sym) => {
      const raw = window[`v_${sym}`];
      if (typeof raw !== 'string' || !raw.includes('~')) return;
      const p = raw.split('~');
      if (p.length < 35) return;
      const price = Number(p[3]);
      if (!Number.isFinite(price) || price <= 0) return;
      const prevClose = Number(p[4]) || price;
      const change = Number(p[31]);
      const changePct = Number(p[32]);
      const amtWan = Number(p[37]) || 0;
      parsed[sym] = {
        sym,
        code: String(p[2] || '').trim(),
        name: String(p[1] || '').trim(),
        price,
        prev_close: prevClose,
        change: Number.isFinite(change) ? change : Number((price - prevClose).toFixed(2)),
        change_pct: Number.isFinite(changePct)
          ? changePct
          : prevClose > 0
            ? Number((((price - prevClose) / prevClose) * 100).toFixed(2))
            : 0,
        amount_yi: Number((amtWan / 1e4).toFixed(2)),
        turnover_rate: Number(p[38]) || 0,
        pe_ttm: Number(p[39]) || 0,
        market_cap_yi: Number(p[45]) || 0,
        volume_ratio: p.length > 49 ? Number(p[49]) || 0 : 0,
        trade_date: parseTxTimestampToDate(p[30], getBeijingTodayStr()),
      };
    });
    return parsed;
  }

  function setRefreshSpinning(spinning) {
    const headerBtn = document.getElementById('btn-header-refresh');
    const instantBtn = document.getElementById('btn-instant-refresh');
    if (headerBtn) {
      headerBtn.classList.toggle('is-spinning', spinning);
      headerBtn.disabled = spinning;
    }
    if (instantBtn) {
      instantBtn.classList.toggle('is-spinning', spinning);
      instantBtn.disabled = spinning;
      const span = instantBtn.querySelector('span');
      if (span) span.textContent = spinning ? '正在刷新行情...' : '更新当日实时数据';
    }
  }

  async function trySyncNewerRawJson() {
    if (window.location.protocol === 'file:') return false;
    const rawBase = `https://raw.githubusercontent.com/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/${GITHUB_REPO.branch}/data`;
    const t = Date.now();
    try {
      const res = await fetch(`${rawBase}/latest.json?t=${t}`, { cache: 'no-store' });
      if (!res.ok) return false;
      const remoteLatest = await res.json();
      const curTs = String(state.latestData?.updated_at || '');
      const remTs = String(remoteLatest?.updated_at || '');
      if (remTs && remTs > curTs) {
        state.latestData = remoteLatest;
        const [histRes, mktRes] = await Promise.all([
          fetch(`${rawBase}/history.json?t=${t}`, { cache: 'no-store' }).catch(() => null),
          fetch(`${rawBase}/market_index.json?t=${t}`, { cache: 'no-store' }).catch(() => null),
        ]);
        if (histRes && histRes.ok) state.historyData = await histRes.json();
        if (mktRes && mktRes.ok) buildMarketIndex(await mktRes.json(), state.latestData);
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function refreshLiveMarketData() {
    if (state.isRefreshingLive || !state.latestData) return;
    state.isRefreshingLive = true;
    setRefreshSpinning(true);

    try {
      // 1. Check if GitHub raw already has a newer full batch JSON than Pages CDN
      const syncedNewerCloud = await trySyncNewerRawJson();

      // 2. Collect all symbols to live-refresh in one fast batch (8 indices + 30 stocks + watchlist + history)
      const symbols = Object.values(INDEX_TX_MAP);
      const stockCodes = new Set();

      STRATEGY_ORDER.forEach((key) => {
        (state.latestData.strategies?.[key]?.stocks || []).forEach((s) => stockCodes.add(String(s.code).padStart(6, '0')));
      });
      Object.keys(state.favorites).forEach((c) => stockCodes.add(String(c).padStart(6, '0')));
      (state.historyData?.records || []).slice(0, 6).forEach((rec) => {
        STRATEGY_ORDER.forEach((k) => {
          (rec.picks?.[k] || []).forEach((item) => stockCodes.add(String(item.code).padStart(6, '0')));
        });
      });

      stockCodes.forEach((c) => symbols.push(codeToTxSymbol(c)));

      const quotes = await fetchTencentBatchQuotesJSONP(symbols);
      const gotCount = Object.keys(quotes).length;

      if (gotCount === 0) {
        if (syncedNewerCloud) {
          renderAll();
          showToast('已拉取云端最新数据！');
        } else {
          showToast('实时行情连接超时，请稍后重试');
        }
        return;
      }

      const todayBJ = getBeijingTodayStr();

      // 3. Patch 8 Core Indices with live quotes
      (state.latestData.indices || []).forEach((idx) => {
        const sym = INDEX_TX_MAP[idx.id];
        const q = sym ? quotes[sym] : null;
        if (!q) return;
        idx.price = Number(q.price.toFixed(2));
        idx.change = Number(q.change.toFixed(2));
        idx.change_pct = Number(q.change_pct.toFixed(2));
        if (q.trade_date) idx.trade_date = q.trade_date;
      });

      // Update A-share trade date & Sentiment live telemetry (sh_close, ma20%, nasdaq%, live turnover)
      const qSh = quotes.sh000001;
      const qSz = quotes.sz399001;
      const qIxic = quotes.usIXIC;
      if (qSh && qSh.trade_date) {
        state.latestData.a_share_trade_date = qSh.trade_date;
      }
      if (state.latestData.sentiment) {
        const sent = state.latestData.sentiment;
        if (qSh && qSh.price > 0) {
          sent.sh_close = Number(qSh.price.toFixed(2));
          if (sent.sh_ma20 > 0) {
            sent.sh_vs_ma20_pct = Number((((sent.sh_close - sent.sh_ma20) / sent.sh_ma20) * 100).toFixed(2));
            sent.above_ma20 = sent.sh_close >= sent.sh_ma20;
          }
        }
        if (qSh && qSz && qSh.amount_yi > 500 && qSz.amount_yi > 500) {
          sent.total_turnover_yi = Number((qSh.amount_yi + qSz.amount_yi).toFixed(1));
        }
        if (qIxic) {
          sent.nasdaq_change_pct = Number(qIxic.change_pct.toFixed(2));
        }
      }

      // 4. Patch all 30 Strategy Stocks + recalculate live price, lot_price, sparkline tail & recommend score
      STRATEGY_ORDER.forEach((key) => {
        const stocks = state.latestData.strategies?.[key]?.stocks || [];
        stocks.forEach((st) => {
          const sym = codeToTxSymbol(st.code);
          const q = quotes[sym];
          if (!q) return;
          st.price = Number(q.price.toFixed(2));
          st.lot_price = Math.round(st.price * 100);
          st.change_pct = Number(q.change_pct.toFixed(2));
          if (q.turnover_rate > 0) st.turnover_rate = Number(q.turnover_rate.toFixed(2));
          if (q.amount_yi > 0) st.amount_yi = q.amount_yi;
          if (q.pe_ttm) st.pe_ttm = q.pe_ttm;

          if (Array.isArray(st.sparkline) && st.sparkline.length >= 2) {
            if (qSh && qSh.trade_date && qSh.trade_date > (state.latestData.update_date || '') && !st._liveSparkAppended) {
              st.sparkline = [...st.sparkline.slice(1), st.price];
              st._liveSparkAppended = true;
            } else {
              st.sparkline[st.sparkline.length - 1] = st.price;
            }
            const base5 = st.sparkline[Math.max(0, st.sparkline.length - 6)];
            if (base5 > 0) {
              st.week_change_pct = Number((((st.price - base5) / base5) * 100).toFixed(2));
            }
          }
          if (st.ma20 > 0) {
            st.bias20_pct = Number((((st.price - st.ma20) / st.ma20) * 100).toFixed(2));
          }
          if (state.marketByCode[st.code]) {
            state.marketByCode[st.code].price = st.price;
            state.marketByCode[st.code].chg = st.change_pct;
            state.marketByCode[st.code].turn = st.turnover_rate;
          }
        });
      });

      // 5. Patch history records & recalculate live 5-day summary
      if (state.historyData && Array.isArray(state.historyData.records)) {
        state.historyData.records.forEach((rec) => {
          STRATEGY_ORDER.forEach((k) => {
            (rec.picks?.[k] || []).forEach((item) => {
              const q = quotes[codeToTxSymbol(item.code)];
              if (q && item.rec_price > 0) {
                item.latest_price = Number(q.price.toFixed(2));
                item.return_pct = Number((((item.latest_price - item.rec_price) / item.rec_price) * 100).toFixed(2));
              }
            });
          });
        });

        const latestTradeDate = state.latestData.a_share_trade_date || todayBJ;
        const past = state.historyData.records.filter((r) => r.trade_date && r.trade_date < latestTradeDate).slice(0, 5);
        if (past.length > 0 && state.historyData.summary) {
          state.historyData.a_share_trade_date = latestTradeDate;
          state.historyData.evaluated_dates = past.map((r) => r.trade_date);
          const allRets = [];
          STRATEGY_ORDER.forEach((k) => {
            const rets = [];
            let best = null;
            past.forEach((r) => {
              (r.picks?.[k] || []).forEach((item) => {
                const ret = Number(item.return_pct);
                if (!Number.isFinite(ret)) return;
                rets.push(ret);
                allRets.push(ret);
                if (!best || ret > best.return_pct) {
                  best = { code: item.code, name: item.name, trade_date: r.trade_date, return_pct: ret };
                }
              });
            });
            const sm = state.historyData.summary.strategies?.[k];
            if (sm && rets.length > 0) {
              const wins = rets.filter((x) => x > 0).length;
              sm.evaluated_days = past.length;
              sm.total_count = rets.length;
              sm.win_count = wins;
              sm.win_rate = Number(((wins / rets.length) * 100).toFixed(1));
              sm.avg_return_pct = Number((meanOf(rets)).toFixed(2));
              sm.best_pick = best;
            }
          });
          if (allRets.length > 0) {
            const ovWins = allRets.filter((x) => x > 0).length;
            state.historyData.summary.overall = {
              total_count: allRets.length,
              win_count: ovWins,
              win_rate: Number(((ovWins / allRets.length) * 100).toFixed(1)),
              avg_return_pct: Number(meanOf(allRets).toFixed(2)),
            };
          }
        }
      }

      // 6. Seed live cache quotes for watchlist items so risk alerts update immediately too
      Object.keys(state.favorites).forEach((code) => {
        const q = quotes[codeToTxSymbol(code)];
        if (q) {
          const prev = state.liveDataCache[code] || {};
          state.liveDataCache[code] = { ...prev, code, quote: q, hasLive: true, fetchedAt: Date.now() };
          if (state.marketByCode[code]) {
            state.marketByCode[code].price = q.price;
            state.marketByCode[code].chg = q.change_pct;
            state.marketByCode[code].turn = q.turnover_rate;
          }
        }
      });

      state.liveRefreshedAt = getBeijingNowStr();
      renderAll();
      if (Object.keys(state.favorites).length > 0) {
        scanWatchlistLiveRisks(false);
      }
      showToast(`已刷新 ${gotCount} 项当日最新实时行情！`);
    } catch (err) {
      showToast(`刷新失败：${err.message || '请稍后重试'}`);
    } finally {
      state.isRefreshingLive = false;
      setRefreshSpinning(false);
    }
  }

  // -------------------------------------------------------------------------
  // Cloud Full Update via GitHub Actions workflow_dispatch API + Live Polling
  // -------------------------------------------------------------------------

  function getSavedGhToken() {
    try {
      return (localStorage.getItem(STORAGE_KEYS.GH_PAT) || '').trim();
    } catch (_) {
      return '';
    }
  }

  function syncCloudModalView() {
    const hasToken = Boolean(getSavedGhToken());
    document.getElementById('cloud-token-ready')?.classList.toggle('hidden', !hasToken);
    document.getElementById('cloud-token-setup')?.classList.toggle('hidden', hasToken);
  }

  async function refreshCloudLastRunInfo() {
    const box = document.getElementById('cloud-modal-last-run');
    if (!box) return;
    box.textContent = '正在查询云端最新运行记录...';
    try {
      const apiUrl = `https://api.github.com/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/actions/workflows/${GITHUB_REPO.workflow}/runs?per_page=1`;
      const res = await fetch(apiUrl, { headers: { Accept: 'application/vnd.github+json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const run = data.workflow_runs?.[0];
      if (!run) {
        box.textContent = '云端暂无历史运行记录。';
        return;
      }
      const runBJ = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(run.created_at));
      const statusText =
        run.status === 'completed'
          ? run.conclusion === 'success'
            ? '成功 ✓'
            : `异常 (${run.conclusion})`
          : run.status === 'in_progress'
            ? '正在运行中...'
            : '排队中...';
      box.innerHTML = `最近一次云端全量更新：<strong>${escapeHtml(runBJ)}</strong> · 状态：<strong>${escapeHtml(statusText)}</strong>（触发方式：${escapeHtml(run.event)}）`;
    } catch (_) {
      box.textContent = '暂时无法连接 GitHub API 查询运行记录（请检查网络）。';
    }
  }

  function openCloudModal() {
    const modal = document.getElementById('cloud-modal');
    if (!modal) return;
    syncCloudModalView();
    modal.classList.remove('hidden');
    refreshCloudLastRunInfo();
  }

  function closeCloudModal() {
    document.getElementById('cloud-modal')?.classList.add('hidden');
  }

  function setCloudBannerStatus(msg, show = true) {
    const el = document.getElementById('cloud-run-status');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('hidden', !show);
  }

  async function triggerCloudWorkflow() {
    const pat = getSavedGhToken();
    if (!pat) {
      syncCloudModalView();
      return;
    }

    const triggerTimeMs = Date.now() - 3000;
    const apiBase = `https://api.github.com/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/actions/workflows/${GITHUB_REPO.workflow}`;

    closeCloudModal();
    setCloudBannerStatus('☁️ 正在向 GitHub Actions 发送全量更新指令...', true);

    try {
      const res = await fetch(`${apiBase}/dispatches`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${pat}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref: GITHUB_REPO.branch }),
      });

      if (res.status === 401 || res.status === 403) {
        setCloudBannerStatus('❌ Token 无效或缺少 Actions: Read and write 权限，请点击「云端全量重算」重新配置。', true);
        showToast('Token 权限不足，请检查配置');
        return;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      showToast('已触发云端全量选股更新，约 1~2 分钟自动刷新');
      setCloudBannerStatus('☁️ 云端全量选股任务已触发，正在排队等待 GitHub 服务器启动...', true);
      pollCloudWorkflowRun(triggerTimeMs, pat);
    } catch (err) {
      setCloudBannerStatus(`❌ 触发失败：${err.message || '网络连接 GitHub 异常'}`, true);
    }
  }

  function pollCloudWorkflowRun(triggerTimeMs, pat) {
    if (state.cloudPollTimer) clearInterval(state.cloudPollTimer);
    const startTs = Date.now();
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/actions/workflows/${GITHUB_REPO.workflow}/runs?per_page=3`;

    const checkOnce = async () => {
      const elapsedSec = Math.round((Date.now() - startTs) / 1000);
      if (elapsedSec > 360) {
        clearInterval(state.cloudPollTimer);
        state.cloudPollTimer = null;
        setCloudBannerStatus('⏱ 云端任务耗时较长，请稍后点击「更新当日实时数据」拉取最新结果。', true);
        return;
      }

      try {
        const headers = { Accept: 'application/vnd.github+json' };
        if (pat) headers.Authorization = `Bearer ${pat}`;
        const res = await fetch(`${apiUrl}&_t=${Date.now()}`, { headers, cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        const run = (data.workflow_runs || []).find((r) => new Date(r.created_at).getTime() >= triggerTimeMs);

        if (!run) {
          setCloudBannerStatus(`☁️ 已提交触发指令，等待云端创建任务（已耗时 ${elapsedSec}s）...`, true);
          return;
        }
        if (run.status === 'queued' || run.status === 'waiting') {
          setCloudBannerStatus(`☁️ 云端全量选股排队中（已耗时 ${elapsedSec}s）...`, true);
          return;
        }
        if (run.status === 'in_progress') {
          setCloudBannerStatus(`☁️ 正在云端抓取 5500+ 只 A 股并重算策略与情绪（已耗时 ${elapsedSec}s）...`, true);
          return;
        }
        if (run.status === 'completed') {
          clearInterval(state.cloudPollTimer);
          state.cloudPollTimer = null;
          if (run.conclusion === 'success') {
            setCloudBannerStatus('✅ 云端全量更新成功！正在直连拉取最新选股与情绪数据...', true);
            const ok = await loadData({ preferRaw: true });
            state.liveRefreshedAt = null;
            renderAll();
            setCloudBannerStatus(
              ok ? '✅ 已同步最新云端全量选股与大盘情绪数据！' : '✅ 云端已完成，请稍后刷新页面查看。',
              true
            );
            showToast('云端全量更新完成，页面已刷新！');
            setTimeout(() => setCloudBannerStatus('', false), 8000);
          } else {
            setCloudBannerStatus(`⚠️ 云端任务结束（状态：${run.conclusion}），可前往 GitHub Actions 查看日志。`, true);
          }
        }
      } catch (_) {}
    };

    state.cloudPollTimer = setInterval(checkOnce, 6000);
    setTimeout(checkOnce, 3500);
  }

  // -------------------------------------------------------------------------
  // Data Loader (GitHub Pages HTTP Fetch + Raw Fallback + Local file:// Preview)
  // -------------------------------------------------------------------------

  async function loadData(options = {}) {
    const errBanner = document.getElementById('global-error-banner');
    const errMsg = document.getElementById('global-error-msg');
    if (errBanner) errBanner.classList.add('hidden');

    const cacheBust = Date.now();
    const base =
      options.preferRaw && window.location.protocol !== 'file:'
        ? `https://raw.githubusercontent.com/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/${GITHUB_REPO.branch}/data`
        : './data';

    try {
      const [latestRes, historyRes, marketRes] = await Promise.all([
        fetch(`${base}/latest.json?t=${cacheBust}`, { cache: 'no-store' }),
        fetch(`${base}/history.json?t=${cacheBust}`, { cache: 'no-store' }).catch(() => null),
        fetch(`${base}/market_index.json?t=${cacheBust}`, { cache: 'no-store' }).catch(() => null),
      ]);

      if (!latestRes || !latestRes.ok) {
        throw new Error(`HTTP ${latestRes ? latestRes.status : 'NETWORK'}`);
      }
      state.latestData = await latestRes.json();
      state.historyData = historyRes && historyRes.ok ? await historyRes.json() : null;
      const marketJson = marketRes && marketRes.ok ? await marketRes.json() : null;
      buildMarketIndex(marketJson, state.latestData);
      state.usedFileFallback = false;
      renderAll();
      return true;
    } catch (err) {
      if (window.location.protocol === 'file:' && typeof FILE_PREVIEW_FALLBACK !== 'undefined') {
        state.latestData = FILE_PREVIEW_FALLBACK.latest;
        state.historyData = FILE_PREVIEW_FALLBACK.history;
        buildMarketIndex(FILE_PREVIEW_FALLBACK.market_index, state.latestData);
        state.usedFileFallback = true;
        renderAll();
        return true;
      }

      if (errBanner) errBanner.classList.remove('hidden');
      if (errMsg) {
        errMsg.textContent = `无法加载 data/latest.json（${err.message || '网络异常'}），请确认文件存在或稍后重试。`;
      }
      return false;
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    initThemeToggle();
    loadFavorites();
    bindEvents();
    loadData();
  });

  // Offline file:// direct-open fallback (GitHub Pages always fetches data/*.json)
  var FILE_PREVIEW_FALLBACK = {"latest":{"updated_at":"2026-12-03 20:11","update_date":"2026-12-03","a_share_trade_date":"2026-12-03","status":"success","module_status":{"indices":"success","sentiment":"success","strategies":"success"},"warnings":[],"universe_rule":"仅限沪深主板（600/601/603/605/000/001/002/003），已剔除ST/亏损/微盘/低流动性/涨停股","indices":[{"id":"sh","code":"000001","name":"上证指数","market":"CN","color_rule":"cn_red_up","price":3664.02,"change":-3.74,"change_pct":-0.1,"week_change_pct":5.38,"trade_date":"2026-12-03"},{"id":"sz","code":"399001","name":"深证成指","market":"CN","color_rule":"cn_red_up","price":11035.2,"change":-27.23,"change_pct":-0.25,"week_change_pct":9.43,"trade_date":"2026-12-03"},{"id":"cyb","code":"399006","name":"创业板指","market":"CN","color_rule":"cn_red_up","price":2464.51,"change":-19.79,"change_pct":-0.8,"week_change_pct":12.54,"trade_date":"2026-12-03"},{"id":"hs300","code":"000300","name":"沪深300","market":"CN","color_rule":"cn_red_up","price":4059.93,"change":-16.16,"change_pct":-0.4,"week_change_pct":4.09,"trade_date":"2026-12-03"},{"id":"hsi","code":"HSI","name":"恒生指数","market":"HK","color_rule":"cn_red_up","price":22536.62,"change":-126.73,"change_pct":-0.56,"week_change_pct":1.39,"trade_date":"2026-12-03"},{"id":"ixic","code":"IXIC","name":"纳斯达克综合指数","market":"US","color_rule":"us_green_up","price":24689.01,"change":-111.04,"change_pct":-0.45,"week_change_pct":4.03,"trade_date":"2026-12-02"},{"id":"spx","code":"SPX","name":"标普500","market":"US","color_rule":"us_green_up","price":7401.26,"change":-2.94,"change_pct":-0.04,"week_change_pct":2.78,"trade_date":"2026-12-02"},{"id":"dji","code":"DJI","name":"道琼斯工业平均指数","market":"US","color_rule":"us_green_up","price":51257.32,"change":321.99,"change_pct":0.63,"week_change_pct":2.48,"trade_date":"2026-12-02"}],"sentiment":{"score":71,"level":"温和偏暖","action_advice":"正常参与（半仓左右）","position_hint":"4~6成中仓","tone":"warm","reasons":["上涨家数达3,533只（涨停88只），市场赚钱效应较强","两市成交1.63万亿，较前日缩量825亿，追高意愿有所降温","上证站稳20日均线上方（+1.58%，且均线向上），隔夜纳指-0.45%"],"up_count":3533,"down_count":1866,"flat_count":176,"total_active":5575,"limit_up_count":88,"limit_down_count":15,"total_turnover_yi":16282.7,"turnover_diff_yi":-824.9,"turnover_diff_pct":-4.82,"sh_close":3664.02,"sh_ma20":3606.88,"sh_vs_ma20_pct":1.58,"above_ma20":true,"ma20_slope_up":true,"nasdaq_change_pct":-0.45,"score_breakdown":{"breadth":22.7,"limits":12.1,"volume":14.0,"trend":17.9,"overseas":4.1}},"strategies":{"trend_pullback":{"key":"trend_pullback","name":"趋势回踩","short_name":"趋势回踩","description":"均线多头排列（站稳20日线且均线向上），近1~3日温和缩量回踩不破10日线，博弈趋势延续的稳健低吸。","count":10,"stocks":[{"code":"600360","name":"华微电子","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"半导体","price":9.57,"lot_price":957,"change_pct":-1.95,"week_change_pct":9.87,"turnover_rate":5.31,"volume_ratio":1.38,"amount_yi":4.9,"market_cap_yi":91.9,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[9.01,9.08,9.04,8.29,8.71,9.38,9.7,9.32,9.76,9.57],"score":85.8,"ma10":9.19,"ma20":8.96,"bias20_pct":6.81,"support_price":9.19,"recommend_score":88,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"601318","name":"中国平安","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"保险Ⅱ","price":55.52,"lot_price":5552,"change_pct":-0.07,"week_change_pct":1.72,"turnover_rate":0.37,"volume_ratio":1.07,"amount_yi":21.6,"market_cap_yi":10053.4,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[55.46,53.7,54.88,54.88,54.58,55.01,55.8,56.2,55.56,55.52],"score":84.4,"ma10":55.16,"ma20":53.78,"bias20_pct":3.24,"support_price":55.16,"recommend_score":82,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"600519","name":"贵州茅台","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"白酒Ⅱ","price":1485.0,"lot_price":148500,"change_pct":0.22,"week_change_pct":1.09,"turnover_rate":0.24,"volume_ratio":0.99,"amount_yi":44.04,"market_cap_yi":18563.7,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[1485.75,1439.0,1460.0,1474.84,1469.0,1472.36,1465.5,1481.06,1481.78,1485.0],"score":77.1,"ma10":1471.43,"ma20":1434.64,"bias20_pct":3.51,"support_price":1471.43,"recommend_score":80,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"603259","name":"药明康德","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"医疗服务","price":152.3,"lot_price":15230,"change_pct":1.67,"week_change_pct":3.61,"turnover_rate":0.91,"volume_ratio":0.96,"amount_yi":34.25,"market_cap_yi":4622.2,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[140.8,146.55,144.3,142.79,147.0,153.99,153.5,150.99,149.8,152.3],"score":76.7,"ma10":148.2,"ma20":144.49,"bias20_pct":5.41,"support_price":148.2,"recommend_score":80,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"001360","name":"南矿集团","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"专用设备","price":18.7,"lot_price":1870,"change_pct":3.6,"week_change_pct":12.65,"turnover_rate":5.44,"volume_ratio":1.03,"amount_yi":1.28,"market_cap_yi":38.1,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[15.9,17.49,17.58,16.19,16.6,18.11,19.09,18.38,18.05,18.7],"score":79.9,"ma10":17.61,"ma20":17.17,"bias20_pct":8.91,"support_price":17.61,"recommend_score":76,"recommend_label":"值得关注","risk_level":"low","risk_notes":[]},{"code":"603078","name":"江化微","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"电子化学品Ⅱ","price":30.85,"lot_price":3085,"change_pct":-2.34,"week_change_pct":17.61,"turnover_rate":15.49,"volume_ratio":1.6,"amount_yi":19.36,"market_cap_yi":119.0,"tags":["站上20日线","回踩10日线","净利为正"],"sparkline":[24.78,25.57,27.34,24.61,26.23,28.85,30.36,32.15,31.59,30.85],"score":79.4,"ma10":28.23,"ma20":27.52,"bias20_pct":12.1,"support_price":28.23,"recommend_score":75,"recommend_label":"值得关注","risk_level":"low","risk_notes":[]},{"code":"600887","name":"伊利股份","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"饮料乳品","price":32.91,"lot_price":3291,"change_pct":-0.36,"week_change_pct":-1.56,"turnover_rate":0.81,"volume_ratio":1.11,"amount_yi":16.83,"market_cap_yi":2081.7,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[33.35,32.85,33.0,33.58,33.43,32.63,32.44,32.85,33.03,32.91],"score":84.2,"ma10":33.01,"ma20":32.68,"bias20_pct":0.7,"support_price":33.01,"recommend_score":73,"recommend_label":"值得关注","risk_level":"low","risk_notes":[]},{"code":"601766","name":"中国中车","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"轨交设备Ⅱ","price":6.65,"lot_price":665,"change_pct":1.06,"week_change_pct":-1.63,"turnover_rate":0.43,"volume_ratio":0.99,"amount_yi":6.97,"market_cap_yi":1908.5,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[6.73,6.65,6.64,6.67,6.76,6.66,6.63,6.71,6.58,6.65],"score":81.9,"ma10":6.67,"ma20":6.6,"bias20_pct":0.76,"support_price":6.67,"recommend_score":72,"recommend_label":"值得关注","risk_level":"low","risk_notes":[]},{"code":"601328","name":"交通银行","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"国有大型银行Ⅱ","price":8.9,"lot_price":890,"change_pct":0.34,"week_change_pct":-3.99,"turnover_rate":0.53,"volume_ratio":1.08,"amount_yi":12.15,"market_cap_yi":7864.4,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[8.98,8.93,8.98,9.14,9.27,9.02,8.77,8.9,8.87,8.9],"score":78.5,"ma10":8.98,"ma20":8.89,"bias20_pct":0.11,"support_price":8.98,"recommend_score":71,"recommend_label":"值得关注","risk_level":"low","risk_notes":[]},{"code":"002584","name":"西陇科学","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"电子化学品Ⅱ","price":9.04,"lot_price":904,"change_pct":-0.66,"week_change_pct":3.55,"turnover_rate":31.54,"volume_ratio":1.5,"amount_yi":14.28,"market_cap_yi":52.9,"tags":["站上20日线","回踩10日线","净利为正"],"sparkline":[7.73,8.5,8.62,8.79,8.73,9.17,9.13,9.29,9.1,9.04],"score":84.8,"ma10":8.81,"ma20":8.59,"bias20_pct":5.24,"support_price":8.81,"recommend_score":67,"recommend_label":"谨慎观察","risk_level":"medium","risk_notes":["换手率偏高(31.5%)，注意资金分歧"]}]},"volume_breakout":{"key":"volume_breakout","name":"放量启动","short_name":"放量启动","description":"近5日温和放量（量比>1.3），股价刚刚突破近20日震荡区间或阶段新高，且当日未涨停透支，捕捉启动初段。","count":10,"stocks":[{"code":"601727","name":"上海电气","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"其他电源设备Ⅱ","price":6.18,"lot_price":618,"change_pct":3.52,"week_change_pct":9.38,"turnover_rate":1.04,"volume_ratio":1.87,"amount_yi":8.09,"market_cap_yi":960.4,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[5.87,5.85,5.85,5.77,5.65,6.21,6.1,5.98,5.97,6.18],"score":77.1,"ma10":5.94,"ma20":5.79,"bias20_pct":6.74,"support_price":5.94,"recommend_score":84,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"002414","name":"高德红外","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"军工电子Ⅱ","price":11.18,"lot_price":1118,"change_pct":4.49,"week_change_pct":7.71,"turnover_rate":2.94,"volume_ratio":1.47,"amount_yi":10.99,"market_cap_yi":477.5,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[9.46,10.41,10.42,10.19,10.38,10.89,11.06,10.69,10.7,11.18],"score":81.9,"ma10":10.54,"ma20":10.28,"bias20_pct":8.75,"support_price":10.54,"recommend_score":83,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"002721","name":"金一文化","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"饰品","price":2.47,"lot_price":247,"change_pct":5.56,"week_change_pct":4.66,"turnover_rate":4.25,"volume_ratio":1.77,"amount_yi":2.72,"market_cap_yi":65.7,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[2.16,2.23,2.24,2.19,2.36,2.44,2.43,2.34,2.34,2.47],"score":83.4,"ma10":2.32,"ma20":2.26,"bias20_pct":9.29,"support_price":2.32,"recommend_score":82,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"603486","name":"科沃斯","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"小家电","price":50.4,"lot_price":5040,"change_pct":3.47,"week_change_pct":9.35,"turnover_rate":1.69,"volume_ratio":1.35,"amount_yi":4.91,"market_cap_yi":292.8,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[49.0,49.19,48.73,47.38,46.09,49.35,50.02,48.0,48.71,50.4],"score":74.8,"ma10":48.69,"ma20":47.47,"bias20_pct":6.17,"support_price":48.69,"recommend_score":82,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"603799","name":"华友钴业","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"能源金属","price":33.99,"lot_price":3399,"change_pct":1.74,"week_change_pct":11.81,"turnover_rate":3.53,"volume_ratio":1.58,"amount_yi":22.71,"market_cap_yi":643.6,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[28.5,29.89,31.6,30.09,30.4,32.68,33.14,33.98,33.41,33.99],"score":75.0,"ma10":31.77,"ma20":30.98,"bias20_pct":9.72,"support_price":31.77,"recommend_score":81,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"603025","name":"大豪科技","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"自动化设备","price":12.82,"lot_price":1282,"change_pct":6.74,"week_change_pct":17.08,"turnover_rate":1.75,"volume_ratio":2.73,"amount_yi":2.43,"market_cap_yi":143.2,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[11.24,11.43,11.48,10.97,10.95,11.58,12.0,11.74,12.01,12.82],"score":97.0,"ma10":11.62,"ma20":11.33,"bias20_pct":13.15,"support_price":11.62,"recommend_score":73,"recommend_label":"值得关注","risk_level":"low","risk_notes":[]},{"code":"600610","name":"中毅达","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"化学原料","price":7.38,"lot_price":738,"change_pct":6.96,"week_change_pct":13.54,"turnover_rate":9.24,"volume_ratio":2.1,"amount_yi":4.75,"market_cap_yi":79.1,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[6.06,6.19,6.19,6.02,6.5,6.57,6.66,6.94,6.9,7.38],"score":96.6,"ma10":6.54,"ma20":6.38,"bias20_pct":15.67,"support_price":6.54,"recommend_score":68,"recommend_label":"值得关注","risk_level":"medium","risk_notes":["偏离20日线+15.7%，短线超买谨防回调"]},{"code":"603109","name":"神驰机电","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"汽车零部件","price":17.26,"lot_price":1726,"change_pct":3.66,"week_change_pct":13.18,"turnover_rate":7.22,"volume_ratio":2.27,"amount_yi":2.52,"market_cap_yi":36.0,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[13.16,14.08,14.45,13.86,15.25,15.72,16.1,15.14,16.65,17.26],"score":94.9,"ma10":15.17,"ma20":14.79,"bias20_pct":16.7,"support_price":15.17,"recommend_score":68,"recommend_label":"值得关注","risk_level":"medium","risk_notes":["偏离20日线+16.7%，短线超买谨防回调"]},{"code":"605020","name":"永和股份","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"化学制品","price":29.94,"lot_price":2994,"change_pct":6.93,"week_change_pct":21.21,"turnover_rate":4.78,"volume_ratio":2.73,"amount_yi":7.23,"market_cap_yi":152.9,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[25.25,25.8,25.65,24.7,24.7,26.65,27.19,27.0,28.0,29.94],"score":95.3,"ma10":26.49,"ma20":25.83,"bias20_pct":15.91,"support_price":26.49,"recommend_score":59,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+15.9%，短线超买谨防回调","近5日大涨+21.2%，忌盲目追高"]},{"code":"600826","name":"兰生股份","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"专业服务","price":9.05,"lot_price":905,"change_pct":6.85,"week_change_pct":19.55,"turnover_rate":2.54,"volume_ratio":2.08,"amount_yi":1.65,"market_cap_yi":65.5,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[7.58,7.84,7.9,7.68,7.57,7.94,8.35,8.13,8.47,9.05],"score":92.3,"ma10":8.05,"ma20":7.85,"bias20_pct":15.29,"support_price":8.05,"recommend_score":57,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+15.3%，短线超买谨防回调","近5日大涨+19.6%，忌盲目追高"]}]},"mainline_momentum":{"key":"mainline_momentum","name":"主线动量","short_name":"主线动量","description":"聚焦近期资金活跃的强势主线行业，筛选近5日领涨且换手率健康（3%~15%）的纯主板活跃标的。","count":10,"stocks":[{"code":"002709","name":"天赐材料","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"电池","price":25.66,"lot_price":2566,"change_pct":2.31,"week_change_pct":15.38,"turnover_rate":4.89,"volume_ratio":1.63,"amount_yi":18.96,"market_cap_yi":523.1,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[23.92,24.36,23.93,22.32,22.24,23.98,25.05,25.08,25.08,25.66],"score":96.9,"ma10":24.16,"ma20":23.56,"bias20_pct":8.91,"support_price":24.16,"recommend_score":83,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"002497","name":"雅化集团","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"化学制品","price":12.68,"lot_price":1268,"change_pct":7.46,"week_change_pct":16.54,"turnover_rate":10.8,"volume_ratio":3.78,"amount_yi":14.34,"market_cap_yi":146.1,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[11.59,11.73,11.53,10.96,10.88,11.48,11.79,11.77,11.8,12.68],"score":96.1,"ma10":11.62,"ma20":11.33,"bias20_pct":11.92,"support_price":11.62,"recommend_score":83,"recommend_label":"强烈关注","risk_level":"low","risk_notes":[]},{"code":"600487","name":"亨通光电","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"通信设备","price":42.6,"lot_price":4260,"change_pct":-1.53,"week_change_pct":22.91,"turnover_rate":4.71,"volume_ratio":1.33,"amount_yi":49.57,"market_cap_yi":1050.7,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[36.01,37.0,36.5,34.2,34.66,38.13,41.94,41.48,43.26,42.6],"score":99.9,"ma10":38.58,"ma20":37.62,"bias20_pct":13.24,"support_price":38.58,"recommend_score":67,"recommend_label":"谨慎观察","risk_level":"medium","risk_notes":["近5日大涨+22.9%，忌盲目追高"]},{"code":"000938","name":"紫光股份","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"IT服务Ⅱ","price":26.36,"lot_price":2636,"change_pct":-1.16,"week_change_pct":23.01,"turnover_rate":5.03,"volume_ratio":1.38,"amount_yi":37.87,"market_cap_yi":753.9,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[21.9,22.41,22.32,20.96,21.43,23.57,25.63,25.2,26.67,26.36],"score":99.0,"ma10":23.64,"ma20":23.05,"bias20_pct":14.36,"support_price":23.64,"recommend_score":67,"recommend_label":"谨慎观察","risk_level":"medium","risk_notes":["近5日大涨+23.0%，忌盲目追高"]},{"code":"002384","name":"东山精密","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"元件","price":89.09,"lot_price":8909,"change_pct":0.01,"week_change_pct":22.85,"turnover_rate":8.36,"volume_ratio":1.06,"amount_yi":104.23,"market_cap_yi":1734.6,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[67.6,71.47,72.7,69.8,72.52,79.77,87.75,88.19,89.08,89.09],"score":102.0,"ma10":78.8,"ma20":76.83,"bias20_pct":15.96,"support_price":78.8,"recommend_score":59,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+16.0%，短线超买谨防回调","近5日大涨+22.9%，忌盲目追高"]},{"code":"600498","name":"烽火通信","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"通信设备","price":31.29,"lot_price":3129,"change_pct":-2.77,"week_change_pct":26.22,"turnover_rate":8.79,"volume_ratio":1.56,"amount_yi":35.47,"market_cap_yi":425.0,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[24.32,25.09,25.09,23.61,24.79,27.27,30.0,29.49,32.18,31.29],"score":98.8,"ma10":27.31,"ma20":26.63,"bias20_pct":17.5,"support_price":27.31,"recommend_score":59,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+17.5%，短线超买谨防回调","近5日大涨+26.2%，忌盲目追高"]},{"code":"600105","name":"永鼎股份","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"通信设备","price":24.23,"lot_price":2423,"change_pct":0.92,"week_change_pct":27.06,"turnover_rate":7.24,"volume_ratio":1.32,"amount_yi":25.78,"market_cap_yi":354.2,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[19.2,20.1,19.91,18.91,19.07,20.98,23.08,22.92,24.01,24.23],"score":97.9,"ma10":21.24,"ma20":20.71,"bias20_pct":17.0,"support_price":21.24,"recommend_score":59,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+17.0%，短线超买谨防回调","近5日大涨+27.1%，忌盲目追高"]},{"code":"002491","name":"通鼎互联","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"通信设备","price":14.5,"lot_price":1450,"change_pct":-1.23,"week_change_pct":25.98,"turnover_rate":10.94,"volume_ratio":1.48,"amount_yi":18.86,"market_cap_yi":178.3,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[11.51,12.13,11.9,11.26,11.51,12.66,13.66,13.99,14.68,14.5],"score":96.9,"ma10":12.78,"ma20":12.46,"bias20_pct":16.37,"support_price":12.78,"recommend_score":59,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+16.4%，短线超买谨防回调","近5日大涨+26.0%，忌盲目追高"]},{"code":"002396","name":"星网锐捷","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"通信设备","price":25.02,"lot_price":2502,"change_pct":-0.91,"week_change_pct":25.1,"turnover_rate":7.34,"volume_ratio":0.96,"amount_yi":14.0,"market_cap_yi":189.5,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[20.3,20.42,20.5,19.2,20.0,22.0,24.08,23.66,25.25,25.02],"score":96.0,"ma10":22.04,"ma20":21.49,"bias20_pct":16.43,"support_price":22.04,"recommend_score":59,"recommend_label":"谨慎观察","risk_level":"high","risk_notes":["偏离20日线+16.4%，短线超买谨防回调","近5日大涨+25.1%，忌盲目追高"]},{"code":"600601","name":"方正科技","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"元件","price":9.98,"lot_price":998,"change_pct":1.32,"week_change_pct":26.49,"turnover_rate":12.38,"volume_ratio":1.72,"amount_yi":52.71,"market_cap_yi":442.9,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[7.91,8.12,8.08,7.75,7.89,8.64,9.3,8.95,9.85,9.98],"score":96.1,"ma10":8.65,"ma20":8.43,"bias20_pct":18.39,"support_price":8.65,"recommend_score":52,"recommend_label":"暂不建议","risk_level":"high","risk_notes":["偏离20日线+18.4%，短线超买谨防回调","近5日大涨+26.5%，忌盲目追高"]}]}}},"history":{"updated_at":"2026-12-03 20:11","a_share_trade_date":"2026-12-03","lookback_days":5,"evaluated_dates":[],"summary":{"overall":{"total_count":0,"win_count":0,"win_rate":null,"avg_return_pct":null},"strategies":{"trend_pullback":{"key":"trend_pullback","name":"趋势回踩","evaluated_days":0,"total_count":0,"win_count":0,"win_rate":null,"avg_return_pct":null,"best_pick":null},"volume_breakout":{"key":"volume_breakout","name":"放量启动","evaluated_days":0,"total_count":0,"win_count":0,"win_rate":null,"avg_return_pct":null,"best_pick":null},"mainline_momentum":{"key":"mainline_momentum","name":"主线动量","evaluated_days":0,"total_count":0,"win_count":0,"win_rate":null,"avg_return_pct":null,"best_pick":null}}},"records":[{"trade_date":"2026-12-03","update_date":"2026-12-03","picks":{"trend_pullback":[{"code":"600360","name":"华微电子","board":"沪市主板","industry":"半导体","eastmoney_market":1,"rec_price":9.57,"latest_price":9.57,"return_pct":0.0},{"code":"002584","name":"西陇科学","board":"深市主板","industry":"电子化学品Ⅱ","eastmoney_market":0,"rec_price":9.04,"latest_price":9.04,"return_pct":0.0},{"code":"601318","name":"中国平安","board":"沪市主板","industry":"保险Ⅱ","eastmoney_market":1,"rec_price":55.52,"latest_price":55.52,"return_pct":0.0},{"code":"600887","name":"伊利股份","board":"沪市主板","industry":"饮料乳品","eastmoney_market":1,"rec_price":32.91,"latest_price":32.91,"return_pct":0.0},{"code":"601766","name":"中国中车","board":"沪市主板","industry":"轨交设备Ⅱ","eastmoney_market":1,"rec_price":6.65,"latest_price":6.65,"return_pct":0.0},{"code":"600519","name":"贵州茅台","board":"沪市主板","industry":"白酒Ⅱ","eastmoney_market":1,"rec_price":1485.0,"latest_price":1485.0,"return_pct":0.0},{"code":"603259","name":"药明康德","board":"沪市主板","industry":"医疗服务","eastmoney_market":1,"rec_price":152.3,"latest_price":152.3,"return_pct":0.0},{"code":"001360","name":"南矿集团","board":"深市主板","industry":"专用设备","eastmoney_market":0,"rec_price":18.7,"latest_price":18.7,"return_pct":0.0},{"code":"603078","name":"江化微","board":"沪市主板","industry":"电子化学品Ⅱ","eastmoney_market":1,"rec_price":30.85,"latest_price":30.85,"return_pct":0.0},{"code":"601328","name":"交通银行","board":"沪市主板","industry":"国有大型银行Ⅱ","eastmoney_market":1,"rec_price":8.9,"latest_price":8.9,"return_pct":0.0}],"volume_breakout":[{"code":"603025","name":"大豪科技","board":"沪市主板","industry":"自动化设备","eastmoney_market":1,"rec_price":12.82,"latest_price":12.82,"return_pct":0.0},{"code":"600610","name":"中毅达","board":"沪市主板","industry":"化学原料","eastmoney_market":1,"rec_price":7.38,"latest_price":7.38,"return_pct":0.0},{"code":"603109","name":"神驰机电","board":"沪市主板","industry":"汽车零部件","eastmoney_market":1,"rec_price":17.26,"latest_price":17.26,"return_pct":0.0},{"code":"002721","name":"金一文化","board":"深市主板","industry":"饰品","eastmoney_market":0,"rec_price":2.47,"latest_price":2.47,"return_pct":0.0},{"code":"002414","name":"高德红外","board":"深市主板","industry":"军工电子Ⅱ","eastmoney_market":0,"rec_price":11.18,"latest_price":11.18,"return_pct":0.0},{"code":"601727","name":"上海电气","board":"沪市主板","industry":"其他电源设备Ⅱ","eastmoney_market":1,"rec_price":6.18,"latest_price":6.18,"return_pct":0.0},{"code":"603799","name":"华友钴业","board":"沪市主板","industry":"能源金属","eastmoney_market":1,"rec_price":33.99,"latest_price":33.99,"return_pct":0.0},{"code":"603486","name":"科沃斯","board":"沪市主板","industry":"小家电","eastmoney_market":1,"rec_price":50.4,"latest_price":50.4,"return_pct":0.0},{"code":"605020","name":"永和股份","board":"沪市主板","industry":"化学制品","eastmoney_market":1,"rec_price":29.94,"latest_price":29.94,"return_pct":0.0},{"code":"600826","name":"兰生股份","board":"沪市主板","industry":"专业服务","eastmoney_market":1,"rec_price":9.05,"latest_price":9.05,"return_pct":0.0}],"mainline_momentum":[{"code":"002384","name":"东山精密","board":"深市主板","industry":"元件","eastmoney_market":0,"rec_price":89.09,"latest_price":89.09,"return_pct":0.0},{"code":"600487","name":"亨通光电","board":"沪市主板","industry":"通信设备","eastmoney_market":1,"rec_price":42.6,"latest_price":42.6,"return_pct":0.0},{"code":"000938","name":"紫光股份","board":"深市主板","industry":"IT服务Ⅱ","eastmoney_market":0,"rec_price":26.36,"latest_price":26.36,"return_pct":0.0},{"code":"600498","name":"烽火通信","board":"沪市主板","industry":"通信设备","eastmoney_market":1,"rec_price":31.29,"latest_price":31.29,"return_pct":0.0},{"code":"600105","name":"永鼎股份","board":"沪市主板","industry":"通信设备","eastmoney_market":1,"rec_price":24.23,"latest_price":24.23,"return_pct":0.0},{"code":"002709","name":"天赐材料","board":"深市主板","industry":"电池","eastmoney_market":0,"rec_price":25.66,"latest_price":25.66,"return_pct":0.0},{"code":"002491","name":"通鼎互联","board":"深市主板","industry":"通信设备","eastmoney_market":0,"rec_price":14.5,"latest_price":14.5,"return_pct":0.0},{"code":"002497","name":"雅化集团","board":"深市主板","industry":"化学制品","eastmoney_market":0,"rec_price":12.68,"latest_price":12.68,"return_pct":0.0},{"code":"600601","name":"方正科技","board":"沪市主板","industry":"元件","eastmoney_market":1,"rec_price":9.98,"latest_price":9.98,"return_pct":0.0},{"code":"002396","name":"星网锐捷","board":"深市主板","industry":"通信设备","eastmoney_market":0,"rec_price":25.02,"latest_price":25.02,"return_pct":0.0}]}}]},"market_index":{"trade_date":"2026-12-03","updated_at":"2026-12-03 20:11","count":64,"fields":["code","name","price","chg","turn","amt_yi","pe","mv_yi","mb"],"stocks":[["600360","华微电子",9.57,-1.95,5.31,4.9,20.0,91.9,1],["002584","西陇科学",9.04,-0.66,31.54,14.28,20.0,52.9,1],["601318","中国平安",55.52,-0.07,0.37,21.6,20.0,10053.4,1],["600887","伊利股份",32.91,-0.36,0.81,16.83,20.0,2081.7,1],["601766","中国中车",6.65,1.06,0.43,6.97,20.0,1908.5,1],["600519","贵州茅台",1485.0,0.22,0.24,44.04,20.0,18563.7,1],["603259","药明康德",152.3,1.67,0.91,34.25,20.0,4622.2,1],["001360","南矿集团",18.7,3.6,5.44,1.28,20.0,38.1,1],["603078","江化微",30.85,-2.34,15.49,19.36,20.0,119.0,1],["601328","交通银行",8.9,0.34,0.53,12.15,20.0,7864.4,1],["603025","大豪科技",12.82,6.74,1.75,2.43,20.0,143.2,1],["600610","中毅达",7.38,6.96,9.24,4.75,20.0,79.1,1],["603109","神驰机电",17.26,3.66,7.22,2.52,20.0,36.0,1],["002721","金一文化",2.47,5.56,4.25,2.72,20.0,65.7,1],["002414","高德红外",11.18,4.49,2.94,10.99,20.0,477.5,1],["601727","上海电气",6.18,3.52,1.04,8.09,20.0,960.4,1],["603799","华友钴业",33.99,1.74,3.53,22.71,20.0,643.6,1],["603486","科沃斯",50.4,3.47,1.69,4.91,20.0,292.8,1],["605020","永和股份",29.94,6.93,4.78,7.23,20.0,152.9,1],["600826","兰生股份",9.05,6.85,2.54,1.65,20.0,65.5,1],["002384","东山精密",89.09,0.01,8.36,104.23,20.0,1734.6,1],["600487","亨通光电",42.6,-1.53,4.71,49.57,20.0,1050.7,1],["000938","紫光股份",26.36,-1.16,5.03,37.87,20.0,753.9,1],["600498","烽火通信",31.29,-2.77,8.79,35.47,20.0,425.0,1],["600105","永鼎股份",24.23,0.92,7.24,25.78,20.0,354.2,1],["002709","天赐材料",25.66,2.31,4.89,18.96,20.0,523.1,1],["002491","通鼎互联",14.5,-1.23,10.94,18.86,20.0,178.3,1],["002497","雅化集团",12.68,7.46,10.8,14.34,20.0,146.1,1],["600601","方正科技",9.98,1.32,12.38,52.71,20.0,442.9,1],["002396","星网锐捷",25.02,-0.91,7.34,14.0,20.0,189.5,1],["601398","工商银行",6.52,0.31,0.18,28.4,6.4,23238.0,1],["600036","招商银行",41.2,0.56,0.45,35.6,7.1,10390.0,1],["600900","长江电力",28.65,-0.14,0.32,21.8,21.5,7010.0,1],["000858","五粮液",138.4,0.45,0.65,34.2,17.2,5372.0,1],["000333","美的集团",75.2,0.82,0.58,28.9,14.8,5740.0,1],["002594","比亚迪",298.5,1.24,0.92,68.5,24.6,8680.0,1],["002475","立讯精密",50.04,0.87,0.9,33.13,21.4,3876.4,1],["300750","宁德时代",268.4,1.12,0.84,78.2,23.5,11810.0,0],["300059","东方财富",24.85,-0.62,2.45,86.4,42.5,3920.0,0],["688981","中芯国际",92.4,1.65,3.12,95.2,115.0,7350.0,0],["688256","寒武纪",548.0,2.35,2.85,64.2,-120.0,2280.0,0],["600030","中信证券",29.8,-0.45,1.68,58.6,21.2,4416.0,1],["000001","平安银行",11.82,0.17,0.72,16.4,5.1,2293.0,1],["000002","万科A",7.68,-2.15,2.35,21.4,-12.5,916.0,1],["601138","工业富联",24.6,0.95,1.42,42.5,20.8,4885.0,1],["000725","京东方A",4.58,0.44,1.28,22.1,36.2,1724.0,1],["000063","中兴通讯",35.4,-0.84,2.15,38.4,18.6,1693.0,1],["000977","浪潮信息",49.2,-1.12,3.45,26.8,31.2,724.0,1],["601899","紫金矿业",17.25,0.76,0.98,35.4,15.8,4585.0,1],["600276","恒瑞医药",48.9,0.62,0.68,21.2,52.4,3120.0,1],["601012","隆基绿能",17.4,-1.85,2.64,34.8,-18.4,1318.0,1],["600050","中国联通",5.76,0.52,1.56,28.4,21.5,1831.0,1],["600941","中国移动",106.5,0.28,0.42,18.6,16.4,22840.0,1],["601857","中国石油",8.45,0.36,0.25,16.8,9.4,15465.0,1],["601668","中国建筑",6.12,0.16,0.82,19.4,4.8,2546.0,1],["002415","海康威视",31.8,0.42,0.54,15.8,22.4,2965.0,1],["600584","长电科技",39.1,-0.92,2.85,19.6,41.2,699.0,1],["002230","科大讯飞",51.8,-0.58,2.95,35.2,92.0,1197.0,1],["002371","北方华创",412.5,0.85,1.62,36.8,38.5,2198.0,1],["601127","赛力斯",128.4,-0.74,2.15,41.2,32.5,1938.0,1],["002463","沪电股份",41.2,0.64,2.1,16.8,29.5,789.0,1],["000425","徐工机械",8.42,0.48,1.52,10.8,16.2,994.0,1],["601872","招商轮船",7.58,-0.39,1.15,7.2,12.4,617.0,1],["600089","特变电工",13.75,0.29,1.38,9.8,14.5,694.0,1]]}};
})();
