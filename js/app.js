/**
 * 早盘短线看板 · Native ES6 Frontend Controller
 * Zero build dependencies · Mobile-First · GitHub Pages Ready
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    THEME: 'stock_brief_theme',
    FAVORITES: 'stock_brief_favorites_v1',
  };

  const STRATEGY_ORDER = ['trend_pullback', 'volume_breakout', 'mainline_momentum'];
  const STRATEGY_LABELS = {
    trend_pullback: '趋势回踩',
    volume_breakout: '放量启动',
    mainline_momentum: '主线动量',
  };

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
    favorites: {},
    stockIndexByCode: {},
    usedFileFallback: false,
    toastTimer: null,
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
    } catch (_) {
      // Fallback to UTC+8 arithmetic
    }
    const bj = new Date(Date.now() + 8 * 3600 * 1000);
    const y = bj.getUTCFullYear();
    const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
    const d = String(bj.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function formatShortDateTime(updatedAt) {
    if (!updatedAt) return '--';
    // Convert "YYYY-MM-DD HH:MM" -> "MM-DD HH:MM"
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

  /**
   * Strictly enforces CN/HK red-up green-down vs US green-up red-down.
   * Returns 'red' | 'green' | 'neutral'.
   */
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
  // Theme Switching (Light / Dark)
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
    return Boolean(state.favorites[String(code)]);
  }

  function toggleFavorite(stock) {
    const code = String(stock.code);
    if (state.favorites[code]) {
      delete state.favorites[code];
      saveFavorites();
      showToast(`已取消收藏 ${stock.name}`);
      return false;
    }
    state.favorites[code] = {
      code,
      name: stock.name,
      board: stock.board || (code.startsWith('6') ? '沪市主板' : '深市主板'),
      industry: stock.industry || '沪深主板',
      eastmoney_market: stock.eastmoney_market ?? (code.startsWith('6') ? 1 : 0),
      price: stock.price,
      lot_price: stock.lot_price || Math.round(Number(stock.price || 0) * 100),
      change_pct: stock.change_pct,
      week_change_pct: stock.week_change_pct,
      saved_at: getBeijingTodayStr(),
    };
    saveFavorites();
    showToast(`已收藏 ${stock.name}`);
    return true;
  }

  function updateWatchlistBadges() {
    const count = Object.keys(state.favorites).length;
    const navBadge = document.getElementById('nav-watchlist-badge');
    const chip = document.getElementById('watchlist-count-chip');
    const clearBtn = document.getElementById('clear-watchlist-btn');

    if (navBadge) {
      navBadge.textContent = String(count);
      navBadge.classList.toggle('hidden', count === 0);
    }
    if (chip) chip.textContent = String(count);
    if (clearBtn) clearBtn.classList.toggle('hidden', count === 0);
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

    const linePath = coords
      .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${y}`)
      .join(' ');
    const areaPath = `${linePath} L${coords[coords.length - 1][0]},${h - 1} L${coords[0][0]},${h - 1} Z`;

    const firstY = coords[0][1];
    const last = coords[coords.length - 1];
    const isUp = arr[arr.length - 1] >= arr[0];
    // A-share convention: Red Up, Green Down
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
  // Rendering: Freshness Check (Header Pill + Tab 1 Banner)
  // -------------------------------------------------------------------------

  function renderFreshness(latest) {
    const todayBJ = getBeijingTodayStr();
    const updateDate = latest.update_date || '';
    const updatedAt = latest.updated_at || '--';
    const tradeDate = latest.a_share_trade_date || '--';
    const status = latest.status || 'success';
    const warnings = Array.isArray(latest.warnings) ? latest.warnings : [];
    const isFresh = updateDate === todayBJ;
    const shortTime = formatShortDateTime(updatedAt);

    // Header pill
    const headerPill = document.getElementById('header-freshness-pill');
    if (headerPill) {
      headerPill.classList.toggle('is-fresh', isFresh);
      headerPill.classList.toggle('is-stale', !isFresh);
      const txt = headerPill.querySelector('.status-pill-text');
      if (txt) {
        txt.textContent = isFresh ? '今日已更新' : `非今日(${formatShortDate(updateDate)})`;
      }
    }

    // Tab 1 freshness banner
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
      label.textContent = isFresh
        ? '今日已更新'
        : `非今日数据（上次更新：${shortTime}）`;
    }
    if (tradeEl) {
      tradeEl.textContent = `A股交易日 ${tradeDate}`;
    }
    if (metaEl) {
      const statusBadge =
        status === 'partial'
          ? '<span>状态：部分模块沿用缓存</span>'
          : state.usedFileFallback
            ? '<span>本地直接打开预览模式</span>'
            : '<span>每日 08:15 自动同步</span>';
      metaEl.innerHTML = `<span class="tabular">北京时间更新：${escapeHtml(updatedAt)}</span>${statusBadge}`;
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

  // -------------------------------------------------------------------------
  // Rendering: Tab 1 Market Sentiment & Action Advice
  // -------------------------------------------------------------------------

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

    // Circular Gauge animation
    const circumference = 2 * Math.PI * 50; // r = 50 -> 314.16
    const arc = document.getElementById('gauge-arc');
    if (arc) {
      arc.style.stroke = gaugeColor;
      arc.style.strokeDasharray = circumference.toFixed(2);
      requestAnimationFrame(() => {
        const offset = circumference * (1 - score / 100);
        arc.style.strokeDashoffset = offset.toFixed(2);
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

    // Advance / Decline Ratio Bar
    const up = Number(sentiment.up_count) || 0;
    const down = Number(sentiment.down_count) || 0;
    const flat = Number(sentiment.flat_count) || 0;
    const total = Math.max(up + down + flat, 1);

    const upPct = (up / total) * 100;
    const flatPct = (flat / total) * 100;
    const downPct = Math.max(0, 100 - upPct - flatPct);

    const upText = document.getElementById('breadth-up-text');
    const flatText = document.getElementById('breadth-flat-text');
    const downText = document.getElementById('breadth-down-text');
    if (upText) upText.textContent = `上涨 ${up.toLocaleString('zh-CN')}`;
    if (flatText) flatText.textContent = `平 ${flat.toLocaleString('zh-CN')}`;
    if (downText) downText.textContent = `下跌 ${down.toLocaleString('zh-CN')}`;

    const barUp = document.getElementById('breadth-bar-up');
    const barFlat = document.getElementById('breadth-bar-flat');
    const barDown = document.getElementById('breadth-bar-down');
    if (barUp) barUp.style.width = `${upPct.toFixed(1)}%`;
    if (barFlat) barFlat.style.width = `${flatPct.toFixed(1)}%`;
    if (barDown) barDown.style.width = `${downPct.toFixed(1)}%`;

    // 4 Telemetry Metrics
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
      const cls = getDirectionColor(vsPct, 'cn_red_up');
      ma20El.className = `metric-value tabular color-${cls}`;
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
      const cls = getDirectionColor(nPct, 'us_green_up');
      nasdaqEl.className = `metric-value tabular color-${cls}`;
      nasdaqEl.textContent = formatSignedPct(nPct);
    }

    // Reasons List
    const reasonsEl = document.getElementById('sentiment-reasons');
    if (reasonsEl) {
      const reasons = Array.isArray(sentiment.reasons) ? sentiment.reasons : [];
      reasonsEl.innerHTML = reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join('');
    }

    // Score Breakdown Panel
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
          const pct = Math.min(100, Math.max(0, (v / r.max) * 100));
          return `
            <div class="breakdown-row">
              <span class="breakdown-name">${r.name}</span>
              <div class="breakdown-bar-bg">
                <div class="breakdown-bar-fill" style="width:${pct.toFixed(1)}%"></div>
              </div>
              <span class="breakdown-val tabular">${v.toFixed(1)}/${r.max}</span>
            </div>
          `;
        })
        .join('');
    }
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 1 Eight Core Market Indices
  // -------------------------------------------------------------------------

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
    const cnHk = list.filter((i) => i.market === 'CN' || i.market === 'HK');
    const us = list.filter((i) => i.market === 'US');

    const cnContainer = document.getElementById('indices-cn-hk');
    const usContainer = document.getElementById('indices-us');

    if (cnContainer) cnContainer.innerHTML = cnHk.map(renderIndexCard).join('');
    if (usContainer) usContainer.innerHTML = us.map(renderIndexCard).join('');
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 2 Short-Term Screener
  // -------------------------------------------------------------------------

  function getActiveStrategyObj() {
    const strats = state.latestData?.strategies || {};
    return strats[state.activeStrategy] || { name: '--', description: '--', stocks: [] };
  }

  function updateStrategyTabCounts() {
    const strats = state.latestData?.strategies || {};
    STRATEGY_ORDER.forEach((key) => {
      const el = document.querySelector(`[data-count-for="${key}"]`);
      if (el) {
        const count = strats[key]?.stocks?.length || 0;
        el.textContent = String(count);
      }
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
      arr.sort((a, b) => (a.lot_price - b.lot_price) || (a._origIdx - b._origIdx));
    } else if (state.sortBy === 'week_desc') {
      arr.sort((a, b) => (Number(b.week_change_pct) - Number(a.week_change_pct)) || (a._origIdx - b._origIdx));
    } else {
      arr.sort((a, b) => a._origIdx - b._origIdx);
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
              <span class="perf-label">昨日</span>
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
      </a>
    `;
  }

  function renderScreener() {
    const strat = getActiveStrategyObj();
    const rawStocks = (strat.stocks || []).map((s, idx) => ({ ...s, _origIdx: idx }));

    const descEl = document.getElementById('strategy-desc-text');
    if (descEl) descEl.textContent = strat.description || '--';

    // Update strategy pill active state
    document.querySelectorAll('#strategy-tabs .strategy-pill').forEach((pill) => {
      const isActive = pill.dataset.strategy === state.activeStrategy;
      pill.classList.toggle('active', isActive);
      pill.setAttribute('aria-selected', String(isActive));
    });

    updatePricePillCounts(rawStocks);

    // Filter pipeline
    let filtered = rawStocks;
    if (state.onlyLotUnder1000) {
      filtered = filtered.filter((s) => Number(s.price) <= 10 || Number(s.lot_price) <= 1000);
    } else if (state.priceFilter !== 'all') {
      const bucket = PRICE_BUCKETS.find((b) => b.key === state.priceFilter);
      if (bucket) {
        filtered = filtered.filter((s) => bucket.match(Number(s.price)));
      }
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
      const sectionsHtml = PRICE_BUCKETS.map((bucket) => {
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
      listEl.innerHTML = sectionsHtml;
    } else {
      listEl.innerHTML = sorted.map((s, i) => renderStockCard(s, `f-${i}`)).join('');
    }
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 3 Watchlist & Historical 5-Day Backtest
  // -------------------------------------------------------------------------

  function renderWatchlist() {
    const container = document.getElementById('watchlist-container');
    if (!container) return;

    const favEntries = Object.values(state.favorites);
    updateWatchlistBadges();

    if (favEntries.length === 0) {
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">☆</div>
          <p>还没有收藏自选股，前往「短线选股」点击右上角星标即可加入关注。</p>
          <button type="button" class="btn-secondary" id="btn-go-screener">去挑短线标的</button>
        </div>
      `;
      const goBtn = document.getElementById('btn-go-screener');
      if (goBtn) {
        goBtn.addEventListener('click', () => switchTab('screener'));
      }
      return;
    }

    container.innerHTML = favEntries
      .map((saved) => {
        const live = state.stockIndexByCode[saved.code];
        const stock = live ? { ...saved, ...live, inLatest: true } : { ...saved, inLatest: false };
        const dayColor = getDirectionColor(stock.change_pct, 'cn_red_up');
        const lotPrice = Number(stock.lot_price) || Math.round(Number(stock.price || 0) * 100);
        const url = buildEastmoneyUrl(stock.code, stock.eastmoney_market);

        return `
          <div class="watch-card">
            <a class="watch-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
              <div class="watch-left">
                <div class="watch-name-row">
                  <span class="watch-name">${escapeHtml(stock.name)}</span>
                  <span class="stock-code tabular">${escapeHtml(stock.code)}</span>
                  ${stock.inLatest ? '' : '<span class="history-strat-tag">非本期榜单</span>'}
                </div>
                <div class="watch-sub">
                  <span>${escapeHtml(stock.industry || '沪深主板')}</span>
                  <span>·</span>
                  <span class="tabular">一手约 ¥${lotPrice.toLocaleString('zh-CN')}</span>
                </div>
              </div>
              <div class="watch-right">
                <div class="watch-price tabular color-${dayColor}">¥${formatNumber(stock.price, 2)}</div>
                <div class="watch-chg tabular color-${dayColor}">日 ${formatSignedPct(stock.change_pct)}</div>
              </div>
            </a>
            <button type="button" class="unstar-btn" data-unstar-code="${escapeHtml(stock.code)}">取消</button>
          </div>
        `;
      })
      .join('');
  }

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
      if (overall.win_rate != null) {
        overallPill.textContent = `综合胜率 ${overall.win_rate}% · 均${formatSignedPct(overall.avg_return_pct)}`;
      } else {
        overallPill.textContent = '统计累积中';
      }
    }

    const evalDates = Array.isArray(history.evaluated_dates) ? history.evaluated_dates : [];
    if (periodSub && evalDates.length > 0) {
      const oldest = formatShortDate(evalDates[evalDates.length - 1]);
      const newest = formatShortDate(evalDates[0]);
      periodSub.textContent = `追踪 ${oldest} 至 ${newest}（共${evalDates.length}个交易日）推荐至今区间涨跌`;
    }

    // 3 Strategy Win-Rate Cards
    const stratSummaries = history.summary.strategies || {};
    if (winrateGrid) {
      winrateGrid.innerHTML = STRATEGY_ORDER.map((key) => {
        const s = stratSummaries[key] || { name: STRATEGY_LABELS[key] };
        const wr = s.win_rate;
        const avg = s.avg_return_pct;
        const avgColor = getDirectionColor(avg, 'cn_red_up');
        const wrBarWidth = wr != null ? Math.min(100, Math.max(0, Number(wr))) : 0;
        const wrColor = wr != null && wr >= 50 ? 'color-red' : 'color-green';
        const bestHtml = s.best_pick
          ? `<div class="winrate-best">
               <span class="winrate-best-name">佳 · ${escapeHtml(s.best_pick.name)}</span>
               <span class="winrate-best-ret tabular color-${getDirectionColor(s.best_pick.return_pct, 'cn_red_up')}">${formatSignedPct(s.best_pick.return_pct)}</span>
             </div>`
          : '<div class="winrate-best"><span class="winrate-best-name">暂无样本</span></div>';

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

    // Update strategy filter pill state
    document.querySelectorAll('#history-filter-pills .mini-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.hstrategy === state.historyStrategyFilter);
    });

    // Render Past 5 Trading Days Detail Cards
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
        const keysToShow =
          state.historyStrategyFilter === 'all'
            ? STRATEGY_ORDER
            : [state.historyStrategyFilter];

        keysToShow.forEach((sKey) => {
          const items = rec.picks?.[sKey] || [];
          items.forEach((item) => {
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

  function buildStockLookupIndex(latest) {
    const map = {};
    const strategies = latest?.strategies || {};
    STRATEGY_ORDER.forEach((key) => {
      const stocks = strategies[key]?.stocks || [];
      stocks.forEach((s) => {
        if (!map[s.code]) {
          map[s.code] = s;
        }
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
      if (active) {
        item.setAttribute('aria-current', 'page');
      } else {
        item.removeAttribute('aria-current');
      }
    });
    window.scrollTo({ top: 0, behavior: 'instant' });
    if (tabName === 'review') {
      renderWatchlist();
      renderBacktestReview();
    }
  }

  function bindEvents() {
    // Bottom navigation tabs
    document.querySelectorAll('.bottom-nav .nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.nav));
    });

    // Header freshness pill -> jump to overview top
    const headerPill = document.getElementById('header-freshness-pill');
    if (headerPill) {
      headerPill.addEventListener('click', () => switchTab('overview'));
    }

    // Sentiment score breakdown accordion
    const bdBtn = document.getElementById('toggle-breakdown-btn');
    const bdPanel = document.getElementById('sentiment-breakdown');
    if (bdBtn && bdPanel) {
      bdBtn.addEventListener('click', () => {
        const isHidden = bdPanel.classList.toggle('hidden');
        bdBtn.setAttribute('aria-expanded', String(!isHidden));
        bdBtn.textContent = isHidden ? '打分明细 ▾' : '收起明细 ▴';
      });
    }

    // Strategy switcher tabs
    document.querySelectorAll('#strategy-tabs .strategy-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeStrategy = btn.dataset.strategy;
        renderScreener();
      });
    });

    // Switch: 一手 <= ¥1000
    const lotToggle = document.getElementById('toggle-lot-1000');
    if (lotToggle) {
      lotToggle.addEventListener('change', () => {
        state.onlyLotUnder1000 = lotToggle.checked;
        renderScreener();
      });
    }

    // Sort selector
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', () => {
        state.sortBy = sortSelect.value;
        renderScreener();
      });
    }

    // Price bucket pills
    document.querySelectorAll('#price-pills .price-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        state.priceFilter = btn.dataset.price;
        renderScreener();
      });
    });

    // Price group mode toggle
    const groupBtn = document.getElementById('toggle-price-group');
    if (groupBtn) {
      groupBtn.addEventListener('click', () => {
        if (groupBtn.disabled) return;
        state.groupByPrice = !state.groupByPrice;
        renderScreener();
      });
    }

    // Delegated Star button clicks in Tab 2 Stock List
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
        // Keep watchlist tab synchronized
        renderWatchlist();
      });
    }

    // Delegated Unstar button in Tab 3 Watchlist
    const watchlistContainer = document.getElementById('watchlist-container');
    if (watchlistContainer) {
      watchlistContainer.addEventListener('click', (e) => {
        const btn = e.target.closest('.unstar-btn');
        if (!btn) return;
        const code = btn.dataset.unstarCode;
        const item = state.favorites[code];
        if (item) {
          delete state.favorites[code];
          saveFavorites();
          showToast(`已移除 ${item.name}`);
          renderWatchlist();
          renderScreener();
        }
      });
    }

    // Clear all watchlist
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

    // History strategy filter pills
    document.querySelectorAll('#history-filter-pills .mini-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.historyStrategyFilter = btn.dataset.hstrategy;
        renderBacktestReview();
      });
    });

    // Retry load button
    const retryBtn = document.getElementById('btn-retry-load');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => loadData());
    }
  }

  // -------------------------------------------------------------------------
  // Data Loader (GitHub Pages HTTP Fetch + Local file:// Preview Fallback)
  // -------------------------------------------------------------------------

  async function loadData() {
    const errBanner = document.getElementById('global-error-banner');
    const errMsg = document.getElementById('global-error-msg');
    if (errBanner) errBanner.classList.add('hidden');

    const cacheBust = Date.now();
    try {
      const [latestRes, historyRes] = await Promise.all([
        fetch(`./data/latest.json?t=${cacheBust}`, { cache: 'no-store' }),
        fetch(`./data/history.json?t=${cacheBust}`, { cache: 'no-store' }).catch(() => null),
      ]);

      if (!latestRes || !latestRes.ok) {
        throw new Error(`HTTP ${latestRes ? latestRes.status : 'NETWORK'}`);
      }
      state.latestData = await latestRes.json();
      state.historyData = historyRes && historyRes.ok ? await historyRes.json() : null;
      state.usedFileFallback = false;
      renderAll();
    } catch (err) {
      // If user double-clicked index.html via file:// protocol, browsers block fetch() due to CORS.
      // Gracefully fall back to the bundled snapshot matching data/*.json so local preview works cleanly.
      if (window.location.protocol === 'file:' && typeof FILE_PREVIEW_FALLBACK !== 'undefined') {
        state.latestData = FILE_PREVIEW_FALLBACK.latest;
        state.historyData = FILE_PREVIEW_FALLBACK.history;
        state.usedFileFallback = true;
        renderAll();
        return;
      }

      if (errBanner) errBanner.classList.remove('hidden');
      if (errMsg) {
        errMsg.textContent = `无法加载 data/latest.json（${err.message || '网络异常'}），请确认文件存在或稍后重试。`;
      }
    }
  }

  // -------------------------------------------------------------------------
  // App Initialization
  // -------------------------------------------------------------------------

  document.addEventListener('DOMContentLoaded', () => {
    initThemeToggle();
    loadFavorites();
    bindEvents();
    loadData();
  });

  // Offline file:// direct-open fallback (GitHub Pages always fetches data/*.json)
  var FILE_PREVIEW_FALLBACK = {"latest":{"updated_at":"2026-12-03 08:16","update_date":"2026-12-03","a_share_trade_date":"2026-12-02","status":"success","module_status":{"indices":"success","sentiment":"success","strategies":"success"},"warnings":[],"universe_rule":"仅限沪深主板（600/601/603/605/000/001/002/003），已剔除ST/亏损/微盘/低流动性/涨停股","indices":[{"id":"sh","code":"000001","name":"上证指数","market":"CN","color_rule":"cn_red_up","price":3376.42,"change":24.15,"change_pct":0.72,"week_change_pct":1.86,"trade_date":"2026-12-02"},{"id":"sz","code":"399001","name":"深证成指","market":"CN","color_rule":"cn_red_up","price":10742.85,"change":114.8,"change_pct":1.08,"week_change_pct":2.45,"trade_date":"2026-12-02"},{"id":"cyb","code":"399006","name":"创业板指","market":"CN","color_rule":"cn_red_up","price":2256.18,"change":32.47,"change_pct":1.46,"week_change_pct":3.12,"trade_date":"2026-12-02"},{"id":"hs300","code":"000300","name":"沪深300","market":"CN","color_rule":"cn_red_up","price":3964.2,"change":25.21,"change_pct":0.64,"week_change_pct":1.52,"trade_date":"2026-12-02"},{"id":"hsi","code":"HSI","name":"恒生指数","market":"HK","color_rule":"cn_red_up","price":19842.6,"change":-75.69,"change_pct":-0.38,"week_change_pct":0.92,"trade_date":"2026-12-02"},{"id":"ixic","code":"IXIC","name":"纳斯达克综合指数","market":"US","color_rule":"us_green_up","price":19624.85,"change":182.76,"change_pct":0.94,"week_change_pct":2.18,"trade_date":"2026-12-02"},{"id":"spx","code":"SPX","name":"标普500","market":"US","color_rule":"us_green_up","price":6082.4,"change":30.86,"change_pct":0.51,"week_change_pct":1.34,"trade_date":"2026-12-02"},{"id":"dji","code":"DJI","name":"道琼斯工业平均指数","market":"US","color_rule":"us_green_up","price":44618.3,"change":-84.94,"change_pct":-0.19,"week_change_pct":0.46,"trade_date":"2026-12-02"}],"sentiment":{"score":72,"level":"温和偏暖","action_advice":"正常参与（半仓左右）","position_hint":"4~6成中仓","tone":"warm","reasons":["涨多跌少（涨3,120 / 跌1,894），涨停64家、跌停9家，短线赚钱效应良好","两市成交1.33万亿，较前日放量865亿，增量承接资金活跃","上证站稳20日均线上方（+1.45%，且均线向上），隔夜纳指+0.94%"],"up_count":3120,"down_count":1894,"flat_count":124,"total_active":5138,"limit_up_count":64,"limit_down_count":9,"total_turnover_yi":13280.4,"turnover_diff_yi":865.2,"turnover_diff_pct":6.97,"sh_close":3376.42,"sh_ma20":3328.15,"sh_vs_ma20_pct":1.45,"above_ma20":true,"ma20_slope_up":true,"nasdaq_change_pct":0.94,"score_breakdown":{"breadth":21.1,"limits":12.4,"volume":14.0,"trend":17.7,"overseas":6.9}},"strategies":{"trend_pullback":{"key":"trend_pullback","name":"趋势回踩","short_name":"趋势回踩","description":"均线多头排列（站稳20日线且均线向上），近1~3日温和缩量回踩不破10日线，博弈趋势延续的稳健低吸。","count":10,"stocks":[{"code":"601127","name":"赛力斯","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"汽车整车","price":126.4,"lot_price":12640,"change_pct":-0.82,"week_change_pct":3.86,"turnover_rate":2.84,"volume_ratio":0.78,"amount_yi":52.35,"market_cap_yi":1908.2,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[118.6,120.4,121.2,123.5,121.7,124.8,128.2,129.1,127.45,126.4],"score":91.4},{"code":"002463","name":"沪电股份","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"元件PCB","price":39.85,"lot_price":3985,"change_pct":-0.55,"week_change_pct":4.21,"turnover_rate":2.46,"volume_ratio":0.81,"amount_yi":18.92,"market_cap_yi":763.5,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[37.1,37.6,38.0,38.5,38.24,39.4,40.3,40.6,40.07,39.85],"score":89.8},{"code":"600089","name":"特变电工","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"电网设备","price":13.86,"lot_price":1386,"change_pct":0.36,"week_change_pct":2.97,"turnover_rate":1.62,"volume_ratio":0.84,"amount_yi":11.45,"market_cap_yi":700.4,"tags":["站上20日线","回踩10日线","净利为正"],"sparkline":[13.12,13.25,13.38,13.52,13.46,13.78,14.08,13.95,13.81,13.86],"score":88.2},{"code":"601872","name":"招商轮船","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"航运港口","price":7.64,"lot_price":764,"change_pct":-0.65,"week_change_pct":2.69,"turnover_rate":1.48,"volume_ratio":0.76,"amount_yi":9.18,"market_cap_yi":622.1,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[7.28,7.34,7.41,7.48,7.44,7.62,7.79,7.74,7.69,7.64],"score":87.5},{"code":"000425","name":"徐工机械","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"工程机械","price":8.48,"lot_price":848,"change_pct":0.47,"week_change_pct":3.41,"turnover_rate":1.92,"volume_ratio":0.88,"amount_yi":12.64,"market_cap_yi":1001.8,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[7.96,8.05,8.12,8.24,8.2,8.42,8.61,8.53,8.44,8.48],"score":86.9},{"code":"600584","name":"长电科技","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"半导体","price":38.2,"lot_price":3820,"change_pct":-1.14,"week_change_pct":3.19,"turnover_rate":3.15,"volume_ratio":0.82,"amount_yi":21.46,"market_cap_yi":683.6,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[35.8,36.2,36.7,37.3,37.02,38.4,39.25,39.02,38.64,38.2],"score":85.7},{"code":"002028","name":"思源电气","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"电网设备","price":74.6,"lot_price":7460,"change_pct":-0.4,"week_change_pct":2.47,"turnover_rate":1.35,"volume_ratio":0.79,"amount_yi":6.82,"market_cap_yi":578.4,"tags":["站上20日线","回踩10日线","净利为正"],"sparkline":[71.2,71.8,72.4,73.1,72.8,74.2,75.6,75.2,74.9,74.6],"score":84.9},{"code":"601668","name":"中国建筑","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"建筑装饰","price":6.18,"lot_price":618,"change_pct":0.16,"week_change_pct":2.15,"turnover_rate":0.96,"volume_ratio":0.85,"amount_yi":24.58,"market_cap_yi":2571.6,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[5.95,5.98,6.02,6.08,6.05,6.16,6.26,6.21,6.17,6.18],"score":83.6},{"code":"000977","name":"浪潮信息","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"算力服务器","price":48.35,"lot_price":4835,"change_pct":-0.92,"week_change_pct":4.43,"turnover_rate":4.18,"volume_ratio":0.83,"amount_yi":29.74,"market_cap_yi":711.8,"tags":["站上20日线","回踩10日线","净利为正"],"sparkline":[44.8,45.4,46.1,46.9,46.3,47.9,49.6,49.2,48.8,48.35],"score":82.8},{"code":"600498","name":"烽火通信","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"通信设备","price":17.92,"lot_price":1792,"change_pct":-0.33,"week_change_pct":2.87,"turnover_rate":2.65,"volume_ratio":0.87,"amount_yi":5.62,"market_cap_yi":212.4,"tags":["站上20日线","缩量回踩","净利为正"],"sparkline":[17.05,17.18,17.32,17.5,17.42,17.85,18.24,18.12,17.98,17.92],"score":81.9}]},"volume_breakout":{"key":"volume_breakout","name":"放量启动","short_name":"放量启动","description":"近5日温和放量（量比>1.3），股价刚刚突破近20日震荡区间或阶段新高，且当日未涨停透支，捕捉启动初段。","count":10,"stocks":[{"code":"600418","name":"江淮汽车","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"汽车整车","price":39.46,"lot_price":3946,"change_pct":5.14,"week_change_pct":8.95,"turnover_rate":5.82,"volume_ratio":1.94,"amount_yi":49.26,"market_cap_yi":861.8,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[35.4,35.8,35.6,36.1,36.22,36.55,36.9,37.2,37.53,39.46],"score":92.6},{"code":"002475","name":"立讯精密","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"消费电子","price":42.18,"lot_price":4218,"change_pct":3.84,"week_change_pct":6.46,"turnover_rate":2.74,"volume_ratio":1.72,"amount_yi":82.14,"market_cap_yi":3045.2,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[38.9,39.2,39.5,39.4,39.62,39.88,40.15,40.42,40.62,42.18],"score":90.5},{"code":"600118","name":"中国卫星","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"商业航天","price":28.94,"lot_price":2894,"change_pct":4.62,"week_change_pct":7.58,"turnover_rate":4.95,"volume_ratio":2.15,"amount_yi":16.84,"market_cap_yi":342.2,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[26.4,26.6,26.5,26.8,26.9,27.15,27.38,27.52,27.66,28.94],"score":89.1},{"code":"000938","name":"紫光股份","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"算力网络","price":26.75,"lot_price":2675,"change_pct":3.48,"week_change_pct":6.15,"turnover_rate":3.64,"volume_ratio":1.68,"amount_yi":27.42,"market_cap_yi":765.1,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[24.8,24.95,25.1,25.05,25.2,25.4,25.62,25.74,25.85,26.75],"score":87.8},{"code":"600176","name":"中国巨石","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"新材料","price":11.96,"lot_price":1196,"change_pct":3.19,"week_change_pct":5.28,"turnover_rate":2.18,"volume_ratio":1.62,"amount_yi":10.35,"market_cap_yi":478.8,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[11.15,11.22,11.28,11.32,11.36,11.44,11.5,11.55,11.59,11.96],"score":86.4},{"code":"002156","name":"通富微电","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"半导体","price":29.62,"lot_price":2962,"change_pct":4.26,"week_change_pct":7.12,"turnover_rate":6.12,"volume_ratio":1.86,"amount_yi":27.18,"market_cap_yi":449.5,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[27.1,27.3,27.45,27.52,27.65,27.88,28.05,28.22,28.41,29.62],"score":85.9},{"code":"601600","name":"中国铝业","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"有色金属","price":8.32,"lot_price":832,"change_pct":2.97,"week_change_pct":5.18,"turnover_rate":2.04,"volume_ratio":1.56,"amount_yi":22.15,"market_cap_yi":1427.6,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[7.78,7.84,7.86,7.9,7.91,7.96,8.01,8.04,8.08,8.32],"score":85.1},{"code":"000725","name":"京东方A","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"光学光电子","price":4.68,"lot_price":468,"change_pct":2.63,"week_change_pct":4.7,"turnover_rate":2.35,"volume_ratio":1.52,"amount_yi":40.28,"market_cap_yi":1761.4,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[4.38,4.41,4.43,4.45,4.47,4.5,4.52,4.54,4.56,4.68],"score":84.3},{"code":"600050","name":"中国联通","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"通信服务","price":5.84,"lot_price":584,"change_pct":3.18,"week_change_pct":5.42,"turnover_rate":2.48,"volume_ratio":1.64,"amount_yi":44.82,"market_cap_yi":1857.1,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[5.46,5.49,5.51,5.53,5.54,5.58,5.61,5.64,5.66,5.84],"score":83.8},{"code":"603986","name":"兆易创新","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"半导体","price":94.8,"lot_price":9480,"change_pct":4.12,"week_change_pct":6.88,"turnover_rate":4.05,"volume_ratio":1.78,"amount_yi":25.46,"market_cap_yi":630.8,"tags":["温和放量","突破20日高","净利为正"],"sparkline":[87.4,88.1,88.6,88.4,88.7,89.5,90.2,90.8,91.05,94.8],"score":83.2}]},"mainline_momentum":{"key":"mainline_momentum","name":"主线动量","short_name":"主线动量","description":"聚焦近期资金活跃的强势主线行业，筛选近5日领涨且换手率健康（3%~15%）的纯主板活跃标的。","count":10,"stocks":[{"code":"002371","name":"北方华创","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"半导体设备","price":418.6,"lot_price":41860,"change_pct":3.24,"week_change_pct":11.42,"turnover_rate":3.42,"volume_ratio":1.46,"amount_yi":75.84,"market_cap_yi":2231.5,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[368.5,371.2,374.0,372.8,375.7,384.2,391.5,398.4,405.46,418.6],"score":93.2},{"code":"601138","name":"工业富联","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"AI硬件","price":24.86,"lot_price":2486,"change_pct":2.94,"week_change_pct":10.69,"turnover_rate":3.88,"volume_ratio":1.54,"amount_yi":94.12,"market_cap_yi":4936.4,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[21.9,22.15,22.3,22.42,22.46,22.95,23.4,23.78,24.15,24.86],"score":91.8},{"code":"002230","name":"科大讯飞","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"人工智能","price":52.4,"lot_price":5240,"change_pct":3.68,"week_change_pct":9.85,"turnover_rate":4.92,"volume_ratio":1.62,"amount_yi":56.45,"market_cap_yi":1211.3,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[46.8,47.1,47.5,47.4,47.7,48.6,49.4,50.1,50.54,52.4],"score":90.4},{"code":"600745","name":"闻泰科技","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"半导体","price":43.25,"lot_price":4325,"change_pct":4.12,"week_change_pct":12.16,"turnover_rate":6.45,"volume_ratio":1.58,"amount_yi":34.18,"market_cap_yi":537.5,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[37.9,38.2,38.4,38.3,38.56,39.4,40.3,40.95,41.54,43.25],"score":89.6},{"code":"000063","name":"中兴通讯","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"通信设备","price":34.18,"lot_price":3418,"change_pct":2.46,"week_change_pct":8.92,"turnover_rate":4.35,"volume_ratio":1.42,"amount_yi":59.82,"market_cap_yi":1634.8,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[30.8,31.05,31.2,31.35,31.38,31.95,32.5,32.92,33.36,34.18],"score":88.7},{"code":"600522","name":"中天科技","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"光通信","price":16.48,"lot_price":1648,"change_pct":2.81,"week_change_pct":8.28,"turnover_rate":4.16,"volume_ratio":1.49,"amount_yi":23.14,"market_cap_yi":562.4,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[14.95,15.08,15.16,15.2,15.22,15.48,15.72,15.88,16.03,16.48],"score":87.9},{"code":"002405","name":"四维图新","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"智能驾驶","price":9.86,"lot_price":986,"change_pct":3.57,"week_change_pct":9.43,"turnover_rate":7.82,"volume_ratio":1.65,"amount_yi":18.24,"market_cap_yi":234.1,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[8.86,8.92,8.98,9.04,9.01,9.18,9.32,9.44,9.52,9.86],"score":87.1},{"code":"600487","name":"亨通光电","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"光通信","price":18.24,"lot_price":1824,"change_pct":2.18,"week_change_pct":7.8,"turnover_rate":3.94,"volume_ratio":1.38,"amount_yi":17.65,"market_cap_yi":450.2,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[16.65,16.78,16.84,16.9,16.92,17.18,17.42,17.65,17.85,18.24],"score":86.2},{"code":"000810","name":"创维数字","market":"SZ","eastmoney_market":0,"board":"深市主板","industry":"消费电子","price":9.42,"lot_price":942,"change_pct":2.73,"week_change_pct":8.03,"turnover_rate":6.18,"volume_ratio":1.51,"amount_yi":6.45,"market_cap_yi":108.3,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[8.55,8.62,8.68,8.71,8.72,8.86,8.98,9.08,9.17,9.42],"score":85.4},{"code":"601727","name":"上海电气","market":"SH","eastmoney_market":1,"board":"沪市主板","industry":"高端装备","price":7.95,"lot_price":795,"change_pct":1.92,"week_change_pct":7.14,"turnover_rate":5.36,"volume_ratio":1.44,"amount_yi":53.68,"market_cap_yi":1238.6,"tags":["主线活跃","换手健康","净利为正"],"sparkline":[7.28,7.34,7.38,7.41,7.42,7.52,7.64,7.72,7.8,7.95],"score":84.6}]}}},"history":{"updated_at":"2026-12-03 08:16","a_share_trade_date":"2026-12-02","lookback_days":5,"evaluated_dates":["2026-12-01","2026-11-30","2026-11-27","2026-11-26","2026-11-25"],"summary":{"overall":{"total_count":46,"win_count":32,"win_rate":69.6,"avg_return_pct":2.72},"strategies":{"trend_pullback":{"key":"trend_pullback","name":"趋势回踩","evaluated_days":5,"total_count":16,"win_count":12,"win_rate":75.0,"avg_return_pct":1.72,"best_pick":{"code":"002463","name":"沪电股份","trade_date":"2026-11-25","return_pct":6.41}},"volume_breakout":{"key":"volume_breakout","name":"放量启动","evaluated_days":5,"total_count":15,"win_count":10,"win_rate":66.7,"avg_return_pct":3.05,"best_pick":{"code":"600418","name":"江淮汽车","trade_date":"2026-11-26","return_pct":9.31}},"mainline_momentum":{"key":"mainline_momentum","name":"主线动量","evaluated_days":5,"total_count":15,"win_count":10,"win_rate":66.7,"avg_return_pct":3.46,"best_pick":{"code":"600745","name":"闻泰科技","trade_date":"2026-11-26","return_pct":12.48}}}},"records":[{"trade_date":"2026-12-02","update_date":"2026-12-03","picks":{"trend_pullback":[{"code":"601127","name":"赛力斯","board":"沪市主板","industry":"汽车整车","eastmoney_market":1,"rec_price":126.4,"latest_price":126.4,"return_pct":0.0},{"code":"002463","name":"沪电股份","board":"深市主板","industry":"元件PCB","eastmoney_market":0,"rec_price":39.85,"latest_price":39.85,"return_pct":0.0},{"code":"600089","name":"特变电工","board":"沪市主板","industry":"电网设备","eastmoney_market":1,"rec_price":13.86,"latest_price":13.86,"return_pct":0.0},{"code":"601872","name":"招商轮船","board":"沪市主板","industry":"航运港口","eastmoney_market":1,"rec_price":7.64,"latest_price":7.64,"return_pct":0.0},{"code":"000425","name":"徐工机械","board":"深市主板","industry":"工程机械","eastmoney_market":0,"rec_price":8.48,"latest_price":8.48,"return_pct":0.0}],"volume_breakout":[{"code":"600418","name":"江淮汽车","board":"沪市主板","industry":"汽车整车","eastmoney_market":1,"rec_price":39.46,"latest_price":39.46,"return_pct":0.0},{"code":"002475","name":"立讯精密","board":"深市主板","industry":"消费电子","eastmoney_market":0,"rec_price":42.18,"latest_price":42.18,"return_pct":0.0},{"code":"600118","name":"中国卫星","board":"沪市主板","industry":"商业航天","eastmoney_market":1,"rec_price":28.94,"latest_price":28.94,"return_pct":0.0},{"code":"601600","name":"中国铝业","board":"沪市主板","industry":"有色金属","eastmoney_market":1,"rec_price":8.32,"latest_price":8.32,"return_pct":0.0},{"code":"000725","name":"京东方A","board":"深市主板","industry":"光学光电子","eastmoney_market":0,"rec_price":4.68,"latest_price":4.68,"return_pct":0.0}],"mainline_momentum":[{"code":"002371","name":"北方华创","board":"深市主板","industry":"半导体设备","eastmoney_market":0,"rec_price":418.6,"latest_price":418.6,"return_pct":0.0},{"code":"601138","name":"工业富联","board":"沪市主板","industry":"AI硬件","eastmoney_market":1,"rec_price":24.86,"latest_price":24.86,"return_pct":0.0},{"code":"002230","name":"科大讯飞","board":"深市主板","industry":"人工智能","eastmoney_market":0,"rec_price":52.4,"latest_price":52.4,"return_pct":0.0},{"code":"002405","name":"四维图新","board":"深市主板","industry":"智能驾驶","eastmoney_market":0,"rec_price":9.86,"latest_price":9.86,"return_pct":0.0},{"code":"601727","name":"上海电气","board":"沪市主板","industry":"高端装备","eastmoney_market":1,"rec_price":7.95,"latest_price":7.95,"return_pct":0.0}]}},{"trade_date":"2026-12-01","update_date":"2026-12-02","picks":{"trend_pullback":[{"code":"000425","name":"徐工机械","board":"深市主板","industry":"工程机械","eastmoney_market":0,"rec_price":8.44,"latest_price":8.48,"return_pct":0.47},{"code":"600089","name":"特变电工","board":"沪市主板","industry":"电网设备","eastmoney_market":1,"rec_price":13.81,"latest_price":13.86,"return_pct":0.36},{"code":"600584","name":"长电科技","board":"沪市主板","industry":"半导体","eastmoney_market":1,"rec_price":38.64,"latest_price":38.2,"return_pct":-1.14}],"volume_breakout":[{"code":"002475","name":"立讯精密","board":"深市主板","industry":"消费电子","eastmoney_market":0,"rec_price":40.62,"latest_price":42.18,"return_pct":3.84},{"code":"600050","name":"中国联通","board":"沪市主板","industry":"通信服务","eastmoney_market":1,"rec_price":5.66,"latest_price":5.84,"return_pct":3.18},{"code":"601899","name":"紫金矿业","board":"沪市主板","industry":"有色金属","eastmoney_market":1,"rec_price":16.92,"latest_price":16.71,"return_pct":-1.24}],"mainline_momentum":[{"code":"601138","name":"工业富联","board":"沪市主板","industry":"AI硬件","eastmoney_market":1,"rec_price":24.15,"latest_price":24.86,"return_pct":2.94},{"code":"002230","name":"科大讯飞","board":"深市主板","industry":"人工智能","eastmoney_market":0,"rec_price":50.54,"latest_price":52.4,"return_pct":3.68},{"code":"600171","name":"上海贝岭","board":"沪市主板","industry":"半导体","eastmoney_market":1,"rec_price":36.1,"latest_price":35.15,"return_pct":-2.63}]}},{"trade_date":"2026-11-30","update_date":"2026-12-01","picks":{"trend_pullback":[{"code":"601668","name":"中国建筑","board":"沪市主板","industry":"建筑装饰","eastmoney_market":1,"rec_price":6.12,"latest_price":6.18,"return_pct":0.98},{"code":"000977","name":"浪潮信息","board":"深市主板","industry":"算力服务器","eastmoney_market":0,"rec_price":47.4,"latest_price":48.35,"return_pct":2.0},{"code":"600941","name":"中国移动","board":"沪市主板","industry":"通信服务","eastmoney_market":1,"rec_price":106.8,"latest_price":105.62,"return_pct":-1.1}],"volume_breakout":[{"code":"002156","name":"通富微电","board":"深市主板","industry":"半导体","eastmoney_market":0,"rec_price":28.18,"latest_price":29.62,"return_pct":5.11},{"code":"601600","name":"中国铝业","board":"沪市主板","industry":"有色金属","eastmoney_market":1,"rec_price":8.01,"latest_price":8.32,"return_pct":3.87},{"code":"600031","name":"三一重工","board":"沪市主板","industry":"工程机械","eastmoney_market":1,"rec_price":18.62,"latest_price":18.28,"return_pct":-1.83}],"mainline_momentum":[{"code":"000063","name":"中兴通讯","board":"深市主板","industry":"通信设备","eastmoney_market":0,"rec_price":32.84,"latest_price":34.18,"return_pct":4.08},{"code":"600522","name":"中天科技","board":"沪市主板","industry":"光通信","eastmoney_market":1,"rec_price":15.8,"latest_price":16.48,"return_pct":4.3},{"code":"002460","name":"赣锋锂业","board":"深市主板","industry":"能源金属","eastmoney_market":0,"rec_price":39.2,"latest_price":38.05,"return_pct":-2.93}]}},{"trade_date":"2026-11-27","update_date":"2026-11-28","picks":{"trend_pullback":[{"code":"601872","name":"招商轮船","board":"沪市主板","industry":"航运港口","eastmoney_market":1,"rec_price":7.45,"latest_price":7.64,"return_pct":2.55},{"code":"002028","name":"思源电气","board":"深市主板","industry":"电网设备","eastmoney_market":0,"rec_price":72.6,"latest_price":74.6,"return_pct":2.75},{"code":"600028","name":"中国石化","board":"沪市主板","industry":"石油石化","eastmoney_market":1,"rec_price":6.45,"latest_price":6.38,"return_pct":-1.09}],"volume_breakout":[{"code":"600118","name":"中国卫星","board":"沪市主板","industry":"商业航天","eastmoney_market":1,"rec_price":27.15,"latest_price":28.94,"return_pct":6.59},{"code":"000725","name":"京东方A","board":"深市主板","industry":"光学光电子","eastmoney_market":0,"rec_price":4.5,"latest_price":4.68,"return_pct":4.0},{"code":"002050","name":"三花智控","board":"深市主板","industry":"热管理","eastmoney_market":0,"rec_price":24.9,"latest_price":24.42,"return_pct":-1.93}],"mainline_momentum":[{"code":"002405","name":"四维图新","board":"深市主板","industry":"智能驾驶","eastmoney_market":0,"rec_price":9.18,"latest_price":9.86,"return_pct":7.41},{"code":"600487","name":"亨通光电","board":"沪市主板","industry":"光通信","eastmoney_market":1,"rec_price":17.24,"latest_price":18.24,"return_pct":5.8},{"code":"600703","name":"三安光电","board":"沪市主板","industry":"半导体","eastmoney_market":1,"rec_price":13.88,"latest_price":13.34,"return_pct":-3.89}]}},{"trade_date":"2026-11-26","update_date":"2026-11-27","picks":{"trend_pullback":[{"code":"601127","name":"赛力斯","board":"沪市主板","industry":"汽车整车","eastmoney_market":1,"rec_price":120.2,"latest_price":126.4,"return_pct":5.16},{"code":"600498","name":"烽火通信","board":"沪市主板","industry":"通信设备","eastmoney_market":1,"rec_price":17.3,"latest_price":17.92,"return_pct":3.58},{"code":"000333","name":"美的集团","board":"深市主板","industry":"白色家电","eastmoney_market":0,"rec_price":74.1,"latest_price":75.85,"return_pct":2.36}],"volume_breakout":[{"code":"600418","name":"江淮汽车","board":"沪市主板","industry":"汽车整车","eastmoney_market":1,"rec_price":36.1,"latest_price":39.46,"return_pct":9.31},{"code":"000938","name":"紫光股份","board":"深市主板","industry":"算力网络","eastmoney_market":0,"rec_price":25.35,"latest_price":26.75,"return_pct":5.52},{"code":"600309","name":"万华化学","board":"沪市主板","industry":"化学制品","eastmoney_market":1,"rec_price":76.8,"latest_price":75.12,"return_pct":-2.19}],"mainline_momentum":[{"code":"600745","name":"闻泰科技","board":"沪市主板","industry":"半导体","eastmoney_market":1,"rec_price":38.45,"latest_price":43.25,"return_pct":12.48},{"code":"000810","name":"创维数字","board":"深市主板","industry":"消费电子","eastmoney_market":0,"rec_price":8.76,"latest_price":9.42,"return_pct":7.53},{"code":"601012","name":"隆基绿能","board":"沪市主板","industry":"光伏设备","eastmoney_market":1,"rec_price":17.65,"latest_price":16.92,"return_pct":-4.14}]}},{"trade_date":"2026-11-25","update_date":"2026-11-26","picks":{"trend_pullback":[{"code":"002463","name":"沪电股份","board":"深市主板","industry":"元件PCB","eastmoney_market":0,"rec_price":37.45,"latest_price":39.85,"return_pct":6.41},{"code":"600585","name":"海螺水泥","board":"沪市主板","industry":"水泥建材","eastmoney_market":1,"rec_price":24.6,"latest_price":25.72,"return_pct":4.55},{"code":"000651","name":"格力电器","board":"深市主板","industry":"白色家电","eastmoney_market":0,"rec_price":43.8,"latest_price":44.32,"return_pct":1.19},{"code":"600019","name":"宝钢股份","board":"沪市主板","industry":"钢铁","eastmoney_market":1,"rec_price":6.82,"latest_price":6.72,"return_pct":-1.47}],"volume_breakout":[{"code":"603986","name":"兆易创新","board":"沪市主板","industry":"半导体","eastmoney_market":1,"rec_price":88.2,"latest_price":94.8,"return_pct":7.48},{"code":"600176","name":"中国巨石","board":"沪市主板","industry":"新材料","eastmoney_market":1,"rec_price":11.24,"latest_price":11.96,"return_pct":6.41},{"code":"000895","name":"双汇发展","board":"深市主板","industry":"食品加工","eastmoney_market":0,"rec_price":25.8,"latest_price":25.18,"return_pct":-2.4}],"mainline_momentum":[{"code":"002371","name":"北方华创","board":"深市主板","industry":"半导体设备","eastmoney_market":0,"rec_price":374.25,"latest_price":418.6,"return_pct":11.85},{"code":"601727","name":"上海电气","board":"沪市主板","industry":"高端装备","eastmoney_market":1,"rec_price":7.36,"latest_price":7.95,"return_pct":8.02},{"code":"002027","name":"分众传媒","board":"深市主板","industry":"广告营销","eastmoney_market":0,"rec_price":7.12,"latest_price":6.94,"return_pct":-2.53}]}}]}};
})();
