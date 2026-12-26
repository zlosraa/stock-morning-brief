/**
 * 卡毛雷达 (CardWool Radar) · Native ES6 Controller
 * Mobile-First · Zero Dependencies · GitHub Pages + Actions Ready
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    THEME: 'cardwool_theme_v1',
    WALLET: 'cardwool_wallet_v1',
    REGION: 'cardwool_region_v1',
    CLAIMED: 'cardwool_claimed_v1',
    SAVED: 'cardwool_saved_v1',
    HIDDEN: 'cardwool_hidden_v1',
    GH_PAT: 'cardwool_gh_pat_v1',
  };

  function detectGithubRepo() {
    const fallback = { owner: 'zlosraa', repo: 'stock-morning-brief', branch: 'main', workflow: 'update_deals.yml' };
    try {
      const host = window.location.hostname || '';
      const parts = (window.location.pathname || '').split('/').filter(Boolean);
      if (host.endsWith('.github.io') && parts.length >= 1) {
        return { owner: host.replace('.github.io', ''), repo: parts[0], branch: 'main', workflow: 'update_deals.yml' };
      }
    } catch (_) {}
    return fallback;
  }

  const GITHUB_REPO = detectGithubRepo();

  const WEEKDAY_NAMES = { 1: '一', 2: '二', 3: '三', 4: '四', 5: '五', 6: '六', 7: '日' };
  const CATEGORY_LABELS = {
    all: '全部',
    lijian: '立减金',
    dining: '餐饮茶饮',
    repay: '还款缴费',
    travel: '出行加油',
    points: '抽奖积分',
  };
  const CARD_TYPE_LABELS = {
    credit: '信用卡',
    debit: '储蓄卡',
    both: '借贷通用',
  };

  const SORT_MODES = [
    { id: 'default', label: '推荐' },
    { id: 'value', label: '金额↓' },
    { id: 'newest', label: '最新' },
  ];

  const state = {
    activeTab: 'radar',
    onlyMyCards: false,
    region: 'all',            // 'all' | province id e.g. 'guangdong'
    regionSearch: '',
    sourceFilter: 'all',      // 'all' | 'live' | 'recurring' | 'saved'
    categoryFilter: 'all',    // 'all' | 'lijian' | 'dining' | 'repay' | 'travel' | 'points'
    searchQuery: '',
    sortBy: 'default',        // 'default' | 'value' | 'newest'
    bankFilter: null,         // optional single bankId clicked from virtual card deck
    bankSearch: '',
    calendarDay: 0,           // 1..7 or 'monthly'
    calendarOnlyMine: false,
    checklistExpanded: false,
    dealsData: null,
    bankById: {},
    regionById: {},
    wallet: {},               // { [bankId]: { debit: bool, credit: bool } }
    claimed: {},              // { [claimKey]: { id, title, banks, amount, claimed_at, month } }
    savedIds: [],             // bookmarked "稍后薅" deal IDs
    hiddenIds: [],            // dismissed deal IDs
    pendingClaimDeal: null,
    usedFileFallback: false,
    isPulling: false,
    cloudPollTimer: null,
    toastTimer: null,
  };

  // -------------------------------------------------------------------------
  // Utilities: Escaping, Beijing Time, Formatting
  // -------------------------------------------------------------------------

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getBeijingDateParts() {
    const bj = new Date(Date.now() + 8 * 3600 * 1000);
    const y = bj.getUTCFullYear();
    const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
    const d = String(bj.getUTCDate()).padStart(2, '0');
    const rawDow = bj.getUTCDay(); // 0=Sun..6=Sat
    const weekday = rawDow === 0 ? 7 : rawDow; // 1..7
    return {
      dateStr: `${y}-${m}-${d}`,
      monthStr: `${y}-${m}`,
      dayOfMonth: bj.getUTCDate(),
      weekday,
    };
  }

  function daysBetween(dateStrA, dateStrB) {
    if (!dateStrA || !dateStrB) return 99;
    const tA = Date.parse(`${dateStrA}T00:00:00Z`);
    const tB = Date.parse(`${dateStrB}T00:00:00Z`);
    if (!Number.isFinite(tA) || !Number.isFinite(tB)) return 99;
    return Math.round((tB - tA) / 86400000);
  }

  function formatYuan(num) {
    const n = Number(num) || 0;
    return Number.isInteger(n) ? `${n}` : n.toFixed(2).replace(/0$/, '');
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => el.classList.remove('show'), 1900);
  }

  // -------------------------------------------------------------------------
  // Theme Switching
  // -------------------------------------------------------------------------

  function applyTheme(theme, persist = false) {
    document.documentElement.setAttribute('data-theme', theme);
    const meta = document.getElementById('meta-theme-color');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#0A0B0F' : '#F4F3EF');
    if (persist) {
      try { localStorage.setItem(STORAGE_KEYS.THEME, theme); } catch (_) {}
    }
  }

  function initThemeToggle() {
    document.getElementById('theme-toggle')?.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = cur === 'dark' ? 'light' : 'dark';
      applyTheme(next, true);
      showToast(next === 'dark' ? '已切换暗黑模式' : '已切换亮色模式');
    });
  }

  // -------------------------------------------------------------------------
  // LocalStorage: Wallet & Claimed Savings Ledger
  // -------------------------------------------------------------------------

  function loadStorage() {
    try {
      const w = JSON.parse(localStorage.getItem(STORAGE_KEYS.WALLET) || '{}');
      state.wallet = w && typeof w === 'object' ? w : {};
    } catch (_) {
      state.wallet = {};
    }
    try {
      const c = JSON.parse(localStorage.getItem(STORAGE_KEYS.CLAIMED) || '{}');
      state.claimed = c && typeof c === 'object' ? c : {};
    } catch (_) {
      state.claimed = {};
    }
    try {
      const reg = (localStorage.getItem(STORAGE_KEYS.REGION) || 'all').trim();
      state.region = reg || 'all';
    } catch (_) {
      state.region = 'all';
    }
    try {
      const sv = JSON.parse(localStorage.getItem(STORAGE_KEYS.SAVED) || '[]');
      state.savedIds = Array.isArray(sv) ? sv.filter((x) => typeof x === 'string') : [];
    } catch (_) {
      state.savedIds = [];
    }
    try {
      const hd = JSON.parse(localStorage.getItem(STORAGE_KEYS.HIDDEN) || '[]');
      state.hiddenIds = Array.isArray(hd) ? hd.filter((x) => typeof x === 'string') : [];
    } catch (_) {
      state.hiddenIds = [];
    }
    const hasWallet = getOwnedCardCount() > 0;
    state.onlyMyCards = hasWallet;
    state.calendarOnlyMine = hasWallet;
    const chk = document.getElementById('toggle-my-cards');
    if (chk) chk.checked = state.onlyMyCards;
    const calChk = document.getElementById('calendar-my-cards-only');
    if (calChk) calChk.checked = state.calendarOnlyMine;
  }

  function saveWallet() {
    try { localStorage.setItem(STORAGE_KEYS.WALLET, JSON.stringify(state.wallet)); } catch (_) {}
  }

  function saveClaimed() {
    try { localStorage.setItem(STORAGE_KEYS.CLAIMED, JSON.stringify(state.claimed)); } catch (_) {}
  }

  function saveRegion(regionId) {
    state.region = regionId || 'all';
    try { localStorage.setItem(STORAGE_KEYS.REGION, state.region); } catch (_) {}
  }

  function saveSavedIds() {
    try { localStorage.setItem(STORAGE_KEYS.SAVED, JSON.stringify(state.savedIds)); } catch (_) {}
  }

  function saveHiddenIds() {
    try { localStorage.setItem(STORAGE_KEYS.HIDDEN, JSON.stringify(state.hiddenIds)); } catch (_) {}
  }

  function getClaimKeyForDeal(deal, bj = getBeijingDateParts()) {
    if (deal.schedule_type === 'monthly') return `${deal.id}@${bj.monthStr}`;
    if (deal.schedule_type === 'weekly' || deal.schedule_type === 'daily') return `${deal.id}@${bj.dateStr}`;
    return deal.id;
  }

  function getDealClaimRecord(deal) {
    const bj = getBeijingDateParts();
    const scopedKey = getClaimKeyForDeal(deal, bj);
    if (state.claimed[scopedKey]) return state.claimed[scopedKey];
    const legacy = state.claimed[deal.id];
    if (!legacy) return null;
    if (deal.schedule_type === 'monthly') return legacy.month === bj.monthStr ? legacy : null;
    if (deal.schedule_type === 'weekly' || deal.schedule_type === 'daily') return legacy.claimed_at === bj.dateStr ? legacy : null;
    return legacy;
  }

  function toggleSavedDeal(dealId) {
    const idx = state.savedIds.indexOf(dealId);
    if (idx >= 0) {
      state.savedIds.splice(idx, 1);
      showToast('已移出「待薅」收藏');
    } else {
      state.savedIds.unshift(dealId);
      showToast('已加入「待薅」清单，随时查看');
    }
    saveSavedIds();
    renderAll();
  }

  function hideDeal(dealId) {
    if (!state.hiddenIds.includes(dealId)) {
      state.hiddenIds.push(dealId);
      saveHiddenIds();
    }
    showToast('已屏蔽该条（可点上方「恢复忽略」找回）');
    renderAll();
  }

  function copyTextRobust(text, successMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast(successMsg)).catch(() => {
        fallbackCopy(text, successMsg);
      });
    } else {
      fallbackCopy(text, successMsg);
    }
  }

  function fallbackCopy(text, successMsg) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(successMsg);
    } catch (_) {
      showToast('复制失败，请手动选中复制');
    }
  }

  function shareDeal(deal) {
    const bankNames = (deal.banks || []).map((id) => state.bankById[id]?.short_name || id).join('/');
    const lines = [`【${bankNames || '银行卡羊毛'}】${deal.title}`];
    if (deal.value_hint) lines.push(`预估福利：${deal.value_hint}`);
    if (deal.region && deal.region !== 'national') lines.push(`地区限制：${deal.region_label || getRegionDisplayName(deal.region)}`);
    if (deal.path) lines.push(`参与入口：${deal.path}`);
    else if (deal.summary) lines.push(`攻略简述：${deal.summary}`);
    if (deal.url) lines.push(`线报原文：${deal.url}`);
    lines.push('—— 来自 卡毛雷达');
    copyTextRobust(lines.join('\n'), '已复制分享文案，去发微信吧');
  }

  // Native RFC 5545 .ics Calendar Alarm Generator (Zero Backend!)
  function escapeIcsText(s) {
    return String(s || '')
      .replace(/\\/g, '\\\\')
      .replace(/\n/g, '\\n')
      .replace(/,/g, '\\,')
      .replace(/;/g, '\\;');
  }

  function formatIcsLocalDateTime(y, m, d, hh, mm) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${y}${pad(m)}${pad(d)}T${pad(hh)}${pad(mm)}00`;
  }

  function downloadCalendarReminder(deal) {
    const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
    let y = bjNow.getUTCFullYear();
    let m = bjNow.getUTCMonth() + 1;
    let d = bjNow.getUTCDate();
    const curHour = bjNow.getUTCHours();
    const curMin = bjNow.getUTCMinutes();
    const curDow = bjNow.getUTCDay() === 0 ? 7 : bjNow.getUTCDay(); // 1..7

    const srcText = `${deal.schedule_label || ''} ${deal.title || ''}`;
    let hh = deal.schedule_type === 'monthly' ? 9 : 10;
    let mm = deal.schedule_type === 'monthly' ? 30 : 0;
    const mHM = srcText.match(/(\d{1,2}):(\d{2})/);
    const mH = srcText.match(/(\d{1,2})\s*点/);
    if (mHM) {
      hh = Math.min(23, Number(mHM[1]));
      mm = Math.min(59, Number(mHM[2]));
    } else if (mH) {
      hh = Math.min(23, Number(mH[1]));
      mm = 0;
    } else if (!deal.schedule_type) {
      // Live deal without explicit clock time: remind 1 hour later
      const soon = new Date(bjNow.getTime() + 60 * 60 * 1000);
      y = soon.getUTCFullYear();
      m = soon.getUTCMonth() + 1;
      d = soon.getUTCDate();
      hh = soon.getUTCHours();
      mm = Math.floor(soon.getUTCMinutes() / 5) * 5;
    }

    const ICS_DAYS = { 1: 'MO', 2: 'TU', 3: 'WE', 4: 'TH', 5: 'FR', 6: 'SA', 7: 'SU' };
    let rrule = '';

    if (deal.schedule_type === 'weekly' && Array.isArray(deal.weekdays) && deal.weekdays.length > 0) {
      const sorted = [...deal.weekdays].sort((a, b) => a - b);
      let delta = null;
      for (let offset = 0; offset <= 7; offset += 1) {
        const candDow = ((curDow - 1 + offset) % 7) + 1;
        if (sorted.includes(candDow)) {
          if (offset === 0 && (curHour > hh || (curHour === hh && curMin >= mm))) continue;
          delta = offset;
          break;
        }
      }
      const nextDt = new Date(Date.UTC(y, m - 1, d + (delta ?? 7)));
      y = nextDt.getUTCFullYear();
      m = nextDt.getUTCMonth() + 1;
      d = nextDt.getUTCDate();
      rrule = `RRULE:FREQ=WEEKLY;BYDAY=${sorted.map((w) => ICS_DAYS[w]).filter(Boolean).join(',')}`;
    } else if (deal.schedule_type === 'monthly') {
      if (d > 1 || curHour > hh || (curHour === hh && curMin >= mm)) {
        const nextMo = new Date(Date.UTC(y, m, 1));
        y = nextMo.getUTCFullYear();
        m = nextMo.getUTCMonth() + 1;
        d = 1;
      }
      rrule = 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1';
    } else if (deal.schedule_type === 'daily') {
      if (curHour > hh || (curHour === hh && curMin >= mm)) {
        const tmr = new Date(Date.UTC(y, m - 1, d + 1));
        y = tmr.getUTCFullYear();
        m = tmr.getUTCMonth() + 1;
        d = tmr.getUTCDate();
      }
      rrule = 'RRULE:FREQ=DAILY';
    } else if (mHM || mH) {
      if (curHour > hh || (curHour === hh && curMin >= mm)) {
        const tmr = new Date(Date.UTC(y, m - 1, d + 1));
        y = tmr.getUTCFullYear();
        m = tmr.getUTCMonth() + 1;
        d = tmr.getUTCDate();
      }
    }

    const endH = mm + 15 >= 60 ? (hh + 1) % 24 : hh;
    const endM = (mm + 15) % 60;
    const bankNames = (deal.banks || []).map((id) => state.bankById[id]?.short_name || id).join('/');
    const summary = `【卡毛提醒】${bankNames ? bankNames + ' · ' : ''}${deal.title}`;
    const descParts = [];
    if (deal.value_hint) descParts.push(`预估福利：${deal.value_hint}`);
    if (deal.path) descParts.push(`入口路径：${deal.path}`);
    if (deal.summary) descParts.push(`活动说明：${deal.summary}`);
    if (deal.url) descParts.push(`线报链接：${deal.url}`);

    const dtStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//CardWool Radar//Bank Perk Reminder//CN',
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      `UID:cardwool-${deal.id}@cardwool.local`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART;TZID=Asia/Shanghai:${formatIcsLocalDateTime(y, m, d, hh, mm)}`,
      `DTEND;TZID=Asia/Shanghai:${formatIcsLocalDateTime(y, m, d, endH, endM)}`,
      ...(rrule ? [rrule] : []),
      `SUMMARY:${escapeIcsText(summary)}`,
      `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT5M',
      `DESCRIPTION:${escapeIcsText('5 分钟后开抢：' + deal.title)}`,
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ];

    const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cardwool-${deal.id}.ics`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast('已生成日历提醒文件，点开即可导入手机日历');
  }

  function dealMatchesRegion(deal) {
    if (!state.region || state.region === 'all') return true;
    const reg = deal.region || 'national';
    return reg === 'national' || reg === state.region;
  }

  function getRegionDisplayName(regionId) {
    if (!regionId || regionId === 'all') return '不限地区';
    return state.regionById[regionId]?.name || regionId;
  }

  function getOwnedCardCount() {
    let cnt = 0;
    Object.values(state.wallet).forEach((entry) => {
      if (entry?.debit) cnt += 1;
      if (entry?.credit) cnt += 1;
    });
    return cnt;
  }

  function getOwnedBankIds() {
    return Object.keys(state.wallet).filter((id) => state.wallet[id]?.debit || state.wallet[id]?.credit);
  }

  function dealMatchesWallet(deal) {
    const ownedBanks = getOwnedBankIds();
    if (ownedBanks.length === 0) return true;
    const banks = Array.isArray(deal.banks) ? deal.banks : [];
    const cType = deal.card_type || 'both';
    return banks.some((bId) => {
      const w = state.wallet[bId];
      if (!w) return false;
      if (cType === 'credit') return Boolean(w.credit);
      if (cType === 'debit') return Boolean(w.debit);
      return Boolean(w.debit || w.credit);
    });
  }

  function toggleBankCard(bankId, cardKind) {
    const prevOwnedCount = getOwnedCardCount();
    const cur = state.wallet[bankId] || { debit: false, credit: false };
    cur[cardKind] = !cur[cardKind];
    if (!cur.debit && !cur.credit) {
      delete state.wallet[bankId];
    } else {
      state.wallet[bankId] = cur;
    }
    saveWallet();

    // Auto-enable "仅看我的卡" when user selects their very first card
    const newCount = getOwnedCardCount();
    if (prevOwnedCount === 0 && newCount > 0) {
      state.onlyMyCards = true;
      state.calendarOnlyMine = true;
      const chk = document.getElementById('toggle-my-cards');
      if (chk) chk.checked = true;
      const calChk = document.getElementById('calendar-my-cards-only');
      if (calChk) calChk.checked = true;
    } else if (newCount === 0) {
      state.onlyMyCards = false;
      const chk = document.getElementById('toggle-my-cards');
      if (chk) chk.checked = false;
    }

    const bank = state.bankById[bankId];
    const label = cardKind === 'credit' ? '信用卡' : '储蓄卡';
    showToast(`${cur[cardKind] ? '已添加' : '已移除'} ${bank ? bank.short_name : bankId}${label}`);
    renderAll();
  }

  function applyWalletPreset(preset) {
    const banks = state.dealsData?.banks || [];
    const next = {};
    if (preset === 'debit_basic') {
      ['icbc', 'ccb', 'abc', 'boc', 'cmb', 'unionpay', 'ecny'].forEach((id) => {
        next[id] = { debit: true, credit: false };
      });
      showToast('已套用「储蓄卡刚需党」卡包');
    } else if (preset === 'credit_pro') {
      ['cmb', 'ccb', 'icbc', 'abc', 'bocom', 'cgb', 'citic', 'pingan', 'spdb', 'unionpay'].forEach((id) => {
        next[id] = { debit: false, credit: true };
      });
      showToast('已套用「信用卡薅毛党」卡包');
    } else if (preset === 'all') {
      banks.forEach((b) => {
        next[b.id] = { debit: Boolean(b.supports_debit), credit: Boolean(b.supports_credit) };
      });
      showToast('已全选全部支持银行卡');
    } else if (preset === 'clear') {
      showToast('已清空我的卡包');
    }

    state.wallet = next;
    saveWallet();
    const hasAny = getOwnedCardCount() > 0;
    state.onlyMyCards = hasAny;
    state.calendarOnlyMine = hasAny;
    const chk = document.getElementById('toggle-my-cards');
    if (chk) chk.checked = hasAny;
    const calChk = document.getElementById('calendar-my-cards-only');
    if (calChk) calChk.checked = hasAny;
    renderAll();
  }

  // -------------------------------------------------------------------------
  // Rendering: Freshness & Nav Badges
  // -------------------------------------------------------------------------

  function renderFreshness(data) {
    const bj = getBeijingDateParts();
    const updateDate = data.update_date || '';
    const updatedAt = data.updated_at || '--';
    const gapDays = daysBetween(updateDate, bj.dateStr);
    // 2-day update cadence: <= 2 days is considered fresh
    const isFresh = gapDays <= 2;

    const pill = document.getElementById('header-status-pill');
    if (pill) {
      pill.classList.toggle('is-fresh', isFresh);
      pill.classList.toggle('is-stale', !isFresh);
      const txt = pill.querySelector('.status-pill-text');
      if (txt) {
        txt.textContent = gapDays <= 0 ? '今日已巡检' : gapDays === 1 ? '昨日已巡检' : isFresh ? `${gapDays}天前巡检` : `${gapDays}天未更新`;
      }
    }

    const banner = document.getElementById('freshness-banner');
    const label = document.getElementById('freshness-label');
    const cycle = document.getElementById('freshness-cycle');
    const meta = document.getElementById('freshness-meta');
    const warn = document.getElementById('freshness-warning');

    if (banner) {
      banner.classList.toggle('is-fresh', isFresh);
      banner.classList.toggle('is-stale', !isFresh);
    }
    if (label) {
      if (gapDays <= 0) label.textContent = '今日已巡检';
      else if (gapDays <= 2) label.textContent = `${gapDays}天前已更新`;
      else label.textContent = `${gapDays}天未更新 · 建议抓取`;
    }
    if (cycle) cycle.textContent = '每 2 天 08:30 自动';
    if (meta) {
      const shortAt = String(updatedAt || '--').replace(/^\d{4}-/, '');
      const modeHint = state.usedFileFallback ? '离线预览' : `更新 ${shortAt}`;
      meta.innerHTML = `<span class="tabular">${escapeHtml(modeHint)}</span>`;
    }
    if (warn) {
      const ws = Array.isArray(data.warnings) ? data.warnings : [];
      if (ws.length > 0) {
        warn.textContent = `提示：${ws.join('；')}`;
        warn.classList.remove('hidden');
      } else {
        warn.classList.add('hidden');
      }
    }
  }

  function updateNavBadges() {
    const ownedCards = getOwnedCardCount();
    const walletBadge = document.getElementById('nav-wallet-badge');
    if (walletBadge) {
      walletBadge.textContent = String(ownedCards);
      walletBadge.classList.toggle('hidden', ownedCards === 0);
    }

    const liveMatched = (state.dealsData?.live_deals || []).filter((d) =>
      dealMatchesRegion(d) && (ownedCards > 0 ? dealMatchesWallet(d) : true)
    ).length;
    const radarBadge = document.getElementById('nav-radar-badge');
    if (radarBadge) {
      radarBadge.textContent = String(liveMatched);
      radarBadge.classList.toggle('hidden', liveMatched === 0);
    }
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 1 — Wallet Hero + Deals Radar Feed
  // -------------------------------------------------------------------------

  function getMonthlySavingsSummary() {
    const bj = getBeijingDateParts();
    const entries = Object.values(state.claimed);
    const thisMonth = entries.filter((e) => e.month === bj.monthStr);
    const monthTotal = thisMonth.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    const allTotal = entries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    return {
      monthTotal,
      monthCount: thisMonth.length,
      allTotal,
      allCount: entries.length,
    };
  }

  function renderWalletHero() {
    const el = document.getElementById('wallet-hero-card');
    if (!el) return;

    const ownedIds = getOwnedBankIds();
    const savings = getMonthlySavingsSummary();

    if (ownedIds.length === 0) {
      el.innerHTML = `
        <div class="hero-empty-state">
          <div>
            <h2>定制你的专属持卡雷达</h2>
            <p>勾选你手上的储蓄卡或信用卡，首页自动过滤无关优惠，只看能领的大毛。</p>
          </div>
          <button type="button" class="hero-cta-gold" id="btn-hero-go-wallet">去选卡包 ›</button>
        </div>
      `;
      document.getElementById('btn-hero-go-wallet')?.addEventListener('click', () => switchTab('wallet'));
      return;
    }

    const liveDeals = (state.dealsData?.live_deals || []).filter((d) => dealMatchesWallet(d) && dealMatchesRegion(d));
    const recDeals = (state.dealsData?.recurring_deals || []).filter((d) => dealMatchesWallet(d) && dealMatchesRegion(d));

    const chipsHtml = ownedIds
      .slice(0, 6)
      .map((id) => {
        const bank = state.bankById[id];
        if (!bank) return '';
        const w = state.wallet[id];
        const t = w.debit && w.credit ? '借+信' : w.credit ? '信' : '储';
        return `
          <span class="hero-bank-pill">
            <span class="bank-color-dot" style="background:${escapeHtml(bank.color)}"></span>
            <span>${escapeHtml(bank.short_name)}</span>
            <span class="hero-bank-type">${t}</span>
          </span>
        `;
      })
      .join('');
    const moreHtml = ownedIds.length > 6 ? `<span class="hero-bank-pill">+${ownedIds.length - 6}</span>` : '';

    el.innerHTML = `
      <div class="hero-kpi-grid">
        <div class="hero-kpi">
          <span class="hero-kpi-label">匹配实时线报</span>
          <strong class="hero-kpi-val is-gold tabular">${liveDeals.length}</strong>
        </div>
        <div class="hero-kpi">
          <span class="hero-kpi-label">周期必薅</span>
          <strong class="hero-kpi-val tabular">${recDeals.length}</strong>
        </div>
        <div class="hero-kpi">
          <span class="hero-kpi-label">本月回血</span>
          <strong class="hero-kpi-val is-green tabular">¥${formatYuan(savings.monthTotal)}</strong>
        </div>
      </div>
      <div class="hero-cards-strip">
        <div class="hero-bank-dots">${chipsHtml}${moreHtml}</div>
        <button type="button" class="hero-manage-link" id="btn-hero-manage-wallet">管理卡包 ›</button>
      </div>
    `;
    document.getElementById('btn-hero-manage-wallet')?.addEventListener('click', () => switchTab('wallet'));
  }

  function dealMatchesSearch(deal, query) {
    if (!query) return true;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const bankText = (deal.banks || [])
      .map((id) => {
        const b = state.bankById[id];
        return b ? `${b.name} ${b.short_name} ${b.app_name}` : id;
      })
      .join(' ');
    const hay = `${deal.title || ''} ${deal.summary || ''} ${deal.path || ''} ${deal.value_hint || ''} ${deal.region_label || ''} ${deal.source || ''} ${bankText}`.toLowerCase();
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  }

  function buildCombinedDealsList() {
    const bj = getBeijingDateParts();
    const savedSet = new Set(state.savedIds);
    const hiddenSet = new Set(state.hiddenIds);

    const live = (state.dealsData?.live_deals || []).map((d, idx) => {
      const isLocalMatch = state.region !== 'all' && d.region && d.region === state.region;
      return {
        ...d,
        _kind: 'live',
        _isLocalMatch: isLocalMatch,
        _isTodayHot: Boolean(d.is_new) || isLocalMatch,
        _sortWeight: (isLocalMatch ? 235 : 200) - idx,
      };
    });

    const recurring = (state.dealsData?.recurring_deals || []).map((d, idx) => {
      const weekdays = Array.isArray(d.weekdays) ? d.weekdays : [];
      const isTodayWeekday = weekdays.includes(bj.weekday);
      const isMonthStart = d.schedule_type === 'monthly' && bj.dayOfMonth <= 5;
      return {
        ...d,
        _kind: 'recurring',
        _isLocalMatch: false,
        _isTodayHot: isTodayWeekday || isMonthStart,
        _todayLabel: isTodayWeekday
          ? `🔥 今日周${WEEKDAY_NAMES[bj.weekday]}专属`
          : isMonthStart
            ? '✨ 月初重置必领'
            : '',
        _sortWeight: isTodayWeekday ? 260 - idx : isMonthStart ? 180 - idx : 100 - idx,
      };
    });

    // Update "待薅" saved counter pill
    const savedCountEl = document.getElementById('saved-seg-count');
    if (savedCountEl) {
      const validSaved = [...live, ...recurring].filter((d) => savedSet.has(d.id)).length;
      savedCountEl.textContent = String(validSaved);
      savedCountEl.classList.toggle('hidden', validSaved === 0);
    }

    let all = [];
    if (state.sourceFilter === 'live') all = live;
    else if (state.sourceFilter === 'recurring') all = recurring;
    else if (state.sourceFilter === 'saved') all = [...live, ...recurring].filter((d) => savedSet.has(d.id));
    else all = [...live, ...recurring];

    // Exclude user-dismissed items (except when viewing Saved)
    let dismissedCount = 0;
    if (state.sourceFilter !== 'saved' && hiddenSet.size > 0) {
      const before = all.length;
      all = all.filter((d) => !hiddenSet.has(d.id));
      dismissedCount = before - all.length;
    }

    const restoreBtn = document.getElementById('btn-restore-hidden');
    if (restoreBtn) {
      if (state.hiddenIds.length > 0) {
        restoreBtn.textContent = `已忽略 ${state.hiddenIds.length} 条 · 恢复`;
        restoreBtn.classList.remove('hidden');
      } else {
        restoreBtn.classList.add('hidden');
      }
    }

    // Single-bank filter from Virtual Card Deck tap
    if (state.bankFilter) {
      all = all.filter((d) => (d.banks || []).includes(state.bankFilter));
    } else if (state.onlyMyCards && getOwnedCardCount() > 0 && state.sourceFilter !== 'saved') {
      all = all.filter(dealMatchesWallet);
    }

    // Apply region filter & count how many out-of-region deals were cleanly hidden
    let hiddenOtherRegion = 0;
    if (state.region && state.region !== 'all' && state.sourceFilter !== 'saved') {
      const beforeLen = all.length;
      all = all.filter(dealMatchesRegion);
      hiddenOtherRegion = beforeLen - all.length;
    }

    const hintEl = document.getElementById('region-hidden-hint');
    if (hintEl) {
      if (hiddenOtherRegion > 0) {
        hintEl.textContent = `已屏蔽 ${hiddenOtherRegion} 条异地羊毛`;
        hintEl.classList.remove('hidden');
      } else {
        hintEl.classList.add('hidden');
      }
    }

    // Apply keyword search before counting categories
    if (state.searchQuery.trim()) {
      all = all.filter((d) => dealMatchesSearch(d, state.searchQuery));
    }

    // Update category counts before category filter
    const catCounts = { all: all.length, lijian: 0, dining: 0, repay: 0, travel: 0, points: 0 };
    all.forEach((d) => {
      if (catCounts[d.category] != null) catCounts[d.category] += 1;
    });
    document.querySelectorAll('#category-pills .cat-pill').forEach((btn) => {
      const cat = btn.dataset.cat;
      btn.textContent = `${CATEGORY_LABELS[cat]} ${catCounts[cat] ?? 0}`;
      btn.classList.toggle('active', state.categoryFilter === cat);
    });

    if (state.categoryFilter !== 'all') {
      all = all.filter((d) => d.category === state.categoryFilter);
    }

    if (state.sortBy === 'value') {
      all.sort((a, b) => (Number(b.estimated_yuan) || 0) - (Number(a.estimated_yuan) || 0) || b._sortWeight - a._sortWeight);
    } else if (state.sortBy === 'newest') {
      all.sort((a, b) => {
        const aLive = a._kind === 'live' ? 1 : 0;
        const bLive = b._kind === 'live' ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        return String(b.published_at || '').localeCompare(String(a.published_at || '')) || b._sortWeight - a._sortWeight;
      });
    } else {
      all.sort((a, b) => b._sortWeight - a._sortWeight);
    }
    return all;
  }

  function isMoneyValueHint(hint) {
    if (!hint) return false;
    return /[¥￥0-9折元大毛立减省净赚价值]/.test(hint);
  }

  function renderSpotlight(deals) {
    const sec = document.getElementById('spotlight-section');
    const track = document.getElementById('spotlight-track');
    if (!sec || !track) return;

    if (state.searchQuery.trim() || state.bankFilter || state.sourceFilter === 'saved') {
      sec.classList.add('hidden');
      return;
    }

    const picks = deals
      .filter((d) => d._isLocalMatch || d._todayLabel || (Number(d.estimated_yuan) || 0) >= 15)
      .sort((a, b) => {
        const sA = (a._isLocalMatch ? 40 : 0) + (a._todayLabel ? 30 : 0) + (Number(a.estimated_yuan) || 0);
        const sB = (b._isLocalMatch ? 40 : 0) + (b._todayLabel ? 30 : 0) + (Number(b.estimated_yuan) || 0);
        return sB - sA;
      })
      .slice(0, 6);

    if (deals.length < 4 || picks.length < 2) {
      sec.classList.add('hidden');
      return;
    }

    sec.classList.remove('hidden');
    track.innerHTML = picks
      .map((d) => {
        const b = state.bankById[(d.banks || [])[0]];
        const bColor = b?.color || '#EA580C';
        const bName = b?.short_name || '银行卡';
        const footLeft = d._isLocalMatch
          ? `<span class="spot-tag-local">本地 · ${escapeHtml(d.region_label || getRegionDisplayName(d.region))}</span>`
          : d._todayLabel
            ? `<span style="color:var(--hot-fg);font-weight:700">${escapeHtml(d._todayLabel.replace(/^[^\u4e00-\u9fa5]+/, ''))}</span>`
            : `<span>${escapeHtml(d.published_at || d.schedule_label || '推荐')}</span>`;
        const spotVal = d.value_hint || '限时优惠';
        const spotValCls = isMoneyValueHint(spotVal) ? '' : 'is-generic';
        return `
          <article class="spot-card" style="--bank-color:${escapeHtml(bColor)}" data-jump-deal="${escapeHtml(d.id)}">
            <div class="spot-top">
              <span class="bank-tag">
                <span class="bank-tag-dot" style="background:${escapeHtml(bColor)}"></span>
                <span>${escapeHtml(bName)}</span>
              </span>
              <span class="spot-value ${spotValCls} tabular">${escapeHtml(spotVal)}</span>
            </div>
            <h3 class="spot-title">${escapeHtml(d.title)}</h3>
            <div class="spot-foot">
              ${footLeft}
              <span>查看 ›</span>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function renderDealCard(deal) {
    const claimedRec = getDealClaimRecord(deal);
    const isClaimed = Boolean(claimedRec);
    const isSaved = state.savedIds.includes(deal.id);
    const primaryBank = state.bankById[(deal.banks || [])[0]];
    const primaryColor = primaryBank?.color || '#EA580C';

    const banksHtml = (deal.banks || [])
      .slice(0, 2)
      .map((id) => {
        const b = state.bankById[id];
        if (!b) return '';
        return `
          <span class="bank-tag">
            <span class="bank-tag-dot" style="background:${escapeHtml(b.color)}"></span>
            <span>${escapeHtml(b.short_name)}</span>
          </span>
        `;
      })
      .join('');

    const cardTypeLabel = CARD_TYPE_LABELS[deal.card_type] || '借贷通用';
    const isRecurring = deal._kind === 'recurring' || deal.schedule_type;

    let specialBadge = '';
    if (deal._todayLabel) {
      const cleanLabel = deal._todayLabel.replace(/^[^\u4e00-\u9fa5]+/, '');
      specialBadge = `<span class="hot-today-pill">${escapeHtml(cleanLabel)}</span>`;
    }

    const isRegional = deal.region && deal.region !== 'national';
    let regionBadgeHtml = '';
    let subMetaText = cardTypeLabel;
    if (isRegional) {
      const isLocal = state.region !== 'all' && deal.region === state.region;
      const lbl = deal.region_label || getRegionDisplayName(deal.region);
      regionBadgeHtml = `
        <span class="region-tag ${isLocal ? 'is-local-match' : ''}">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>
          </svg>
          <span>${isLocal ? '本地·' : ''}${escapeHtml(lbl)}</span>
        </span>
      `;
    } else if (!isRecurring) {
      subMetaText = `${cardTypeLabel} · 全国`;
    }

    const valText = deal.value_hint || '限时优惠';
    const valClass = isMoneyValueHint(valText) ? 'is-money' : 'is-generic';

    const pathBoxHtml = deal.path
      ? `
        <div class="deal-path-box">
          <div class="deal-path-text">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="9 18 15 12 9 6"/>
            </svg>
            <span>${escapeHtml(deal.path)}</span>
          </div>
          <button type="button" class="copy-path-btn" data-copy-path="${escapeHtml(deal.path)}">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
            </svg>
            <span>复制</span>
          </button>
        </div>
      `
      : '';

    const newInlineBadge = !isRecurring && deal.is_new ? '<span class="new-live-pill">NEW</span>' : '';
    const metaLeft = isRecurring
      ? `<span>周期必薅 · ${escapeHtml(deal.schedule_label || '')}</span>`
      : `${newInlineBadge}<span class="tabular">${escapeHtml(deal.published_at || '')}</span><span>·</span><span>${escapeHtml(deal.source || '实时线报')}</span>`;

    const actionLinkHtml = deal.url
      ? `<a class="deal-link-btn" href="${escapeHtml(deal.url)}" target="_blank" rel="noopener noreferrer"><span>看原文</span><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg></a>`
      : '';

    return `
      <article class="deal-card ${deal._todayLabel ? 'is-today-hot' : ''} ${isClaimed ? 'is-claimed' : ''}" style="--bank-color:${escapeHtml(primaryColor)}" data-deal-card-id="${escapeHtml(deal.id)}">
        <div class="deal-top">
          <div class="deal-identity">
            ${banksHtml}
            <span class="deal-sub-meta">${escapeHtml(subMetaText)}</span>
            ${regionBadgeHtml}
            ${specialBadge}
          </div>
          <span class="value-badge ${valClass} tabular">${escapeHtml(valText)}</span>
        </div>

        <h3 class="deal-title">${escapeHtml(deal.title)}</h3>
        ${deal.summary ? `<p class="deal-summary">${escapeHtml(deal.summary)}</p>` : ''}
        ${pathBoxHtml}

        <div class="deal-meta-strip">${metaLeft}</div>

        <div class="deal-footer">
          <div class="deal-micro-actions">
            <button type="button" class="micro-icon-btn ${isSaved ? 'is-saved' : ''}" data-save-id="${escapeHtml(deal.id)}" aria-label="${isSaved ? '取消待薅收藏' : '加入待薅清单'}" title="${isSaved ? '取消待薅' : '稍后薅'}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
              </svg>
            </button>
            <button type="button" class="micro-icon-btn" data-remind-id="${escapeHtml(deal.id)}" aria-label="添加到手机日历提醒" title="加日历提醒 (.ics)">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
              </svg>
            </button>
            <button type="button" class="micro-icon-btn" data-share-id="${escapeHtml(deal.id)}" aria-label="复制分享文案" title="复制分享给朋友">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>
              </svg>
            </button>
            ${!isRecurring ? `<button type="button" class="micro-icon-btn" data-hide-id="${escapeHtml(deal.id)}" aria-label="不感兴趣并隐藏" title="屏蔽此条"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg></button>` : ''}
          </div>
          <div class="deal-actions-right">
            ${actionLinkHtml}
            <button type="button" class="claim-btn ${isClaimed ? 'is-claimed' : ''}" data-claim-id="${escapeHtml(deal.id)}">
              ${isClaimed ? `✓ 已薅 ¥${formatYuan(claimedRec.amount)}` : '+ 记已薅'}
            </button>
          </div>
        </div>
      </article>
    `;
  }

  function renderRadar() {
    renderWalletHero();
    const bj = getBeijingDateParts();

    document.querySelectorAll('#type-segments .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.source === state.sourceFilter);
    });

    const chk = document.getElementById('toggle-my-cards');
    if (chk) chk.checked = state.onlyMyCards && getOwnedCardCount() > 0;

    // Sort pill label
    const sortBtn = document.getElementById('btn-sort-deals');
    const sortLbl = document.getElementById('sort-deals-label');
    const sortMeta = SORT_MODES.find((s) => s.id === state.sortBy) || SORT_MODES[0];
    if (sortLbl) sortLbl.textContent = sortMeta.label;
    if (sortBtn) sortBtn.classList.toggle('is-active', state.sortBy !== 'default');

    // Active single-bank filter strip (from tapping virtual card deck)
    const bankStrip = document.getElementById('active-bank-filter-strip');
    if (bankStrip) {
      if (state.bankFilter && state.bankById[state.bankFilter]) {
        const b = state.bankById[state.bankFilter];
        bankStrip.innerHTML = `
          <button type="button" class="bank-filter-chip" id="btn-clear-bank-filter">
            <span class="bank-color-dot" style="background:${escapeHtml(b.color)}"></span>
            <span>仅看：${escapeHtml(b.name)}</span>
            <span class="bank-filter-chip-close">×</span>
          </button>
        `;
        bankStrip.classList.remove('hidden');
        document.getElementById('btn-clear-bank-filter')?.addEventListener('click', () => {
          state.bankFilter = null;
          renderRadar();
        });
      } else {
        bankStrip.classList.add('hidden');
        bankStrip.innerHTML = '';
      }
    }

    const deals = buildCombinedDealsList();
    renderSpotlight(deals);

    const countEl = document.getElementById('radar-result-count');
    if (countEl) {
      const scope = state.bankFilter && state.bankById[state.bankFilter]
        ? `${state.bankById[state.bankFilter].short_name}专属 · `
        : state.sourceFilter === 'saved'
          ? '待薅收藏 · '
          : state.onlyMyCards && getOwnedCardCount() > 0
            ? '匹配我的卡 · '
            : '全网全部银行 · ';
      countEl.textContent = `${scope}共 ${deals.length} 条羊毛`;
    }
    const tipEl = document.getElementById('radar-today-hint');
    if (tipEl) tipEl.textContent = state.sortBy === 'value' ? '高金额优先' : state.sortBy === 'newest' ? '最新发布优先' : `周${WEEKDAY_NAMES[bj.weekday]}优先`;

    const listEl = document.getElementById('deals-list');
    if (!listEl) return;

    if (deals.length === 0) {
      const emptyMsg = state.sourceFilter === 'saved'
        ? '「待薅」清单还是空的。看到 10 点开抢或周末想领的活动，点卡片左下角星星图标即可收藏。'
        : state.searchQuery.trim()
          ? `未搜到与「${escapeHtml(state.searchQuery.trim())}」相关的羊毛，试试换个关键词或关闭「我的卡」。`
          : '当前筛选条件下暂无对应羊毛，可以切换分类、关闭「我的卡」或在卡包里勾选更多银行卡。';
      listEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2" y="5" width="20" height="14" rx="2.8"/><path d="M2 10h20"/>
            </svg>
          </div>
          <p>${emptyMsg}</p>
          <button type="button" class="btn-secondary" id="btn-reset-radar">查看全部羊毛</button>
        </div>
      `;
      document.getElementById('btn-reset-radar')?.addEventListener('click', () => {
        state.onlyMyCards = false;
        state.sourceFilter = 'all';
        state.categoryFilter = 'all';
        state.bankFilter = null;
        state.searchQuery = '';
        const sInp = document.getElementById('radar-search-input');
        if (sInp) sInp.value = '';
        document.getElementById('radar-search-clear')?.classList.add('hidden');
        renderRadar();
      });
      return;
    }

    listEl.innerHTML = deals.map(renderDealCard).join('');
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 2 — My Wallet Card Picker
  // -------------------------------------------------------------------------

  function renderWalletTab() {
    const banks = state.dealsData?.banks || [];
    const ownedCount = getOwnedCardCount();
    const ownedBankIds = getOwnedBankIds();

    const totalBadge = document.getElementById('wallet-total-badge');
    if (totalBadge) totalBadge.textContent = `${ownedCount} 张卡 · ${ownedBankIds.length} 家`;

    // Count deals per bank (respecting active region)
    const bankDealCount = {};
    [...(state.dealsData?.live_deals || []), ...(state.dealsData?.recurring_deals || [])].forEach((d) => {
      if (!dealMatchesRegion(d)) return;
      (d.banks || []).forEach((bId) => {
        bankDealCount[bId] = (bankDealCount[bId] || 0) + 1;
      });
    });

    // Virtual Metallic Bank Card Deck
    const deckWrap = document.getElementById('wallet-deck-wrap');
    if (deckWrap) {
      if (ownedBankIds.length === 0) {
        deckWrap.innerHTML = '';
      } else {
        const cardsHtml = ownedBankIds
          .map((id, idx) => {
            const b = state.bankById[id];
            if (!b) return '';
            const w = state.wallet[id];
            const t = w.debit && w.credit ? '储+信' : w.credit ? '信用卡' : '储蓄卡';
            const cnt = bankDealCount[id] || 0;
            const binSuffix = String(6210 + ((idx * 37 + id.charCodeAt(0) * 13) % 880)).slice(0, 4);
            return `
              <button type="button" class="virtual-bank-card" style="--card-c1:${escapeHtml(b.color)}" data-filter-bank="${escapeHtml(b.id)}" aria-label="点击查看${escapeHtml(b.name)}专属羊毛">
                <div class="vcard-top">
                  <span class="vcard-bank">${escapeHtml(b.name)}</span>
                  <span class="vcard-type">${t}</span>
                </div>
                <div class="vcard-mid">
                  <span class="vcard-chip" aria-hidden="true"></span>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity="0.7" aria-hidden="true">
                    <path d="M8.5 14.5A3.5 3.5 0 0 0 8.5 9.5"/><path d="M12 17a7 7 0 0 0 0-10"/><path d="M15.5 19.5a10.5 10.5 0 0 0 0-15"/>
                  </svg>
                </div>
                <div class="vcard-foot">
                  <span class="vcard-digits tabular">•••• ${binSuffix}</span>
                  <span class="vcard-deals-cnt tabular">${cnt} 条羊毛 ›</span>
                </div>
              </button>
            `;
          })
          .join('');
        deckWrap.innerHTML = `
          <div class="wallet-deck-head">
            <span class="wallet-deck-title">我的数字卡包</span>
            <span class="wallet-deck-sub">点卡片直看该行羊毛 · 共 ${ownedCount} 张</span>
          </div>
          <div class="wallet-card-deck">${cardsHtml}</div>
        `;
      }
    }

    const q = state.bankSearch.trim().toLowerCase();
    const filteredBanks = q
      ? banks.filter((b) =>
          b.name.toLowerCase().includes(q) ||
          b.short_name.toLowerCase().includes(q) ||
          b.app_name.toLowerCase().includes(q)
        )
      : banks;

    const groupsOrder = ['国有六大行', '主流股份行', '通用支付通道'];
    const groupsEl = document.getElementById('bank-groups');
    if (!groupsEl) return;

    if (filteredBanks.length === 0) {
      groupsEl.innerHTML = '<div class="empty-state"><p>未找到匹配的银行或支付渠道</p></div>';
      return;
    }

    groupsEl.innerHTML = groupsOrder
      .map((grp) => {
        const items = filteredBanks.filter((b) => b.group === grp);
        if (items.length === 0) return '';
        const rowsHtml = items
          .map((b) => {
            const w = state.wallet[b.id] || { debit: false, credit: false };
            const isOwned = w.debit || w.credit;
            const cnt = bankDealCount[b.id] || 0;
            const initial = b.short_name.slice(0, 1);

            return `
              <div class="bank-row ${isOwned ? 'is-owned' : ''}">
                <div class="bank-row-left">
                  <div class="bank-avatar" style="background:${escapeHtml(b.color)};--av-color:${escapeHtml(b.color)}">${escapeHtml(initial)}</div>
                  <div class="bank-info">
                    <div class="bank-name-line">
                      <span class="bank-name">${escapeHtml(b.name)}</span>
                      <span class="bank-deal-cnt tabular">${cnt}条</span>
                    </div>
                    <div class="bank-app-sub">${escapeHtml(b.app_name)}</div>
                  </div>
                </div>
                <div class="bank-card-toggles">
                  ${b.supports_debit ? `<button type="button" class="card-type-toggle ${w.debit ? 'active' : ''}" data-bank-id="${escapeHtml(b.id)}" data-card-kind="debit">储蓄卡</button>` : ''}
                  ${b.supports_credit ? `<button type="button" class="card-type-toggle ${w.credit ? 'active' : ''}" data-bank-id="${escapeHtml(b.id)}" data-card-kind="credit">信用卡</button>` : ''}
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <section class="bank-group-section">
            <h3 class="bank-group-title">${escapeHtml(grp)}</h3>
            <div class="bank-list">${rowsHtml}</div>
          </section>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Rendering: Tab 3 — Savings Ledger & Weekly Bank Calendar
  // -------------------------------------------------------------------------

  function renderMonthlyChecklist() {
    const sec = document.getElementById('monthly-checklist-section');
    const listEl = document.getElementById('monthly-checklist-list');
    const progEl = document.getElementById('monthly-checklist-progress');
    const leftEl = document.getElementById('monthly-checklist-left');
    const barEl = document.getElementById('monthly-checklist-bar');
    const toggleBtn = document.getElementById('btn-toggle-checklist');
    if (!sec || !listEl) return;

    const allMonthly = (state.dealsData?.recurring_deals || []).filter((d) => d.schedule_type === 'monthly');
    const ownedMonthly = getOwnedCardCount() > 0 ? allMonthly.filter(dealMatchesWallet) : allMonthly;
    const items = ownedMonthly.length > 0 ? ownedMonthly : allMonthly;

    if (items.length === 0) {
      sec.classList.add('hidden');
      return;
    }
    sec.classList.remove('hidden');

    const enriched = items.map((d) => {
      const rec = getDealClaimRecord(d);
      return { deal: d, done: Boolean(rec), rec };
    });
    // Unclaimed first so pending guaranteed deals stay on top
    enriched.sort((a, b) => Number(a.done) - Number(b.done));

    const doneCount = enriched.filter((x) => x.done).length;
    const remYuan = enriched.filter((x) => !x.done).reduce((s, x) => s + (Number(x.deal.estimated_yuan) || 0), 0);
    const pct = Math.round((doneCount / enriched.length) * 100);

    if (progEl) progEl.textContent = `${doneCount} / ${enriched.length} 已领`;
    if (barEl) barEl.style.width = `${pct}%`;
    if (leftEl) {
      leftEl.textContent =
        doneCount === enriched.length
          ? '本月固定大毛已全部打卡完成，下月 1 号自动重置！'
          : `本月还有约 ¥${formatYuan(remYuan)} 固定羊毛待领（月初自动重置）`;
    }

    const limit = state.checklistExpanded ? enriched.length : 4;
    if (toggleBtn) {
      if (enriched.length > 4) {
        toggleBtn.textContent = state.checklistExpanded ? '收起 ▴' : `展开全部 (${enriched.length}) ▾`;
        toggleBtn.classList.remove('hidden');
      } else {
        toggleBtn.classList.add('hidden');
      }
    }

    listEl.innerHTML = enriched
      .slice(0, limit)
      .map(({ deal, done, rec }) => {
        const b = state.bankById[(deal.banks || [])[0]];
        const bColor = b?.color || '#EA580C';
        const bInit = (b?.short_name || '卡').slice(0, 1);
        return `
          <div class="chk-row ${done ? 'is-done' : ''}">
            <div class="chk-row-left">
              <div class="chk-bank-dot" style="background:${escapeHtml(bColor)}">${escapeHtml(bInit)}</div>
              <div class="chk-info">
                <div class="chk-title">${escapeHtml(deal.title)}</div>
                <div class="chk-sub">${escapeHtml(deal.value_hint || '')} · ${escapeHtml(deal.path || '')}</div>
              </div>
            </div>
            <div class="chk-row-actions">
              <button type="button" class="micro-icon-btn" data-remind-id="${escapeHtml(deal.id)}" aria-label="添加每月提醒" title="每月1号日历提醒">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>
                </svg>
              </button>
              <button type="button" class="claim-btn ${done ? 'is-claimed' : ''}" data-claim-id="${escapeHtml(deal.id)}">
                ${done ? `✓ ¥${formatYuan(rec.amount)}` : '打卡'}
              </button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderBankRoiLeaderboard() {
    const sec = document.getElementById('bank-roi-section');
    const listEl = document.getElementById('bank-roi-list');
    if (!sec || !listEl) return;

    const entries = Object.values(state.claimed);
    if (entries.length === 0) {
      sec.classList.add('hidden');
      return;
    }

    const totals = {};
    entries.forEach((item) => {
      const bId = (item.banks && item.banks[0]) || 'other';
      if (!totals[bId]) totals[bId] = { id: bId, amount: 0, count: 0 };
      totals[bId].amount += Number(item.amount) || 0;
      totals[bId].count += 1;
    });

    const ranked = Object.values(totals).sort((a, b) => b.amount - a.amount).slice(0, 8);
    const maxAmt = Math.max(1, ranked[0]?.amount || 1);

    sec.classList.remove('hidden');
    listEl.innerHTML = ranked
      .map((row, idx) => {
        const b = state.bankById[row.id];
        const bName = b?.name || '其他银行卡';
        const bColor = b?.color || '#EA580C';
        const pct = Math.max(8, Math.round((row.amount / maxAmt) * 100));
        return `
          <div class="roi-row">
            <div class="roi-top">
              <div class="roi-bank">
                <span class="roi-rank ${idx < 3 ? 'is-top' : ''} tabular">${idx + 1}</span>
                <span>${escapeHtml(bName)}</span>
              </div>
              <div class="roi-val tabular">
                <span class="roi-cnt">${row.count} 笔</span>
                <span class="roi-amt">¥${formatYuan(row.amount)}</span>
              </div>
            </div>
            <div class="roi-bar-track">
              <div class="roi-bar-fill" style="width:${pct}%;background:${escapeHtml(bColor)}"></div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderLedgerTab() {
    const bj = getBeijingDateParts();
    const savings = getMonthlySavingsSummary();

    renderMonthlyChecklist();
    renderBankRoiLeaderboard();

    const mLabel = document.getElementById('savings-month-label');
    if (mLabel) mLabel.textContent = `${bj.monthStr} 累计回血`;
    const mTotal = document.getElementById('savings-month-total');
    if (mTotal) mTotal.textContent = `¥${formatYuan(savings.monthTotal)}`;
    const cups = Math.floor(savings.monthTotal / 15);
    const cupEl = document.getElementById('savings-cup-badge');
    if (cupEl) cupEl.textContent = `约省 ${cups} 杯奶茶`;

    const remInCup = savings.monthTotal % 15;
    const pct = Math.min(100, Math.round((remInCup / 15) * 100));
    const needNext = Math.max(0.1, Number((15 - remInCup).toFixed(2)));
    const fillEl = document.getElementById('savings-milestone-fill');
    if (fillEl) fillEl.style.width = `${savings.monthTotal > 0 && remInCup === 0 ? 100 : pct}%`;
    const mileEl = document.getElementById('savings-milestone-text');
    if (mileEl) {
      mileEl.textContent =
        cups > 0
          ? `已省下 ${cups} 杯免费奶茶，再薅 ¥${formatYuan(needNext)} 解锁第 ${cups + 1} 杯`
          : `再薅 ¥${formatYuan(needNext)} 即可解锁本月第 1 杯免费奶茶`;
    }

    const mCnt = document.getElementById('savings-month-count');
    if (mCnt) mCnt.textContent = `${savings.monthCount} 笔`;
    const aTot = document.getElementById('savings-all-total');
    if (aTot) aTot.textContent = `¥${formatYuan(savings.allTotal)}`;
    const aCnt = document.getElementById('savings-all-count');
    if (aCnt) aCnt.textContent = `${savings.allCount} 笔`;

    // Weekly Calendar Bar
    if (!state.calendarDay) state.calendarDay = bj.weekday;
    const calChk = document.getElementById('calendar-my-cards-only');
    if (calChk) calChk.checked = state.calendarOnlyMine;

    const allRec = state.dealsData?.recurring_deals || [];
    const scopedRec = state.calendarOnlyMine && getOwnedCardCount() > 0 ? allRec.filter(dealMatchesWallet) : allRec;

    const barEl = document.getElementById('weekday-bar');
    if (barEl) {
      const days = [1, 2, 3, 4, 5, 6, 7, 'monthly'];
      barEl.innerHTML = days
        .map((d) => {
          const isActive = state.calendarDay === d;
          const isToday = d === bj.weekday;
          const hasItems =
            d === 'monthly'
              ? scopedRec.some((r) => r.schedule_type === 'monthly' || r.schedule_type === 'daily')
              : scopedRec.some((r) => (r.weekdays || []).includes(d));
          const lbl = d === 'monthly' ? '月度' : `周${WEEKDAY_NAMES[d]}`;
          return `
            <button type="button" class="day-btn ${isActive ? 'active' : ''} ${isToday ? 'is-today' : ''}" data-cal-day="${d}">
              <span>${lbl}</span>
              ${hasItems || isToday ? `<span class="day-dot" style="opacity:${hasItems ? '1' : '0.35'}"></span>` : '<span style="height:5px"></span>'}
            </button>
          `;
        })
        .join('');
    }

    const calListEl = document.getElementById('calendar-deals');
    if (calListEl) {
      const dayItems =
        state.calendarDay === 'monthly'
          ? scopedRec.filter((r) => r.schedule_type === 'monthly' || r.schedule_type === 'daily')
          : scopedRec.filter((r) => (r.weekdays || []).includes(Number(state.calendarDay)));

      if (dayItems.length === 0) {
        calListEl.innerHTML = `<div class="empty-state" style="padding:18px 12px"><p style="margin:0">${state.calendarDay === 'monthly' ? '暂无匹配的月度固定活动' : `周${WEEKDAY_NAMES[state.calendarDay]}暂无你持卡的专属固定日活动，可点右侧「月度」或取消「仅看我的卡」查看全部`}</p></div>`;
      } else {
        calListEl.innerHTML = dayItems.map((d) => renderDealCard({ ...d, _kind: 'recurring' })).join('');
      }
    }

    // Claimed Records List
    const claimedEntries = Object.entries(state.claimed)
      .map(([key, item]) => ({ ...item, _key: key }))
      .sort((a, b) => String(b.claimed_at).localeCompare(String(a.claimed_at)));
    const chip = document.getElementById('claimed-count-chip');
    if (chip) chip.textContent = String(claimedEntries.length);
    const clearBtn = document.getElementById('btn-clear-ledger');
    if (clearBtn) clearBtn.classList.toggle('hidden', claimedEntries.length === 0);

    const ledgerEl = document.getElementById('ledger-list');
    if (!ledgerEl) return;
    if (claimedEntries.length === 0) {
      ledgerEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon" aria-hidden="true">
            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>
            </svg>
          </div>
          <p>还没有打卡记录。薅完羊毛后点卡片右下角「+ 记已薅」，帮你自动统计每月省下的钱！</p>
        </div>
      `;
      return;
    }

    ledgerEl.innerHTML = claimedEntries
      .map((item) => {
        const bList = (item.banks || []).map((id) => state.bankById[id]).filter(Boolean);
        const firstBank = bList[0];
        const bColor = firstBank?.color || '#EA580C';
        const bInit = (firstBank?.short_name || '卡').slice(0, 1);
        const bNames = bList.map((b) => b.short_name).join('/') || '银行卡';
        return `
          <div class="ledger-row">
            <div class="ledger-row-left">
              <div class="ledger-bank-av" style="background:${escapeHtml(bColor)}">${escapeHtml(bInit)}</div>
              <div class="ledger-text">
                <div class="ledger-title">${escapeHtml(item.title)}</div>
                <div class="ledger-sub tabular">
                  <span>${escapeHtml(bNames)}</span>
                  <span>·</span>
                  <span>${escapeHtml(item.claimed_at)}</span>
                </div>
              </div>
            </div>
            <div class="ledger-row-right">
              <span class="ledger-amt tabular">+¥${formatYuan(item.amount)}</span>
              <button type="button" class="undo-btn" data-undo-claim="${escapeHtml(item._key)}">撤销</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // -------------------------------------------------------------------------
  // Claim Modal Logic
  // -------------------------------------------------------------------------

  function findDealById(dealId) {
    const all = [...(state.dealsData?.live_deals || []), ...(state.dealsData?.recurring_deals || [])];
    return all.find((d) => d.id === dealId) || null;
  }

  function openClaimModal(dealId) {
    const deal = findDealById(dealId);
    if (!deal) return;
    state.pendingClaimDeal = deal;

    const existing = getDealClaimRecord(deal);
    const defaultAmt = existing ? existing.amount : (deal.estimated_yuan || 5);
    const titleEl = document.getElementById('claim-modal-deal-title');
    if (titleEl) titleEl.textContent = deal.title;
    const inputEl = document.getElementById('claim-amount-input');
    if (inputEl) {
      inputEl.value = String(defaultAmt);
      setTimeout(() => inputEl.focus(), 60);
    }
    document.getElementById('claim-modal')?.classList.remove('hidden');
  }

  function closeClaimModal() {
    state.pendingClaimDeal = null;
    document.getElementById('claim-modal')?.classList.add('hidden');
  }

  // -------------------------------------------------------------------------
  // Sync Latest Raw JSON & Cloud GitHub Actions Trigger
  // -------------------------------------------------------------------------

  function setPullSpinning(spinning) {
    const btn1 = document.getElementById('btn-header-refresh');
    const btn2 = document.getElementById('btn-pull-latest');
    if (btn1) { btn1.classList.toggle('is-spinning', spinning); btn1.disabled = spinning; }
    if (btn2) {
      btn2.classList.toggle('is-spinning', spinning);
      btn2.disabled = spinning;
      const sp = btn2.querySelector('span');
      if (sp) sp.textContent = spinning ? '同步中' : '同步';
    }
  }

  async function pullLatestDeals() {
    if (state.isPulling) return;
    state.isPulling = true;
    setPullSpinning(true);
    try {
      const ok = await loadData({ preferRaw: true });
      showToast(ok ? '已同步云端最新羊毛数据！' : '同步失败，请稍后重试');
    } finally {
      state.isPulling = false;
      setPullSpinning(false);
    }
  }

  function getSavedGhToken() {
    try { return (localStorage.getItem(STORAGE_KEYS.GH_PAT) || '').trim(); } catch (_) { return ''; }
  }

  function syncCloudModalView() {
    const hasToken = Boolean(getSavedGhToken());
    document.getElementById('cloud-token-ready')?.classList.toggle('hidden', !hasToken);
    document.getElementById('cloud-token-setup')?.classList.toggle('hidden', hasToken);
  }

  async function refreshCloudLastRunInfo() {
    const box = document.getElementById('cloud-modal-last-run');
    if (!box) return;
    box.textContent = '正在查询云端最新巡检记录...';
    try {
      const apiUrl = `https://api.github.com/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/actions/workflows/${GITHUB_REPO.workflow}/runs?per_page=1`;
      const res = await fetch(apiUrl, { headers: { Accept: 'application/vnd.github+json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const run = data.workflow_runs?.[0];
      if (!run) {
        box.textContent = '云端工作流尚未运行过，推送后点一次即可抓取。';
        return;
      }
      const runBJ = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(run.created_at));
      const st = run.status === 'completed' ? (run.conclusion === 'success' ? '成功 ✓' : `异常(${run.conclusion})`) : '运行中...';
      box.innerHTML = `最近一次云端巡检：<strong>${escapeHtml(runBJ)}</strong> · 状态：<strong>${escapeHtml(st)}</strong>`;
    } catch (_) {
      box.textContent = '暂时无法查询 GitHub 运行记录（请检查网络）。';
    }
  }

  function openCloudModal() {
    syncCloudModalView();
    document.getElementById('cloud-modal')?.classList.remove('hidden');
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

  async function triggerCloudCrawl() {
    const pat = getSavedGhToken();
    if (!pat) { syncCloudModalView(); return; }

    const triggerTimeMs = Date.now() - 3000;
    const apiBase = `https://api.github.com/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/actions/workflows/${GITHUB_REPO.workflow}`;
    closeCloudModal();
    setCloudBannerStatus('☁️ 正在通知 GitHub Actions 巡检全网最新银行卡羊毛...', true);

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
        setCloudBannerStatus('❌ Token 无效或缺少 Actions 读写权限，请重新配置。', true);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      showToast('已触发云端抓羊毛任务，约 30~60 秒自动刷新');
      pollCloudCrawlRun(triggerTimeMs, pat);
    } catch (err) {
      setCloudBannerStatus(`❌ 触发失败：${err.message || '网络异常'}`, true);
    }
  }

  function pollCloudCrawlRun(triggerTimeMs, pat) {
    if (state.cloudPollTimer) clearInterval(state.cloudPollTimer);
    const startTs = Date.now();
    const apiUrl = `https://api.github.com/repos/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/actions/workflows/${GITHUB_REPO.workflow}/runs?per_page=3`;

    const checkOnce = async () => {
      const sec = Math.round((Date.now() - startTs) / 1000);
      if (sec > 300) {
        clearInterval(state.cloudPollTimer);
        state.cloudPollTimer = null;
        setCloudBannerStatus('⏱ 云端任务仍在运行，稍后点「同步最新线报」即可。', true);
        return;
      }
      try {
        const res = await fetch(`${apiUrl}&_t=${Date.now()}`, {
          headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${pat}` },
          cache: 'no-store',
        });
        if (!res.ok) return;
        const data = await res.json();
        const run = (data.workflow_runs || []).find((r) => new Date(r.created_at).getTime() >= triggerTimeMs);
        if (!run || run.status === 'queued') {
          setCloudBannerStatus(`☁️ 云端抓羊毛排队中（已耗时 ${sec}s）...`, true);
          return;
        }
        if (run.status === 'in_progress') {
          setCloudBannerStatus(`☁️ 正在全网巡检最新银行卡立减金与优惠（已耗时 ${sec}s）...`, true);
          return;
        }
        if (run.status === 'completed') {
          clearInterval(state.cloudPollTimer);
          state.cloudPollTimer = null;
          if (run.conclusion === 'success') {
            setCloudBannerStatus('✅ 云端抓羊毛完成！正在加载最新线报...', true);
            await loadData({ preferRaw: true });
            showToast('云端最新羊毛已同步！');
            setTimeout(() => setCloudBannerStatus('', false), 7000);
          } else {
            setCloudBannerStatus(`⚠️ 云端巡检异常（${run.conclusion}），请查看 Actions 日志。`, true);
          }
        }
      } catch (_) {}
    };

    state.cloudPollTimer = setInterval(checkOnce, 6000);
    setTimeout(checkOnce, 3000);
  }

  // -------------------------------------------------------------------------
  // Full Render & Navigation
  // -------------------------------------------------------------------------

  function renderRegionControls() {
    const isSet = state.region && state.region !== 'all';
    const rName = getRegionDisplayName(state.region);

    const radarBtn = document.getElementById('btn-region-radar');
    const radarTxt = document.getElementById('radar-region-text');
    if (radarBtn) radarBtn.classList.toggle('is-active', Boolean(isSet));
    if (radarTxt) radarTxt.textContent = isSet ? rName : '全国';

    const walletVal = document.getElementById('wallet-region-value');
    if (walletVal) {
      walletVal.textContent = isSet ? `${rName}（仅看全国 + ${rName}专属）` : '不限（看全部省市）';
    }
  }

  function renderRegionModalBody() {
    const regions = state.dealsData?.regions || [];
    const body = document.getElementById('region-modal-body');
    const allBtn = document.getElementById('btn-region-all');
    const allCheck = document.getElementById('region-all-check');

    const isAll = !state.region || state.region === 'all';
    allBtn?.classList.toggle('active', isAll);
    allCheck?.classList.toggle('hidden', !isAll);

    if (!body) return;

    // Count regional live deals per province
    const regCounts = {};
    (state.dealsData?.live_deals || []).forEach((d) => {
      if (d.region && d.region !== 'national') {
        regCounts[d.region] = (regCounts[d.region] || 0) + 1;
      }
    });

    const q = state.regionSearch.trim().toLowerCase();
    const filtered = q
      ? regions.filter((r) =>
          r.name.toLowerCase().includes(q) ||
          r.id.toLowerCase().includes(q) ||
          (r.cities || []).some((c) => c.toLowerCase().includes(q))
        )
      : regions;

    if (filtered.length === 0) {
      body.innerHTML = '<div class="empty-state" style="padding:16px"><p style="margin:0">未找到匹配省市，请尝试输入省份简称（如 广东 / 浙江 / 四川）</p></div>';
      return;
    }

    const chipHtml = (r) => {
      const active = state.region === r.id;
      const cnt = regCounts[r.id] || 0;
      return `
        <button type="button" class="region-chip ${active ? 'active' : ''}" data-pick-region="${escapeHtml(r.id)}">
          <span>${escapeHtml(r.name)}</span>
          ${cnt > 0 ? `<span class="region-chip-cnt tabular">${cnt}条本地</span>` : ''}
        </button>
      `;
    };

    if (q) {
      body.innerHTML = `
        <div class="region-sec-title">搜索结果（支持按城市匹配省份）</div>
        <div class="region-grid">${filtered.map(chipHtml).join('')}</div>
      `;
      return;
    }

    const hotList = filtered.filter((r) => r.hot);
    const otherList = filtered.filter((r) => !r.hot);
    body.innerHTML = `
      <div class="region-sec-title">热门省市</div>
      <div class="region-grid">${hotList.map(chipHtml).join('')}</div>
      <div class="region-sec-title">全部省市</div>
      <div class="region-grid">${otherList.map(chipHtml).join('')}</div>
    `;
  }

  function openRegionModal() {
    state.regionSearch = '';
    const inp = document.getElementById('region-search-input');
    if (inp) inp.value = '';
    document.getElementById('region-search-clear')?.classList.add('hidden');
    renderRegionModalBody();
    document.getElementById('region-modal')?.classList.remove('hidden');
  }

  // -------------------------------------------------------------------------
  // Backup & Restore Modal Logic (Base64 Code + JSON File)
  // -------------------------------------------------------------------------

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin);
  }

  function base64ToUtf8(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function buildBackupPayload() {
    const bj = getBeijingDateParts();
    return {
      v: 1,
      app: 'cardwool-radar',
      exported_at: bj.dateStr,
      theme: document.documentElement.getAttribute('data-theme') || 'light',
      wallet: state.wallet,
      region: state.region,
      claimed: state.claimed,
      savedIds: state.savedIds,
      hiddenIds: state.hiddenIds,
    };
  }

  function openBackupModal() {
    const box = document.getElementById('backup-summary-box');
    if (box) {
      const cardCnt = getOwnedCardCount();
      const regName = getRegionDisplayName(state.region);
      const claimCnt = Object.keys(state.claimed).length;
      const savedCnt = state.savedIds.length;
      box.textContent = `当前本机数据：${cardCnt} 张卡 · ${regName} · ${claimCnt} 笔账本 · ${savedCnt} 条待薅收藏`;
    }
    const ta = document.getElementById('backup-import-input');
    if (ta) ta.value = '';
    document.getElementById('backup-modal')?.classList.remove('hidden');
  }

  function closeBackupModal() {
    document.getElementById('backup-modal')?.classList.add('hidden');
  }

  function applyImportedBackup(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) {
      showToast('请先粘贴备份码或选择备份文件');
      return;
    }
    let parsed = null;
    try {
      const jsonStr = trimmed.startsWith('CARDWOOL1:')
        ? base64ToUtf8(trimmed.slice('CARDWOOL1:'.length).trim())
        : trimmed;
      parsed = JSON.parse(jsonStr);
    } catch (_) {
      showToast('备份格式无效，请检查是否完整复制');
      return;
    }
    if (!parsed || typeof parsed !== 'object' || (!parsed.wallet && !parsed.claimed && !parsed.region)) {
      showToast('未识别到有效的卡毛雷达备份数据');
      return;
    }
    if (parsed.wallet && typeof parsed.wallet === 'object') {
      state.wallet = parsed.wallet;
      saveWallet();
    }
    if (typeof parsed.region === 'string' && parsed.region) {
      saveRegion(parsed.region);
    }
    if (parsed.claimed && typeof parsed.claimed === 'object') {
      state.claimed = parsed.claimed;
      saveClaimed();
    }
    if (Array.isArray(parsed.savedIds)) {
      state.savedIds = parsed.savedIds.filter((x) => typeof x === 'string');
      saveSavedIds();
    }
    if (Array.isArray(parsed.hiddenIds)) {
      state.hiddenIds = parsed.hiddenIds.filter((x) => typeof x === 'string');
      saveHiddenIds();
    }
    if (parsed.theme === 'dark' || parsed.theme === 'light') {
      applyTheme(parsed.theme, true);
    }
    const hasCards = getOwnedCardCount() > 0;
    state.onlyMyCards = hasCards;
    state.calendarOnlyMine = hasCards;
    closeBackupModal();
    renderAll();
    showToast(`恢复成功！已同步 ${getOwnedCardCount()} 张卡与 ${Object.keys(state.claimed).length} 笔账本`);
  }

  function closeRegionModal() {
    document.getElementById('region-modal')?.classList.add('hidden');
  }

  function indexBanks(data) {
    const map = {};
    (data?.banks || []).forEach((b) => { map[b.id] = b; });
    state.bankById = map;
    const rMap = {};
    (data?.regions || []).forEach((r) => { rMap[r.id] = r; });
    state.regionById = rMap;
  }

  function renderAll() {
    if (!state.dealsData) return;
    indexBanks(state.dealsData);
    renderFreshness(state.dealsData);
    renderRegionControls();
    updateNavBadges();
    renderRadar();
    renderWalletTab();
    renderLedgerTab();
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.tab === tabName));
    document.querySelectorAll('.bottom-nav .nav-item').forEach((item) => {
      const active = item.dataset.nav === tabName;
      item.classList.toggle('active', active);
      if (active) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // -------------------------------------------------------------------------
  // Event Binding
  // -------------------------------------------------------------------------

  function bindEvents() {
    document.querySelectorAll('.bottom-nav .nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.nav));
    });

    document.getElementById('header-status-pill')?.addEventListener('click', () => openCloudModal());
    document.getElementById('btn-header-refresh')?.addEventListener('click', () => pullLatestDeals());
    document.getElementById('btn-pull-latest')?.addEventListener('click', () => pullLatestDeals());
    document.getElementById('btn-cloud-crawl')?.addEventListener('click', () => openCloudModal());
    document.getElementById('btn-retry-load')?.addEventListener('click', () => loadData());

    // Tab 1 Pre-Checkout Search, Quick Tags & Sort
    const radarSearchInp = document.getElementById('radar-search-input');
    const radarSearchClear = document.getElementById('radar-search-clear');
    const quickTagsBox = document.getElementById('radar-quick-tags');
    if (radarSearchInp) {
      radarSearchInp.addEventListener('focus', () => {
        quickTagsBox?.classList.remove('hidden');
      });
      radarSearchInp.addEventListener('input', () => {
        state.searchQuery = radarSearchInp.value;
        radarSearchClear?.classList.toggle('hidden', !radarSearchInp.value);
        renderRadar();
      });
    }
    radarSearchClear?.addEventListener('click', () => {
      if (radarSearchInp) radarSearchInp.value = '';
      state.searchQuery = '';
      radarSearchClear.classList.add('hidden');
      renderRadar();
    });
    quickTagsBox?.addEventListener('click', (e) => {
      const btn = e.target.closest('.qtag-btn');
      if (!btn) return;
      const kw = btn.dataset.qtag || '';
      if (radarSearchInp) radarSearchInp.value = kw;
      state.searchQuery = kw;
      radarSearchClear?.classList.remove('hidden');
      renderRadar();
    });
    document.getElementById('btn-sort-deals')?.addEventListener('click', () => {
      const idx = SORT_MODES.findIndex((s) => s.id === state.sortBy);
      const next = SORT_MODES[(idx + 1) % SORT_MODES.length];
      state.sortBy = next.id;
      showToast(`已切换排序：${next.label}`);
      renderRadar();
    });
    document.getElementById('btn-restore-hidden')?.addEventListener('click', () => {
      state.hiddenIds = [];
      saveHiddenIds();
      showToast('已恢复全部隐藏的羊毛');
      renderAll();
    });

    // Tab 1 filters
    document.getElementById('toggle-my-cards')?.addEventListener('change', (e) => {
      if (e.target.checked && getOwnedCardCount() === 0) {
        e.target.checked = false;
        showToast('请先在「我的卡包」勾选你的银行卡');
        switchTab('wallet');
        return;
      }
      state.onlyMyCards = e.target.checked;
      renderRadar();
    });

    document.querySelectorAll('#type-segments .seg-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sourceFilter = btn.dataset.source;
        renderRadar();
      });
    });

    document.querySelectorAll('#category-pills .cat-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.categoryFilter = btn.dataset.cat;
        renderRadar();
      });
    });

    // Delegated Deal Card actions (Claim + Copy App Path + Spotlight Jump) across Tab 1 & Tab 3
    document.addEventListener('click', (e) => {
      const jumpCard = e.target.closest('[data-jump-deal]');
      if (jumpCard) {
        const id = jumpCard.dataset.jumpDeal;
        const targetCard = document.querySelector(`#deals-list [data-deal-card-id="${CSS.escape(id)}"]`);
        if (targetCard) {
          targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
          targetCard.classList.remove('is-highlight-pulse');
          void targetCard.offsetWidth;
          targetCard.classList.add('is-highlight-pulse');
        }
        return;
      }
      const claimBtn = e.target.closest('[data-claim-id]');
      if (claimBtn) {
        openClaimModal(claimBtn.dataset.claimId);
        return;
      }
      const saveBtn = e.target.closest('[data-save-id]');
      if (saveBtn) {
        toggleSavedDeal(saveBtn.dataset.saveId);
        return;
      }
      const remindBtn = e.target.closest('[data-remind-id]');
      if (remindBtn) {
        const d = findDealById(remindBtn.dataset.remindId);
        if (d) downloadCalendarReminder(d);
        return;
      }
      const shareBtn = e.target.closest('[data-share-id]');
      if (shareBtn) {
        const d = findDealById(shareBtn.dataset.shareId);
        if (d) shareDeal(d);
        return;
      }
      const hideBtn = e.target.closest('[data-hide-id]');
      if (hideBtn) {
        hideDeal(hideBtn.dataset.hideId);
        return;
      }
      const copyBtn = e.target.closest('[data-copy-path]');
      if (copyBtn) {
        copyTextRobust(copyBtn.dataset.copyPath, '已复制活动入口路径');
      }
    });

    // Click Virtual Metallic Bank Card -> Jump to Tab 1 filtered to that bank!
    document.getElementById('wallet-deck-wrap')?.addEventListener('click', (e) => {
      const card = e.target.closest('[data-filter-bank]');
      if (!card) return;
      const bId = card.dataset.filterBank;
      state.bankFilter = bId;
      state.sourceFilter = 'all';
      state.categoryFilter = 'all';
      switchTab('radar');
      renderRadar();
      showToast(`已为你筛选 ${state.bankById[bId]?.name || bId} 专属羊毛`);
    });

    // Monthly Checklist expand/collapse
    document.getElementById('btn-toggle-checklist')?.addEventListener('click', () => {
      state.checklistExpanded = !state.checklistExpanded;
      renderMonthlyChecklist();
    });

    // Backup & Restore Modal bindings
    document.getElementById('btn-open-backup-wallet')?.addEventListener('click', openBackupModal);
    document.getElementById('btn-open-backup-ledger')?.addEventListener('click', openBackupModal);
    document.getElementById('backup-modal-close')?.addEventListener('click', closeBackupModal);
    document.getElementById('backup-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'backup-modal') closeBackupModal();
    });
    document.getElementById('btn-copy-backup-code')?.addEventListener('click', () => {
      const code = `CARDWOOL1:${utf8ToBase64(JSON.stringify(buildBackupPayload()))}`;
      copyTextRobust(code, '已复制配置备份码，去新设备粘贴恢复即可');
    });
    document.getElementById('btn-download-backup-json')?.addEventListener('click', () => {
      const payload = buildBackupPayload();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cardwool-backup-${payload.exported_at}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast('已下载 JSON 备份文件');
    });
    document.getElementById('backup-file-input')?.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const inp = document.getElementById('backup-import-input');
        if (inp) inp.value = String(reader.result || '');
        applyImportedBackup(String(reader.result || ''));
      };
      reader.readAsText(file, 'utf-8');
      e.target.value = '';
    });
    document.getElementById('btn-import-backup')?.addEventListener('click', () => {
      applyImportedBackup(document.getElementById('backup-import-input')?.value || '');
    });

    // Tab 2 Wallet presets, search, card toggles
    document.querySelectorAll('.preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => applyWalletPreset(btn.dataset.preset));
    });

    const bankInput = document.getElementById('bank-search-input');
    const bankClear = document.getElementById('bank-search-clear');
    if (bankInput) {
      bankInput.addEventListener('input', () => {
        state.bankSearch = bankInput.value;
        bankClear?.classList.toggle('hidden', !bankInput.value);
        renderWalletTab();
      });
    }
    bankClear?.addEventListener('click', () => {
      if (bankInput) bankInput.value = '';
      state.bankSearch = '';
      bankClear.classList.add('hidden');
      renderWalletTab();
    });

    document.getElementById('bank-groups')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.card-type-toggle');
      if (!btn) return;
      toggleBankCard(btn.dataset.bankId, btn.dataset.cardKind);
    });

    // Tab 3 Calendar & Ledger
    document.getElementById('calendar-my-cards-only')?.addEventListener('change', (e) => {
      state.calendarOnlyMine = e.target.checked;
      renderLedgerTab();
    });

    document.getElementById('weekday-bar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.day-btn');
      if (!btn) return;
      const val = btn.dataset.calDay;
      state.calendarDay = val === 'monthly' ? 'monthly' : Number(val);
      renderLedgerTab();
    });

    document.getElementById('ledger-list')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-undo-claim]');
      if (!btn) return;
      const id = btn.dataset.undoClaim;
      if (state.claimed[id]) {
        delete state.claimed[id];
        saveClaimed();
        showToast('已撤销该笔打卡');
        renderAll();
      }
    });

    document.getElementById('btn-clear-ledger')?.addEventListener('click', () => {
      if (window.confirm('确定清空全部已薅打卡记录吗？')) {
        state.claimed = {};
        saveClaimed();
        showToast('已清空账本');
        renderAll();
      }
    });

    // Claim Modal
    document.getElementById('claim-modal-close')?.addEventListener('click', closeClaimModal);
    document.getElementById('claim-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'claim-modal') closeClaimModal();
    });
    document.getElementById('claim-quick-chips')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.quick-amt-btn');
      if (!btn) return;
      const inp = document.getElementById('claim-amount-input');
      if (inp) inp.value = btn.dataset.amt;
    });
    document.getElementById('claim-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const deal = state.pendingClaimDeal;
      if (!deal) return;
      const amt = Number(document.getElementById('claim-amount-input')?.value);
      if (!Number.isFinite(amt) || amt < 0) {
        showToast('请输入有效金额');
        return;
      }
      const bj = getBeijingDateParts();
      const claimKey = getClaimKeyForDeal(deal, bj);
      state.claimed[claimKey] = {
        id: deal.id,
        title: deal.title,
        banks: deal.banks || [],
        amount: Number(amt.toFixed(2)),
        claimed_at: bj.dateStr,
        month: bj.monthStr,
      };
      saveClaimed();
      closeClaimModal();
      showToast(`打卡成功！本月回血 +¥${formatYuan(amt)}`);
      renderAll();
    });

    // Cloud Modal
    document.getElementById('cloud-modal-close')?.addEventListener('click', closeCloudModal);
    document.getElementById('cloud-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'cloud-modal') closeCloudModal();
    });
    document.getElementById('btn-trigger-cloud-now')?.addEventListener('click', triggerCloudCrawl);
    document.getElementById('btn-save-and-run-token')?.addEventListener('click', () => {
      const inp = document.getElementById('gh-token-input');
      const pat = (inp?.value || '').trim();
      if (pat.length < 15) {
        showToast('请粘贴有效的 GitHub Token');
        return;
      }
      try { localStorage.setItem(STORAGE_KEYS.GH_PAT, pat); } catch (_) {}
      if (inp) inp.value = '';
      triggerCloudCrawl();
    });
    document.getElementById('btn-change-token')?.addEventListener('click', () => {
      document.getElementById('cloud-token-ready')?.classList.add('hidden');
      document.getElementById('cloud-token-setup')?.classList.remove('hidden');
    });
    document.getElementById('btn-clear-token')?.addEventListener('click', () => {
      try { localStorage.removeItem(STORAGE_KEYS.GH_PAT); } catch (_) {}
      showToast('已清除本机 Token');
      syncCloudModalView();
    });

    // Region Setting Buttons & Modal
    document.getElementById('btn-region-radar')?.addEventListener('click', openRegionModal);
    document.getElementById('btn-region-wallet')?.addEventListener('click', openRegionModal);
    document.getElementById('region-modal-close')?.addEventListener('click', closeRegionModal);
    document.getElementById('region-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'region-modal') {
        closeRegionModal();
        return;
      }
      const pickBtn = e.target.closest('[data-pick-region]');
      if (!pickBtn) return;
      const regId = pickBtn.dataset.pickRegion;
      saveRegion(regId);
      closeRegionModal();
      if (regId === 'all') {
        showToast('已设为不限地区，显示全部省市羊毛');
      } else {
        const nm = getRegionDisplayName(regId);
        showToast(`已设为 ${nm}：展示全国 + ${nm}本地，屏蔽异地羊毛`);
      }
      renderAll();
    });

    const regInput = document.getElementById('region-search-input');
    const regClear = document.getElementById('region-search-clear');
    if (regInput) {
      regInput.addEventListener('input', () => {
        state.regionSearch = regInput.value;
        regClear?.classList.toggle('hidden', !regInput.value);
        renderRegionModalBody();
      });
    }
    regClear?.addEventListener('click', () => {
      if (regInput) regInput.value = '';
      state.regionSearch = '';
      regClear.classList.add('hidden');
      renderRegionModalBody();
    });
  }

  // -------------------------------------------------------------------------
  // Data Loader
  // -------------------------------------------------------------------------

  async function loadData(options = {}) {
    const errBanner = document.getElementById('global-error-banner');
    const errMsg = document.getElementById('global-error-msg');
    errBanner?.classList.add('hidden');

    const t = Date.now();
    const urls =
      options.preferRaw && window.location.protocol !== 'file:'
        ? [
            `https://raw.githubusercontent.com/${GITHUB_REPO.owner}/${GITHUB_REPO.repo}/${GITHUB_REPO.branch}/data/deals.json?t=${t}`,
            `./data/deals.json?t=${t}`,
          ]
        : [`./data/deals.json?t=${t}`];

    for (let i = 0; i < urls.length; i++) {
      try {
        const res = await fetch(urls[i], { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        state.dealsData = await res.json();
        state.usedFileFallback = false;
        renderAll();
        return true;
      } catch (err) {
        if (i === urls.length - 1) {
          if (window.location.protocol === 'file:' && typeof FILE_PREVIEW_FALLBACK !== 'undefined') {
            state.dealsData = FILE_PREVIEW_FALLBACK;
            state.usedFileFallback = true;
            renderAll();
            return true;
          }
          errBanner?.classList.remove('hidden');
          if (errMsg) errMsg.textContent = `无法读取 data/deals.json（${err.message || '网络异常'}），请稍后重试。`;
          return false;
        }
      }
    }
    return false;
  }

  document.addEventListener('DOMContentLoaded', () => {
    initThemeToggle();
    loadStorage();
    bindEvents();
    loadData();
  });

  // Offline file:// preview fallback (GitHub Pages always fetches data/deals.json)
  var FILE_PREVIEW_FALLBACK = {"updated_at":"2026-12-26 14:36","update_date":"2026-12-26","next_update_hint":"每 2 天北京时间 08:30 自动全网巡检更新","status":"success","warnings":[],"sources":{"realtime_feed":{"status":"success","count":28,"mirror":"http://www.0818tuan.com"},"news_rss":{"status":"success","count":6}},"stats":{"bank_count":18,"live_count":33,"recurring_count":23},"regions":[{"id":"beijing","name":"北京","hot":true,"cities":["北京","京城","海淀","朝阳","通州"]},{"id":"shanghai","name":"上海","hot":true,"cities":["上海","沪上","浦东","徐汇"]},{"id":"guangdong","name":"广东","hot":true,"cities":["广东","深圳","广州","东莞","佛山","珠海","惠州","中山"]},{"id":"zhejiang","name":"浙江","hot":true,"cities":["浙江","杭州","宁波","温州","嘉兴","绍兴","金华","台州"]},{"id":"jiangsu","name":"江苏","hot":true,"cities":["江苏","南京","苏州","无锡","常州","南通","徐州","扬州"]},{"id":"sichuan","name":"四川","hot":true,"cities":["四川","成都","绵阳","德阳","宜宾","南充","泸州","乐山"]},{"id":"shandong","name":"山东","hot":true,"cities":["山东","济南","青岛","烟台","潍坊","临沂","淄博","济宁"]},{"id":"hubei","name":"湖北","hot":true,"cities":["湖北","武汉","宜昌","襄阳","荆州","黄石","十堰","孝感"]},{"id":"tianjin","name":"天津","hot":false,"cities":["天津","滨海新区"]},{"id":"chongqing","name":"重庆","hot":false,"cities":["重庆","渝中","江北"]},{"id":"fujian","name":"福建","hot":false,"cities":["福建","福州","厦门","泉州","漳州","莆田","宁德","龙岩"]},{"id":"henan","name":"河南","hot":false,"cities":["河南","郑州","洛阳","南阳","许昌","新乡","开封","安阳"]},{"id":"hunan","name":"湖南","hot":false,"cities":["湖南","长沙","株洲","湘潭","衡阳","岳阳","常德","郴州"]},{"id":"anhui","name":"安徽","hot":false,"cities":["安徽","合肥","芜湖","蚌埠","马鞍山","安庆","阜阳","滁州"]},{"id":"hebei","name":"河北","hot":false,"cities":["河北","石家庄","唐山","保定","廊坊","沧州","邯郸","秦皇岛"]},{"id":"shaanxi","name":"陕西","hot":false,"cities":["陕西","西安","咸阳","宝鸡","榆林","渭南","延安","汉中"]},{"id":"liaoning","name":"辽宁","hot":false,"cities":["辽宁","沈阳","大连","鞍山","抚顺","锦州","营口","盘锦"]},{"id":"jiangxi","name":"江西","hot":false,"cities":["江西","南昌","赣州","九江","吉安","上饶","宜春","抚州"]},{"id":"guangxi","name":"广西","hot":false,"cities":["广西","南宁","柳州","桂林","玉林","北海","钦州","百色"]},{"id":"shanxi","name":"山西","hot":false,"cities":["山西","太原","大同","运城","临汾","长治","晋中","晋城"]},{"id":"yunnan","name":"云南","hot":false,"cities":["云南","昆明","曲靖","大理","玉溪","红河","丽江","西双版纳"]},{"id":"heilongjiang","name":"黑龙江","hot":false,"cities":["黑龙江","哈尔滨","大庆","齐齐哈尔","牡丹江","佳木斯"]},{"id":"jilin","name":"吉林","hot":false,"cities":["吉林","长春","延边","四平","通化","松原"]},{"id":"guizhou","name":"贵州","hot":false,"cities":["贵州","贵阳","遵义","安顺","毕节","六盘水","黔南","黔东南"]},{"id":"gansu","name":"甘肃","hot":false,"cities":["甘肃","兰州","天水","酒泉","庆阳","张掖"]},{"id":"neimenggu","name":"内蒙古","hot":false,"cities":["内蒙古","呼和浩特","包头","鄂尔多斯","赤峰","通辽","呼伦贝尔"]},{"id":"xinjiang","name":"新疆","hot":false,"cities":["新疆","乌鲁木齐","克拉玛依","喀什","伊犁","昌吉"]},{"id":"hainan","name":"海南","hot":false,"cities":["海南","海口","三亚","儋州","琼海"]},{"id":"ningxia","name":"宁夏","hot":false,"cities":["宁夏","银川","吴忠","石嘴山","中卫"]},{"id":"qinghai","name":"青海","hot":false,"cities":["青海","西宁","海东"]},{"id":"xizang","name":"西藏","hot":false,"cities":["西藏","拉萨","林芝","日喀则"]}],"banks":[{"id":"icbc","name":"工商银行","short_name":"工行","group":"国有六大行","color":"#C8161D","app_name":"工银e生活 / 中国工商银行","supports_debit":true,"supports_credit":true},{"id":"ccb","name":"建设银行","short_name":"建行","group":"国有六大行","color":"#0066B3","app_name":"建行生活 / 中国建设银行","supports_debit":true,"supports_credit":true},{"id":"abc","name":"农业银行","short_name":"农行","group":"国有六大行","color":"#008E74","app_name":"中国农业银行","supports_debit":true,"supports_credit":true},{"id":"boc","name":"中国银行","short_name":"中行","group":"国有六大行","color":"#B81C22","app_name":"缤纷生活 / 中国银行","supports_debit":true,"supports_credit":true},{"id":"bocom","name":"交通银行","short_name":"交行","group":"国有六大行","color":"#1D3C85","app_name":"买单吧 / 交通银行","supports_debit":true,"supports_credit":true},{"id":"psbc","name":"邮储银行","short_name":"邮储","group":"国有六大行","color":"#007E41","app_name":"邮储信用卡 / 邮储银行","supports_debit":true,"supports_credit":true},{"id":"cmb","name":"招商银行","short_name":"招行","group":"主流股份行","color":"#C7162C","app_name":"掌上生活 / 招商银行","supports_debit":true,"supports_credit":true},{"id":"cgb","name":"广发银行","short_name":"广发","group":"主流股份行","color":"#A6192E","app_name":"发现精彩","supports_debit":true,"supports_credit":true},{"id":"citic","name":"中信银行","short_name":"中信","group":"主流股份行","color":"#D71920","app_name":"动卡空间","supports_debit":true,"supports_credit":true},{"id":"pingan","name":"平安银行","short_name":"平安","group":"主流股份行","color":"#EA5504","app_name":"平安口袋银行","supports_debit":true,"supports_credit":true},{"id":"spdb","name":"浦发银行","short_name":"浦发","group":"主流股份行","color":"#0A4DA2","app_name":"浦大喜奔","supports_debit":true,"supports_credit":true},{"id":"cib","name":"兴业银行","short_name":"兴业","group":"主流股份行","color":"#004A99","app_name":"兴业生活","supports_debit":true,"supports_credit":true},{"id":"ceb","name":"光大银行","short_name":"光大","group":"主流股份行","color":"#6A1B9A","app_name":"阳光惠生活","supports_debit":true,"supports_credit":true},{"id":"cmbc","name":"民生银行","short_name":"民生","group":"主流股份行","color":"#0077C8","app_name":"全民生活","supports_debit":true,"supports_credit":true},{"id":"hxb","name":"华夏银行","short_name":"华夏","group":"主流股份行","color":"#C62828","app_name":"华彩生活","supports_debit":true,"supports_credit":true},{"id":"local","name":"地方/城商行","short_name":"城商行","group":"主流股份行","color":"#475569","app_name":"各地方银行 App","supports_debit":true,"supports_credit":true},{"id":"unionpay","name":"云闪付 / 银联","short_name":"云闪付","group":"通用支付通道","color":"#E61E2B","app_name":"云闪付 App","supports_debit":true,"supports_credit":true},{"id":"ecny","name":"数字人民币","short_name":"数币","group":"通用支付通道","color":"#D97706","app_name":"数字人民币 App","supports_debit":true,"supports_credit":false}],"live_deals":[{"id":"xb_0e75b8816c","title":"中行白金上月3笔199领30元麦当劳代金券","summary":"中行APP-我的-我的权益-礼券-商超网购消费达标赠礼11月","banks":["boc"],"card_type":"credit","category":"dining","region":"national","region_label":"全国通用","value_hint":"约 ¥30","estimated_yuan":30.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792323.html","published_at":"12-26 00:57","is_new":true},{"id":"xb_94ac855ad7","title":"10点浦发66生活一元购喜茶霸王","summary":"10点本月最后一次一元购 浦发我的 会员中心 66生活专区 领取等级券 浦发信用卡APP 66生活 点击茶咖一元购 周六一元购 运通也可以一元购一次 不冲突半价喜茶 霸王叠加-6.6 99接单 点订单详情有手机号 不怕反撸","banks":["spdb"],"card_type":"credit","category":"dining","region":"national","region_label":"全国通用","value_hint":"1元/1分购","estimated_yuan":15.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792385.html","published_at":"12-26 09:58","is_new":true},{"id":"xb_20443fd73a","title":"农行抽15.8微信立减金","summary":"点开原文查看最新活动路径（对应 App：中国农业银行），名额有限先到先得。","banks":["abc"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"约 ¥15.8","estimated_yuan":15.8,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792375.html","published_at":"12-26 09:35","is_new":true},{"id":"xb_41458073e5","title":"建行生活大毛","summary":"点开原文查看最新活动路径（对应 App：建行生活 / 中国建设银行），名额有限先到先得。","banks":["ccb"],"card_type":"both","category":"lijian","region":"national","region_label":"全国通用","value_hint":"热门大毛","estimated_yuan":15.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792314.html","published_at":"12-26 00:21","is_new":true},{"id":"xb_3663652111","title":"工银e生活 app 签到刷卡金","summary":"如图","banks":["icbc"],"card_type":"credit","category":"lijian","region":"national","region_label":"全国通用","value_hint":"限时优惠","estimated_yuan":5.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792459.html","published_at":"12-26 13:19","is_new":true},{"id":"xb_c694507ad8","title":"京东金融还款信用卡或白条农行储蓄卡2000立减2-50农行储","summary":"京东金融还款信用卡或白条 农行储蓄卡2000立减2-50 农行储蓄卡5000立减5-100 可以先领还款額渡再去还 自己会咔余額的 能减50-100","banks":["abc"],"card_type":"both","category":"repay","region":"national","region_label":"全国通用","value_hint":"立减 ¥2~50","estimated_yuan":9.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792328.html","published_at":"12-26 01:33","is_new":true},{"id":"xb_63ae4b2d8d","title":"中信5元/大毛活动","summary":"rt","banks":["citic"],"card_type":"both","category":"lijian","region":"national","region_label":"全国通用","value_hint":"约 ¥5","estimated_yuan":5.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792354.html","published_at":"12-26 08:16","is_new":true},{"id":"xb_7e59320b6c","title":"【邮储银行】戳，有机会领取10元权益红包。先到先得。详询95","summary":"【邮储银行】戳 ，有机会领取10元权益红包。先到先得。详询95580，拒收请回复R 上海分行去吧","banks":["psbc"],"card_type":"both","category":"lijian","region":"shanghai","region_label":"上海","value_hint":"约 ¥10","estimated_yuan":10.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792182.html","published_at":"12-25 18:45","is_new":true},{"id":"xb_368a4b35df","title":"速度!农行信用卡20大毛","summary":"拼多多500返20。携程500返20 领取5分钟后使用 码子套不了吧 买什么 怎么套 注意 礼品卡不算程支付 以前吃过亏","banks":["abc"],"card_type":"credit","category":"lijian","region":"national","region_label":"全国通用","value_hint":"约 ¥20","estimated_yuan":20.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791918.html","published_at":"12-26 10:33","is_new":true},{"id":"xb_e907a4be14","title":"1️⃣交行app搜索财富升级礼页面有几个浏览抽奖还有点评礼1","summary":"1️⃣交行app搜索财富升级礼 页面有几个浏览抽奖 还有点评礼100立减金 买入确认后可领立减金 尽量买入高门槛的，连同低门槛的奖励可以一起领 ‼️需要持有30天后才能赎回，跟数币理财一样 - 2️⃣交行app搜索数币理财 进去买...","banks":["bocom"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"约 ¥100","estimated_yuan":80.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792333.html","published_at":"12-26 02:27","is_new":true},{"id":"xb_4746dd7d71","title":"交行深圳客户，最多5次减1.99乘坐公交地铁优惠，一天一次，","summary":"交行深圳客户，最多5次减1.99乘坐公交地铁优惠，一天一次，有实际需求的可以关注一下 扫码可以跳转云闪付关注数量","banks":["bocom"],"card_type":"both","category":"travel","region":"guangdong","region_label":"广东·深圳","value_hint":"立减 ¥9.95","estimated_yuan":9.9,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792148.html","published_at":"12-25 17:27","is_new":true},{"id":"xb_f5aba7ac8d","title":"工行1元通用","summary":"工行1元通用 4","banks":["icbc"],"card_type":"both","category":"lijian","region":"national","region_label":"全国通用","value_hint":"约 ¥1","estimated_yuan":1.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792364.html","published_at":"12-26 09:06","is_new":true},{"id":"xb_dc4eb54b8b","title":"工行抽i豆有水!","summary":"工银e生活app，抽88888豆 亏了 找不到入口了","banks":["icbc"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"抽积分/红包","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792309.html","published_at":"12-26 00:12","is_new":true},{"id":"xb_c5d635837d","title":"邮储数币自动发了10-1通用红包有开通邮储数币的自己看看","summary":"点开原文查看最新活动路径（对应 App：邮储信用卡 / 邮储银行 / 数字人民币 App），名额有限先到先得。","banks":["psbc","ecny"],"card_type":"debit","category":"lijian","region":"national","region_label":"全国通用","value_hint":"满10减1","estimated_yuan":1.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792287.html","published_at":"12-25 23:04","is_new":true},{"id":"xb_218e1d66a9","title":"支付宝中行转账立减金","summary":"中行转账立减3元","banks":["boc"],"card_type":"both","category":"lijian","region":"national","region_label":"全国通用","value_hint":"约 ¥3","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792202.html","published_at":"12-25 19:31","is_new":true},{"id":"xb_928e93971d","title":"这轮工行八闽每场放红包都是延迟的，要多试试","summary":"点开原文查看最新活动路径（对应 App：工银e生活 / 中国工商银行），名额有限先到先得。","banks":["icbc"],"card_type":"both","category":"lijian","region":"fujian","region_label":"福建·八闽","value_hint":"限时优惠","estimated_yuan":5.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792201.html","published_at":"12-25 19:26","is_new":true},{"id":"xb_fae0e3a087","title":"工行任务中心抽i豆看脸","summary":"点开原文查看最新活动路径（对应 App：工银e生活 / 中国工商银行），名额有限先到先得。","banks":["icbc"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"抽积分/红包","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792196.html","published_at":"12-25 19:12","is_new":true},{"id":"xb_e3e7f1e29d","title":"中行抽签有礼，刚中1立减","summary":"点开原文查看最新活动路径（对应 App：缤纷生活 / 中国银行），名额有限先到先得。","banks":["boc"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"约 ¥1","estimated_yuan":1.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792214.html","published_at":"12-25 19:52","is_new":true},{"id":"xb_1dd812fe12","title":"民生App-搜:非凡礼遇现在有6积点换3元","summary":"点开原文查看最新活动路径（对应 App：全民生活 / 云闪付 App），名额有限先到先得。","banks":["cmbc","unionpay"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"约 ¥3","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792152.html","published_at":"12-25 17:37","is_new":true},{"id":"xb_9f0b15c910","title":"支付宝积分99兑换中国银行立减金3元，又刷新了，没搞的去搞","summary":"点开原文查看最新活动路径（对应 App：缤纷生活 / 中国银行），名额有限先到先得。","banks":["boc"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"约 ¥3","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792133.html","published_at":"12-25 16:50","is_new":true},{"id":"xb_91b74635c4","title":"云闪付积点抽奖，可以抽多次，玩赚中心横幅进去，点这个惊喜大红","summary":"云闪付积点抽奖，可以抽多次，首页横幅进去，点这个轮播的惊喜大红包，一堆0.9红包 另外两个基点活动都是坑积点的，玩这个就好了 这几天冷一下都懒了，今天薅毛时间都不足一小时","banks":["unionpay"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"约 ¥0.9","estimated_yuan":0.9,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2792130.html","published_at":"12-25 16:44","is_new":true},{"id":"xb_d2e12d6435","title":"安徽工银e生活小程序8.8买15立减金","summary":"点开原文查看最新活动路径（对应 App：工银e生活 / 中国工商银行），名额有限先到先得。","banks":["icbc"],"card_type":"both","category":"lijian","region":"anhui","region_label":"安徽","value_hint":"约 ¥15","estimated_yuan":15.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791855.html","published_at":"12-26 09:10","is_new":true},{"id":"gn_4fa84aa856","title":"快来领取！平安信用卡6大消费券来啦！🎊 平安跨年礼· 全民消费券🎁⏰ 每天 10:00 领6大消费券省更多通…","summary":"快来领取！平安信用卡6大消费券来啦！🎊 平安跨年礼· 全民消费券🎁⏰ 每天 10:00 领6大消费券省更多通用消费券，至高立返30元旅行度假券，至高立减30元数码电子券，至高立减30元黄金珠宝券，至高立减30元本地生活券，至高立减15元闪购便利券，至高立减10元多（来源：新浪网）","banks":["pingan"],"card_type":"credit","category":"lijian","region":"national","region_label":"全国通用","value_hint":"最高减 ¥30","estimated_yuan":30.0,"source":"新浪网","url":"https://news.google.com/rss/articles/CBMiY0FVX3lxTE9ybnJqbllESXUxYWs5dnVVQUQ5bVF1cE5xR3kwc0VMa05WVTBpNWFJTWZvMFUyQUgyWWJrc3pZUm43VmpVa1YtYW5vLXJyazQydlJmR1FtR0lDOU1oZ0lJb25yMA?oc=5","published_at":"12-25","is_new":true},{"id":"xb_048f2969c2","title":"山东农行8元大毛","summary":"点开原文查看最新活动路径（对应 App：中国农业银行），名额有限先到先得。","banks":["abc"],"card_type":"both","category":"lijian","region":"shandong","region_label":"山东","value_hint":"约 ¥8","estimated_yuan":8.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791836.html","published_at":"12-26 08:20","is_new":true},{"id":"xb_52017f705e","title":"湖北农行立减金6.66","summary":"点开原文查看最新活动路径（对应 App：中国农业银行），名额有限先到先得。","banks":["abc"],"card_type":"both","category":"lijian","region":"hubei","region_label":"湖北","value_hint":"约 ¥6.66","estimated_yuan":6.7,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791765.html","published_at":"12-26 00:04","is_new":true},{"id":"xb_2ea9f9f75b","title":"农行的3倍积分有没搞头？","summary":"【中国农业银行】即日起至12月31日，戳（ 5gd.cn/5kE9wd ）领券后，12月31日前使用名下农行信用卡在微信等线上渠道人民币单笔消费满五千元享3倍积分加赠（不参与卡种除外），最高10万积分，数量有限，详见官网或详询40...","banks":["abc"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"抽积分/红包","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791851.html","published_at":"12-26 09:06","is_new":true},{"id":"xb_73a298d472","title":"招行抽奖","summary":"点开原文查看最新活动路径（对应 App：掌上生活 / 招商银行），名额有限先到先得。","banks":["cmb"],"card_type":"both","category":"points","region":"national","region_label":"全国通用","value_hint":"抽积分/红包","estimated_yuan":3.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791819.html","published_at":"12-26 06:47","is_new":true},{"id":"xb_2aded0a5b6","title":"工行1立减金，多微多得","summary":"点开原文查看最新活动路径（对应 App：工银e生活 / 中国工商银行），名额有限先到先得。","banks":["icbc"],"card_type":"both","category":"lijian","region":"national","region_label":"全国通用","value_hint":"约 ¥1","estimated_yuan":1.0,"source":"实时线报","url":"http://www.0818tuan.com/xbhd/2791849.html","published_at":"12-26 09:05","is_new":true},{"id":"gn_80776472d0","title":"六大场景至高11张消费券！平安银行信用卡送上跨年消费福利","summary":"来源：凤凰网 · 近期公开银行消费立减与促销资讯，点击查看活动细则与参与方式。","banks":["pingan"],"card_type":"credit","category":"lijian","region":"national","region_label":"全国通用","value_hint":"限时优惠","estimated_yuan":5.0,"source":"凤凰网","url":"https://news.google.com/rss/articles/CBMiT0FVX3lxTE9NVjc2VF9KTm9FSzQwLWZkemkzdTNkR1UxVVBQRkJaZFBVU3ZJVkNKMmFER2lhOXdVVFJONTdzWHBrUUhDWk80OWowMmROazA?oc=5","published_at":"12-24","is_new":true},{"id":"gn_4ea249c4b2","title":"“交行福利季”以多元权益服务美好生活","summary":"来源：搜狐网 · 近期公开银行消费立减与促销资讯，点击查看活动细则与参与方式。","banks":["bocom"],"card_type":"both","category":"lijian","region":"national","region_label":"全国通用","value_hint":"限时优惠","estimated_yuan":5.0,"source":"搜狐网","url":"https://news.google.com/rss/articles/CBMiiAFBVV95cUxOOHhhM2NZbUdPSUMwQmdpZlJVSm5ETHNVUGZoWHFld3plS1FoQ2t1Qk11a0g0YTNaa09JZWxpVWNaaHl6THlGXzJHdWgtMTdjT01HRXZIT0FLMHlLYWctLXY5cHFsQkxfZHZ5ck1oT1JzNVNBZXd6Q2UxWjFjeGpUOUpRTE5xeVQt?oc=5","published_at":"12-25","is_new":true},{"id":"gn_9a8200cf83","title":"来瀑乡安顺，票根换好礼！云闪付传发票领消费券，住宿餐饮8折最高减100","summary":"来源：腾讯新闻 · 近期公开银行消费立减与促销资讯，点击查看活动细则与参与方式。","banks":["unionpay"],"card_type":"both","category":"dining","region":"guizhou","region_label":"贵州·安顺","value_hint":"最高减 ¥100","estimated_yuan":50.0,"source":"腾讯新闻","url":"https://news.google.com/rss/articles/CBMiVkFVX3lxTFBxUUtRem5JYjl4TUlGUWt5V0xOMXMtdzU4LXhhSExPN3dsbjluS254ZHpKRy1pZ292MVEwYUFib2hjN2lhazVPcUxZMG9DdU9PTEtLY2Fn?oc=5","published_at":"12-07","is_new":false},{"id":"gn_28edf8ff31","title":"成都7大消费券今日发放！支付宝、云闪付、小程序…多平台可领","summary":"来源：凤凰网 · 近期公开银行消费立减与促销资讯，点击查看活动细则与参与方式。","banks":["unionpay"],"card_type":"both","category":"lijian","region":"sichuan","region_label":"四川·成都","value_hint":"限时优惠","estimated_yuan":5.0,"source":"凤凰网","url":"https://news.google.com/rss/articles/CBMiTEFVX3lxTE9PQ196OU80SHJySmU5NS1TUGdiMktQRHY1QW5acWotNUFhUm9kbzRQU0Q1b0lla3M4c19RLVNHMXBCdDJjcUFURE1oYVg?oc=5","published_at":"12-18","is_new":false},{"id":"gn_0dd79ed09b","title":"2027广东消费券领取平台汇总（云闪付+美团+抖音+同程+猫眼等等）","summary":"来源：凤凰网 · 近期公开银行消费立减与促销资讯，点击查看活动细则与参与方式。","banks":["unionpay"],"card_type":"both","category":"lijian","region":"guangdong","region_label":"广东","value_hint":"限时优惠","estimated_yuan":5.0,"source":"凤凰网","url":"https://news.google.com/rss/articles/CBMiTEFVX3lxTE1aeXprSFFRRHVsR3pFVE9UV1NsVkxKZ3Zod3Y2VXMzOXVLQm9DV3pKM3Vhc3ZMemhtaVRUdHFlN3FxcVJIcWFibDZSenM?oc=5","published_at":"12-16","is_new":false}],"recurring_deals":[{"id":"rec_cmb_wed50","title":"招行「周三5折」招牌饭票与茶饮半价","summary":"每周三 10:00 起在「掌上生活」App 精选页抢大牌餐饮 5 折代金券及茶饮立减券，名额充足实用度高。","banks":["cmb"],"card_type":"credit","category":"dining","value_hint":"5折 / 省¥20~50","estimated_yuan":25.0,"schedule_type":"weekly","weekdays":[3],"schedule_label":"每周三 10:00","path":"掌上生活 App → 精选 → 饭票 → 周三5折","region":"national","region_label":"全国通用"},{"id":"rec_cmb_daily","title":"招行每日签到领积分 + 还款金/消费券","summary":"招商银行 App 搜「热门活动」及掌上生活每日签到抽现金红包、积分与还款立减金，储蓄卡信用卡均参与。","banks":["cmb"],"card_type":"both","category":"lijian","value_hint":"月累计 ¥5~20","estimated_yuan":5.0,"schedule_type":"daily","weekdays":[],"schedule_label":"每日签到 / 月度重置","path":"招商银行 App → 热门活动 / 掌上生活 → 签到","region":"national","region_label":"全国通用"},{"id":"rec_ccb_huishengqian","title":"建行「惠省钱」低价购 36 元微信立减金礼包","summary":"每月可低至 0.99~9.9 元抽取 36 元微信立减金+善融券组合包，建行借记卡/信用卡公认每月必薅刚需大毛。","banks":["ccb"],"card_type":"both","category":"lijian","value_hint":"净赚 ¥15~30","estimated_yuan":20.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月 1 次（月初重置）","path":"中国建设银行 App → 搜索「惠省钱」","region":"national","region_label":"全国通用"},{"id":"rec_ccb_life","title":"建行生活 App 每日签到 + 满减外卖/商超券","summary":"建行生活 App 签到攒积分兑外卖/商超满减券（常见满20减6、满30减10），不限建行持卡人亦可叠加建行卡支付减。","banks":["ccb"],"card_type":"both","category":"dining","value_hint":"约 ¥6~15","estimated_yuan":8.0,"schedule_type":"daily","weekdays":[],"schedule_label":"每日可领 / 周末加码","path":"建行生活 App → 首页领券中心 / 签到","region":"national","region_label":"全国通用"},{"id":"rec_icbc_lijian","title":"工行月度微信立减金 + 任务中心抽 i 豆","summary":"中国工商银行 App「任务中心」完成浏览/签到攒 i 豆，可直接 1000 i豆=1元兑换微信立减金或京东E卡。","banks":["icbc"],"card_type":"both","category":"lijian","value_hint":"月省 ¥10~30","estimated_yuan":12.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月重置 / 每日任务","path":"中国工商银行 App → 搜索「任务中心」/「工银微金融」公众号","region":"national","region_label":"全国通用"},{"id":"rec_icbc_aigou","title":"工行「爱购周末 / 爱购消费季」满减立减","summary":"周末使用工行信用卡微信/支付宝/云闪付消费享随机立减或满减，工银e生活不定期发放商超餐饮满减券。","banks":["icbc"],"card_type":"credit","category":"dining","value_hint":"满减 ¥5~20","estimated_yuan":10.0,"schedule_type":"weekly","weekdays":[6,7],"schedule_label":"每周六、周日","path":"工银e生活 App → 爱购精选","region":"national","region_label":"全国通用"},{"id":"rec_abc_monthly","title":"农行掌银「月度会员礼」领微信/支付宝立减金","summary":"农业银行储蓄卡/信用卡按星级每月可在掌银「热门活动」与「小豆乐园」领 2~20 元微信立减金与支付券。","banks":["abc"],"card_type":"both","category":"lijian","value_hint":"约 ¥5~20","estimated_yuan":10.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月 1 日起重置","path":"中国农业银行 App → 热门活动 / 小豆乐园","region":"national","region_label":"全国通用"},{"id":"rec_abc_sat","title":"农行信用卡「周六美食半价」+ 天天返现","summary":"每周六上午在农行掌银信用卡频道领餐饮 5 折券（满100减50等），搭配天天返现达标领刷卡金。","banks":["abc"],"card_type":"credit","category":"dining","value_hint":"省 ¥15~50","estimated_yuan":20.0,"schedule_type":"weekly","weekdays":[6],"schedule_label":"每周六 10:00","path":"中国农业银行 App → 信用卡 → 浓情相伴/美食半价","region":"national","region_label":"全国通用"},{"id":"rec_boc_monthly","title":"中行「月月领微信立减金」+ 福仔云游记","summary":"中国银行 App 搜索「福仔云游记」和「微信立减金月月领」，1 元或免费领 5~20 元微信立减金/话费券。","banks":["boc"],"card_type":"both","category":"lijian","value_hint":"约 ¥5~20","estimated_yuan":10.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月重置","path":"中国银行 App → 生活 → 热门活动 / 福仔云游记","region":"national","region_label":"全国通用"},{"id":"rec_boc_platinum","title":"中行信用卡达标领 30 元餐饮/商超代金券","summary":"中行白金及以上信用卡上月消费达标（如 3 笔满 199 元），本月可在缤纷生活领取 30 元麦当劳/瑞幸/商超券。","banks":["boc"],"card_type":"credit","category":"dining","value_hint":"价值 ¥30","estimated_yuan":30.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月达标领取","path":"缤纷生活 App → 惠付 → 消费达标领好礼","region":"national","region_label":"全国通用"},{"id":"rec_bocom_fri","title":"交行「最红星期五」加油/超市/便利店 5折秒减","summary":"每周五在买单吧 App 抢最红星期五秒减券，覆盖中石化/中石油加油、大型商超、便利店与餐饮，单月最高省百元。","banks":["bocom"],"card_type":"credit","category":"travel","value_hint":"秒减 ¥10~50","estimated_yuan":20.0,"schedule_type":"weekly","weekdays":[5],"schedule_label":"每周五 10:00 / 11:00","path":"买单吧 App → 首页 → 最红星期五","region":"national","region_label":"全国通用"},{"id":"rec_cgb_fri","title":"广发「超级广发日」周五 5 折饭票/奶茶券","summary":"每周五在「发现精彩」App 抢大牌餐饮 5 折、星巴克/喜茶/瑞幸特惠券，广发信用卡经典招牌活动。","banks":["cgb"],"card_type":"credit","category":"dining","value_hint":"5折 / 省¥15~50","estimated_yuan":20.0,"schedule_type":"weekly","weekdays":[5],"schedule_label":"每周五 10:00","path":"发现精彩 App → 饭票 → 超级广发日","region":"national","region_label":"全国通用"},{"id":"rec_citic_9fen","title":"中信「9分享兑」9 积分兑咖啡/外卖/视频会员","summary":"中信信用卡达标获取权益后，用 9 积分即可在动卡空间兑换瑞幸、星巴克、美团外卖券或立减金。","banks":["citic"],"card_type":"credit","category":"points","value_hint":"价值 ¥15~30","estimated_yuan":20.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月达标兑换","path":"动卡空间 App → 精选 → 9分享兑","region":"national","region_label":"全国通用"},{"id":"rec_citic_365","title":"中信「精彩 365」周三/周六美食 5 折","summary":"每周三、周六在动卡空间抢全国热门餐饮 5 折代金券（满100减50、满50减25等）。","banks":["citic"],"card_type":"credit","category":"dining","value_hint":"省 ¥25~50","estimated_yuan":25.0,"schedule_type":"weekly","weekdays":[3,6],"schedule_label":"每周三、周六 10:00","path":"动卡空间 App → 精彩365","region":"national","region_label":"全国通用"},{"id":"rec_pingan_daily","title":"平安口袋银行「日日惊喜」+ 88 折加油/立减金","summary":"平安信用卡每月消费达标可抽消费券、微信立减金；好车主卡/车主卡可享每月指定加油 88 折返现。","banks":["pingan"],"card_type":"credit","category":"travel","value_hint":"月省 ¥15~50","estimated_yuan":20.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月消费达标","path":"平安口袋银行 App → 信用卡 → 日日惊喜","region":"national","region_label":"全国通用"},{"id":"rec_spdb_66","title":"浦发「66生活」每日 10 点一元购茶饮/立减金","summary":"浦大喜奔 App「66生活」专区每日 10 点开放 1 元购喜茶/霸王茶姬/瑞幸及商超立减券，周四叠加超6红包。","banks":["spdb"],"card_type":"credit","category":"dining","value_hint":"1元购 / 省¥15","estimated_yuan":15.0,"schedule_type":"weekly","weekdays":[4],"schedule_label":"每日 10:00 / 周四超6加码","path":"浦大喜奔 App → 66生活","region":"national","region_label":"全国通用"},{"id":"rec_cib_life","title":"兴业生活「积分兑饮品券」与 6 元观影","summary":"兴业信用卡可用积分在兴业生活兑换星巴克/瑞幸/喜茶饮品券，部分达标客户享 6 元电影票与打车立减。","banks":["cib"],"card_type":"credit","category":"points","value_hint":"约 ¥15~30","estimated_yuan":18.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月可兑","path":"兴业生活 App → 积分 / 权益中心","region":"national","region_label":"全国通用"},{"id":"rec_ceb_fri","title":"光大「约惠星期五」10 元享美食与微信立减","summary":"每周五在阳光惠生活 App 抢 10 元吃美食、满减商超券及支付宝/微信支付立减金。","banks":["ceb"],"card_type":"credit","category":"dining","value_hint":"省 ¥10~30","estimated_yuan":15.0,"schedule_type":"weekly","weekdays":[5],"schedule_label":"每周五 10:00","path":"阳光惠生活 App → 约惠星期五","region":"national","region_label":"全国通用"},{"id":"rec_psbc_home","title":"邮储「悦享家庭日」周六满减 + 邮储数币红包","summary":"每周六邮储信用卡享商超餐饮满减；开通邮储数字人民币钱包不定期发放满 10 减 1 / 满 20 减 5 通用红包。","banks":["psbc","ecny"],"card_type":"both","category":"lijian","value_hint":"约 ¥5~20","estimated_yuan":10.0,"schedule_type":"weekly","weekdays":[6],"schedule_label":"每周六 / 数币不定期","path":"邮储信用卡 App / 邮储银行 App 搜「数币」","region":"national","region_label":"全国通用"},{"id":"rec_cmbc_day","title":"民生「聚惠民生日」满减与全民生活领券","summary":"民生信用卡在全民生活 App 每日可领餐饮、话费、水电缴费立减券，消费达标可兑咖啡茶饮权益。","banks":["cmbc"],"card_type":"credit","category":"repay","value_hint":"约 ¥5~15","estimated_yuan":10.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每周/月度更新","path":"全民生活 App → 聚惠民生日","region":"national","region_label":"全国通用"},{"id":"rec_hxb_weekly","title":"华夏「华彩生活」周二/周五支付立减与生活券","summary":"华夏信用卡在华彩生活 App 领餐饮、充值立减券，叠加微信/支付宝绑卡首刷及消费达标返刷卡金。","banks":["hxb"],"card_type":"credit","category":"lijian","value_hint":"约 ¥5~20","estimated_yuan":10.0,"schedule_type":"weekly","weekdays":[2,5],"schedule_label":"每周二、周五","path":"华彩生活 App → 首页优惠专区","region":"national","region_label":"全国通用"},{"id":"rec_unionpay_62vip","title":"云闪付「62VIP 回本券」+ 每日签到积点换还款券","summary":"云闪付 62VIP 每月必领 6 元回本券（支持水电煤/信用卡还款/京东/美团），每日签到攒积点可换无门槛还款立减券。","banks":["unionpay"],"card_type":"both","category":"repay","value_hint":"月稳赚 ¥6~20","estimated_yuan":8.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月 1 日重置 + 每日签到","path":"云闪付 App → 我的 → 62VIP / 签到","region":"national","region_label":"全国通用"},{"id":"rec_ecny_all","title":"数字人民币各银行钱包「月度通用满减红包」","summary":"在「数字人民币」App 开通工/农/中/建/交/邮储/招行钱包，各行每月轮番发放满 10 减 2、满 20 减 5 通用红包。","banks":["ecny"],"card_type":"debit","category":"lijian","value_hint":"约 ¥5~15","estimated_yuan":8.0,"schedule_type":"monthly","weekdays":[],"schedule_label":"每月轮番发放","path":"数字人民币 App → 服务 → 消费红包","region":"national","region_label":"全国通用"}]};
})();
