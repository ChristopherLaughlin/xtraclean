/* ============================================================================
 * XtraClean v3.2.0— Guided, effortless, 100% local X / Twitter cleaner.
 *
 * Designed for complete first-time clarity:
 *   Step ① Pick a plain-English goal (auto-navigates & scans for you)
 *   Step ② Review, keep favorites, & save an offline backup in 1 click
 *   Step ③ Clean safely with Dry-Run testing, proactive rate-limit pacing,
 *          inline confirmations (zero native confirm() popups), and plain-
 *          English error recovery.
 * ========================================================================== */
(() => {
  'use strict';
  if (window.__xtracleanLoaded) return;
  window.__xtracleanLoaded = true;
  const VERSION = '3.2.0';
  console.log('%c[XtraClean] v' + VERSION + ' content script loaded on ' + location.host, 'color:#2dd4bf');

  const MODS = globalThis.__XCModules || {};
  const ZipMod = MODS.zip;
  const FiltersMod = MODS.filters;
  const TriageMod = MODS.triage;
  const ExportMod = MODS.exporter;
  const XApiMod = MODS.xapi;
  const UxMod = MODS.ux;

  if (!ZipMod || !FiltersMod || !TriageMod || !ExportMod || !XApiMod || !UxMod) {
    console.error('[XtraClean] Core modules missing — check manifest.json content_scripts order.');
    return;
  }

  const { itemKey, cutoffDate, parseProtectedIds, addProtectedId, validateRegex, buildMatcher, summarizeItems, PRESETS, SPEED_PRESETS, formatDelayRange, randomizedDelay, validateCustomRange, customRandomDelay, formatCustomRange } = FiltersMod;
  const { escapeHtml, itemUrl, buildJsonBackup, buildCsvBackup, buildArchiveHTML, buildWipeReport } = ExportMod;
  const { getCookie, selfUserId, rateReset, OPS } = XApiMod;
  const { GOALS, getGoal, needsNavigationForGoal, describeSelection, describeAutoClean, humanizeError, suggestNextStep } = UxMod;
  const api = XApiMod.createClient();

  const STORAGE_KEY = 'xtraclean_state_v2';
  const SETTINGS_KEY = 'xtraclean_settings_v1';
  const DELETED_KEY = 'xtraclean_deleted_v1';
  const AUTORUN_REQ_KEY = 'xc_autorun_req';
  const RESERVED_PATHS = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings',
    'bookmarks', 'lists', 'communities', 'compose', 'grok', 'jobs', 'premium',
    'tos', 'privacy', 'hashtag', 'intent', 'login', 'logout', 'signup', 'account',
    'verified', 'download', 'share', 'spaces', 'articles', 'chat',
  ]);

  // --- helpers ---------------------------------------------------------------
  const $ = (sel, r = document) => r.querySelector(sel);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const fmt = (n) => (n == null ? '0' : Number(n).toLocaleString());
  const nowSec = () => Math.floor(Date.now() / 1000);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  async function abortableSleep(ms, isAbortedFn = () => State.abort) {
    const end = Date.now() + ms;
    while (Date.now() < end && !isAbortedFn()) {
      await sleep(Math.min(500, end - Date.now()));
    }
  }

  function downloadFile(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function setExtensionBadge(text, color = '#14b8a6') {
    try { chrome.runtime.sendMessage({ type: 'XC_BADGE', text: text || '', color }); } catch (e) {}
  }

  // Only trust signed-in sidebar/account controls — never fall back to
  // location.pathname, which could belong to someone else's profile!
  function detectHandle() {
    const prof = $('a[data-testid="AppTabBar_Profile_Link"]') || $('a[aria-label="Profile"][href^="/"]');
    if (prof) {
      const m = (prof.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
      if (m && !RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
    }
    const acct = $('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (acct) {
      const src = (acct.textContent || '') + ' ' + (acct.getAttribute('aria-label') || '');
      const m = src.match(/@([A-Za-z0-9_]{1,15})/);
      if (m) return m[1];
    }
    return null;
  }

  function pageContext() {
    const h = (detectHandle() || State.handle || '').toLowerCase();
    const p = location.pathname.toLowerCase().replace(/\/$/, '');
    if (h && (p === '/' + h || p === '/' + h + '/all')) return { own: true, page: 'posts', label: `@${h} · Posts` };
    if (h && p === '/' + h + '/with_replies') return { own: true, page: 'replies', label: `@${h} · Posts & Replies` };
    if (h && (p === '/' + h + '/likes' || p === '/i/history/likes')) return { own: true, page: 'likes', label: `@${h} · Likes` };
    return { own: false, page: 'other', label: location.pathname === '/home' ? 'Home feed' : location.pathname || '/' };
  }

  function isOwnProfilePage() {
    return pageContext().own;
  }

  async function navigateToSection(target, pendingGoal = null) {
    const h = detectHandle() || State.handle;
    if (!h) {
      toast('Sign in to X first so I can find your profile.', 'warn');
      return false;
    }
    const path = target === 'likes' ? '/i/history/likes' : target === 'replies' ? `/${h}/with_replies` : `/${h}`;
    if (location.pathname.toLowerCase().replace(/\/$/, '') === path.toLowerCase()) return false;
    try {
      const payload = { xc_open_on_load: true };
      if (pendingGoal) payload.xc_pending_goal = pendingGoal;
      await chrome.storage.local.set(payload);
    } catch (e) {}
    location.assign(`https://${location.host}${path}`);
    return true;
  }

  // ===========================================================================
  // STATE & PERSISTENCE
  // ===========================================================================
  const State = {
    handle: null,
    step: 1, // Guided Clean flow: 1 (Pick goal) | 2 (Review & back up) | 3 (Clean)
    activeGoal: null,
    backedUp: false,
    lastErrorCard: null, // { title, body, action, actionLabel }
    lastHadLikes: false,
    lastRunDry: false,
    queueMode: 'filter', // 'filter' | 'triage'
    triageQueueItems: [],
    source: 'live',
    items: [],
    _matchedItems: [],
    queue: [],
    deletedKeys: new Set(),
    status: 'idle', // idle | scanning | running | paused | done
    rateLimited: false,
    progress: { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0, runStartDone: 0 },
    pauseUntil: 0,
    previewSearch: '',
    dmConvs: [],
    dmSelected: new Set(),
    dmSearch: '',
    dmTypeFilter: 'all',
    dmAgeDays: 0,
    triage: { results: [], sel: new Set(), threshold: 20, category: 'all' },
    footprint: {},
    log: [],
    abort: false,
  };

  let queueLoopActive = false;
  let cancelRequested = false;
  let dmBusy = false;
  let dmAbort = false;
  let fpBusy = false;
  let fpAbort = false;
  let bmBusy = false;
  let aiBusy = false;
  let aiAbort = false;

  function normalizeCustomDelay() {
    Settings.speedMode = Settings.speedMode === 'custom' ? 'custom' : 'preset';
    const v = validateCustomRange(Settings.customMinSec, Settings.customMaxSec);
    Settings.customMinSec = v.min;
    Settings.customMaxSec = v.max;
  }

  // Wait before the next action. Custom: uniform random in [min,max], never shorter than the
  // rate-limit pacing suggestion. Presets: unchanged (base delay with 0.6-1.4x jitter).
  function nextActionDelayMs(op) {
    if (Settings.speedMode === 'custom') {
      return Math.max(customRandomDelay(Settings.customMinSec, Settings.customMaxSec), api.suggestedPacingMs(op, 0));
    }
    return randomizedDelay(api.suggestedPacingMs(op, Settings.delayMs));
  }

  function delayHintText() {
    const range = Settings.speedMode === 'custom' ? formatCustomRange(Settings.customMinSec, Settings.customMaxSec) : formatDelayRange(Settings.delayMs);
    return range + ' · Auto-slows if X throttles you.';
  }

  const Settings = {
    delayMs: 1200,
    speedMode: 'preset',
    customMinSec: 4,
    customMaxSec: 9,
    dryRun: false,
    dateFrom: '',
    dateTo: '',
    keyword: '',
    excludeKeyword: '',
    useRegex: false,
    types: { post: true, reply: true, repost: true, quote: true },
    deleteLikes: true,
    deleteTweets: true,
    keepAboveLikes: '',
    mediaFilter: 'all',
    protectIds: '',
    protectPinned: true,
    maxScroll: 0,
    onboarded: false,
    autoClean: {
      enabled: false,
      maxAgeDays: 30,
      posts: true,
      replies: true,
      reposts: true,
      likes: false,
      keepAboveLikes: '',
      keyword: '',
      everyHours: 24,
    },
    lastAutoRun: 0,
  };

  function isJobLocked() {
    return queueLoopActive || State.status === 'running' || (State.status === 'paused' && State.queue.length > 0);
  }

  function resetBackupCardUI() {
    State.backedUp = false;
    if (!root) return;
    const t = $('#backupTitle', root);
    const s = $('#backupSub', root);
    if (t) t.textContent = '🛡️ Save a copy before deleting (recommended)';
    if (s) s.textContent = 'Downloads a searchable offline backup of all collected items to your computer.';
  }

  function recordDeletedKey(key) {
    if (!key) return;
    State.deletedKeys.add(key);
    if (State.deletedKeys.size > 100000) {
      const first = State.deletedKeys.values().next().value;
      if (first) State.deletedKeys.delete(first);
    }
  }

  function saveDeletedKeys() {
    try {
      const p = chrome.storage.local.set({ [DELETED_KEY]: [...State.deletedKeys].join('\n') });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  function clearDeletedKeys() {
    State.deletedKeys.clear();
    try {
      const p = chrome.storage.local.remove(DELETED_KEY);
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  async function loadPersisted() {
    try {
      const data = await chrome.storage.local.get([STORAGE_KEY, SETTINGS_KEY, DELETED_KEY]);
      if (data[SETTINGS_KEY]) {
        const saved = data[SETTINGS_KEY];
        const savedTypes = saved.types;
        const savedAuto = saved.autoClean;
        Object.assign(Settings, saved);
        if (savedTypes && typeof savedTypes === 'object' && !Array.isArray(savedTypes)) Settings.types = { ...Settings.types, ...savedTypes };
        if (savedAuto && typeof savedAuto === 'object' && !Array.isArray(savedAuto)) Settings.autoClean = { ...Settings.autoClean, ...savedAuto };
        Settings.delayMs = clamp(parseInt(Settings.delayMs, 10) || 1200, 300, 10000);
        normalizeCustomDelay();
      }
      if (typeof data[DELETED_KEY] === 'string' && data[DELETED_KEY]) {
        for (const k of data[DELETED_KEY].split('\n')) if (k) State.deletedKeys.add(k);
      }
      if (data[STORAGE_KEY]) {
        const s = data[STORAGE_KEY];
        if (s.queue?.length && (s.status === 'running' || s.status === 'paused')) {
          State.items = s.items || [];
          State.queue = s.queue || [];
          State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0, runStartDone: 0, ...(s.progress || {}) };
          State.pauseUntil = s.pauseUntil && s.pauseUntil > nowSec() ? Math.min(s.pauseUntil, nowSec() + 3600) : 0;
          State.status = 'paused';
          State.step = 3;
          State.handle = s.handle || detectHandle();
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  function compactItemsForStorage(items, queue) {
    const qSet = new Set(queue);
    const needed = items.filter((i) => qSet.has(itemKey(i)) || qSet.has(i.id));
    if (needed.length <= 4000) return needed;
    return needed.map((i) => ({ id: i.id, kind: i.kind, type: i.type, action: i.action, author: i.author || null }));
  }

  // Keep SETTINGS_KEY and STORAGE_KEY separate so a large checkpoint quota error
  // never prevents Settings from being persisted.
  function persist() {
    saveSettingsOnly();
    try {
      if (State.queue.length && (State.status === 'running' || State.status === 'paused')) {
        const checkpoint = {
          handle: State.handle,
          items: compactItemsForStorage(State.items, State.queue),
          queue: State.queue,
          progress: State.progress,
          pauseUntil: State.pauseUntil > nowSec() ? State.pauseUntil : 0,
          status: State.status,
        };
        const p = chrome.storage.local.set({ [STORAGE_KEY]: checkpoint });
        if (p && p.catch) p.catch((err) => logLine('Warning: could not save checkpoint (' + (err?.message || err) + ').', 'warn'));
      }
    } catch (e) {}
  }

  function saveSettingsOnly() {
    try { const p = chrome.storage.local.set({ [SETTINGS_KEY]: Settings }); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }

  function clearPersisted() {
    try { const p = chrome.storage.local.remove(STORAGE_KEY); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }

  function logLine(msg, kind = 'info') {
    const t = new Date().toLocaleTimeString();
    State.log.unshift({ t, msg, kind });
    if (State.log.length > 400) State.log.pop();
    renderLog();
  }

  // ===========================================================================
  // INLINE CONFIRMATION MODAL (accessible alertdialog, focus-trapped, re-entrancy safe)
  // ===========================================================================
  let activeModalFinish = null;
  function askConfirm({ title, body, tip = '', confirmText = 'Continue', cancelText = 'Cancel', danger = false }) {
    if (!root) return Promise.resolve(typeof confirm === 'function' ? confirm(`${title}\n\n${body}`) : true);
    if (activeModalFinish) activeModalFinish(false);
    return new Promise((resolve) => {
      const modal = $('#xcModal', root);
      if (!modal) { resolve(true); return; }
      const prevFocused = root.activeElement || document.activeElement;
      $('#mTitle', root).textContent = title;
      $('#mBody', root).textContent = body;
      const tipEl = $('#mTip', root);
      if (tip) { tipEl.textContent = tip; tipEl.classList.remove('hidden'); }
      else { tipEl.textContent = ''; tipEl.classList.add('hidden'); }
      const okBtn = $('#mOk', root);
      const cancelBtn = $('#mCancel', root);
      okBtn.textContent = confirmText;
      okBtn.className = danger ? 'btn danger' : 'btn primary';
      cancelBtn.textContent = cancelText;
      modal.classList.remove('hidden');

      const onKeyDown = (e) => {
        if (e.key === 'Tab') {
          const focusables = [cancelBtn, okBtn];
          const idx = focusables.indexOf(root.activeElement);
          e.preventDefault();
          const next = e.shiftKey
            ? focusables[(idx <= 0 ? focusables.length : idx) - 1]
            : focusables[(idx + 1) % focusables.length];
          next.focus();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      };

      const finish = (val) => {
        if (activeModalFinish === finish) activeModalFinish = null;
        modal.classList.add('hidden');
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        modal.onclick = null;
        modal.removeEventListener('keydown', onKeyDown);
        if (prevFocused && typeof prevFocused.focus === 'function') {
          try { prevFocused.focus(); } catch (e) {}
        }
        resolve(val);
      };
      activeModalFinish = finish;
      okBtn.onclick = () => finish(true);
      cancelBtn.onclick = () => finish(false);
      modal.onclick = (e) => { if (e.target === modal) finish(false); };
      modal.addEventListener('keydown', onKeyDown);
      // Focus Cancel by default on destructive confirms so accidental Enter is safe.
      try { (danger ? cancelBtn : okBtn).focus(); } catch (e) {}
    });
  }

  // ===========================================================================
  // LIVE DOM SCANNER (MutationObserver + auto-scroll)
  // ===========================================================================
  function parseCount(s) {
    if (!s) return 0;
    s = s.replace(/,/g, '').trim().toUpperCase();
    const m = s.match(/([\d.]+)\s*([KM]?)/);
    if (!m) return 0;
    let n = parseFloat(m[1]);
    if (m[2] === 'K') n *= 1e3;
    if (m[2] === 'M') n *= 1e6;
    return Math.round(n);
  }

  function isThreadedReplyArticle(article) {
    const textEl = article.querySelector('[data-testid="tweetText"]');
    const bodyText = textEl ? textEl.textContent : '';
    const rawHead = (article.textContent || '').slice(0, 450);
    const headWithoutBody = bodyText ? rawHead.replace(bodyText.slice(0, 200), '') : rawHead;
    if (/Replying to\b/i.test(headWithoutBody)) return true;
    if (/\/with_replies\/?$/i.test(location.pathname)) {
      const av = article.querySelector('[data-testid="Tweet-User-Avatar"]');
      const prev = av && av.parentElement && av.parentElement.previousElementSibling;
      if (prev && prev.childElementCount === 0 && (prev.textContent || '').trim() === '') return true;
    }
    return false;
  }

  const PINNED_LOCALIZED_RE = /\b(pinned|fijad[oa]|épinglé|angeheftet|fixad[oa]|fissat[oa]|vastgezet|przypięt|sabitlen|مُثبّت)\b|固定|고정|Закреп/i;

  function detectPinned(article, socialEl, social, hasUnretweetBtn) {
    if (article.querySelector('[data-icon="icon-pin-fill"]')) return true;
    if (PINNED_LOCALIZED_RE.test(social)) return true;
    if (socialEl && !hasUnretweetBtn) {
      // Fallback: inspect pin icon SVG path near socialContext on non-English UIs.
      const wrap = socialEl.parentElement && socialEl.parentElement.parentElement;
      const svgPath = wrap && wrap.querySelector && wrap.querySelector('svg path[d]');
      if (svgPath && /^M7\s+4\.5C7\s+3\.12/i.test(svgPath.getAttribute('d') || '')) return true;
    }
    return false;
  }

  // X's current frontend wraps posts in <div role="article"> around an inner
  // <article role="none">; older builds use <article data-testid="tweet">.
  const POST_SELECTOR = 'article[data-testid="tweet"], article[role="article"], div[role="article"]';

  // Drops nodes nested inside another matched node so one post is never counted twice.
  function topLevelPosts(nodes) {
    const list = Array.from(nodes || []);
    const set = new Set(list);
    return list.filter((n) => {
      for (let up = n && n.parentElement; up; up = up.parentElement) {
        if (set.has(up)) return false;
      }
      const par = n && n.parentElement;
      return !(par && par.closest && par.closest(POST_SELECTOR));
    });
  }

  function snowflakeToIso(id) {
    try {
      return new Date(Number((BigInt(id) >> 22n) + 1288834974657n)).toISOString();
    } catch (e) { return null; }
  }

  function scrapeArticle(article, kind, me = '') {
    const timeEl = article.querySelector('time[datetime]');
    let id = null;
    let time = timeEl?.getAttribute('datetime') || null;
    const link =
      article.querySelector('[id$="-time"]') ||
      timeEl?.closest('a[href*="/status/"]') ||
      article.querySelector('a[href*="/status/"]');
    let author = null;
    if (link) {
      const m = (link.getAttribute('href') || '').match(/(?:^|(?:x|twitter)\.com)\/([^/]+)\/status\/(\d+)/);
      if (m) { author = m[1]; id = m[2]; }
    }
    if (!id) return null;
    if (!time) time = snowflakeToIso(id);

    const textEl = article.querySelector('[data-testid="tweetText"]') || article.querySelector('[id$="-text"]');
    const text = textEl ? textEl.textContent : '';
    const socialEl = article.querySelector('[data-testid="socialContext"]') || article.querySelector('[id$="-social"]');
    const social = socialEl ? socialEl.textContent : '';
    const hasUnretweetBtn = !!article.querySelector('[data-testid="unretweet"]');
    const pinned = detectPinned(article, socialEl, social, hasUnretweetBtn);
    const isOtherAuthor = !!(me && author && author.toLowerCase() !== me);
    const isRepost =
      /repost|retweet/i.test(social) ||
      (kind === 'tweet' && hasUnretweetBtn && (isOtherAuthor || (!!socialEl && !pinned)));
    const isReply = !isRepost && isThreadedReplyArticle(article);
    const hasQuote = article.querySelectorAll('[data-testid="tweetText"]').length > 1 || !!article.querySelector('div[role="link"] time');
    const media = !!article.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"], video, [data-testid="card.layoutLarge.media"]');

    let likes = 0, retweets = 0, replies = 0;
    const group = article.querySelector('[role="group"][aria-label]');
    if (group) {
      const al = group.getAttribute('aria-label') || '';
      const lk = al.match(/([\d,.]+[KM]?)\s+likes?/i);
      const rt = al.match(/([\d,.]+[KM]?)\s+reposts?/i);
      const rp = al.match(/([\d,.]+[KM]?)\s+repl(?:y|ies)/i);
      if (lk) likes = parseCount(lk[1]);
      if (rt) retweets = parseCount(rt[1]);
      if (rp) replies = parseCount(rp[1]);
    }
    const btnCount = (sel) => {
      const b = article.querySelector(sel);
      return b ? parseCount(b.textContent || b.getAttribute('aria-label') || '') : 0;
    };
    if (!likes) likes = btnCount('[data-testid="like"], [data-testid="unlike"]');
    if (!retweets) retweets = btnCount('[data-testid="retweet"], [data-testid="unretweet"]');
    if (!replies) replies = btnCount('[data-testid="reply"]');

    let type = 'post';
    if (isRepost) type = 'repost';
    else if (hasQuote) type = 'quote';
    else if (isReply) type = 'reply';

    const action = isRepost ? 'unretweet' : 'delete';
    return { id, kind, type, text, time, likes, retweets, replies, media, pinned, author, action };
  }

  async function liveScan({ silent = false } = {}) {
    if (State.status === 'scanning' || isJobLocked()) {
      if (!silent) toast('Finish or cancel the active job before scanning again.', 'warn');
      return false;
    }
    State.status = 'scanning';
    State.abort = false;
    State.handle = detectHandle() || State.handle;
    const onLikes = /\/likes\/?$/i.test(location.pathname) || /^\/i\/history\/likes\/?$/i.test(location.pathname);
    const kind = onLikes ? 'like' : 'tweet';
    renderScanningBanner(true, onLikes ? 'Collecting your Likes…' : 'Collecting your posts & replies…');

    if (!isOwnProfilePage() && !silent) {
      logLine('Not on your own profile/Likes page — only your own posts can be deleted.', 'warn');
    }

    const me = (State.handle || detectHandle() || '').toLowerCase();
    const seen = new Map(State.items.map((i) => [itemKey(i), i]));
    const startCount = seen.size;
    let skipped = 0;

    const harvest = (nodes) => {
      for (const a of nodes) {
        const item = scrapeArticle(a, kind, me);
        if (!item) continue;
        const key = itemKey(item);
        if (seen.has(key) || State.deletedKeys.has(key)) continue;
        if (kind === 'tweet' && me) {
          const mine = item.author && item.author.toLowerCase() === me;
          if (item.action !== 'unretweet' && !mine) { skipped++; continue; }
        }
        seen.set(key, item);
      }
    };

    let observer = null;
    try {
      const target = document.querySelector('main') || document.body;
      if (typeof MutationObserver !== 'undefined' && target) {
        observer = new MutationObserver((muts) => {
          const batch = [];
          for (const m of muts) {
            for (const n of m.addedNodes) {
              if (!n || n.nodeType !== 1) continue;
              if (n.matches && n.matches(POST_SELECTOR)) batch.push(n);
              else if (n.querySelectorAll) batch.push(...n.querySelectorAll(POST_SELECTOR));
            }
          }
          if (batch.length) harvest(topLevelPosts(batch));
        });
        observer.observe(target, { childList: true, subtree: true });
      }
    } catch (e) {}

    let stagnant = 0, spinnerWaits = 0, iterations = 0;
    const maxStagnant = 40;
    let stopReason = 'reached end of timeline';
    let prevSeen = seen.size;

    try {
      while (!State.abort) {
        harvest(topLevelPosts(document.querySelectorAll(POST_SELECTOR)));
        State.items = [...seen.values()];
        renderPool();
        renderScanningBanner(true, `${onLikes ? 'Collecting your Likes' : 'Collecting your posts & replies'}… ${fmt(State.items.length)} found`);
        updateFabBadge();

        // Compare total seen size against previous tick so nodes harvested by
        // MutationObserver during sleep() are properly counted as progress!
        if (seen.size <= prevSeen) {
          const loading = !!document.querySelector('main [role="progressbar"]');
          if (loading && spinnerWaits < 12) spinnerWaits++;
          else stagnant++;
        } else {
          prevSeen = seen.size;
          stagnant = 0;
          spinnerWaits = 0;
        }
        if (stagnant >= maxStagnant) break;
        if (Settings.maxScroll && State.items.length >= Settings.maxScroll) { stopReason = 'item limit reached'; break; }
        window.scrollBy(0, window.innerHeight * 0.9);
        iterations++;
        await abortableSleep(1500);
        if (iterations % 6 === 0 && !State.abort) { window.scrollBy(0, -60); await abortableSleep(220); }
      }
      window.scrollTo(0, 0);
    } finally {
      if (observer) observer.disconnect();
      State.status = 'idle';
      renderScanningBanner(false);
      updateFabBadge();
    }

    if (seen.size > startCount) {
      resetBackupCardUI();
    }
    if (State.abort) stopReason = 'cancelled';
    State.lastScan = { collected: State.items.length, scrolls: iterations, stopReason };
    logLine(`Scan complete — ${fmt(State.items.length)} item(s) collected in ${fmt(iterations)} scroll(s) (${stopReason})${skipped ? ` (skipped ${fmt(skipped)} not yours)` : ''}.`, 'ok');
    renderPool();
    if (!silent) applyFilters();
    return !State.abort;
  }

  // ===========================================================================
  // GUIDED ONE-CLICK GOAL RUNNER (auto-navigates -> auto-scans -> opens review)
  // ===========================================================================
  async function startGoal(goalId) {
    if (isJobLocked()) {
      toast('Finish or cancel your active/paused job first.', 'warn');
      switchView('clean');
      goToStep(3);
      return;
    }
    const goal = getGoal(goalId);
    if (!goal) return;
    if (State.status === 'done') State.status = 'idle';
    State.activeGoal = goal;
    State.queueMode = 'filter';
    State.lastErrorCard = null;
    if (goal.openView !== 'triage') switchView('clean');
    if (goal.preset && PRESETS[goal.preset]) {
      PRESETS[goal.preset].apply(Settings);
      saveSettingsOnly();
      syncSettingsToUI();
    }

    const ctx = pageContext();
    const summary = summarizeItems(State.items);
    const navTo = needsNavigationForGoal(goal, ctx.page, summary, State.source);
    if (navTo) {
      const h = detectHandle() || State.handle;
      if (!h) {
        toast('Make sure you’re signed in to X first, then try again.', 'warn');
        return;
      }
      const label = navTo === 'likes' ? 'your Likes page' : 'your Posts & Replies';
      toast(`Opening ${label} and scanning automatically…`, 'info');
      if (await navigateToSection(navTo, goal.id)) return;
    }

    // Already on the right page (or pool already has matching content)
    const needsScan =
      goal.id === 'unlikeAll' ? summary.like === 0 :
      goal.id === 'deleteAllReplies' ? summary.reply === 0 :
      goal.targetPage === 'replies' && State.source !== 'archive' && summary.reply === 0 && ctx.page === 'replies' ? true :
      (summary.post + summary.reply + summary.repost + summary.quote) === 0;

    if (needsScan) {
      await liveScan();
    } else {
      applyFilters();
    }

    if (goal.openView === 'triage') {
      switchView('triage');
      await runTriage({ autoScan: false, scanned: true });
      return;
    }

    applyFilters();
    goToStep(2);
  }

  // ===========================================================================
  // ARCHIVE IMPORT
  // ===========================================================================
  async function importArchiveFiles(fileList) {
    if (isJobLocked()) {
      toast('Finish or cancel your active/paused job before importing an archive.', 'warn');
      return 0;
    }
    if (State.status === 'done') State.status = 'idle';
    State.source = 'archive';
    State.queueMode = 'filter';
    const seen = new Map(State.items.map((i) => [itemKey(i), i]));
    const startCount = seen.size;
    let total = 0;
    let skippedDeleted = 0;
    const entries = [];
    for (const file of fileList) {
      const name = file.name.toLowerCase();
      if (name.endsWith('.zip')) {
        renderScanningBanner(true, `Reading ${file.name}…`);
        try {
          const got = await ZipMod.extractArchiveZip(file, (msg) => renderScanningBanner(true, msg));
          if (!got.length) toast('No tweets.js or like.js found inside that .zip file.', 'warn');
          entries.push(...got);
        } catch (e) {
          toast(`Couldn't read ${file.name}: ${e.message}`, 'err');
        } finally {
          renderScanningBanner(false);
        }
      } else {
        entries.push({ name, text: await file.text() });
      }
    }
    for (const { name, text } of entries) {
      try {
        const parsed = ZipMod.parseArchiveFile(name, text, State.handle);
        let added = 0;
        for (const it of parsed) {
          const key = itemKey(it);
          if (State.deletedKeys.has(key)) { skippedDeleted++; continue; }
          if (!seen.has(key)) { seen.set(key, it); total++; added++; }
        }
        logLine(`Imported ${fmt(added)} from ${name}`, 'ok');
      } catch (e) {
        toast(e.message, 'err');
      }
    }
    State.items = [...seen.values()];
    if (seen.size > startCount) resetBackupCardUI();
    if (skippedDeleted) toast(`Skipped ${fmt(skippedDeleted)} item(s) you already deleted earlier.`, 'ok');
    renderPool();
    applyFilters();
    if (State.items.length) {
      toast(`Loaded ${fmt(State.items.length)} item(s) — ready to review!`, 'ok');
      goToStep(2);
    }
    return total;
  }

  // ===========================================================================
  // FILTERS + INTERACTIVE PREVIEW
  // ===========================================================================
  function applyFilters() {
    if (isJobLocked()) return State._matchedItems || [];
    let regexErr = '';
    const match = buildMatcher(Settings, (w) => {
      regexErr = w;
      logLine(w, 'warn');
    });
    if (root) {
      const reEl = $('#regexErr', root);
      if (reEl) {
        reEl.textContent = regexErr;
        reEl.classList.toggle('hidden', !regexErr);
      }
    }
    const matched = State.items.filter(match);
    State.queueMode = 'filter';
    State.queue = matched.map((i) => itemKey(i));
    State._matchedItems = matched;
    renderPreview(matched);
    renderStep3Summary();
    return matched;
  }

  let filterTimer = null;
  function scheduleFilterUpdate() {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      if (!isJobLocked()) applyFilters();
    }, 150);
  }

  function unprotectSingleItem(id) {
    const set = parseProtectedIds(Settings.protectIds);
    set.delete(String(id));
    Settings.protectIds = [...set].join(', ');
    saveSettingsOnly();
    const inp = root && $('#protectIds', root);
    if (inp) inp.value = Settings.protectIds;
    if (!isJobLocked()) applyFilters();
    toast('Removed from protected list.', 'info');
  }

  function protectSingleItem(id) {
    if (isJobLocked()) {
      toast('Pause & cancel the active job before changing protected items.', 'warn');
      return;
    }
    Settings.protectIds = addProtectedId(Settings.protectIds, id);
    saveSettingsOnly();
    const inp = root && $('#protectIds', root);
    if (inp) inp.value = Settings.protectIds;
    applyFilters();
    toast('Kept safe — this post will never be deleted.', 'ok', {
      actionLabel: 'Undo',
      onAction: () => unprotectSingleItem(id),
    });
  }

  // ===========================================================================
  // DIRECT MESSAGES ENGINE
  // ===========================================================================
  function collectConvs(state, map, users) {
    if (!state) return;
    Object.assign(users, state.users || {});
    const convs = state.conversations || {};
    for (const id of Object.keys(convs)) if (!map.has(id)) map.set(id, convs[id]);
  }

  function convLabel(conv, users) {
    if (conv.name) return conv.name + (conv.type === 'GROUP_DM' ? ' (group)' : '');
    const me = selfUserId();
    const others = (conv.participants || []).map((p) => users[p.user_id]).filter((u) => u && u.id_str !== me);
    if (others.length) return '@' + (others[0].screen_name || others[0].name || others[0].id_str);
    return 'Conversation ' + conv.conversation_id;
  }

  function safeTimestampIso(raw) {
    if (raw == null || raw === '') return null;
    const ms = parseInt(String(raw), 10);
    if (!Number.isFinite(ms)) return null;
    const dt = new Date(ms);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }

  async function dmScanAll(onProgress) {
    if (dmBusy) { toast('DM scan or cleanup is already running.', 'warn'); return State.dmConvs || []; }
    dmBusy = true;
    dmAbort = false;
    try {
      const map = new Map();
      const users = {};
      const j = await api.getJSON('/i/api/1.1/dm/inbox_initial_state.json?include_groups=true&filter_low_quality=false&include_quality=all', 'DM_HTTP_');
      const initState = j.inbox_initial_state || {};
      collectConvs(initState, map, users);
      onProgress?.(map.size);
      for (const bucket of ['trusted', 'untrusted']) {
        if (dmAbort) break;
        const tl = initState.inbox_timelines?.[bucket];
        let cursor = tl?.min_entry_id;
        let status = tl?.status;
        let guard = 0;
        while (cursor && status === 'HAS_MORE' && !dmAbort && guard < 200) {
          guard++;
          try {
            const t = await api.getJSON(
              `/i/api/1.1/dm/inbox_timeline/${encodeURIComponent(bucket)}.json?max_id=${encodeURIComponent(String(cursor))}&include_groups=true`,
              'DM_HTTP_'
            );
            const it = t.inbox_timeline || {};
            collectConvs(it, map, users);
            cursor = it.min_entry_id;
            status = it.status;
            onProgress?.(map.size);
            await abortableSleep(450, () => dmAbort);
          } catch (e) {
            if (bucket === 'untrusted') break;
            throw e;
          }
        }
      }
      return [...map.values()].map((c) => ({
        id: String(c.conversation_id),
        label: convLabel(c, users),
        type: c.type || 'ONE_TO_ONE',
        time: safeTimestampIso(c.sort_timestamp),
      }));
    } finally {
      dmBusy = false;
    }
  }

  async function dmDeleteSelected() {
    if (dmBusy || isJobLocked() || State.status === 'scanning') { toast('Another job is already running.', 'warn'); return; }
    const ids = [...(State.dmSelected || [])];
    if (!ids.length) { toast('Tick at least one conversation first.', 'warn'); return; }
    const ok = await askConfirm({
      title: `Delete ${fmt(ids.length)} conversation${ids.length === 1 ? '' : 's'}?`,
      body: 'This removes these chats from your inbox permanently. The other person keeps their own copy.',
      confirmText: `Delete ${fmt(ids.length)} chat${ids.length === 1 ? '' : 's'}`,
      danger: true,
    });
    if (!ok) return;
    dmBusy = true;
    dmAbort = false;
    let done = 0, failed = 0, consecFail = 0;
    try {
      for (let i = 0; i < ids.length; i++) {
        if (dmAbort) break;
        const id = ids[i];
        try {
          const res = await api.postForm(`/i/api/1.1/dm/conversation/${encodeURIComponent(id)}/delete.json`);
          if (res.ok || res.status === 404) {
            done++; consecFail = 0;
            State.dmConvs = State.dmConvs.filter((c) => c.id !== id);
            State.dmSelected.delete(id);
            renderDM(done, ids.length);
            if (done % 5 === 0 || done === ids.length) toast(`Deleted ${done}/${ids.length} conversation(s)…`, 'ok');
          } else if (res.status === 429) {
            const waitSec = clamp(rateReset(res) - nowSec(), 15, 900);
            toast(`Slowing down for X limits — auto-resuming in ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000, () => dmAbort);
            i--;
            continue;
          } else if (res.status === 401 || res.status === 403) {
            failed++;
            toast('X asked for a fresh sign-in. Refresh X and try again.', 'err');
            break;
          } else {
            failed++; consecFail++;
            if (consecFail >= 5) { toast(`Stopped after repeated X errors (HTTP ${res.status}).`, 'err'); break; }
          }
        } catch (e) {
          failed++; consecFail++;
          if (e.message === 'NO_AUTH') { toast('Sign in to X first.', 'err'); break; }
          if (consecFail >= 5) { toast('Stopped due to network errors.', 'err'); break; }
        }
        await abortableSleep(600, () => dmAbort);
      }
    } finally {
      dmBusy = false;
      State.footprint.dms = (State.footprint.dms || 0) + done;
      renderDM();
    }
    toast(`Done — deleted ${done}${failed ? `, ${failed} failed` : ''}.`, done ? 'ok' : (failed ? 'err' : 'warn'));
    if (done) { confetti(); notify('DMs cleared', `Deleted ${done} conversation(s).`); }
  }

  // ===========================================================================
  // FOOTPRINT ENGINE
  // ===========================================================================
  async function listIds(kind) {
    let cursor = '-1';
    const ids = [];
    let guard = 0;
    while (cursor && cursor !== '0' && guard < 200 && !fpAbort) {
      guard++;
      const j = await api.getJSON(`/i/api/1.1/${kind}/ids.json?stringify_ids=true&count=5000&cursor=${encodeURIComponent(String(cursor))}`);
      (j.ids || []).forEach((x) => ids.push(String(x)));
      cursor = j.next_cursor_str || '0';
    }
    return ids;
  }

  async function wipeUsers(kind, label) {
    if (fpBusy || isJobLocked() || State.status === 'scanning') { toast('Another job is already running.', 'warn'); return; }
    if (!getCookie('ct0')) { toast('Sign in to X in this tab first.', 'err'); return; }
    const ok = await askConfirm({
      title: `Remove all ${label}?`,
      body: `This will remove every account on your ${label} list. It cannot be undone.`,
      confirmText: `Yes, remove all ${label}`,
      danger: true,
    });
    if (!ok) return;
    fpBusy = true;
    fpAbort = false;
    let done = 0, failed = 0, consecFail = 0;
    const setLiveStatus = (msg) => {
      const el = root && $('#fpStatus', root);
      if (el) el.textContent = msg;
    };
    try {
      setLiveStatus(`Finding ${label}…`);
      toast(`Finding ${label}…`);
      let ids;
      try { ids = await listIds(kind); } catch (e) { toast(`Couldn't load ${label} (${e.message}).`, 'err'); return; }
      if (!ids.length) { toast(`No ${label} found — already clean!`, 'ok'); return; }
      const ep = kind === 'mutes/users' ? 'mutes/users/destroy' : 'blocks/destroy';
      for (let i = 0; i < ids.length; i++) {
        if (fpAbort) break;
        const id = ids[i];
        try {
          const r = await api.postForm(`/i/api/1.1/${ep}.json?user_id=${encodeURIComponent(id)}`);
          if (r.ok || r.status === 404) {
            done++; consecFail = 0;
            setLiveStatus(`Removing ${label}: ${fmt(done)}/${fmt(ids.length)}…`);
            if (done % 5 === 0) toast(`${label}: ${fmt(done)}/${fmt(ids.length)}`);
          } else if (r.status === 429) {
            const waitSec = clamp(rateReset(r) - nowSec(), 15, 900);
            setLiveStatus(`Waiting ${waitSec}s for X limits (${fmt(done)}/${fmt(ids.length)})…`);
            toast(`Slowing down for X limits — auto-resuming in ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000, () => fpAbort);
            i--;
            continue;
          } else if (r.status === 401 || r.status === 403) {
            toast('X needs a fresh sign-in. Refresh X and try again.', 'err');
            break;
          } else {
            failed++; consecFail++;
            if (consecFail >= 5) { toast(`Stopped — X returned HTTP ${r.status} repeatedly.`, 'err'); break; }
          }
        } catch (e) {
          failed++; consecFail++;
          if (consecFail >= 5) { toast('Stopped due to network errors.', 'err'); break; }
        }
        await abortableSleep(450, () => fpAbort);
      }
      State.footprint[label] = (State.footprint[label] || 0) + done;
      toast(`Removed ${fmt(done)} ${label}${failed ? ` (${fmt(failed)} failed)` : ''}.`, done ? 'ok' : (failed ? 'err' : 'warn'));
      if (done) confetti();
    } finally {
      fpBusy = false;
      renderFootprint();
    }
  }

  async function clearBookmarks() {
    if (bmBusy || fpBusy || isJobLocked()) { toast('Another job is already running.', 'warn'); return; }
    if (!getCookie('ct0')) { toast('Sign in to X in this tab first.', 'err'); return; }
    const ok = await askConfirm({
      title: 'Clear all bookmarks?',
      body: 'This permanently deletes every bookmarked post on your account.',
      confirmText: 'Yes, clear bookmarks',
      danger: true,
    });
    if (!ok) return;
    bmBusy = true;
    try {
      toast('Clearing bookmarks…');
      await api.discoverQueryIds();
      let refreshed = false;
      let lastMsg = 'unknown error';
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const { res, qid } = await api.callGraphQL('BookmarksAllDelete', {});
          const out = await api.interpret(res, 'BookmarksAllDelete');
          if (out.state === 'ok') {
            State.footprint.bookmarks = 'all cleared';
            toast('All bookmarks cleared. 🎉', 'ok');
            confetti();
            renderFootprint();
            return;
          }
          lastMsg = out.msg || out.state;
          if (out.state === 'stale') {
            const hasMore = api.markQueryFailed('BookmarksAllDelete', qid);
            if (!refreshed) {
              refreshed = true;
              await api.discoverQueryIds(true);
            }
            if (hasMore || api.queryCandidates('BookmarksAllDelete').some((id) => !api.failedQueryIds.get('BookmarksAllDelete')?.has(id))) {
              continue;
            }
          }
          break;
        } catch (e) { lastMsg = e.message; break; }
      }
      toast('Could not clear bookmarks: ' + lastMsg, 'err');
      renderFootprint();
    } finally {
      bmBusy = false;
    }
  }

  async function runDiagnostics(forceRefresh = false) {
    const outEl = $('#diagOut', root);
    if (outEl) outEl.textContent = 'Checking session & X endpoints…';
    if (forceRefresh) api.resetFailedQueries();
    await api.discoverQueryIds(forceRefresh);
    const ai = !!(await TriageMod.getAIModel());
    const d = api.getDiagnostics();
    const ctx = pageContext();
    const lines = [
      `Version: v${VERSION} · Host: ${d.host}`,
      `Session: ${d.hasCt0 && d.hasTwid ? 'Signed in ✓' : 'Not signed in'}`,
      `Account: ${State.handle ? '@' + State.handle : 'not detected'} · Page: ${ctx.label}`,
      `X scripts found: ${d.bundleCount} · Bearer: ${d.bearerSource} · On-device AI: ${ai ? 'ready ✓' : 'built-in scorer'}`,
      `Collected: ${fmt(State.items.length)} · Remembered deleted: ${fmt(State.deletedKeys.size)}`,
      ...OPS.map((op) => `· ${op}: ${d.endpoints[op].queryId} (${d.endpoints[op].source})`),
    ];
    if (outEl) outEl.textContent = lines.join('\n');
    return { version: VERSION, page: ctx.page, handleDetected: !!State.handle, aiAvailable: ai, poolSize: State.items.length, deletedHistorySize: State.deletedKeys.size, ...d };
  }

  // ===========================================================================
  // QUEUE RUNNER (Dry-Run + Self-Healing + Proactive Rate-Limit + Friendly Errors)
  // ===========================================================================
  function lookupQueueItem(byKey, byId, entry) {
    if (byKey.has(entry)) return byKey.get(entry);
    if (byId.has(entry)) return byId.get(entry);
    const sep = String(entry).indexOf(':');
    if (sep > 0) return { kind: entry.slice(0, sep), id: entry.slice(sep + 1) };
    return { kind: 'tweet', id: String(entry) };
  }

  async function runQueue(resuming = false, { forceReal = false } = {}) {
    if (queueLoopActive || State.status === 'running') return;
    if (!State.queue.length) { toast('Nothing queued to clean yet.', 'warn'); return; }
    const dry = forceReal ? false : !!Settings.dryRun;
    if (!dry && !getCookie('ct0')) {
      State.lastErrorCard = humanizeError('auth', 'NO_AUTH');
      renderRun();
      return;
    }

    queueLoopActive = true;
    cancelRequested = false;
    State.rateLimited = false;
    State.status = 'running';
    State.abort = false;
    State.lastErrorCard = null;
    State.lastRunDry = dry;
    goToStep(3);
    if (!resuming) {
      State.progress = { done: 0, failed: 0, skipped: 0, total: State.queue.length, startedAt: nowSec(), runStartDone: 0 };
    } else {
      if (State.progress.skipped == null) State.progress.skipped = 0;
      State.progress.total = State.progress.done + State.progress.failed + State.progress.skipped + State.queue.length;
      State.progress.startedAt = nowSec();
      State.progress.runStartDone = State.progress.done;
    }
    renderRun();
    updateFabBadge();
    if (!dry) persist();

    const byKey = new Map(State.items.map((i) => [itemKey(i), i]));
    const byId = new Map(State.items.map((i) => [i.id, i]));
    const hadLikes = State.queue.some((entry) => lookupQueueItem(byKey, byId, entry).kind === 'like');
    State.lastHadLikes = hadLikes;
    let consecFail = 0, netErrStreak = 0, lastErr = '', lastErrState = 'fail';
    let refreshedEndpoints = false;
    let lastOp = 'DeleteTweet';
    const forceUnretweet = new Set();
    const triedUnretweet = new Set();

    const removeItemFromState = (entry, item) => {
      const k = itemKey(item);
      State.items = State.items.filter((i) => itemKey(i) !== k);
      byKey.delete(k);
      byKey.delete(entry);
      if (byId.get(item.id) === item) byId.delete(item.id);
      if (State.triage && State.triage.results.length && item.kind === 'tweet') {
        State.triage.results = State.triage.results.filter((r) => r.it.id !== item.id);
        State.triage.sel.delete(item.id);
      }
    };

    try {
      if (dry) {
        logLine(`DRY RUN: simulating ${fmt(State.queue.length)} item(s) — zero changes will be made.`, 'warn');
      } else {
        logLine('Checking X endpoints…');
        await api.discoverQueryIds();
        logLine(OPS.slice(0, 3).map((op) => `${op}=${api.activeQuery(op)} (${api.querySource(op)})`).join(', '));
        logLine(`Cleaning ${fmt(State.queue.length)} item(s)…`, 'ok');
      }

      while (State.queue.length && !State.abort) {
        if (State.pauseUntil > nowSec()) {
          State.rateLimited = true;
          const wait = State.pauseUntil - nowSec();
          renderRun(`Taking a short break for X limits — resuming automatically in ${formatCountdown(wait)}`);
          updateFabBadge(wait);
          await abortableSleep(1000);
          continue;
        } else if (State.rateLimited) {
          State.rateLimited = false;
          State.pauseUntil = 0;
        }

        const entry = State.queue[0];
        const item = lookupQueueItem(byKey, byId, entry);
        const key = itemKey(item);
        if (forceUnretweet.has(key)) item.action = 'unretweet';

        if (dry) {
          State.queue.shift();
          State.progress.done++;
          if (State.progress.done <= 15 || State.progress.done % 25 === 0) {
            logLine(`[DRY RUN] Would ${item.kind === 'like' ? 'unlike' : item.action === 'unretweet' ? 'un-repost' : 'delete'} ${item.id}`, 'info');
          }
          renderRun('🧪 Safe dry-run test — nothing is being deleted');
          updateFabBadge();
          await abortableSleep(Math.min(100, Math.max(18, Math.round(Settings.delayMs / 15))));
          continue;
        }

        const r = await api.deleteOne(item);
        if (r.op) lastOp = r.op;
        renderRateMeter(lastOp);

        if (r.state === 'stale') {
          api.markQueryFailed(r.op, r.qid);
          if (!refreshedEndpoints) {
            refreshedEndpoints = true;
            logLine(`X rotated ${r.op} (${r.qid}) — refreshing endpoints automatically…`, 'warn');
            await api.discoverQueryIds(true);
          }
          const bad = api.failedQueryIds.get(r.op);
          const nextQid = api.queryCandidates(r.op).find((q) => !bad || !bad.has(q));
          if (nextQid) {
            logLine(`Retrying ${r.op} with updated ID ${nextQid}…`, 'warn');
            continue;
          }
          // All query IDs for this op exhausted — pause immediately without dropping the item!
          State.lastErrorCard = humanizeError('stale', r.msg);
          logLine(`All ${r.op} endpoints failed (${r.msg}) — pausing without losing this item.`, 'err');
          State.abort = true;
          break;
        }

        if (r.state === 'notmine') {
          if (item.kind !== 'like' && item.action !== 'unretweet' && !triedUnretweet.has(key)) {
            triedUnretweet.add(key);
            forceUnretweet.add(key);
            continue;
          }
          State.queue.shift();
          State.progress.skipped++;
          consecFail = 0;
          logLine(`Skipped ${item.id} — authored by someone else.`, 'warn');
          removeItemFromState(entry, item);
          renderRun();
          updateFabBadge();
          await abortableSleep(120);
          continue;
        }

        if (r.state === 'rate') {
          State.pauseUntil = Math.min(r.retry || nowSec() + 900, nowSec() + 3600);
          logLine(`X rate limit reached. Auto-resuming at ${new Date(State.pauseUntil * 1000).toLocaleTimeString()}.`, 'warn');
          persist();
          continue;
        }

        if (r.state === 'neterr') {
          netErrStreak++;
          const backoff = Math.min(30000, 2000 * Math.pow(2, Math.min(netErrStreak - 1, 4)));
          logLine(`Connection hiccup on ${item.id} — retrying in ${Math.round(backoff / 1000)}s…`, 'warn');
          if (netErrStreak >= 8) {
            State.lastErrorCard = humanizeError('neterr', r.msg);
            State.abort = true;
            break;
          }
          await abortableSleep(backoff);
          continue;
        }
        netErrStreak = 0;

        if (r.state === 'auth') {
          State.lastErrorCard = humanizeError('auth', r.msg);
          logLine(`X rejected the request (${r.msg}).`, 'err');
          State.abort = true;
          break;
        }

        if (r.state === 'ok' || r.state === 'gone') {
          State.queue.shift();
          State.progress.done++;
          recordDeletedKey(key);
          removeItemFromState(entry, item);
          consecFail = 0;
        } else {
          State.queue.shift();
          State.progress.failed++;
          consecFail++;
          lastErr = r.msg || 'unknown';
          lastErrState = r.state;
          logLine(`Failed ${item.id}: ${lastErr}`, 'err');
          if (consecFail >= 5) {
            State.lastErrorCard = humanizeError(lastErrState, lastErr);
            State.abort = true;
            break;
          }
        }

        const proPause = api.proactivePauseUntil(lastOp);
        if (proPause > nowSec() && State.queue.length) {
          State.pauseUntil = Math.min(proPause, nowSec() + 3600);
          logLine(`Proactively pausing before X's rate limit until ${new Date(State.pauseUntil * 1000).toLocaleTimeString()}.`, 'warn');
          persist();
        }

        if (State.progress.done > 0 && State.progress.done % 25 === 0) {
          persist();
          saveDeletedKeys();
        }
        renderRun();
        updateFabBadge();
        await abortableSleep(nextActionDelayMs(lastOp));
      }

      if (!dry) saveDeletedKeys();
      const sk = State.progress.skipped || 0;
      if (cancelRequested) {
        State.status = 'idle';
        State.queue = [];
        State.pauseUntil = 0;
        State.lastErrorCard = null;
        clearPersisted();
      } else if (State.abort && State.queue.length > 0) {
        State.status = 'paused';
        logLine(dry ? 'Dry run paused.' : 'Paused — progress is saved safely.', 'warn');
        if (!dry) persist();
      } else if (dry) {
        State.status = 'done';
        logLine(`Dry run complete! Simulated ${fmt(State.progress.done)} item(s).`, 'ok');
        toast(`🧪 Safe test complete — ${fmt(State.progress.done)} item(s) would be cleaned.`, 'ok');
      } else if (State.progress.done === 0 && State.progress.failed > 0) {
        State.status = 'done';
        clearPersisted();
        saveSettingsOnly();
        State.lastErrorCard = humanizeError(lastErrState, lastErr);
      } else if (State.progress.done === 0 && sk > 0) {
        State.status = 'done';
        clearPersisted();
        saveSettingsOnly();
        toast(`Skipped ${fmt(sk)} item(s) that weren't yours.`, 'warn');
      } else {
        State.status = 'done';
        logLine(`Done! Removed ${fmt(State.progress.done)} item(s)${State.progress.failed ? `, ${fmt(State.progress.failed)} failed` : ''}.`, 'ok');
        clearPersisted();
        saveSettingsOnly();
        if (State.progress.done > 0) {
          confetti();
          toast(`🎉 Done! Cleaned ${fmt(State.progress.done)} item(s).`, 'ok');
          notify('XtraClean finished', `Removed ${fmt(State.progress.done)} item(s) from @${State.handle || 'your account'}.`);
        }
      }
    } finally {
      queueLoopActive = false;
      State.rateLimited = false;
      const pb = root && $('#pauseBtn', root);
      if (pb) pb.disabled = false;
      renderPool();
      renderRun();
      updateFabBadge();
    }
  }

  function formatCountdown(sec) {
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}m ${s}s`;
    }
    return `${sec}s`;
  }

  function pauseRun() {
    State.abort = true;
    const pb = root && $('#pauseBtn', root);
    if (queueLoopActive && pb) {
      pb.disabled = true;
      pb.textContent = 'Pausing…';
    } else {
      State.status = 'paused';
      if (!Settings.dryRun) persist();
      renderRun();
      updateFabBadge();
    }
  }

  function stopRun() {
    cancelRequested = true;
    State.abort = true;
    State.pauseUntil = 0;
    State.rateLimited = false;
    State.lastErrorCard = null;
    State.queue = [];
    State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0, runStartDone: 0 };
    if (!queueLoopActive) {
      State.status = 'idle';
      clearPersisted();
      renderRun();
      updateFabBadge();
    }
  }

  // ===========================================================================
  // AUTO-CLEAN
  // ===========================================================================
  function autoCleanCfg() {
    const ac = Settings.autoClean;
    return {
      dateFrom: '', dateTo: cutoffDate(ac.maxAgeDays),
      keyword: ac.keyword || '', excludeKeyword: Settings.excludeKeyword || '', useRegex: false,
      types: { post: ac.posts, reply: ac.replies, repost: ac.reposts, quote: ac.posts },
      deleteLikes: ac.likes, deleteTweets: true,
      keepAboveLikes: ac.keepAboveLikes !== '' && ac.keepAboveLikes != null ? ac.keepAboveLikes : '',
      mediaFilter: 'all',
      protectIds: Settings.protectIds || '', protectPinned: true,
    };
  }

  function autoCleanDue() {
    const ac = Settings.autoClean;
    if (!ac.enabled) return false;
    return nowSec() - (Settings.lastAutoRun || 0) >= (ac.everyHours || 24) * 3600;
  }

  async function runAutoClean({ navigate = false, manual = false } = {}) {
    if (isJobLocked() || State.status === 'scanning') {
      if (manual) toast('Finish or cancel the active job before running Auto-Clean.', 'warn');
      return false;
    }
    State.handle = detectHandle() || State.handle;
    if (manual) {
      const ok = await askConfirm({
        title: 'Run an Auto-Clean sweep now?',
        body: `This will scan your profile and permanently delete items matching your Auto-Clean rules (${describeAutoClean({ ...Settings.autoClean, enabled: true })}).`,
        confirmText: 'Yes, run sweep now',
        danger: true,
      });
      if (!ok) return false;
    }
    if (!isOwnProfilePage()) {
      if (navigate && State.handle) {
        try {
          await chrome.storage.local.set({ [AUTORUN_REQ_KEY]: { at: Date.now() }, xc_open_on_load: true });
        } catch (e) {}
        location.assign(`https://${location.host}/${State.handle}/with_replies`);
        return true;
      }
      try { const p = chrome.storage.local.set({ xtraclean_autoclean_pending: true }); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      toast('Auto-Clean is ready — open your profile to let it sweep.', 'warn');
      return false;
    }
    if (manual) { switchView('clean'); goToStep(3); }
    toast('Auto-Clean: scanning your profile…');
    const scanOk = await liveScan({ silent: true });
    if (!scanOk || State.abort) {
      toast('Auto-Clean scan cancelled.', 'warn');
      return false;
    }
    const matched = State.items.filter(buildMatcher(autoCleanCfg()));
    State._matchedItems = matched;
    State.queue = matched.map((i) => itemKey(i));
    Settings.lastAutoRun = nowSec();
    saveSettingsOnly();
    try { const p = chrome.storage.local.remove('xtraclean_autoclean_pending'); if (p && p.catch) p.catch(() => {}); } catch (e) {}
    renderAutoClean();
    if (!matched.length) { toast('Auto-Clean: nothing old to remove ✨', 'ok'); return true; }
    toast(`Auto-Clean: cleaning ${matched.length} old item(s)…`);
    switchView('clean');
    await runQueue(false, { forceReal: true });
    return true;
  }

  async function maybeRunAutoClean() {
    if (isJobLocked() || State.status === 'scanning') return false;
    if (!isOwnProfilePage()) return false;
    try {
      const d = await chrome.storage.local.get([AUTORUN_REQ_KEY, 'xtraclean_autoclean_pending']);
      const req = d && d[AUTORUN_REQ_KEY];
      if (req && typeof req.at === 'number') {
        await chrome.storage.local.remove(AUTORUN_REQ_KEY);
        if (Date.now() - req.at < 60 * 1000) {
          return runAutoClean({ manual: false });
        }
      }
      const pending = !!(d && d.xtraclean_autoclean_pending);
      if (Settings.autoClean.enabled && (pending || autoCleanDue())) {
        return runAutoClean({ manual: false });
      }
    } catch (e) {}
    return false;
  }

  // ===========================================================================
  // TRIAGE CONTROLLER (auto-scans once if pool is empty, respects protected items)
  // ===========================================================================
  async function runTriage({ autoScan = false, scanned = false } = {}) {
    const protect = parseProtectedIds(Settings.protectIds);
    const eligibleTweets = State.items.filter((i) => {
      if (i.kind !== 'tweet') return false;
      if (protect.has(i.id)) return false;
      if (i.pinned && Settings.protectPinned) return false;
      return true;
    });
    if (!eligibleTweets.length) {
      if (autoScan && !scanned && !State.abort) {
        await startGoal('triage');
        return;
      }
      State.triage.results = [];
      State.triage.sel = new Set();
      renderTriage();
      toast('No posts found to inspect yet.', 'info');
      return;
    }
    State.triage.results = eligibleTweets.map((it) => ({ it, ...TriageMod.scoreItem(it) })).sort((a, b) => b.score - a.score);
    State.triage.sel = new Set();
    renderTriage();
    const flagged = State.triage.results.filter((r) => r.score >= State.triage.threshold).length;
    const pii = State.triage.results.filter((r) => r.categories.includes('privacy')).length;
    toast(`Checked ${fmt(eligibleTweets.length)} posts — ${fmt(flagged)} flagged${pii ? ` (${fmt(pii)} privacy leaks!)` : ''}.`, 'ok');
  }

  async function triageDeleteSelected() {
    if (isJobLocked() || State.status === 'scanning') {
      toast('Finish or cancel your active/paused job first.', 'warn');
      return;
    }
    const ids = [...State.triage.sel];
    if (!ids.length) { toast('Tick the posts you want gone first.', 'warn'); return; }
    const protect = parseProtectedIds(Settings.protectIds);
    const byId = new Map(
      State.items
        .filter((i) => i.kind === 'tweet' && !protect.has(i.id) && !(i.pinned && Settings.protectPinned))
        .map((i) => [i.id, i])
    );
    const matched = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!matched.length) { toast('Selected posts are protected or no longer in the pool — check again.', 'warn'); return; }
    const ok = await askConfirm({
      title: Settings.dryRun ? `Simulate deleting ${fmt(matched.length)} post(s)?` : `Permanently delete ${fmt(matched.length)} post(s)?`,
      body: Settings.dryRun
        ? 'Dry-run mode is on — nothing will actually be deleted.'
        : 'These posts will be permanently removed from X and cannot be restored.',
      confirmText: Settings.dryRun ? 'Run dry-run test' : `Delete ${fmt(matched.length)} post(s)`,
      danger: !Settings.dryRun,
    });
    if (!ok) return;
    if (State.status === 'done') State.status = 'idle';
    State.queueMode = 'triage';
    State.triageQueueItems = matched;
    State._matchedItems = matched;
    State.queue = matched.map((i) => itemKey(i));
    switchView('clean');
    await runQueue(false);
  }

  // ===========================================================================
  // TOAST, CONFETTI, NOTIFY
  // ===========================================================================
  function toast(msg, kind = 'info', opts = null) {
    logLine(msg, kind === 'info' ? 'info' : kind);
    if (!root) return;
    let host = $('#toast', root);
    if (!host) {
      host = document.createElement('div');
      host.id = 'toast';
      host.setAttribute('aria-live', 'polite');
      host.setAttribute('role', 'status');
      ($('.panel', root) || root).appendChild(host);
    }
    const el = document.createElement('div');
    el.className = 'toast-item ' + kind;
    const span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    if (opts && opts.actionLabel && typeof opts.onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-act';
      btn.textContent = opts.actionLabel;
      btn.onclick = () => { opts.onAction(); el.remove(); };
      el.appendChild(btn);
    }
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, opts?.actionLabel ? 5000 : 3400);
  }

  function notify(title, message) {
    try { chrome.runtime.sendMessage({ type: 'XC_NOTIFY', title, message }); } catch (e) {}
  }

  function confetti() {
    if (!root) return;
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const wrap = document.createElement('div');
    wrap.className = 'confetti';
    const colors = ['#2dd4bf', '#8b5cf6', '#f0c674', '#7ee3c7', '#ff8585'];
    for (let i = 0; i < 80; i++) {
      const p = document.createElement('i');
      p.style.left = Math.random() * 100 + '%';
      p.style.background = colors[i % colors.length];
      p.style.animationDelay = Math.random() * 0.4 + 's';
      p.style.transform = `rotate(${Math.random() * 360}deg)`;
      wrap.appendChild(p);
    }
    root.appendChild(wrap);
    setTimeout(() => wrap.remove(), 3000);
  }

  // ===========================================================================
  // SHADOW DOM UI (v3.1 — Guided 3-Step Simplicity, WCAG AA Accessible)
  // ===========================================================================
  let root;
  let panelOpen = false;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible, [tabindex]:focus-visible {
      outline: 2px solid #2dd4bf; outline-offset: 2px;
    }
    .fab {
      position: fixed; right: 22px; bottom: 72px; z-index: 2147483646;
      width: 60px; height: 60px; border-radius: 18px; border: 2px solid rgba(255,255,255,.18); cursor: pointer;
      background: linear-gradient(135deg,#2dd4bf,#8b5cf6); color:#fff;
      box-shadow: 0 10px 30px rgba(0,0,0,.5), 0 0 22px rgba(45,212,191,.42);
      display:grid; place-items:center; transition: transform .15s ease, box-shadow .15s ease;
    }
    .fab:hover { transform: translateY(-2px) scale(1.06); box-shadow:0 14px 36px rgba(0,0,0,.55), 0 0 30px rgba(139,92,246,.55); }
    .fab svg { width: 30px; height: 30px; filter: drop-shadow(0 1px 2px rgba(0,0,0,.4)); }
    .fab::after { content:''; position:absolute; inset:0; border-radius:inherit; pointer-events:none;
      box-shadow:0 0 0 0 rgba(45,212,191,.55); animation:xcpulse 2s ease-out infinite; }
    .fab.seen::after { animation:none; }
    .fab-badge { position:absolute; top:-7px; right:-7px; min-width:22px; height:22px; padding:0 6px; border-radius:12px;
      background:#0d1117; border:1.5px solid #2dd4bf; color:#7ee3c7; font-size:10px; font-weight:800;
      display:none; place-items:center; box-shadow:0 4px 12px rgba(0,0,0,.5); }
    .fab-badge.show { display:grid; }
    .fab-badge.warn { border-color:#f0c674; color:#f0c674; }
    @keyframes xcpulse { 0%{box-shadow:0 0 0 0 rgba(45,212,191,.5)} 70%{box-shadow:0 0 0 18px rgba(45,212,191,0)} 100%{box-shadow:0 0 0 0 rgba(45,212,191,0)} }
    .coach { position: fixed; right: 94px; bottom: 82px; z-index: 2147483646; max-width: 248px;
      background:#0d1117; border:1px solid #2dd4bf; color:#e6edf3; padding:10px 26px 10px 14px; border-radius:13px;
      font-size:13px; font-weight:600; line-height:1.35; box-shadow:0 10px 30px rgba(0,0,0,.55);
      animation:xccoachin .45s cubic-bezier(.2,1.3,.5,1); cursor:pointer; }
    .coach small { display:block; font-weight:500; color:#9aa6b6; font-size:11px; margin-top:2px; }
    .coach::after { content:''; position:absolute; right:-8px; top:50%; transform:translateY(-50%);
      border:8px solid transparent; border-left-color:#2dd4bf; }
    .coach .cx { position:absolute; top:4px; right:5px; background:none; border:none; color:#9aa6b6; font-size:15px; line-height:1; cursor:pointer; padding:2px 5px; border-radius:4px; }
    .coach .cx:hover { color:#fff; }
    @keyframes xccoachin { from{opacity:0; transform:translateX(10px) scale(.96)} to{opacity:1; transform:none} }

    .panel {
      position: fixed; right: 20px; bottom: 142px; z-index: 2147483647;
      width: 410px; max-width: calc(100vw - 32px); max-height: min(82vh, calc(100vh - 156px)); overflow:hidden; display:flex; flex-direction:column;
      background:#0d1117; color:#e6edf3; border:1px solid #232a36; border-radius:18px;
      box-shadow: 0 24px 64px rgba(0,0,0,.7); font-size:13px;
    }
    .hd { padding:13px 15px; background:linear-gradient(135deg,#141a26,#1c1838); display:flex; align-items:center; gap:10px; border-bottom:1px solid #232a36; }
    .hd .logo { width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#2dd4bf,#8b5cf6);display:grid;place-items:center;flex:none;}
    .hd .logo svg{width:18px;height:18px}
    .hd h1 { font-size:15px; margin:0; font-weight:700; display:flex; align-items:center; gap:6px; }
    .vpill { font-size:9.5px; color:#7ee3c7; background:rgba(45,212,191,.12); border:1px solid rgba(45,212,191,.28); padding:1px 7px; border-radius:10px; font-weight:700; vertical-align:middle; }
    .hd .sub { font-size:10.5px; color:#9aa6b6; margin-top:1px;}
    .hd .x { margin-left:auto; background:none;border:none;color:#9aa6b6;font-size:20px;cursor:pointer;line-height:1;padding:4px 6px;border-radius:6px;}
    .hd .x:hover{color:#fff}

    .tabs{ display:flex; gap:2px; padding:6px 10px 0; background:#0d1117; border-bottom:1px solid #232a36;}
    .tabs button{ flex:1; background:none; border:none; color:#9aa6b6; padding:8px 5px; border-radius:8px 8px 0 0; cursor:pointer; font-size:11.5px; font-weight:700; border-bottom:2px solid transparent; transition:.12s;}
    .tabs button:hover{ color:#e6edf3;}
    .tabs button.on{ color:#fff; border-bottom-color:#2dd4bf;}
    .view{ display:none;} .view.on{ display:block;}

    .body { overflow-y:auto; overscroll-behavior:contain; padding:14px 15px; flex:1; }
    .body::-webkit-scrollbar{width:7px} .body::-webkit-scrollbar-thumb{background:#2a3240;border-radius:4px}

    /* Guided 3-step stepper */
    .stepper { display:flex; gap:6px; margin-bottom:13px; background:#0a0e15; border:1px solid #1e2633; border-radius:12px; padding:5px; }
    .stepper button { flex:1; background:none; border:none; color:#9aa6b6; padding:6px 6px; border-radius:8px; cursor:pointer; font-size:11px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:5px; transition:.12s; }
    .stepper button .num { width:17px; height:17px; border-radius:50%; background:#1b2230; color:#9aa6b6; display:grid; place-items:center; font-size:10px; font-weight:800; flex:none; }
    .stepper button.on { background:#182132; color:#fff; }
    .stepper button.on .num { background:#2dd4bf; color:#04201b; }
    .stepper button.done { color:#7ee3c7; }
    .stepper button.done .num { background:rgba(45,212,191,.2); color:#7ee3c7; }
    .step-pane { display:none; }
    .step-pane.on { display:block; }

    /* Live scanning banner */
    .scan-banner { display:flex; align-items:center; gap:10px; background:rgba(45,212,191,.1); border:1px solid rgba(45,212,191,.35); border-radius:12px; padding:10px 12px; margin-bottom:12px; }
    .spin { width:16px; height:16px; border:2.5px solid rgba(45,212,191,.25); border-top-color:#2dd4bf; border-radius:50%; animation:xcspin .75s linear infinite; flex:none; }
    @keyframes xcspin { to { transform: rotate(360deg); } }
    .scan-banner .st { flex:1; font-size:12px; font-weight:600; color:#e6edf3; }

    .trust { font-size:11px; color:#7ee3c7; background:rgba(45,212,191,.07); border:1px solid rgba(45,212,191,.2); padding:7px 10px; border-radius:9px; margin-bottom:11px; line-height:1.4; }
    .step-head { font-size:14.5px; font-weight:800; color:#fff; margin-bottom:3px; }
    .step-sub { font-size:11.5px; color:#9aa6b6; margin-bottom:11px; line-height:1.45; }

    /* Goal cards */
    .goals { display:grid; grid-template-columns:1fr; gap:7px; }
    .goal { text-align:left; background:#141a26; border:1px solid #263042; color:#e6edf3; border-radius:12px; padding:10px 12px; cursor:pointer; display:flex; align-items:center; gap:10px; transition:.14s; width:100%; }
    .goal:hover { border-color:#2dd4bf; background:#182131; transform:translateY(-1px); }
    .goal.danger { background:linear-gradient(135deg,rgba(239,68,68,.13),rgba(220,38,38,.05)); border-color:rgba(239,68,68,.35); }
    .goal.danger:hover { border-color:#ef4444; }
    .goal .gic { font-size:20px; flex:none; width:28px; text-align:center; }
    .goal .gtxt { flex:1; min-width:0; }
    .goal .gt { font-size:12.5px; font-weight:700; display:flex; align-items:center; gap:6px; }
    .goal .gd { font-size:11px; color:#9aa6b6; margin-top:2px; }
    .goal .gbadge { font-size:9.5px; padding:1px 6px; border-radius:10px; background:rgba(45,212,191,.16); color:#7ee3c7; font-weight:700; }
    .goal .garr { color:#9aa6b6; font-size:14px; flex:none; }

    .sec { margin-bottom:14px; }
    .sec > .lbl { font-size:11px; text-transform:uppercase; letter-spacing:.6px; color:#9aa6b6; font-weight:700; margin-bottom:8px; display:flex; align-items:center; gap:6px;}
    .sec > .lbl .n { background:#232a36;border-radius:10px;padding:1px 7px;font-size:10px;color:#cdd6e0;}
    .row { display:flex; gap:8px; margin-bottom:8px; }
    button.btn { flex:1; background:#1b2230; border:1px solid #2a3240; color:#e6edf3; padding:9px 11px; border-radius:10px; cursor:pointer; font-size:12px; font-weight:600; transition:.12s; }
    button.btn:hover{ background:#222b3b; border-color:#3a4658; }
    button.btn.primary{ background:linear-gradient(135deg,#2dd4bf,#14b8a6); border:none; color:#04201b; font-weight:700; }
    button.btn.primary:hover{ filter:brightness(1.08); }
    button.btn.danger{ background:linear-gradient(135deg,#dc2626,#b91c1c); border:none; color:#fff; font-weight:700; }
    button.btn.danger:hover{ filter:brightness(1.08); }
    button.btn.ghost{ background:transparent; }
    button.btn.sm{ padding:6px 9px; font-size:11px; border-radius:8px; }
    button.btn:disabled{ opacity:.45; cursor:not-allowed; }
    .seg{ display:flex; background:#161c28; border:1px solid #2a3240; border-radius:10px; padding:3px; gap:3px; }
    .seg button{ flex:1; background:none;border:none;color:#9aa6b6;padding:7px 5px;border-radius:7px;cursor:pointer;font-size:11px;font-weight:600;}
    .seg button.on{ background:#2a3346; color:#fff; }
    label.f{ display:block; font-size:11px; color:#9aa6b6; margin:8px 0 3px; }
    input[type=text],input[type=date],input[type=number],input[type=search],select{
      width:100%; background:#0a0e15; border:1px solid #2a3240; color:#e6edf3; border-radius:8px; padding:7.5px 9px; font-size:12px; }
    input:focus,select:focus{ border-color:#2dd4bf; }
    .field-err{ font-size:11px; color:#fca5a5; margin-top:4px; }
    .two{ display:flex; gap:8px;} .two>div{flex:1}
    .chk{ display:flex;align-items:center;gap:7px; font-size:12px; color:#cdd6e0; cursor:pointer; padding:4px 0;}
    .chk input{ accent-color:#2dd4bf; width:15px;height:15px; }
    .chips{ display:flex; flex-wrap:wrap; gap:5px; }
    .chip{ display:inline-flex;align-items:center;gap:4px; background:#161c28; border:1px solid #2a3240; border-radius:20px; padding:4.5px 9.5px; font-size:11px; cursor:pointer; user-select:none; color:#cdd6e0; font-weight:600; }
    .chip:hover{ border-color:#3a4658; color:#fff; }
    .chip.on{ background:rgba(45,212,191,.14); border-color:#2dd4bf; color:#7ee3c7;}

    .card{ background:#0a0e15; border:1px solid #232a36; border-radius:12px; padding:12px; margin-bottom:10px; }
    .card.safe{ border-color:rgba(45,212,191,.35); background:rgba(45,212,191,.06); }
    .card.warn{ border-color:rgba(240,198,116,.4); background:rgba(240,198,116,.06); }
    .card.err{ border-color:rgba(239,68,68,.45); background:rgba(239,68,68,.08); }
    .card .top{ display:flex; align-items:center; gap:10px;}
    .card .top h3{ font-size:13px; margin:0;} .card .top p{ font-size:11px; color:#9aa6b6; margin:2px 0 0; line-height:1.4; }

    .dropzone{ display:block; width:100%; border:1.5px dashed #334055; border-radius:11px; padding:13px 12px; text-align:center; background:#0a0e15; cursor:pointer; transition:.15s; margin-top:8px; color:#e6edf3; }
    .dropzone:hover,.dropzone.over{ border-color:#2dd4bf; background:rgba(45,212,191,.06); }
    .dropzone b{ color:#e6edf3; display:block; font-size:12px; margin-bottom:2px; }
    .dropzone small{ color:#9aa6b6; font-size:10.5px; }

    .adv-toggle{ width:100%; background:#111722; border:1px solid #232a36; color:#cdd6e0; font-size:11.5px; font-weight:700; cursor:pointer; display:flex; align-items:center; padding:8.5px 11px; border-radius:10px; }
    .adv-toggle:hover{ border-color:#3a4658; color:#fff;}
    .adv-toggle .chev{ margin-left:auto; transition:transform .15s ease; font-size:10px; color:#9aa6b6; }
    .adv-toggle.open .chev{ transform:rotate(90deg);}

    .summary-sentence { font-size:13px; font-weight:700; color:#fff; line-height:1.45; margin-bottom:7px; }
    .pills{ display:flex; flex-wrap:wrap; gap:5px; margin-bottom:8px; }
    .pill{ font-size:10px; padding:2px 7px; border-radius:10px; background:#161c28; border:1px solid #232a36; color:#9aa6b6; }
    .pill b{ color:#e6edf3; }
    .sample{ margin-top:7px; max-height:170px; overflow-y:auto; font-size:11.5px; color:#b4bfd0;}
    .srow{ display:flex; align-items:center; gap:6px; padding:5px 0; border-top:1px solid #1a2130; }
    .srow .stxt{ flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .sact{ background:#161c28; border:1px solid #2a3240; color:#cdd6e0; border-radius:6px; padding:2px 7px; font-size:10.5px; font-weight:600; cursor:pointer; text-decoration:none; flex:none; }
    .sact:hover{ border-color:#2dd4bf; color:#7ee3c7; }

    .prog { height:10px; background:#0a0e15; border-radius:6px; overflow:hidden; border:1px solid #2a3240; }
    .prog > i{ display:block; height:100%; background:linear-gradient(90deg,#2dd4bf,#8b5cf6); width:0%; transition:width .25s; }
    .stats{ display:flex; gap:6px; margin-top:8px; }
    .stat{ flex:1; background:#0a0e15; border:1px solid #2a3240; border-radius:8px; padding:7px 5px; text-align:center;}
    .stat b{ display:block; font-size:17px; color:#fff;} .stat small{ font-size:9px; color:#9aa6b6; text-transform:uppercase; letter-spacing:.4px;}
    .ratemeter{ font-size:10.5px; color:#7ee3c7; margin-top:6px; min-height:13px; }
    .run-headline { font-size:13.5px; font-weight:700; color:#fff; margin-bottom:8px; line-height:1.4; }
    .log{ margin-top:8px; max-height:120px; overflow-y:auto; font-size:10.5px; font-family:ui-monospace,Menlo,monospace; background:#0a0e15; border:1px solid #1f2734; border-radius:8px; padding:6px 8px; }
    .log div{ padding:2px 0; color:#9aa6b6;}
    .log .ok{color:#7ee3c7}.log .err{color:#fca5a5}.log .warn{color:#f0c674}
    .hint{ font-size:11px; color:#9aa6b6; line-height:1.5; }
    a.link{ color:#2dd4bf; text-decoration:none; font-weight:600; } a.link:hover{text-decoration:underline;}
    .hidden{ display:none !important; }

    .switch{ position:relative; display:inline-block; width:42px; height:24px; flex:none;}
    .switch input{ position:absolute; opacity:0; width:1px; height:1px; margin:0; }
    .switch .sl{ position:absolute; inset:0; background:#2a3240; border-radius:24px; transition:.2s; cursor:pointer;}
    .switch .sl:before{ content:''; position:absolute; width:18px; height:18px; left:3px; top:3px; background:#fff; border-radius:50%; transition:.2s;}
    .switch input:checked + .sl{ background:linear-gradient(135deg,#2dd4bf,#14b8a6);}
    .switch input:checked + .sl:before{ transform:translateX(18px);}
    .switch input:focus-visible + .sl{ outline:2px solid #2dd4bf; outline-offset:2px; }
    .statusdot{ display:inline-block; width:7px; height:7px; border-radius:50%; background:#3a4658; margin-right:5px; vertical-align:middle;}
    .statusdot.on{ background:#2dd4bf; box-shadow:0 0 6px #2dd4bf;}

    .dmlist{ max-height:220px; overflow-y:auto; border:1px solid #2a3240; border-radius:10px; margin-top:8px;}
    .dmrow{ display:flex; align-items:center; gap:8px; padding:8px 10px; border-bottom:1px solid #1a2130; font-size:12px; cursor:pointer;}
    .dmrow:last-child{ border-bottom:none;} .dmrow:hover{ background:#131a26;}
    .dmrow input{ accent-color:#2dd4bf; width:15px; height:15px;}
    .dmrow .nm{ flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .dmrow .dt{ font-size:10px; color:#9aa6b6;}

    .trow{ display:flex; gap:8px; padding:8px 10px; border-bottom:1px solid #1a2130; font-size:12px; align-items:flex-start;}
    .trow:last-child{ border-bottom:none;} .trow:hover{ background:#131a26;}
    .trow input{ accent-color:#2dd4bf; width:15px; height:15px; margin-top:2px; flex:none; cursor:pointer;}
    .trow .body{ flex:1; min-width:0;}
    .trow .txt{ color:#cdd6e0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; cursor:pointer;}
    .trow .why{ margin-top:4px; display:flex; flex-wrap:wrap; gap:4px; align-items:center;}
    .trow .why span{ font-size:9.5px; color:#9aa6b6; background:#161c28; border:1px solid #2a3240; border-radius:10px; padding:1px 6px;}
    .trow .why span.pii{ color:#fca5a5; border-color:rgba(239,68,68,.4); background:rgba(239,68,68,.12); }
    .sbadge{ flex:none; width:32px; height:32px; border-radius:9px; display:grid; place-items:center; font-weight:800; font-size:12px; color:#fff;}
    .ai-on #aiBadge{ background:rgba(139,92,246,.2); color:#c4b5fd; border:1px solid rgba(139,92,246,.4);}

    .diag{ margin-top:8px; background:#0a0e15; border:1px solid #232a36; border-radius:8px; padding:8px 10px; font-family:ui-monospace,Menlo,monospace; font-size:10px; color:#9aa6b6; white-space:pre-wrap; line-height:1.5; max-height:160px; overflow-y:auto; }
    .faq dt{ font-size:12px; font-weight:700; color:#e6edf3; margin-top:9px; }
    .faq dd{ font-size:11px; color:#9aa6b6; margin:2px 0 0; line-height:1.5; }

    /* Inline confirmation modal inside panel */
    .modal-bg { position:absolute; inset:0; background:rgba(5,8,13,.78); backdrop-filter:blur(3px); display:grid; place-items:center; padding:18px; z-index:20; }
    .modal-box { width:100%; background:#111722; border:1px solid #2f3a4e; border-radius:14px; padding:16px; box-shadow:0 20px 50px rgba(0,0,0,.7); }
    .modal-box h3 { font-size:14.5px; margin:0 0 6px; color:#fff; }
    .modal-box p { font-size:12px; color:#b4bfd0; margin:0 0 10px; line-height:1.5; }
    .modal-tip { font-size:11px; color:#7ee3c7; background:rgba(45,212,191,.09); border:1px solid rgba(45,212,191,.25); padding:7px 9px; border-radius:8px; margin-bottom:12px; line-height:1.45; }

    #toast{ position:absolute; left:12px; right:12px; top:102px; display:flex; flex-direction:column; gap:6px; pointer-events:none; z-index:15;}
    .toast-item{ display:flex; align-items:center; justify-content:space-between; gap:8px; background:#1b2230; border:1px solid #2a3240; color:#e6edf3; border-radius:10px; padding:9px 12px; font-size:11.5px; opacity:0; transform:translateY(-6px); transition:.25s; box-shadow:0 8px 20px rgba(0,0,0,.55); pointer-events:auto; }
    .toast-item.show{ opacity:1; transform:none;}
    .toast-item.ok{ border-color:rgba(45,212,191,.5);} .toast-item.warn{ border-color:rgba(240,198,116,.5);} .toast-item.err{ border-color:rgba(239,68,68,.5);}
    .toast-act{ background:rgba(45,212,191,.16); border:1px solid rgba(45,212,191,.4); color:#7ee3c7; border-radius:6px; padding:2px 8px; font-size:11px; font-weight:700; cursor:pointer; flex:none; }
    .confetti{ position:fixed; inset:0; pointer-events:none; z-index:2147483647; overflow:hidden;}
    .confetti i{ position:absolute; top:-12px; width:9px; height:14px; border-radius:2px; animation:xcfall 2.6s linear forwards;}
    @keyframes xcfall{ to{ transform:translateY(106vh) rotate(680deg); opacity:.15;} }
    @media (prefers-reduced-motion: reduce) {
      .fab, .fab::after, .coach, .spin, .toast-item, .confetti i { animation:none !important; transition:none !important; }
    }
  `;

  const FAB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12l4 4L19 6" stroke="white" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const MARK_SVG = `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12l4 4L19 6" stroke="#04201b" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const GOAL_CARDS_HTML = GOALS.map((g) => `
    <button type="button" class="goal${g.danger ? ' danger' : ''}" data-goal="${g.id}">
      <span class="gic" aria-hidden="true">${g.icon}</span>
      <span class="gtxt">
        <span class="gt">${escapeHtml(g.title)}${g.badge ? `<span class="gbadge">${escapeHtml(g.badge)}</span>` : ''}</span>
        <span class="gd">${escapeHtml(g.desc)}</span>
      </span>
      <span class="garr" aria-hidden="true">›</span>
    </button>
  `).join('');

  const PANEL_HTML = `
    <div class="hd">
      <div class="logo">${MARK_SVG}</div>
      <div>
        <h1>XtraClean <span class="vpill">v${VERSION}</span></h1>
        <div class="sub" id="acct">Detecting your X account…</div>
      </div>
      <button type="button" class="x" id="close" title="Close (Esc)" aria-label="Close XtraClean panel">×</button>
    </div>
    <div class="tabs" id="tabs" role="tablist" aria-label="XtraClean sections">
      <button type="button" role="tab" aria-selected="true" aria-controls="view-clean" data-view="clean" class="on">Clean</button>
      <button type="button" role="tab" aria-selected="false" aria-controls="view-triage" data-view="triage">Privacy</button>
      <button type="button" role="tab" aria-selected="false" aria-controls="view-auto" data-view="auto">Auto</button>
      <button type="button" role="tab" aria-selected="false" aria-controls="view-dm" data-view="dm">DMs</button>
      <button type="button" role="tab" aria-selected="false" aria-controls="view-fp" data-view="fp">More</button>
    </div>
    <div class="body">
      <div class="scan-banner hidden" id="scanBanner" role="status" aria-live="polite">
        <div class="spin" aria-hidden="true"></div>
        <div class="st" id="scanText">Collecting your posts…</div>
        <button type="button" class="btn sm ghost" id="stopScanBtn" style="flex:0 0 auto;">Stop</button>
      </div>

      <!-- ============================ CLEAN VIEW (GUIDED 3-STEP) ============================ -->
      <div class="view on" id="view-clean" role="tabpanel">
        <div class="stepper" id="stepper" aria-label="Cleanup steps">
          <button type="button" data-step="1" class="on"><span class="num">1</span>Pick goal</button>
          <button type="button" data-step="2"><span class="num">2</span>Review</button>
          <button type="button" data-step="3"><span class="num">3</span>Clean</button>
        </div>

        <!-- STEP 1: PICK GOAL -->
        <div class="step-pane on" id="step-1">
          <div class="trust">🔒 100% private in your browser · <b>Nothing deletes until Step 3</b> — you’ll always preview &amp; back up first.</div>
          <div class="step-head">What would you like to clean?</div>
          <div class="step-sub">Tap any goal below — XtraClean automatically opens the right X page and gathers your posts for review.</div>
          <div class="goals" id="goalCards">${GOAL_CARDS_HTML}</div>

          <div style="margin-top:12px;">
            <button type="button" class="adv-toggle" id="archiveToggle" aria-expanded="false">📦 Have 3,200+ posts? Import your X Archive<span class="chev" aria-hidden="true">▸</span></button>
            <div id="archiveDrawer" class="hidden" style="margin-top:8px;">
              <div class="card">
                <div class="hint" style="margin-bottom:8px;">
                  <b>Why use an archive?</b> X only lets you scroll back ~3,200 posts on your profile. Your official X data download reaches <b>every post you ever made</b>.<br>
                  1. <a class="link" href="https://x.com/settings/download_your_data" target="_blank" rel="noopener">Open X Archive Settings ↗</a> and request your data.<br>
                  2. When X emails your <b>.zip</b> file, drop it right below (no unzipping needed!).
                </div>
                <button type="button" class="dropzone" id="dropzone">
                  <b>Drop or choose your X archive .zip, tweets.js, like.js, or backup .json</b>
                  <small>Handles multi-GB archives without freezing Chrome</small>
                </button>
                <input type="file" id="fileInput" multiple accept=".zip,.js,.json,application/javascript,application/zip,application/json" class="hidden" />
              </div>
            </div>
          </div>
          <div class="hint" id="poolLine" style="margin-top:9px;"></div>
        </div>

        <!-- STEP 2: REVIEW & BACK UP -->
        <div class="step-pane" id="step-2">
          <div class="card">
            <div class="summary-sentence" id="selectionSentence">Nothing scanned yet — pick a goal in Step 1 first.</div>
            <div class="pills" id="matchPills"></div>
            <input type="search" id="previewSearch" aria-label="Search matched items" placeholder="Search these items or click Keep on anything to save it…">
            <div class="sample" id="sample"></div>
          </div>

          <div class="card safe" id="backupCard">
            <div class="top">
              <div style="flex:1">
                <h3 id="backupTitle">🛡️ Save a copy before deleting (recommended)</h3>
                <p id="backupSub">Downloads a searchable offline backup of all collected items to your computer.</p>
              </div>
            </div>
            <div class="row" style="margin-top:9px;margin-bottom:0;">
              <button type="button" class="btn primary sm" id="archiveBtn">⤓ Save offline backup (.html)</button>
              <button type="button" class="btn sm" id="csvBtn" style="flex:0 0 auto;" title="Export all collected items as Excel / Google Sheets CSV">CSV</button>
              <button type="button" class="btn sm" id="backupBtn" style="flex:0 0 auto;" title="Export all collected items as re-importable JSON">JSON</button>
            </div>
          </div>

          <div class="sec" style="margin-top:10px;">
            <button type="button" class="adv-toggle" id="advToggle" aria-expanded="false">🎛️ Fine-tune what’s included<span class="chev" aria-hidden="true">▸</span></button>
            <div id="advBody" class="hidden" style="margin-top:8px;">
              <div class="card">
                <div class="f" style="font-size:11px;color:#9aa6b6;margin:0 0 3px;">Item types</div>
                <div class="chips" id="typeChips">
                  <button type="button" class="chip on" aria-pressed="true" data-type="post">Posts</button>
                  <button type="button" class="chip on" aria-pressed="true" data-type="reply">Replies</button>
                  <button type="button" class="chip on" aria-pressed="true" data-type="repost">Reposts</button>
                  <button type="button" class="chip on" aria-pressed="true" data-type="quote">Quotes</button>
                  <button type="button" class="chip on" aria-pressed="true" data-kind="like">Likes</button>
                </div>
                <div class="f" style="font-size:11px;color:#9aa6b6;margin:8px 0 3px;">Quick age filter</div>
                <div class="chips" id="quickAge">
                  <button type="button" class="chip" aria-pressed="false" data-age="all">All dates</button>
                  <button type="button" class="chip" aria-pressed="false" data-age="30">30+ days old</button>
                  <button type="button" class="chip" aria-pressed="false" data-age="90">90+ days old</button>
                  <button type="button" class="chip" aria-pressed="false" data-age="365">1+ year old</button>
                </div>
                <div class="two" style="margin-top:6px;">
                  <div><label class="f" for="dateFrom">From date</label><input type="date" id="dateFrom"></div>
                  <div><label class="f" for="dateTo">To date</label><input type="date" id="dateTo"></div>
                </div>
                <label class="f" for="excludeKeyword">Keep posts containing these words <span style="color:#9aa6b6">(comma-sep)</span></label>
                <input type="search" id="excludeKeyword" placeholder="e.g. portfolio, launch, wedding">
                <label class="f" for="keyword">Only delete posts containing <span style="color:#9aa6b6">(optional)</span></label>
                <input type="search" id="keyword" placeholder="word, phrase, or @handle">
                <div class="field-err hidden" id="regexErr" role="alert"></div>
                <label class="chk" style="margin-top:3px;"><input type="checkbox" id="useRegex"> Use regular expression</label>
                <div class="two" style="margin-top:4px;">
                  <div><label class="f" for="keepAbove">Keep posts with ≥ likes</label><input type="number" id="keepAbove" placeholder="e.g. 50" min="0"></div>
                  <div>
                    <label class="f" for="mediaFilter">Media</label>
                    <select id="mediaFilter">
                      <option value="all">All</option>
                      <option value="only">Photos/videos only</option>
                      <option value="none">Text only</option>
                    </select>
                  </div>
                </div>
                <label class="chk" style="margin-top:6px;"><input type="checkbox" id="protectPinned" checked> Always keep my pinned post</label>
                <label class="f" for="protectIds">Protected post IDs <span style="color:#9aa6b6">(never deleted)</span></label>
                <input type="text" id="protectIds" placeholder="Added automatically when you click Keep">
              </div>
            </div>
          </div>

          <div class="row" style="margin-top:10px;">
            <button type="button" class="btn primary" id="toStep3Btn">Continue to clean →</button>
          </div>
          <div class="row" style="margin-bottom:0;">
            <button type="button" class="btn sm" id="quickDryRunBtn">🧪 Safe test first (Dry Run)</button>
            <button type="button" class="btn sm ghost" id="rescanBtn" style="flex:0 0 auto;">⟳ Re-scan</button>
            <button type="button" class="btn sm ghost" id="backTo1Btn" style="flex:0 0 auto;">← Goals</button>
          </div>
        </div>

        <!-- STEP 3: CLEAN -->
        <div class="step-pane" id="step-3">
          <!-- Plain-English Error Recovery Card (visible in both idle and active/paused/done states!) -->
          <div class="card err hidden" id="errCard" role="alert">
            <div class="top"><div style="flex:1"><h3 id="errTitle"></h3><p id="errBody"></p></div></div>
            <button type="button" class="btn primary sm hidden" id="errActionBtn" style="margin-top:8px;width:100%;"></button>
            <div class="row hidden" id="errRecoveryRow" style="margin-top:7px;margin-bottom:0;">
              <button type="button" class="btn sm ghost" id="errBackBtn">← Back to review</button>
              <button type="button" class="btn sm" id="errRetryBtn">⟳ Try again</button>
            </div>
          </div>

          <!-- Pre-run confirmation card -->
          <div id="preRunCard">
            <div class="card">
              <div class="step-head" style="margin-bottom:4px;">Final check</div>
              <div class="hint" id="step3Summary" style="color:#cdd6e0;">Nothing selected yet.</div>
              <div class="hint" id="step3BackupNote" style="margin-top:6px;"></div>
            </div>
            <div class="card">
              <label class="f" for="delay" style="margin-top:0;">Cleaning speed</label>
              <div class="seg" id="speedSeg" style="margin-bottom:6px;">
                <button type="button" data-speed="stealth">🐢 Gentle</button>
                <button type="button" data-speed="safe" class="on">🛡️ Balanced</button>
                <button type="button" data-speed="fast">⚡ Fast</button>
                <button type="button" data-speed="custom">⚙️ Custom</button>
              </div>
              <div id="customDelayBox" style="display:none; gap:8px; margin-bottom:6px;">
                <label class="f" for="customMin" style="margin:0;">Min seconds <input type="number" id="customMin" min="0.3" max="60" step="0.1" value="4" style="width:70px;"></label>
                <label class="f" for="customMax" style="margin:0;">Max seconds <input type="number" id="customMax" min="0.3" max="60" step="0.1" value="9" style="width:70px;"></label>
              </div>
              <div class="hint" id="customDelayErr" role="alert" style="color:#f87171; display:none;"></div>
              <div class="hint" id="delayVal">1.2s (random 0.7–1.7s) · Automatically slows down if X rate limits you.</div>
              <input type="range" id="delay" min="300" max="4000" step="100" value="1200" style="width:100%; accent-color:#2dd4bf; margin-top:6px;">
              <label class="chk" style="margin-top:6px;"><input type="checkbox" id="dryRun"> 🧪 Safe test mode (simulate without deleting)</label>
            </div>
            <div class="row">
              <button type="button" class="btn danger" id="startBtn">Permanently delete</button>
            </div>
            <div class="row" style="margin-bottom:0;">
              <button type="button" class="btn sm ghost" id="backTo2Btn">← Back to review</button>
            </div>
          </div>

          <!-- Active / Paused / Done card -->
          <div id="activeRunCard" class="hidden">
            <div class="card">
              <div class="run-headline" id="runHeadline" aria-live="polite">Cleaning your X…</div>
              <div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="progWrap"><i id="bar"></i></div>
              <div class="stats">
                <div class="stat"><b id="sDone">0</b><small id="sDoneLbl">Removed</small></div>
                <div class="stat"><b id="sLeft">0</b><small>Left</small></div>
                <div class="stat"><b id="sFail">0</b><small>Failed</small></div>
                <div class="stat"><b id="sEta">–</b><small>Time left</small></div>
              </div>
              <div class="hint hidden" id="skippedNote" style="margin-top:6px;"></div>
              <div class="ratemeter" id="rateMeter"></div>
            </div>

            <!-- Controls while running or paused -->
            <div id="runControls">
              <div class="row">
                <button type="button" class="btn primary" id="pauseBtn">Pause (save progress)</button>
                <button type="button" class="btn ghost" id="stopBtn" style="flex:0 0 auto;">Cancel</button>
              </div>
              <div class="hint" id="pauseTip" style="text-align:center;margin-bottom:10px;">Tip: Click <b>Pause</b> if you want to close Chrome or restart your PC and continue later.</div>
            </div>

            <!-- Completion card -->
            <div id="doneCard" class="card safe hidden">
              <div class="top"><div style="flex:1"><h3 id="doneTitle">🎉 All done!</h3><p id="doneSub"></p></div></div>
              <div class="row" style="margin-top:10px;margin-bottom:6px;">
                <button type="button" class="btn primary sm" id="nextStepBtn">Now clean your Likes →</button>
              </div>
              <div class="row" style="margin-bottom:0;">
                <button type="button" class="btn sm" id="doneReceiptBtn">⤓ Save receipt</button>
                <button type="button" class="btn sm ghost" id="startOverBtn">Clean something else</button>
              </div>
            </div>

            <button type="button" class="adv-toggle" id="logToggle" aria-expanded="false" style="margin-top:6px;">Technical log <span class="n" id="logCount" style="margin-left:6px;background:#232a36;padding:1px 6px;border-radius:10px;font-size:10px;">0</span><span class="chev" aria-hidden="true">▸</span></button>
            <div class="log hidden" id="log"></div>
          </div>
        </div>
      </div>

      <!-- ============================ PRIVACY / TRIAGE VIEW ============================ -->
      <div class="view" id="view-triage" role="tabpanel">
        <div class="sec">
          <div class="step-head">Privacy &amp; Regret Scanner <span class="vpill" id="aiBadge" style="margin-left:4px;">on-device</span></div>
          <div class="step-sub">Automatically finds leaked emails, phone numbers, API keys, profanity, and risky old posts so you can review &amp; delete only the ones you want gone.</div>
          <div class="card err hidden" id="piiAlert" role="alert"></div>
          <div class="row">
            <button type="button" class="btn primary" id="triageRun">🔍 Scan &amp; check my posts</button>
            <button type="button" class="btn" id="triageAI" style="flex:0 0 auto;" title="Refine top 50 with Chrome's on-device AI">🧠 AI</button>
          </div>
          <div class="chips" id="triageCats" style="margin-top:6px;">
            <button type="button" class="chip on" aria-pressed="true" data-cat="all">All</button>
            <button type="button" class="chip" aria-pressed="false" data-cat="privacy">🔐 Privacy/PII</button>
            <button type="button" class="chip" aria-pressed="false" data-cat="profanity">Profanity</button>
            <button type="button" class="chip" aria-pressed="false" data-cat="hostile">Hostile</button>
            <button type="button" class="chip" aria-pressed="false" data-cat="political">Political</button>
            <button type="button" class="chip" aria-pressed="false" data-cat="risky">Risky</button>
            <button type="button" class="chip" aria-pressed="false" data-cat="spam">Promo</button>
          </div>
          <div class="two" style="margin-top:6px;align-items:center;">
            <div><label class="f" for="thresh">Risk level ≥ <b id="thVal">20</b></label>
              <input type="range" id="thresh" min="10" max="90" step="5" value="20" style="width:100%;accent-color:#2dd4bf;"></div>
            <div style="display:flex;gap:5px;justify-content:flex-end;padding-top:14px;">
              <button type="button" class="btn sm" id="triageAll" style="flex:0 0 auto;">Select all</button>
              <button type="button" class="btn sm ghost" id="triageNone" style="flex:0 0 auto;">Clear</button>
            </div>
          </div>
          <div id="triageList" class="dmlist" style="max-height:280px;"><div class="hint" style="padding:12px;">Click <b>Scan &amp; check my posts</b> above — we’ll automatically collect your posts and highlight anything risky.</div></div>
          <button type="button" class="btn danger" id="triageDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div>

      <!-- ============================ AUTO-CLEAN VIEW ============================ -->
      <div class="view" id="view-auto" role="tabpanel">
        <div class="sec">
          <div class="step-head">Auto-Clean (Set &amp; Forget)</div>
          <div class="step-sub">Automatically sweeps old posts whenever you visit your X profile, so your history stays clean without effort.</div>
          <div class="card">
            <div class="top">
              <div style="flex:1">
                <h3>Keep my X clean automatically</h3>
                <p id="acStatus"><span class="statusdot"></span>Off</p>
              </div>
              <label class="switch"><input type="checkbox" id="acEnabled" aria-label="Enable Auto-Clean"><span class="sl"></span></label>
            </div>
            <div class="f" style="font-size:11px;color:#9aa6b6;margin:10px 0 3px;">Delete anything older than</div>
            <div class="chips" id="acAge">
              <button type="button" class="chip" aria-pressed="false" data-days="1">24 hours</button>
              <button type="button" class="chip" aria-pressed="false" data-days="7">7 days</button>
              <button type="button" class="chip on" aria-pressed="true" data-days="30">30 days</button>
              <button type="button" class="chip" aria-pressed="false" data-days="90">90 days</button>
              <button type="button" class="chip" aria-pressed="false" data-days="365">1 year</button>
            </div>
            <div class="f" style="font-size:11px;color:#9aa6b6;margin:8px 0 3px;">What to include</div>
            <div class="chips" id="acTypes">
              <button type="button" class="chip on" aria-pressed="true" data-ac="posts">Posts</button>
              <button type="button" class="chip on" aria-pressed="true" data-ac="replies">Replies</button>
              <button type="button" class="chip on" aria-pressed="true" data-ac="reposts">Reposts</button>
              <button type="button" class="chip" aria-pressed="false" data-ac="likes">Likes</button>
            </div>
            <div class="two" style="margin-top:8px;">
              <div><label class="f" for="acKeepAbove">Keep posts with ≥ likes</label><input type="number" id="acKeepAbove" min="0" placeholder="e.g. 50"></div>
              <div><label class="f" for="acEvery">Sweep at most every</label>
                <select id="acEvery">
                  <option value="6">6 hours</option>
                  <option value="24">24 hours</option>
                  <option value="168">Weekly</option>
                </select>
              </div>
            </div>
            <button type="button" class="btn primary" id="acRunNow" style="margin-top:12px;width:100%;">Run a sweep right now</button>
          </div>
          <div class="hint" id="acLast"></div>
        </div>
      </div>

      <!-- ============================ DM VIEW ============================ -->
      <div class="view" id="view-dm" role="tabpanel">
        <div class="sec">
          <div class="step-head">Clean Direct Messages <span class="vpill" id="dmCount" style="margin-left:4px;">0</span></div>
          <div class="step-sub">Scans both your main inbox and message requests. Deletes selected chats for you (the other person keeps their copy).</div>
          <div class="row">
            <button type="button" class="btn primary" id="dmScanBtn">⟳ Scan my inbox</button>
            <button type="button" class="btn ghost" id="dmStopBtn" style="flex:0 0 auto;">Stop</button>
          </div>
          <div class="two" style="margin-bottom:7px;">
            <input type="search" id="dmSearch" aria-label="Search DM conversations" placeholder="Search @handle or group…">
            <select id="dmTypeFilter" aria-label="Filter DM conversation type" style="max-width:110px;">
              <option value="all">All chats</option>
              <option value="ONE_TO_ONE">1:1 only</option>
              <option value="GROUP_DM">Groups</option>
            </select>
          </div>
          <div class="chips" id="dmAgeChips" style="margin-bottom:8px;">
            <button type="button" class="chip on" aria-pressed="true" data-dmage="0">All dates</button>
            <button type="button" class="chip" aria-pressed="false" data-dmage="30">Older than 30d</button>
            <button type="button" class="chip" aria-pressed="false" data-dmage="365">Older than 1y</button>
          </div>
          <div class="row">
            <button type="button" class="btn sm" id="dmAll">Select shown</button>
            <button type="button" class="btn sm" id="dmNone">Clear selection</button>
          </div>
          <div class="prog hidden" id="dmProgWrap" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" style="margin-bottom:6px;"><i id="dmBar"></i></div>
          <div class="dmlist" id="dmList"><div class="hint" style="padding:12px;">1. Click <b>Scan my inbox</b> above.<br>2. Tick the chats you want removed (or click <b>Select shown</b>).<br>3. Click <b>Delete selected</b>.</div></div>
          <button type="button" class="btn danger" id="dmDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div>

      <!-- ============================ MORE / HELP / DIAGNOSTICS VIEW ============================ -->
      <div class="view" id="view-fp" role="tabpanel">
        <div class="sec">
          <div class="step-head">More Cleanup Tools</div>
          <div class="step-sub">Clear bookmarks, mutes, and blocks in one click — 100% locally in your browser.</div>
          <button type="button" class="btn" id="fpBookmarks" style="width:100%;margin-bottom:7px;">🔖 Clear all bookmarks</button>
          <button type="button" class="btn" id="fpMutes" style="width:100%;margin-bottom:7px;">🔇 Unmute everyone</button>
          <button type="button" class="btn" id="fpBlocks" style="width:100%;margin-bottom:7px;">🚫 Unblock everyone</button>
          <div class="row" style="justify-content:space-between;align-items:center;">
            <div class="hint" id="fpStatus" aria-live="polite"></div>
            <button type="button" class="btn ghost sm" id="fpStop" style="flex:0 0 auto;">Stop</button>
          </div>
        </div>

        <div class="sec">
          <button type="button" class="adv-toggle" id="faqToggle" aria-expanded="false">❓ Quick Help &amp; FAQ<span class="chev" aria-hidden="true">▸</span></button>
          <div id="faqBody" class="hidden" style="margin-top:8px;">
            <div class="card">
              <dl class="faq">
                <dt>Can I close Chrome or restart my PC during a big cleanup?</dt>
                <dd>Yes! Click <b>Pause</b> before closing. Next time you open X, XtraClean pops up right where you left off. Even if you re-import your archive later, it automatically skips everything already deleted.</dd>
                <dt>Why do unliked posts still show up on my Likes page?</dt>
                <dd>X caches your Likes page for a while after unliking. The unlikes are already removed on X’s servers — refreshing later confirms they’re gone.</dd>
                <dt>How do I delete more than 3,200 posts?</dt>
                <dd>Request your official X archive (Step 1 → “Import your X Archive”), then drop the downloaded <b>.zip</b> directly into XtraClean — no unzipping needed.</dd>
                <dt>Is my data ever uploaded anywhere?</dt>
                <dd>Never. There is no XtraClean server and zero external network requests. Everything runs inside your browser tab using your own logged-in X session.</dd>
              </dl>
            </div>
          </div>
        </div>

        <div class="sec">
          <button type="button" class="adv-toggle" id="diagToggle" aria-expanded="false">🩺 Troubleshooting &amp; Settings Backup<span class="chev" aria-hidden="true">▸</span></button>
          <div id="diagBody" class="hidden" style="margin-top:8px;">
            <div class="card">
              <div class="row">
                <button type="button" class="btn sm" id="diagRun">Check health</button>
                <button type="button" class="btn sm" id="diagRefresh">⟳ Refresh X IDs</button>
                <button type="button" class="btn sm ghost" id="diagExport" style="flex:0 0 auto;">Export</button>
              </div>
              <div class="diag" id="diagOut">Click “Check health” to check your X session &amp; endpoints.</div>
              <div class="row" style="margin-top:10px;margin-bottom:0;">
                <button type="button" class="btn sm" id="fpReport">⤓ Wipe receipt</button>
                <button type="button" class="btn sm" id="expSettings">⤓ Export rules</button>
                <button type="button" class="btn sm" id="impSettingsBtn">⤒ Import rules</button>
              </div>
              <input type="file" id="impSettingsFile" accept=".json,application/json" class="hidden" />
            </div>
          </div>
        </div>
      </div>

      <div class="hint" style="text-align:center;margin-top:6px;">XtraClean v${VERSION} · 100% private · Press Alt+Shift+X anytime</div>
    </div>

    <!-- Accessible inline confirmation modal (replaces browser confirm()) -->
    <div class="modal-bg hidden" id="xcModal" role="alertdialog" aria-modal="true" aria-labelledby="mTitle" aria-describedby="mBody">
      <div class="modal-box">
        <h3 id="mTitle">Confirm</h3>
        <p id="mBody"></p>
        <div class="modal-tip hidden" id="mTip"></div>
        <div class="row" style="margin-bottom:0;">
          <button type="button" class="btn ghost" id="mCancel">Cancel</button>
          <button type="button" class="btn danger" id="mOk">Confirm</button>
        </div>
      </div>
    </div>
  `;

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'xtraclean-root';
    root = host.attachShadow({ mode: window.__XTRACLEAN_OPEN_SHADOW__ ? 'open' : 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'fab';
    fab.title = 'XtraClean — bulk-delete your X activity (Alt+Shift+X)';
    fab.innerHTML = FAB_ICON_SVG + '<span class="fab-badge" id="fabBadge"></span>';
    fab.setAttribute('aria-label', 'Open XtraClean');
    fab.onclick = togglePanel;
    root.appendChild(fab);

    const coach = document.createElement('div');
    coach.className = 'coach hidden';
    coach.innerHTML = '<button type="button" class="cx" aria-label="Dismiss tip">×</button>👋 Clean your X in 3 easy steps<small>Click here — always previews before deleting</small>';
    coach.onclick = () => { markFabSeen(); openPanel(); };
    const cx = coach.querySelector('.cx');
    if (cx) cx.onclick = (e) => { e.stopPropagation(); markFabSeen(); };
    root.appendChild(coach);

    const panel = document.createElement('div');
    panel.className = 'panel hidden';
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'XtraClean');
    panel.innerHTML = PANEL_HTML;
    root.appendChild(panel);
    document.documentElement.appendChild(host);

    wireEvents();
    syncSettingsToUI();
    renderStepper();
    renderPool();
    renderRun();
  }

  function wireAccordion(toggleId, bodyId) {
    const t = $('#' + toggleId, root);
    const b = $('#' + bodyId, root);
    if (!t || !b) return;
    t.onclick = () => {
      const open = !b.classList.toggle('hidden');
      t.classList.toggle('open', open);
      t.setAttribute('aria-expanded', String(open));
    };
  }

  function setChipGroupActive(selector, activeEl) {
    if (!root) return;
    root.querySelectorAll(selector).forEach((x) => {
      const on = x === activeEl;
      x.classList.toggle('on', on);
      x.setAttribute('aria-pressed', String(on));
    });
  }

  function wireEvents() {
    $('#close', root).onclick = togglePanel;
    $('#stopScanBtn', root).onclick = () => { State.abort = true; };

    root.querySelectorAll('#tabs button').forEach((b) => { b.onclick = () => switchView(b.dataset.view); });
    root.querySelectorAll('#stepper button').forEach((b) => { b.onclick = () => goToStep(parseInt(b.dataset.step, 10)); });
    root.querySelectorAll('#goalCards button[data-goal]').forEach((b) => { b.onclick = () => startGoal(b.dataset.goal); });

    wireAccordion('archiveToggle', 'archiveDrawer');
    wireAccordion('advToggle', 'advBody');
    wireAccordion('logToggle', 'log');
    wireAccordion('faqToggle', 'faqBody');
    wireAccordion('diagToggle', 'diagBody');

    // Drag-and-drop archive dropzone
    const dz = $('#dropzone', root);
    const fi = $('#fileInput', root);
    dz.onclick = () => fi.click();
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('over'); };
    dz.ondragleave = () => dz.classList.remove('over');
    dz.ondrop = async (e) => {
      e.preventDefault();
      dz.classList.remove('over');
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) await importArchiveFiles(files);
    };
    fi.onchange = async (e) => {
      const files = [...(e.target.files || [])];
      if (files.length) await importArchiveFiles(files);
      e.target.value = '';
    };

    // Quick age filter chips inside Step 2
    root.querySelectorAll('#quickAge .chip').forEach((c) => {
      c.onclick = () => {
        if (isJobLocked()) { toast('Finish or cancel your active job before changing filters.', 'warn'); return; }
        setChipGroupActive('#quickAge .chip', c);
        const val = c.dataset.age;
        Settings.dateFrom = '';
        Settings.dateTo = val === 'all' ? '' : cutoffDate(parseInt(val, 10));
        const df = $('#dateFrom', root); if (df) df.value = '';
        const dt = $('#dateTo', root); if (dt) dt.value = Settings.dateTo;
        saveSettingsOnly();
        applyFilters();
      };
    });

    root.querySelectorAll('#typeChips .chip').forEach((c) => {
      c.onclick = () => {
        if (isJobLocked()) { toast('Finish or cancel your active job before changing filters.', 'warn'); return; }
        const on = c.classList.toggle('on');
        c.setAttribute('aria-pressed', String(on));
        if (c.dataset.type) Settings.types[c.dataset.type] = on;
        if (c.dataset.kind === 'like') Settings.deleteLikes = on;
        Settings.deleteTweets = Object.values(Settings.types).some(Boolean);
        saveSettingsOnly();
        scheduleFilterUpdate();
      };
    });

    const bind = (id, key, ev = 'input', transform = (v) => v) => {
      const el = $('#' + id, root);
      if (!el) return;
      el.addEventListener(ev, () => {
        Settings[key] = transform(el.type === 'checkbox' ? el.checked : el.value);
        if (key === 'dateFrom' || key === 'dateTo') syncQuickAgeChips();
        saveSettingsOnly();
        scheduleFilterUpdate();
      });
    };
    bind('dateFrom', 'dateFrom', 'change');
    bind('dateTo', 'dateTo', 'change');
    bind('keyword', 'keyword');
    bind('excludeKeyword', 'excludeKeyword');
    bind('useRegex', 'useRegex', 'change');
    bind('keepAbove', 'keepAboveLikes');
    bind('mediaFilter', 'mediaFilter', 'change');
    bind('protectPinned', 'protectPinned', 'change');
    bind('protectIds', 'protectIds');

    $('#previewSearch', root).addEventListener('input', (e) => {
      State.previewSearch = e.target.value;
      renderPreview(State._matchedItems || []);
    });

    const markBackedUp = () => {
      State.backedUp = true;
      const t = $('#backupTitle', root);
      const s = $('#backupSub', root);
      if (t) t.textContent = '✓ Backup saved to your computer';
      if (s) s.textContent = 'You can safely continue to Step 3 whenever you’re ready.';
      renderStep3Summary();
    };

    const backupSourceItems = () => (State.items.length ? State.items : (State._matchedItems || []));

    $('#archiveBtn', root).onclick = () => {
      const items = backupSourceItems();
      if (!items.length) { toast('Nothing to back up yet.', 'warn'); return; }
      const h = State.handle || 'you';
      downloadFile(buildArchiveHTML(h, items), `xtraclean-archive-${h}-${Date.now()}.html`, 'text/html');
      markBackedUp();
      toast(`Saved searchable HTML backup (${fmt(items.length)} items).`, 'ok');
    };
    $('#csvBtn', root).onclick = () => {
      const items = backupSourceItems();
      if (!items.length) { toast('Nothing to export yet.', 'warn'); return; }
      const h = State.handle || 'x';
      downloadFile(buildCsvBackup(State.handle, items), `xtraclean-export-${h}-${Date.now()}.csv`, 'text/csv;charset=utf-8');
      markBackedUp();
      toast(`Exported ${fmt(items.length)} item(s) to CSV.`, 'ok');
    };
    $('#backupBtn', root).onclick = () => {
      const items = backupSourceItems();
      if (!items.length) { toast('Nothing to back up yet.', 'warn'); return; }
      const h = State.handle || 'x';
      downloadFile(buildJsonBackup(State.handle, items), `xtraclean-backup-${h}-${Date.now()}.json`, 'application/json');
      markBackedUp();
      toast(`Saved JSON backup (${fmt(items.length)} items).`, 'ok');
    };

    // Step navigation buttons
    $('#toStep3Btn', root).onclick = () => {
      if (State.status === 'done') State.status = 'idle';
      const matched = applyFilters();
      if (!matched.length) { toast('0 items selected — adjust filters or scan a page first.', 'warn'); return; }
      goToStep(3);
    };
    $('#quickDryRunBtn', root).onclick = () => {
      if (isJobLocked()) { toast('Finish or cancel your active job first.', 'warn'); return; }
      if (State.status === 'done') State.status = 'idle';
      const matched = applyFilters();
      if (!matched.length) { toast('0 items selected to test.', 'warn'); return; }
      Settings.dryRun = true;
      saveSettingsOnly();
      syncSettingsToUI();
      goToStep(3);
      runQueue(false);
    };
    $('#rescanBtn', root).onclick = () => liveScan();
    $('#backTo1Btn', root).onclick = () => goToStep(1);
    $('#backTo2Btn', root).onclick = () => goToStep(2);

    // Speed presets & slider
    root.querySelectorAll('#speedSeg button').forEach((b) => {
      b.onclick = () => {
        if (b.dataset.speed === 'custom') {
          Settings.speedMode = 'custom';
          syncCustomDelayUI();
          saveSettingsOnly();
          return;
        }
        const sp = SPEED_PRESETS[b.dataset.speed];
        if (!sp) return;
        Settings.speedMode = 'preset';
        Settings.delayMs = sp.delayMs;
        syncCustomDelayUI();
        saveSettingsOnly();
      };
    });
    const onCustomInput = () => {
      const v = validateCustomRange($('#customMin', root).value, $('#customMax', root).value);
      const err = $('#customDelayErr', root);
      err.textContent = v.error;
      err.style.display = v.ok ? 'none' : '';
      if (!v.ok) return; // keep the last valid values until the input is valid
      Settings.customMinSec = v.min;
      Settings.customMaxSec = v.max;
      if (v.swapped) { $('#customMin', root).value = v.min; $('#customMax', root).value = v.max; }
      $('#delayVal', root).textContent = delayHintText();
      saveSettingsOnly();
    };
    $('#customMin', root).addEventListener('input', onCustomInput);
    $('#customMax', root).addEventListener('input', onCustomInput);
    $('#delay', root).addEventListener('input', (e) => {
      Settings.delayMs = clamp(parseInt(e.target.value, 10) || 1200, 300, 10000);
      Settings.speedMode = 'preset';
      syncCustomDelayUI();
      saveSettingsOnly();
    });
    $('#dryRun', root).addEventListener('change', (e) => {
      Settings.dryRun = e.target.checked;
      saveSettingsOnly();
      renderStep3Summary();
      updateTriageBtn();
    });

    $('#startBtn', root).onclick = async () => {
      let matched;
      if (State.queueMode === 'triage' && State.triageQueueItems.length) {
        matched = State.triageQueueItems;
        State._matchedItems = matched;
        State.queue = matched.map((i) => itemKey(i));
      } else {
        matched = applyFilters();
      }
      if (!matched.length) { toast('No items match your filters.', 'warn'); return; }
      if (Settings.dryRun) { runQueue(false); return; }
      const ok = await askConfirm({
        title: `Permanently delete ${fmt(matched.length)} item${matched.length === 1 ? '' : 's'}?`,
        body: `These will be permanently removed from @${State.handle || 'your account'}. X cannot undo deletions.`,
        tip: State.backedUp ? '✓ Your offline backup is already saved.' : 'Tip: You haven’t saved a backup yet — click Cancel and save an offline copy in Step 2 if unsure.',
        confirmText: `Yes, delete ${fmt(matched.length)} item${matched.length === 1 ? '' : 's'}`,
        danger: true,
      });
      if (ok) runQueue(false);
    };
    $('#pauseBtn', root).onclick = () => {
      if (!queueLoopActive && State.status === 'paused' && State.queue.length) {
        State.pauseUntil = 0;
        State.lastErrorCard = null;
        runQueue(true);
      } else {
        pauseRun();
      }
    };
    $('#stopBtn', root).onclick = async () => {
      const dry = State.lastRunDry;
      const ok = await askConfirm({
        title: dry ? 'Cancel this dry-run test?' : 'Cancel this cleanup job?',
        body: dry
          ? 'This stops the simulation. Nothing was deleted.'
          : 'This clears the remaining queue. Items already deleted stay deleted (and are remembered so they won’t be re-queued).',
        tip: dry ? '' : 'Want to continue after restarting Chrome or your PC? Click Keep Running and use Pause instead.',
        confirmText: dry ? 'Stop dry run' : 'Yes, cancel job',
        cancelText: 'Keep running',
        danger: !dry,
      });
      if (ok) { stopRun(); goToStep(1); }
    };

    $('#errBackBtn', root).onclick = () => {
      State.lastErrorCard = null;
      if (State.status === 'done') State.status = 'idle';
      goToStep(2);
    };
    $('#errRetryBtn', root).onclick = () => {
      State.lastErrorCard = null;
      if (State.status === 'paused' && State.queue.length) {
        State.pauseUntil = 0;
        runQueue(true);
      } else {
        State.status = 'idle';
        if (State.queueMode === 'triage' && State.triageQueueItems.length) {
          State._matchedItems = State.triageQueueItems;
          State.queue = State.triageQueueItems.map((i) => itemKey(i));
        } else {
          applyFilters();
        }
        renderRun();
      }
    };

    $('#doneReceiptBtn', root).onclick = () => {
      const text = buildWipeReport({
        handle: State.handle, done: State.progress.done, failed: State.progress.failed,
        skipped: State.progress.skipped, footprint: State.footprint, dryRun: State.lastRunDry,
      });
      downloadFile(text, `xtraclean-receipt-${State.handle || 'x'}-${Date.now()}.txt`, 'text/plain');
      toast('Saved wipe receipt.', 'ok');
    };
    $('#startOverBtn', root).onclick = () => { State.status = 'idle'; State.lastErrorCard = null; goToStep(1); renderRun(); };

    // Auto-clean controls
    $('#acEnabled', root).addEventListener('change', (e) => {
      Settings.autoClean.enabled = e.target.checked;
      saveSettingsOnly();
      renderAutoClean();
      toast(e.target.checked ? 'Auto-Clean is ON.' : 'Auto-Clean paused.', e.target.checked ? 'ok' : 'info');
    });
    root.querySelectorAll('#acAge .chip').forEach((c) => {
      c.onclick = () => {
        setChipGroupActive('#acAge .chip', c);
        Settings.autoClean.maxAgeDays = parseInt(c.dataset.days, 10);
        saveSettingsOnly();
        renderAutoClean();
      };
    });
    root.querySelectorAll('#acTypes .chip').forEach((c) => {
      c.onclick = () => {
        const on = c.classList.toggle('on');
        c.setAttribute('aria-pressed', String(on));
        Settings.autoClean[c.dataset.ac] = on;
        saveSettingsOnly();
        renderAutoClean();
      };
    });
    $('#acKeepAbove', root).addEventListener('input', (e) => { Settings.autoClean.keepAboveLikes = e.target.value; saveSettingsOnly(); renderAutoClean(); });
    $('#acEvery', root).addEventListener('change', (e) => { Settings.autoClean.everyHours = parseInt(e.target.value, 10); saveSettingsOnly(); renderAutoClean(); });
    $('#acRunNow', root).onclick = () => runAutoClean({ navigate: true, manual: true });

    // DM controls
    $('#dmScanBtn', root).onclick = async () => {
      const btn = $('#dmScanBtn', root);
      if (btn) { btn.disabled = true; btn.textContent = 'Scanning inbox…'; }
      toast('Scanning your inbox (main + message requests)…');
      try {
        State.dmConvs = await dmScanAll((n) => { const el = $('#dmCount', root); if (el) el.textContent = fmt(n); });
        const validIds = new Set(State.dmConvs.map((c) => c.id));
        for (const id of [...State.dmSelected]) {
          if (!validIds.has(id)) State.dmSelected.delete(id);
        }
        renderDM();
        toast(`Found ${State.dmConvs.length} conversation(s).`, 'ok');
      } catch (e) {
        const msg =
          e.message === 'NO_AUTH' ? 'Sign in to X first.' :
          /DM_HTTP_(403|404)/.test(e.message) ? 'X blocked legacy DM inbox scanning for this account.' :
          'Inbox scan failed (' + e.message + ').';
        toast(msg, 'err');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '⟳ Scan my inbox'; }
      }
    };
    $('#dmStopBtn', root).onclick = () => { dmAbort = true; toast('Stopping DM operation…', 'warn'); };
    $('#dmSearch', root).addEventListener('input', (e) => { State.dmSearch = e.target.value; renderDM(); });
    $('#dmTypeFilter', root).addEventListener('change', (e) => { State.dmTypeFilter = e.target.value; renderDM(); });
    root.querySelectorAll('#dmAgeChips .chip').forEach((c) => {
      c.onclick = () => {
        setChipGroupActive('#dmAgeChips .chip', c);
        State.dmAgeDays = parseInt(c.dataset.dmage, 10) || 0;
        renderDM();
      };
    });
    $('#dmAll', root).onclick = () => { filteredDmConvs().forEach((c) => State.dmSelected.add(c.id)); renderDM(); };
    $('#dmNone', root).onclick = () => { State.dmSelected = new Set(); renderDM(); };
    $('#dmDelete', root).onclick = () => dmDeleteSelected();

    // Triage controls
    $('#triageRun', root).onclick = () => runTriage({ autoScan: true });
    $('#thresh', root).addEventListener('input', (e) => { State.triage.threshold = parseInt(e.target.value, 10); $('#thVal', root).textContent = State.triage.threshold; renderTriage(); });
    root.querySelectorAll('#triageCats .chip').forEach((c) => {
      c.onclick = () => {
        setChipGroupActive('#triageCats .chip', c);
        State.triage.category = c.dataset.cat;
        renderTriage();
      };
    });
    $('#triageAll', root).onclick = () => { filteredTriageResults().forEach((r) => State.triage.sel.add(r.it.id)); renderTriage(); };
    $('#triageNone', root).onclick = () => { State.triage.sel.clear(); renderTriage(); };
    $('#triageDelete', root).onclick = () => triageDeleteSelected();
    $('#triageAI', root).onclick = async () => {
      if (aiBusy) { aiAbort = true; return; }
      if (!State.triage.results.length) { toast('Click “Scan & check my posts” first.', 'warn'); return; }
      aiBusy = true;
      aiAbort = false;
      const b = $('#triageAI', root);
      try {
        const top = State.triage.results.slice(0, 50);
        const ok = await TriageMod.aiRefine(top, {
          isAborted: () => aiAbort,
          onStatus: (m, k) => toast(m, k),
          onProgress: (i, n) => { if (b) b.textContent = `⏹ ${i}/${n}`; },
        });
        if (ok) { State.triage.results.sort((a, b2) => b2.score - a.score); toast('AI deep-scan complete.', 'ok'); renderTriage(); }
      } finally {
        aiBusy = false;
        if (b) b.textContent = '🧠 AI';
      }
    };

    // More / Diagnostics controls
    $('#fpBookmarks', root).onclick = () => clearBookmarks();
    $('#fpMutes', root).onclick = () => wipeUsers('mutes/users', 'mutes');
    $('#fpBlocks', root).onclick = () => wipeUsers('blocks', 'blocks');
    $('#fpStop', root).onclick = () => { fpAbort = true; toast('Stopping…', 'warn'); };
    $('#diagRun', root).onclick = () => runDiagnostics(false);
    $('#diagRefresh', root).onclick = async () => { await runDiagnostics(true); toast('Refreshed X endpoints.', 'ok'); };
    $('#diagExport', root).onclick = async () => {
      const snap = await runDiagnostics(false);
      downloadFile(JSON.stringify(snap, null, 2), `xtraclean-diagnostics-${Date.now()}.json`, 'application/json');
      toast('Saved redacted diagnostics.', 'ok');
    };
    $('#fpReport', root).onclick = () => {
      const text = buildWipeReport({
        handle: State.handle, done: State.progress.done, failed: State.progress.failed,
        skipped: State.progress.skipped, footprint: State.footprint, dryRun: State.lastRunDry,
      });
      downloadFile(text, `xtraclean-receipt-${State.handle || 'x'}-${Date.now()}.txt`, 'text/plain');
      toast('Saved wipe receipt.', 'ok');
    };
    $('#expSettings', root).onclick = () => {
      downloadFile(JSON.stringify({ app: 'XtraCleanSettings', version: VERSION, settings: Settings }, null, 2), `xtraclean-rules-${Date.now()}.json`, 'application/json');
      toast('Exported filter rules & protected IDs.', 'ok');
    };
    const impBtn = $('#impSettingsBtn', root);
    const impFile = $('#impSettingsFile', root);
    impBtn.onclick = () => impFile.click();
    impFile.onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      if (isJobLocked()) { toast('Finish or cancel your active job before importing rules.', 'warn'); return; }
      try {
        const j = JSON.parse(await f.text());
        const src = j && j.settings ? j.settings : j;
        if (!src || typeof src !== 'object' || Array.isArray(src)) throw new Error('Invalid rules file');
        // Validate regex before mutating Settings so invalid/ReDoS files are rejected cleanly.
        if (src.useRegex && src.keyword) {
          const rv = validateRegex(src.keyword);
          if (!rv.ok) throw new Error(rv.error);
        }
        if (src.types && typeof src.types === 'object' && !Array.isArray(src.types)) {
          for (const t of ['post', 'reply', 'repost', 'quote']) {
            if (t in src.types) Settings.types[t] = !!src.types[t];
          }
        }
        if (src.autoClean && typeof src.autoClean === 'object' && !Array.isArray(src.autoClean)) {
          const ac = src.autoClean;
          // Never silently enable Auto-Clean from an imported file.
          Settings.autoClean.enabled = false;
          if (ac.maxAgeDays != null) Settings.autoClean.maxAgeDays = clamp(parseInt(ac.maxAgeDays, 10) || 30, 1, 3650);
          if (ac.everyHours != null) Settings.autoClean.everyHours = clamp(parseInt(ac.everyHours, 10) || 24, 6, 720);
          for (const k of ['posts', 'replies', 'reposts', 'likes']) if (k in ac) Settings.autoClean[k] = !!ac[k];
          if ('keepAboveLikes' in ac) Settings.autoClean.keepAboveLikes = ac.keepAboveLikes === '' || ac.keepAboveLikes == null ? '' : String(Math.max(0, parseInt(ac.keepAboveLikes, 10) || 0));
          if (typeof ac.keyword === 'string') Settings.autoClean.keyword = ac.keyword.slice(0, 200);
        }
        if ('delayMs' in src) Settings.delayMs = clamp(parseInt(src.delayMs, 10) || 1200, 300, 10000);
        if (src.speedMode === 'custom' || src.speedMode === 'preset') Settings.speedMode = src.speedMode;
        if ('customMinSec' in src) Settings.customMinSec = src.customMinSec;
        if ('customMaxSec' in src) Settings.customMaxSec = src.customMaxSec;
        normalizeCustomDelay();
        for (const k of ['dryRun', 'useRegex', 'deleteLikes', 'deleteTweets', 'protectPinned']) {
          if (k in src) Settings[k] = !!src[k];
        }
        for (const k of ['dateFrom', 'dateTo', 'keyword', 'excludeKeyword', 'protectIds']) {
          if (k in src && typeof src[k] === 'string') Settings[k] = src[k];
        }
        if ('keepAboveLikes' in src) Settings.keepAboveLikes = src.keepAboveLikes === '' || src.keepAboveLikes == null ? '' : String(Math.max(0, parseInt(src.keepAboveLikes, 10) || 0));
        if ('mediaFilter' in src && ['all', 'only', 'none'].includes(src.mediaFilter)) Settings.mediaFilter = src.mediaFilter;

        saveSettingsOnly();
        syncSettingsToUI();
        applyFilters();
        toast('Imported filter rules (Auto-Clean stays off until you enable it).', 'ok');
      } catch (err) { toast('Invalid rules JSON: ' + err.message, 'err'); }
    };
  }

  // --- renderers -------------------------------------------------------------
  function goToStep(step) {
    const target = clamp(step, 1, 3);
    if (isJobLocked() && target < 3) {
      toast('Pause & cancel your active job before returning to earlier steps.', 'warn');
      State.step = 3;
      renderStepper();
      renderRun();
      return;
    }
    if (State.status === 'done' && target < 3) {
      State.status = 'idle';
      State.lastErrorCard = null;
    }
    State.step = target;
    renderStepper();
    if (State.step === 2) applyFilters();
    if (State.step === 3) { renderStep3Summary(); renderRun(); }
  }

  function renderStepper() {
    if (!root) return;
    root.querySelectorAll('#stepper button').forEach((b) => {
      const s = parseInt(b.dataset.step, 10);
      b.classList.toggle('on', s === State.step);
      b.classList.toggle('done', s < State.step);
      b.setAttribute('aria-current', s === State.step ? 'step' : 'false');
    });
    root.querySelectorAll('.step-pane').forEach((p) => {
      p.classList.toggle('on', p.id === 'step-' + State.step);
    });
  }

  function renderScanningBanner(show, text = '') {
    if (!root) return;
    const el = $('#scanBanner', root);
    if (!el) return;
    el.classList.toggle('hidden', !show);
    if (text) { const t = $('#scanText', root); if (t) t.textContent = text; }
  }

  function switchView(name) {
    if (!root) return;
    root.querySelectorAll('#tabs button').forEach((b) => {
      const on = b.dataset.view === name;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    });
    root.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === 'view-' + name));
    if (name === 'auto') renderAutoClean();
    if (name === 'dm') renderDM();
    if (name === 'triage') renderTriage();
    if (name === 'fp') renderFootprint();
  }

  function syncSpeedButtons() {
    if (!root) return;
    root.querySelectorAll('#speedSeg button').forEach((b) => {
      const sp = SPEED_PRESETS[b.dataset.speed];
      const on = b.dataset.speed === 'custom' ? Settings.speedMode === 'custom' : Settings.speedMode !== 'custom' && !!sp && sp.delayMs === Settings.delayMs;
      b.classList.toggle('on', on);
    });
  }

  function syncCustomDelayUI() {
    if (!root) return;
    const custom = Settings.speedMode === 'custom';
    const box = $('#customDelayBox', root);
    if (box) box.style.display = custom ? 'flex' : 'none';
    const sl = $('#delay', root);
    if (sl) { sl.value = Settings.delayMs; sl.style.display = custom ? 'none' : ''; }
    const mi = $('#customMin', root);
    const ma = $('#customMax', root);
    if (mi) mi.value = Settings.customMinSec;
    if (ma) ma.value = Settings.customMaxSec;
    const err = $('#customDelayErr', root);
    if (err) { err.textContent = ''; err.style.display = 'none'; }
    const hint = $('#delayVal', root);
    if (hint) hint.textContent = delayHintText();
    syncSpeedButtons();
  }

  function syncQuickAgeChips() {
    if (!root) return;
    root.querySelectorAll('#quickAge .chip').forEach((c) => {
      const val = c.dataset.age;
      const match =
        val === 'all'
          ? !Settings.dateFrom && !Settings.dateTo
          : !Settings.dateFrom && Settings.dateTo === cutoffDate(parseInt(val, 10));
      c.classList.toggle('on', match);
      c.setAttribute('aria-pressed', String(match));
    });
  }

  function syncSettingsToUI() {
    if (!root) return;
    const set = (id, v) => { const el = $('#' + id, root); if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; } };
    set('dateFrom', Settings.dateFrom); set('dateTo', Settings.dateTo);
    set('keyword', Settings.keyword); set('excludeKeyword', Settings.excludeKeyword);
    set('useRegex', Settings.useRegex); set('keepAbove', Settings.keepAboveLikes);
    set('mediaFilter', Settings.mediaFilter); set('protectPinned', Settings.protectPinned);
    set('protectIds', Settings.protectIds); set('delay', Settings.delayMs); set('dryRun', Settings.dryRun);
    syncCustomDelayUI();
    syncQuickAgeChips();
    root.querySelectorAll('#typeChips .chip').forEach((c) => {
      const on = c.dataset.type ? !!Settings.types[c.dataset.type] : c.dataset.kind === 'like' ? !!Settings.deleteLikes : false;
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', String(on));
    });
    renderStep3Summary();
    renderAutoClean();
    updateTriageBtn();
  }

  function renderPool() {
    if (!root) return;
    const el = $('#poolLine', root);
    if (!el) return;
    const bits = [];
    if (State.items.length) {
      bits.push(`Loaded: <b style="color:#e6edf3">${fmt(State.items.length)}</b> item(s) · <a href="#" class="link" id="jumpReview">Review</a> · <a href="#" class="link" id="clearPool">Clear</a>`);
    }
    if (State.deletedKeys.size) {
      bits.push(`${fmt(State.deletedKeys.size)} previously cleaned <a href="#" class="link" id="clearHist">Reset</a>`);
    }
    el.innerHTML = bits.join(' · ');
    const jr = el.querySelector('#jumpReview');
    if (jr) jr.onclick = (e) => { e.preventDefault(); goToStep(2); };
    const cp = el.querySelector('#clearPool');
    if (cp) cp.onclick = (e) => {
      e.preventDefault();
      if (isJobLocked() || State.status === 'scanning') { toast('Cancel your active job before clearing the pool.', 'warn'); return; }
      State.items = []; State._matchedItems = []; State.queue = []; State.triageQueueItems = [];
      resetBackupCardUI();
      renderPool(); renderPreview([]); renderRun(); updateFabBadge();
    };
    const ch = el.querySelector('#clearHist');
    if (ch) ch.onclick = async (e) => {
      e.preventDefault();
      const ok = await askConfirm({
        title: 'Forget cleaned history?',
        body: `XtraClean currently remembers ${fmt(State.deletedKeys.size)} deleted ID(s) so re-imported archives skip them.`,
        confirmText: 'Reset history',
      });
      if (ok) { clearDeletedKeys(); renderPool(); toast('Cleared remembered history.', 'ok'); }
    };
  }

  function renderPreview(matched) {
    if (!root) return;
    const sum = summarizeItems(matched);
    const sentenceEl = $('#selectionSentence', root);
    if (sentenceEl) sentenceEl.textContent = describeSelection(sum, State.items.length, Settings.dryRun);

    const pills = $('#matchPills', root);
    if (pills) {
      const kept = Math.max(0, State.items.length - matched.length);
      const parts = [];
      if (sum.post) parts.push(`<span class="pill"><b>${fmt(sum.post)}</b> posts</span>`);
      if (sum.reply) parts.push(`<span class="pill"><b>${fmt(sum.reply)}</b> replies</span>`);
      if (sum.repost) parts.push(`<span class="pill"><b>${fmt(sum.repost)}</b> reposts</span>`);
      if (sum.quote) parts.push(`<span class="pill"><b>${fmt(sum.quote)}</b> quotes</span>`);
      if (sum.like) parts.push(`<span class="pill"><b>${fmt(sum.like)}</b> likes</span>`);
      if (kept) parts.push(`<span class="pill">🛡️ <b>${fmt(kept)}</b> kept safe</span>`);
      pills.innerHTML = parts.join('');
    }

    const nextBtn = $('#toStep3Btn', root);
    if (nextBtn) {
      nextBtn.disabled = matched.length === 0;
      nextBtn.textContent = matched.length ? `Continue to clean (${fmt(matched.length)} item${matched.length === 1 ? '' : 's'}) →` : 'Nothing selected to clean';
    }

    const q = (State.previewSearch || '').trim().toLowerCase();
    const view = q ? matched.filter((i) => (i.text || '').toLowerCase().includes(q) || i.id.includes(q)) : matched;
    const s = $('#sample', root);
    if (!view.length) {
      s.innerHTML = `<div class="hint" style="padding:8px 0;">${
        !State.items.length
          ? 'No items scanned yet — go back to Step 1 to pick a goal or drop an X archive.'
          : matched.length
          ? 'No items match your search.'
          : 'Nothing matched — try adjusting “Fine-tune what’s included” below.'
      }</div>`;
      return;
    }
    s.innerHTML =
      view.slice(0, 60).map((i) => {
        const d = i.time ? new Date(i.time).toLocaleDateString() : '—';
        const tag = i.kind === 'like' ? '♥ like' : i.type;
        const txt = (i.text || '(no text)').replace(/\n/g, ' ').slice(0, 52);
        const keepTitle = i.kind === 'like' ? 'Keep this like safe forever' : 'Keep this post safe forever';
        return `<div class="srow"><span class="stxt">[${escapeHtml(tag)}] ${escapeHtml(d)} — ${escapeHtml(txt)}</span><button type="button" class="sact" data-protect="${escapeHtml(i.id)}" title="${keepTitle}">Keep</button><a class="sact" href="${escapeHtml(itemUrl(i, State.handle))}" target="_blank" rel="noopener" title="Open on X">↗</a></div>`;
      }).join('') +
      (view.length > 60 ? `<div class="hint" style="padding-top:6px;">…and ${fmt(view.length - 60)} more</div>` : '');
    s.querySelectorAll('button[data-protect]').forEach((b) => {
      b.onclick = () => protectSingleItem(b.dataset.protect);
    });
  }

  function renderStep3Summary() {
    if (!root) return;
    const matched = State._matchedItems || [];
    const sum = summarizeItems(matched);
    const el = $('#step3Summary', root);
    if (el) {
      el.textContent =
        State.queueMode === 'triage' && matched.length
          ? `${Settings.dryRun ? 'Ready to simulate' : 'Ready to remove'} ${fmt(matched.length)} Privacy/Triage selected post${matched.length === 1 ? '' : 's'}.`
          : describeSelection(sum, State.items.length, Settings.dryRun);
    }
    const bn = $('#step3BackupNote', root);
    if (bn) {
      bn.innerHTML = State.backedUp
        ? '<span style="color:#7ee3c7">✓ Offline backup saved</span>'
        : '<span style="color:#f0c674">No backup saved yet — you can go back to Step 2 to save one in 1 click.</span>';
    }
    const startBtn = $('#startBtn', root);
    if (startBtn) {
      const n = matched.length;
      if (Settings.dryRun) {
        startBtn.className = 'btn primary';
        startBtn.textContent = `🧪 Run safe test (${fmt(n)} item${n === 1 ? '' : 's'}, 0 deleted)`;
      } else {
        startBtn.className = 'btn danger';
        startBtn.textContent = `Permanently delete ${fmt(n)} item${n === 1 ? '' : 's'}`;
      }
      startBtn.disabled = n === 0;
    }
    const lbl = $('#sDoneLbl', root);
    if (lbl) lbl.textContent = (State.status === 'idle' ? Settings.dryRun : State.lastRunDry) ? 'Tested' : 'Removed';
  }

  function renderRateMeter(op) {
    if (!root) return;
    const el = $('#rateMeter', root);
    if (!el) return;
    const st = api.rateState[op];
    if (!st || st.remaining == null) { el.textContent = ''; return; }
    const lim = st.limit ? `/${st.limit}` : '';
    el.textContent = `X speed quota: ${st.remaining}${lim} left before cooldown`;
  }

  function updateFabBadge(rateWaitSec = 0) {
    const badge = root && $('#fabBadge', root);
    if (State.status === 'running' || (State.status === 'paused' && State.queue.length)) {
      const n = State.queue.length;
      const short = rateWaitSec > 0 ? `⏸${rateWaitSec}` : n > 999 ? Math.floor(n / 1000) + 'k' : String(n);
      if (badge) { badge.textContent = short; badge.classList.add('show'); badge.classList.toggle('warn', rateWaitSec > 0 || State.status === 'paused' || State.rateLimited); }
      setExtensionBadge(rateWaitSec > 0 ? '⏸' : short, rateWaitSec > 0 ? '#d97706' : '#14b8a6');
    } else if (State.status === 'scanning') {
      const n = State.items.length;
      const short = n > 999 ? Math.floor(n / 1000) + 'k' : String(n || '…');
      if (badge) { badge.textContent = short; badge.classList.add('show'); badge.classList.remove('warn'); }
      setExtensionBadge(short, '#8b5cf6');
    } else {
      if (badge) { badge.textContent = ''; badge.classList.remove('show', 'warn'); }
      setExtensionBadge('');
    }
  }

  function renderRun(msg) {
    if (!root) return;
    const pre = $('#preRunCard', root);
    const act = $('#activeRunCard', root);
    const showActive = State.status === 'running' || State.status === 'paused' || State.status === 'done';
    if (pre) pre.classList.toggle('hidden', showActive);
    if (act) act.classList.toggle('hidden', !showActive);

    const p = State.progress;
    const processed = p.done + p.failed + (p.skipped || 0);
    const totalForBar = p.total || (processed + State.queue.length) || 1;
    const pct = clamp((processed / totalForBar) * 100, 0, 100);
    const bar = $('#bar', root);
    if (bar) bar.style.width = pct + '%';
    const pw = $('#progWrap', root);
    if (pw) pw.setAttribute('aria-valuenow', String(Math.round(pct)));
    $('#sDone', root).textContent = fmt(p.done);
    $('#sLeft', root).textContent = fmt(State.queue.length);
    $('#sFail', root).textContent = fmt(p.failed);
    $('#sEta', root).textContent = etaText();

    const skNote = $('#skippedNote', root);
    if (skNote) {
      if (p.skipped > 0) {
        skNote.textContent = `Skipped ${fmt(p.skipped)} item(s) authored by someone else.`;
        skNote.classList.remove('hidden');
      } else {
        skNote.classList.add('hidden');
      }
    }

    const dry = State.lastRunDry;
    const lbl = $('#sDoneLbl', root);
    if (lbl) lbl.textContent = dry ? 'Tested' : 'Removed';

    const paused = State.status === 'paused';
    const done = State.status === 'done';
    const hl = $('#runHeadline', root);
    if (hl) {
      if (msg) hl.textContent = msg;
      else if (done) hl.textContent = dry ? `🧪 Safe test complete (${fmt(p.done)} checked)` : `✓ Finished — ${fmt(p.done)} item(s) removed`;
      else if (paused) hl.textContent = dry ? `⏸ Dry run paused — ${fmt(State.queue.length)} left` : `⏸ Paused — ${fmt(State.queue.length)} left (safe to close Chrome)`;
      else hl.textContent = `${dry ? 'Testing' : 'Cleaning your X'}… ${fmt(p.done)} of ${fmt(totalForBar)} done`;
    }

    const ctrl = $('#runControls', root);
    if (ctrl) ctrl.classList.toggle('hidden', done);
    const pauseBtn = $('#pauseBtn', root);
    if (pauseBtn && !pauseBtn.disabled) {
      pauseBtn.textContent = paused ? '▶ Resume' : dry ? '⏸ Pause dry run' : '⏸ Pause (save progress)';
    }
    const tip = $('#pauseTip', root);
    if (tip) {
      tip.innerHTML = dry
        ? 'Dry run is a simulation — nothing is being deleted or saved to storage.'
        : 'Tip: Click <b>Pause</b> if you want to close Chrome or restart your PC and continue later.';
    }

    // Plain-English error recovery card (outside activeRunCard so logged-out errors are always visible!)
    const ec = $('#errCard', root);
    if (ec) {
      if (State.lastErrorCard) {
        ec.classList.remove('hidden');
        $('#errTitle', root).textContent = State.lastErrorCard.title;
        $('#errBody', root).textContent = State.lastErrorCard.body;
        const ab = $('#errActionBtn', root);
        const rr = $('#errRecoveryRow', root);
        if (rr) rr.classList.toggle('hidden', !done);
        if (State.lastErrorCard.action && State.lastErrorCard.actionLabel) {
          ab.textContent = State.lastErrorCard.actionLabel;
          ab.classList.remove('hidden');
          ab.onclick = async () => {
            if (State.lastErrorCard.action === 'reload') location.reload();
            else if (State.lastErrorCard.action === 'refresh_ids') {
              await runDiagnostics(true);
              State.lastErrorCard = null;
              if (State.status === 'done' && State.progress.done === 0) {
                State.status = 'idle';
                toast('Refreshed X endpoints — ready to try again.', 'ok');
              } else {
                toast('Refreshed X endpoints — press Resume to continue.', 'ok');
              }
              renderRun();
            } else if (State.lastErrorCard.action === 'diagnostics') {
              switchView('fp');
              const db = $('#diagBody', root);
              if (db) db.classList.remove('hidden');
              runDiagnostics(false);
            }
          };
        } else {
          ab.classList.add('hidden');
        }
      } else {
        ec.classList.add('hidden');
      }
    }

    // Completion card + smart next-step suggestion
    const dc = $('#doneCard', root);
    if (dc) {
      dc.classList.toggle('hidden', !done || !!State.lastErrorCard);
      if (done && !State.lastErrorCard) {
        $('#doneTitle', root).textContent = dry ? '🧪 Safe test passed!' : '🎉 All clean!';
        const skBit = p.skipped ? ` (${fmt(p.skipped)} skipped as not yours)` : '';
        $('#doneSub', root).textContent = dry
          ? `Simulated ${fmt(p.done)} item(s) with zero changes. Switch to real delete when ready.`
          : `Removed ${fmt(p.done)} item(s) from @${State.handle || 'your account'}${skBit}.${State.lastHadLikes ? ' (Note: X’s Likes page may cache old likes for a short time.)' : ''}`;
        const next = suggestNextStep({ page: pageContext().page, hadLikes: State.lastHadLikes, autoCleanEnabled: Settings.autoClean.enabled });
        const nb = $('#nextStepBtn', root);
        if (nb) {
          nb.textContent = dry ? 'Switch to real delete →' : next.label;
          nb.onclick = () => {
            if (dry) {
              Settings.dryRun = false;
              saveSettingsOnly();
              State.status = 'idle';
              syncSettingsToUI();
              if (State.queueMode === 'triage' && State.triageQueueItems.length) {
                State._matchedItems = State.triageQueueItems;
                State.queue = State.triageQueueItems.map((i) => itemKey(i));
              } else {
                applyFilters();
              }
              goToStep(3);
              return;
            }
            if (next.action === 'goal_likes') { State.status = 'idle'; startGoal('unlikeAll'); }
            else if (next.action === 'open_auto') switchView('auto');
            else switchView('triage');
          };
        }
      }
    }
  }

  function renderLog() {
    if (!root) return;
    const cnt = $('#logCount', root);
    if (cnt) cnt.textContent = String(State.log.length);
    const el = $('#log', root);
    if (el) el.innerHTML = State.log.slice(0, 80).map((l) => `<div class="${l.kind}">${l.t} ${escapeHtml(l.msg)}</div>`).join('');
  }

  function etaText() {
    const p = State.progress;
    const segDone = p.done - (p.runStartDone || 0);
    if (State.status !== 'running' || State.rateLimited || !p.startedAt || segDone <= 0) return '–';
    const rate = segDone / Math.max(nowSec() - p.startedAt, 1);
    if (rate <= 0) return '–';
    const secLeft = Math.round(State.queue.length / rate);
    if (secLeft > 3600) return Math.round(secLeft / 3600) + 'h';
    if (secLeft > 60) return Math.round(secLeft / 60) + 'm';
    return secLeft + 's';
  }

  function renderAutoClean() {
    if (!root) return;
    const ac = Settings.autoClean;
    const en = $('#acEnabled', root); if (en) en.checked = ac.enabled;
    const st = $('#acStatus', root);
    if (st) st.innerHTML = `<span class="statusdot ${ac.enabled ? 'on' : ''}"></span>${escapeHtml(describeAutoClean(ac))}`;
    root.querySelectorAll('#acAge .chip').forEach((c) => {
      const on = parseInt(c.dataset.days, 10) === ac.maxAgeDays;
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', String(on));
    });
    root.querySelectorAll('#acTypes .chip').forEach((c) => {
      const on = !!ac[c.dataset.ac];
      c.classList.toggle('on', on);
      c.setAttribute('aria-pressed', String(on));
    });
    const ka = $('#acKeepAbove', root);
    if (ka) ka.value = ac.keepAboveLikes !== '' && ac.keepAboveLikes != null ? String(ac.keepAboveLikes) : '';
    const ev = $('#acEvery', root); if (ev) ev.value = String(ac.everyHours || 24);
    const last = $('#acLast', root);
    if (last) last.textContent = Settings.lastAutoRun ? `Last sweep: ${new Date(Settings.lastAutoRun * 1000).toLocaleString()}` : 'No automatic sweeps have run yet.';
  }

  function filteredDmConvs() {
    const q = (State.dmSearch || '').trim().toLowerCase();
    const tf = State.dmTypeFilter || 'all';
    const ageCut = State.dmAgeDays ? Date.now() - State.dmAgeDays * 86400 * 1000 : 0;
    return (State.dmConvs || []).filter((c) => {
      if (tf !== 'all' && c.type !== tf) return false;
      if (q && !(c.label || '').toLowerCase().includes(q)) return false;
      if (ageCut) {
        if (!c.time) return false;
        const ts = new Date(c.time).getTime();
        if (Number.isNaN(ts) || ts > ageCut) return false;
      }
      return true;
    });
  }

  function renderDM(progressDone = 0, progressTotal = 0) {
    if (!root) return;
    const list = $('#dmList', root);
    const convs = filteredDmConvs();
    const sel = State.dmSelected || new Set();
    const cnt = $('#dmCount', root); if (cnt) cnt.textContent = fmt((State.dmConvs || []).length);
    const pw = $('#dmProgWrap', root);
    const bar = $('#dmBar', root);
    if (pw && bar) {
      if (progressTotal > 0) {
        const pct = clamp((progressDone / progressTotal) * 100, 0, 100);
        pw.classList.remove('hidden');
        pw.setAttribute('aria-valuenow', String(Math.round(pct)));
        bar.style.width = pct + '%';
      } else {
        pw.classList.add('hidden');
      }
    }
    if (!list) return;
    if (!convs.length) {
      list.innerHTML = `<div class="hint" style="padding:12px;">${(State.dmConvs || []).length ? 'No conversations match your filter.' : '1. Click <b>Scan my inbox</b> above.<br>2. Tick the chats you want gone.<br>3. Click <b>Delete selected</b>.'}</div>`;
    } else {
      list.innerHTML = convs.map((c) => {
        const d = c.time ? new Date(c.time).toLocaleDateString() : '';
        return `<label class="dmrow"><input type="checkbox" data-id="${escapeHtml(c.id)}" ${sel.has(c.id) ? 'checked' : ''}><span class="nm">${escapeHtml(c.label)}</span><span class="dt">${d}</span></label>`;
      }).join('');
      list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        cb.onchange = () => { if (cb.checked) sel.add(cb.dataset.id); else sel.delete(cb.dataset.id); State.dmSelected = sel; updateDmDeleteBtn(); };
      });
    }
    State.dmSelected = sel;
    updateDmDeleteBtn();
  }

  function updateDmDeleteBtn() {
    const btn = $('#dmDelete', root); if (!btn) return;
    const n = (State.dmSelected || new Set()).size;
    btn.disabled = !n;
    btn.textContent = n ? `Delete ${n} conversation${n === 1 ? '' : 's'}` : 'Delete selected';
  }

  function filteredTriageResults() {
    const cat = State.triage.category || 'all';
    const th = State.triage.threshold;
    return (State.triage.results || []).filter((r) => r.score >= th && (cat === 'all' || (r.categories || []).includes(cat)));
  }

  // WCAG AA compliant badge backgrounds with white text (>= 4.5:1 contrast).
  function scoreColor(s) {
    if (s >= 70) return '#b91c1c';
    if (s >= 45) return '#b45309';
    if (s >= 25) return '#854d0e';
    return '#374151';
  }

  function renderTriage() {
    if (!root) return;
    const list = $('#triageList', root); if (!list) return;
    const results = State.triage.results || [];
    const sel = State.triage.sel || (State.triage.sel = new Set());
    const piiCount = results.filter((r) => (r.categories || []).includes('privacy')).length;
    const pa = $('#piiAlert', root);
    if (pa) {
      if (piiCount > 0) {
        pa.classList.remove('hidden');
        pa.innerHTML = `<div class="top"><div style="flex:1"><h3>🔐 ${fmt(piiCount)} possible privacy leak${piiCount === 1 ? '' : 's'} found</h3><p>Detected posts containing emails, phone numbers, API keys, or personal details.</p></div></div>`;
      } else pa.classList.add('hidden');
    }

    const shown = filteredTriageResults();
    if (!results.length) {
      list.innerHTML = '<div class="hint" style="padding:12px;">Click <b>Scan &amp; check my posts</b> above — we’ll automatically collect your posts and flag anything risky.</div>';
    } else if (!shown.length) {
      list.innerHTML = `<div class="hint" style="padding:12px;">Nothing flagged at risk ≥ ${State.triage.threshold}. Your posts look clean ✨</div>`;
    } else {
      list.innerHTML = shown.slice(0, 300).map((r) => {
        const d = r.it.time ? new Date(r.it.time).toLocaleDateString() : '';
        const txt = escapeHtml((r.it.text || '(no text)').replace(/\n/g, ' ').slice(0, 180));
        const isPii = (r.categories || []).includes('privacy');
        const why = r.reasons.map((x) => `<span class="${isPii && /email|phone|key|PII/i.test(x) ? 'pii' : ''}">${escapeHtml(x)}</span>`).join('');
        return `<div class="trow"><input type="checkbox" aria-label="Select post ${escapeHtml(r.it.id)}" data-id="${escapeHtml(r.it.id)}" ${sel.has(r.it.id) ? 'checked' : ''}>
          <div class="sbadge" style="background:${scoreColor(r.score)}" title="Risk score ${r.score}/100">${r.score}</div>
          <div class="body"><div class="txt" data-toggle="${escapeHtml(r.it.id)}">${txt}</div><div class="why">${why}${d ? `<span>${d}</span>` : ''}${r.ai ? '<span style="color:#c4b5fd">AI</span>' : ''}<button type="button" class="sact" data-tprotect="${escapeHtml(r.it.id)}" title="Keep forever">Keep</button><a class="sact" href="${escapeHtml(itemUrl(r.it, State.handle))}" target="_blank" rel="noopener" title="Open on X">↗</a></div></div></div>`;
      }).join('') + (shown.length > 300 ? `<div class="hint" style="padding:8px 10px;">Showing first 300 of ${fmt(shown.length)}.</div>` : '');
      list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        cb.onchange = () => { if (cb.checked) sel.add(cb.dataset.id); else sel.delete(cb.dataset.id); updateTriageBtn(); };
      });
      list.querySelectorAll('.txt[data-toggle]').forEach((el) => {
        el.onclick = () => {
          const cb = list.querySelector(`input[type=checkbox][data-id="${el.dataset.toggle}"]`);
          if (cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); }
        };
      });
      list.querySelectorAll('button[data-tprotect]').forEach((b) => {
        b.onclick = (e) => {
          e.preventDefault(); e.stopPropagation();
          const pid = b.dataset.tprotect;
          State.triage.sel.delete(pid);
          State.triage.results = State.triage.results.filter((r) => r.it.id !== pid);
          protectSingleItem(pid);
          renderTriage();
        };
      });
    }
    updateTriageBtn();
  }

  function updateTriageBtn() {
    const btn = $('#triageDelete', root); if (!btn) return;
    const n = (State.triage.sel || new Set()).size;
    btn.disabled = !n;
    btn.textContent = n ? `${Settings.dryRun ? '🧪 Test deleting' : 'Delete'} ${n} selected post${n === 1 ? '' : 's'}` : 'Delete selected';
  }

  function renderFootprint() {
    if (!root) return;
    const el = $('#fpStatus', root); if (!el) return;
    const f = State.footprint || {};
    const bits = [];
    if (f.bookmarks) bits.push(`Bookmarks: ${f.bookmarks}`);
    if (f.mutes) bits.push(`Unmuted: ${fmt(f.mutes)}`);
    if (f.blocks) bits.push(`Unblocked: ${fmt(f.blocks)}`);
    if (f.dms) bits.push(`DMs: ${fmt(f.dms)}`);
    el.textContent = bits.length ? 'Cleared — ' + bits.join(' · ') : '';
  }

  function togglePanel() {
    panelOpen = !panelOpen;
    $('.panel', root).classList.toggle('hidden', !panelOpen);
    if (panelOpen) {
      markFabSeen();
      State.handle = detectHandle() || State.handle;
      const ctx = pageContext();
      $('#acct', root).textContent = State.handle ? `@${State.handle} · ${ctx.own ? ctx.label.split('·')[1].trim() : ctx.label}` : 'Sign in to X to get started';
    }
  }
  function openPanel() { if (!panelOpen) togglePanel(); }
  function closePanel() { if (panelOpen) togglePanel(); }
  function dismissCoach() { const c = $('.coach', root); if (c) c.classList.add('hidden'); }
  function markFabSeen() {
    dismissCoach();
    const fab = $('.fab', root); if (fab) fab.classList.add('seen');
    try { const p = chrome.storage.local.set({ xc_fab_seen: true }); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }

  async function waitForProfileReady(maxMs = 6000) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      const h = detectHandle();
      if (h) State.handle = h;
      if (State.handle && document.querySelector(POST_SELECTOR + ', main')) {
        await sleep(300);
        return;
      }
      await sleep(250);
    }
  }

  // ===========================================================================
  // BOOT
  // ===========================================================================
  async function boot() {
    State.handle = detectHandle();
    try { buildUI(); } catch (e) { console.error('[XtraClean] Failed to build UI:', e); return; }

    // Register runtime message & storage sync listeners immediately so early
    // popup clicks or background alarms are never dropped during loadPersisted().
    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg?.type === 'XC_OPEN_PANEL') {
          openPanel();
          if (msg.goal) startGoal(msg.goal);
          sendResponse && sendResponse({ ok: true });
          return true;
        }
        if (msg?.type === 'XC_AUTOCLEAN_RUN') {
          if (isOwnProfilePage() && !isJobLocked() && State.status !== 'scanning' && autoCleanDue()) {
            runAutoClean().then((ran) => sendResponse && sendResponse({ ran: !!ran })).catch(() => sendResponse && sendResponse({ ran: false }));
            return true;
          }
          sendResponse && sendResponse({ ran: false });
          return false;
        }
      });
    } catch (e) {}

    try {
      chrome.storage.onChanged?.addListener((changes, area) => {
        if (area !== 'local') return;
        if (changes[SETTINGS_KEY] && changes[SETTINGS_KEY].newValue) {
          const saved = changes[SETTINGS_KEY].newValue;
          Object.assign(Settings, saved);
          if (saved.types && typeof saved.types === 'object') Settings.types = { ...Settings.types, ...saved.types };
          if (saved.autoClean && typeof saved.autoClean === 'object') Settings.autoClean = { ...Settings.autoClean, ...saved.autoClean };
          syncSettingsToUI();
        }
        if (changes[DELETED_KEY] && typeof changes[DELETED_KEY].newValue === 'string') {
          for (const k of changes[DELETED_KEY].newValue.split('\n')) if (k) State.deletedKeys.add(k);
          renderPool();
        }
      });
    } catch (e) {}

    TriageMod.getAIModel().then((lm) => {
      if (lm && root) {
        const b = $('#aiBadge', root);
        if (b) { b.textContent = 'AI ready'; const p = $('.panel', root); if (p) p.classList.add('ai-on'); }
      }
    }).catch(() => {});

    let resumable = false;
    try { resumable = await loadPersisted(); } catch (e) {}
    syncSettingsToUI();
    renderPool();
    updateFabBadge();
    if (resumable) {
      openPanel();
      goToStep(3);
      renderRun(`⏸ Welcome back — ${fmt(State.queue.length)} item(s) left. Press Resume.`);
    }

    window.addEventListener('keydown', (e) => {
      // Use e.code === 'KeyX' so Option+Shift+X works reliably on macOS too.
      if (e.altKey && e.shiftKey && (e.code === 'KeyX' || e.key === 'X' || e.key === 'x')) {
        e.preventDefault();
        togglePanel();
      } else if (e.key === 'Escape' && panelOpen) {
        const modal = $('#xcModal', root);
        if (modal && !modal.classList.contains('hidden')) $('#mCancel', root)?.click();
        else closePanel();
      }
    });

    // Honor pending goal or open-on-load triggered from popup or auto-navigation!
    try {
      const d = await chrome.storage.local.get(['xc_open_on_load', 'xc_pending_goal']);
      if (d.xc_open_on_load) { chrome.storage.local.remove('xc_open_on_load'); openPanel(); }
      if (d.xc_pending_goal) {
        chrome.storage.local.remove('xc_pending_goal');
        openPanel();
        waitForProfileReady(6000).then(() => startGoal(d.xc_pending_goal));
      }
    } catch (e) {}

    try {
      const seen = await chrome.storage.local.get('xc_fab_seen');
      if (seen.xc_fab_seen) { const fab = $('.fab', root); if (fab) fab.classList.add('seen'); }
      else if (!panelOpen) { const c = $('.coach', root); if (c) { c.classList.remove('hidden'); setTimeout(dismissCoach, 10000); } }
    } catch (e) {}

    setTimeout(maybeRunAutoClean, 3500);
    let lastPath = location.pathname;
    const onNav = () => {
      if (location.pathname === lastPath) return;
      lastPath = location.pathname;
      const h = detectHandle();
      if (h) State.handle = h;
      if (panelOpen && root) {
        const ctx = pageContext();
        const a = $('#acct', root);
        if (a) a.textContent = State.handle ? `@${State.handle} · ${ctx.own ? ctx.label.split('·')[1].trim() : ctx.label}` : 'Sign in to X to get started';
      }
      setTimeout(maybeRunAutoClean, 2500);
    };
    window.addEventListener('popstate', onNav);
    setInterval(onNav, 2000);
  }

  boot().catch((e) => console.error('[XtraClean] boot error:', e));
})();
