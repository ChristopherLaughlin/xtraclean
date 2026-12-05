/* ============================================================================
 * XtraClean v3.0.0 — Guided, effortless, 100% local X / Twitter cleaner.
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
  const VERSION = '3.0.0';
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

  const { itemKey, cutoffDate, addProtectedId, buildMatcher, summarizeItems, PRESETS, SPEED_PRESETS, formatDelayRange, randomizedDelay } = FiltersMod;
  const { escapeHtml, itemUrl, buildJsonBackup, buildCsvBackup, buildArchiveHTML, buildWipeReport } = ExportMod;
  const { getCookie, selfUserId, rateReset, OPS } = XApiMod;
  const { GOALS, getGoal, needsNavigationForGoal, describeSelection, describeAutoClean, humanizeError, suggestNextStep } = UxMod;
  const api = XApiMod.createClient();

  const STORAGE_KEY = 'xtraclean_state_v2';
  const SETTINGS_KEY = 'xtraclean_settings_v1';
  const DELETED_KEY = 'xtraclean_deleted_v1';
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

  async function abortableSleep(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end && !State.abort) {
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
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
    if (m && !RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
    return null;
  }

  function pageContext() {
    const h = (detectHandle() || State.handle || '').toLowerCase();
    const p = location.pathname.toLowerCase().replace(/\/$/, '');
    if (h && p === '/' + h) return { own: true, page: 'posts', label: `@${h} · Posts` };
    if (h && p === '/' + h + '/with_replies') return { own: true, page: 'replies', label: `@${h} · Posts & Replies` };
    if (h && p === '/' + h + '/likes') return { own: true, page: 'likes', label: `@${h} · Likes` };
    return { own: false, page: 'other', label: location.pathname === '/home' ? 'Home feed' : location.pathname || '/' };
  }

  function isOwnProfilePage() {
    return pageContext().own;
  }

  function navigateToSection(target, pendingGoal = null) {
    const h = detectHandle() || State.handle;
    if (!h) {
      toast('Sign in to X first so I can find your profile.', 'warn');
      return false;
    }
    const path = target === 'likes' ? `/${h}/likes` : target === 'replies' ? `/${h}/with_replies` : `/${h}`;
    try {
      const payload = { xc_open_on_load: true };
      if (pendingGoal) payload.xc_pending_goal = pendingGoal;
      const p = chrome.storage.local.set(payload);
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
    if (location.pathname.toLowerCase().replace(/\/$/, '') === path.toLowerCase()) return false;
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
    source: 'live',
    items: [],
    _matchedItems: [],
    queue: [],
    deletedKeys: new Set(),
    status: 'idle', // idle | scanning | running | paused | done
    progress: { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0 },
    pauseUntil: 0,
    previewSearch: '',
    dmConvs: [],
    dmSelected: new Set(),
    dmSearch: '',
    dmTypeFilter: 'all',
    dmAgeDays: 0,
    triage: { results: [], sel: new Set(), threshold: 35, category: 'all' },
    footprint: {},
    log: [],
    abort: false,
  };

  const Settings = {
    delayMs: 1200,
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

  function recordDeletedKey(key) {
    if (!key) return;
    State.deletedKeys.add(key);
    if (State.deletedKeys.size > 200000) {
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
        if (savedTypes && typeof savedTypes === 'object') Settings.types = { ...Settings.types, ...savedTypes };
        if (savedAuto && typeof savedAuto === 'object') Settings.autoClean = { ...Settings.autoClean, ...savedAuto };
      }
      if (typeof data[DELETED_KEY] === 'string' && data[DELETED_KEY]) {
        for (const k of data[DELETED_KEY].split('\n')) if (k) State.deletedKeys.add(k);
      }
      if (data[STORAGE_KEY]) {
        const s = data[STORAGE_KEY];
        if (s.queue?.length && (s.status === 'running' || s.status === 'paused')) {
          State.items = s.items || [];
          State.queue = s.queue || [];
          State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0, ...(s.progress || {}) };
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

  function persist() {
    try {
      const payload = { [SETTINGS_KEY]: Settings };
      if (State.queue.length && (State.status === 'running' || State.status === 'paused')) {
        payload[STORAGE_KEY] = {
          handle: State.handle,
          items: compactItemsForStorage(State.items, State.queue),
          queue: State.queue,
          progress: State.progress,
          status: State.status,
        };
      }
      const p = chrome.storage.local.set(payload);
      if (p && p.catch) p.catch((err) => logLine('Warning: could not save checkpoint (' + (err?.message || err) + ').', 'warn'));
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
  // INLINE CONFIRMATION MODAL (replaces jarring native browser confirm())
  // ===========================================================================
  function askConfirm({ title, body, tip = '', confirmText = 'Continue', cancelText = 'Cancel', danger = false }) {
    if (!root) return Promise.resolve(typeof confirm === 'function' ? confirm(`${title}\n\n${body}`) : true);
    return new Promise((resolve) => {
      const modal = $('#xcModal', root);
      if (!modal) { resolve(true); return; }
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

      const finish = (val) => {
        modal.classList.add('hidden');
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        modal.onclick = null;
        resolve(val);
      };
      okBtn.onclick = () => finish(true);
      cancelBtn.onclick = () => finish(false);
      modal.onclick = (e) => { if (e.target === modal) finish(false); };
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

  function scrapeArticle(article, kind, me = '') {
    const timeEl = article.querySelector('time[datetime]');
    let id = null;
    const time = timeEl?.getAttribute('datetime') || null;
    const link = timeEl?.closest('a[href*="/status/"]') || article.querySelector('a[href*="/status/"]');
    let author = null;
    if (link) {
      const m = (link.getAttribute('href') || '').match(/(?:^|(?:x|twitter)\.com)\/([^/]+)\/status\/(\d+)/);
      if (m) { author = m[1]; id = m[2]; }
    }
    if (!id) return null;

    const textEl = article.querySelector('[data-testid="tweetText"]');
    const text = textEl ? textEl.textContent : '';
    const socialEl = article.querySelector('[data-testid="socialContext"]');
    const social = socialEl ? socialEl.textContent : '';
    const pinned = /Pinned/i.test(social);
    const hasUnretweetBtn = !!article.querySelector('[data-testid="unretweet"]');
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
    if (State.status === 'scanning' || State.status === 'running') {
      if (!silent) toast('Already busy — click Stop first.', 'warn');
      return;
    }
    State.status = 'scanning';
    State.abort = false;
    State.handle = detectHandle() || State.handle;
    const onLikes = /\/likes\/?$/i.test(location.pathname);
    const kind = onLikes ? 'like' : 'tweet';
    renderScanningBanner(true, onLikes ? 'Collecting your Likes…' : 'Collecting your posts & replies…');

    if (!isOwnProfilePage() && !silent) {
      logLine('Not on your own profile/Likes page — only your own posts can be deleted.', 'warn');
    }

    const me = (State.handle || detectHandle() || '').toLowerCase();
    const seen = new Map(State.items.map((i) => [itemKey(i), i]));
    let skipped = 0;
    let addedSinceTick = 0;

    const harvest = (nodes) => {
      for (const a of nodes) {
        const item = scrapeArticle(a, kind, me);
        if (!item) continue;
        const key = itemKey(item);
        if (seen.has(key)) continue;
        if (kind === 'tweet' && me) {
          const mine = item.author && item.author.toLowerCase() === me;
          if (item.action !== 'unretweet' && !mine) { skipped++; continue; }
        }
        seen.set(key, item);
        addedSinceTick++;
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
              if (n.matches && n.matches('article[data-testid="tweet"], article[role="article"]')) batch.push(n);
              else if (n.querySelectorAll) batch.push(...n.querySelectorAll('article[data-testid="tweet"], article[role="article"]'));
            }
          }
          if (batch.length) harvest(batch);
        });
        observer.observe(target, { childList: true, subtree: true });
      }
    } catch (e) {}

    let stagnant = 0, spinnerWaits = 0, iterations = 0;
    const maxStagnant = 10;

    try {
      while (!State.abort) {
        addedSinceTick = 0;
        harvest(document.querySelectorAll('article[data-testid="tweet"], article[role="article"]'));
        State.items = [...seen.values()];
        renderPool();
        renderScanningBanner(true, `${onLikes ? 'Collecting your Likes' : 'Collecting your posts & replies'}… ${fmt(State.items.length)} found`);
        updateFabBadge();
        if (addedSinceTick === 0) {
          const loading = !!document.querySelector('main [role="progressbar"]');
          if (loading && spinnerWaits < 12) spinnerWaits++;
          else stagnant++;
        } else {
          stagnant = 0;
          spinnerWaits = 0;
        }
        if (stagnant >= maxStagnant) break;
        if (Settings.maxScroll && State.items.length >= Settings.maxScroll) break;
        window.scrollBy(0, window.innerHeight * 0.9);
        iterations++;
        await abortableSleep(850);
        if (iterations % 6 === 0 && !State.abort) { window.scrollBy(0, -60); await abortableSleep(220); }
      }
      window.scrollTo(0, 0);
    } finally {
      if (observer) observer.disconnect();
      State.status = 'idle';
      renderScanningBanner(false);
      updateFabBadge();
    }

    logLine(`Scan complete — ${fmt(State.items.length)} item(s) collected${skipped ? ` (skipped ${fmt(skipped)} not yours)` : ''}.`, 'ok');
    renderPool();
    if (!silent) applyFilters();
  }

  // ===========================================================================
  // GUIDED ONE-CLICK GOAL RUNNER (auto-navigates -> auto-scans -> opens review)
  // ===========================================================================
  async function startGoal(goalId) {
    const goal = getGoal(goalId);
    if (!goal) return;
    State.activeGoal = goal;
    State.lastErrorCard = null;
    if (goal.preset && PRESETS[goal.preset]) {
      PRESETS[goal.preset].apply(Settings);
      saveSettingsOnly();
      syncSettingsToUI();
    }

    const ctx = pageContext();
    const summary = summarizeItems(State.items);
    const navTo = needsNavigationForGoal(goal, ctx.page, summary);
    if (navTo) {
      const h = detectHandle() || State.handle;
      if (!h) {
        toast('Make sure you’re signed in to X first, then try again.', 'warn');
        return;
      }
      const label = navTo === 'likes' ? 'your Likes page' : 'your Posts & Replies';
      toast(`Opening ${label} and scanning automatically…`, 'info');
      if (navigateToSection(navTo, goal.id)) return;
    }

    // Already on the right page (or pool already has matching content)
    const needsScan =
      goal.id === 'unlikeAll' ? summary.like === 0 :
      goal.id === 'deleteAllReplies' ? summary.reply === 0 :
      (summary.post + summary.reply + summary.repost + summary.quote) === 0;

    if (needsScan) {
      await liveScan();
    } else {
      applyFilters();
    }

    if (goal.openView === 'triage') {
      switchView('triage');
      runTriage();
      return;
    }

    applyFilters();
    goToStep(2);
  }

  // ===========================================================================
  // ARCHIVE IMPORT
  // ===========================================================================
  async function importArchiveFiles(fileList) {
    State.source = 'archive';
    const seen = new Map(State.items.map((i) => [itemKey(i), i]));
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
    const match = buildMatcher(Settings, (w) => logLine(w, 'warn'));
    const matched = State.items.filter(match);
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
      if (State.status !== 'running' && State.status !== 'paused') applyFilters();
    }, 150);
  }

  function protectSingleItem(id) {
    Settings.protectIds = addProtectedId(Settings.protectIds, id);
    saveSettingsOnly();
    const inp = $('#protectIds', root);
    if (inp) inp.value = Settings.protectIds;
    applyFilters();
    toast('Kept safe — this post will never be deleted.', 'ok');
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

  async function dmScanAll(onProgress) {
    State.abort = false;
    const map = new Map();
    const users = {};
    const j = await api.getJSON('/i/api/1.1/dm/inbox_initial_state.json?include_groups=true&filter_low_quality=false&include_quality=all', 'DM_HTTP_');
    const initState = j.inbox_initial_state || {};
    collectConvs(initState, map, users);
    onProgress?.(map.size);
    for (const bucket of ['trusted', 'untrusted']) {
      if (State.abort) break;
      const tl = initState.inbox_timelines?.[bucket];
      let cursor = tl?.min_entry_id;
      let status = tl?.status;
      let guard = 0;
      while (cursor && status === 'HAS_MORE' && !State.abort && guard < 200) {
        guard++;
        try {
          const t = await api.getJSON(`/i/api/1.1/dm/inbox_timeline/${bucket}.json?max_id=${cursor}&include_groups=true`, 'DM_HTTP_');
          const it = t.inbox_timeline || {};
          collectConvs(it, map, users);
          cursor = it.min_entry_id;
          status = it.status;
          onProgress?.(map.size);
          await abortableSleep(450);
        } catch (e) {
          if (bucket === 'untrusted') break;
          throw e;
        }
      }
    }
    return [...map.values()].map((c) => ({
      id: c.conversation_id,
      label: convLabel(c, users),
      type: c.type || 'ONE_TO_ONE',
      time: c.sort_timestamp ? new Date(parseInt(c.sort_timestamp, 10)).toISOString() : null,
    }));
  }

  async function dmDeleteSelected() {
    if (State.status === 'running' || State.status === 'scanning') { toast('Another job is already running.', 'warn'); return; }
    const ids = [...(State.dmSelected || [])];
    if (!ids.length) { toast('Tick at least one conversation first.', 'warn'); return; }
    const ok = await askConfirm({
      title: `Delete ${fmt(ids.length)} conversation${ids.length === 1 ? '' : 's'}?`,
      body: 'This removes these chats from your inbox permanently. The other person keeps their own copy.',
      confirmText: `Delete ${fmt(ids.length)} chat${ids.length === 1 ? '' : 's'}`,
      danger: true,
    });
    if (!ok) return;
    State.abort = false;
    State.status = 'running';
    let done = 0, failed = 0, consecFail = 0;
    try {
      for (let i = 0; i < ids.length; i++) {
        if (State.abort) break;
        const id = ids[i];
        try {
          const res = await api.postForm(`/i/api/1.1/dm/conversation/${id}/delete.json`);
          if (res.ok || res.status === 404) {
            done++; consecFail = 0;
            State.dmConvs = State.dmConvs.filter((c) => c.id !== id);
            State.dmSelected.delete(id);
            renderDM(done, ids.length);
            if (done % 5 === 0 || done === ids.length) toast(`Deleted ${done}/${ids.length} conversation(s)…`, 'ok');
          } else if (res.status === 429) {
            const waitSec = clamp(rateReset(res) - nowSec(), 15, 900);
            toast(`Slowing down for X limits — auto-resuming in ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000);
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
        await abortableSleep(600);
      }
    } finally {
      State.status = 'idle';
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
    while (cursor && cursor !== '0' && guard < 200 && !State.abort) {
      guard++;
      const j = await api.getJSON(`/i/api/1.1/${kind}/ids.json?stringify_ids=true&count=5000&cursor=${cursor}`);
      (j.ids || []).forEach((x) => ids.push(String(x)));
      cursor = j.next_cursor_str || '0';
    }
    return ids;
  }

  async function wipeUsers(kind, label) {
    if (State.status === 'running' || State.status === 'scanning') { toast('Another job is already running.', 'warn'); return; }
    if (!getCookie('ct0')) { toast('Sign in to X in this tab first.', 'err'); return; }
    const ok = await askConfirm({
      title: `Remove all ${label}?`,
      body: `This will remove every account on your ${label} list. It cannot be undone.`,
      confirmText: `Yes, remove all ${label}`,
      danger: true,
    });
    if (!ok) return;
    State.abort = false;
    State.status = 'running';
    let done = 0, failed = 0, consecFail = 0;
    try {
      toast(`Finding ${label}…`);
      let ids;
      try { ids = await listIds(kind); } catch (e) { toast(`Couldn't load ${label} (${e.message}).`, 'err'); return; }
      if (!ids.length) { toast(`No ${label} found — already clean!`, 'ok'); return; }
      const ep = kind === 'mutes/users' ? 'mutes/users/destroy' : 'blocks/destroy';
      for (let i = 0; i < ids.length; i++) {
        if (State.abort) break;
        const id = ids[i];
        try {
          const r = await api.postForm(`/i/api/1.1/${ep}.json?user_id=${id}`);
          if (r.ok || r.status === 404) {
            done++; consecFail = 0;
            if (done % 5 === 0) { toast(`${label}: ${fmt(done)}/${fmt(ids.length)}`); renderFootprint(); }
          } else if (r.status === 429) {
            const waitSec = clamp(rateReset(r) - nowSec(), 15, 900);
            toast(`Slowing down for X limits — auto-resuming in ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000);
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
        await abortableSleep(450);
      }
      State.footprint[label] = (State.footprint[label] || 0) + done;
      toast(`Removed ${fmt(done)} ${label}${failed ? ` (${fmt(failed)} failed)` : ''}.`, done ? 'ok' : (failed ? 'err' : 'warn'));
      if (done) confetti();
    } finally {
      State.status = 'idle';
      renderFootprint();
    }
  }

  async function clearBookmarks() {
    if (!getCookie('ct0')) { toast('Sign in to X in this tab first.', 'err'); return; }
    const ok = await askConfirm({
      title: 'Clear all bookmarks?',
      body: 'This permanently deletes every bookmarked post on your account.',
      confirmText: 'Yes, clear bookmarks',
      danger: true,
    });
    if (!ok) return;
    toast('Clearing bookmarks…');
    await api.ensureAdapter();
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
            await api.ensureAdapter(true);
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
  }

  async function runDiagnostics(forceRefresh = false) {
    const outEl = $('#diagOut', root);
    if (outEl) outEl.textContent = 'Checking session & X endpoints…';
    if (forceRefresh) api.resetFailedQueries();
    await api.ensureAdapter(forceRefresh);
    await api.discoverQueryIds(forceRefresh);
    const ai = !!(await TriageMod.getAIModel());
    const d = api.getDiagnostics();
    const ctx = pageContext();
    const lines = [
      `Version: v${VERSION} · Host: ${d.host}`,
      `Session: ${d.hasCt0 && d.hasTwid ? 'Signed in ✓' : 'Not signed in'}`,
      `Account: ${State.handle ? '@' + State.handle : 'not detected'} · Page: ${ctx.label}`,
      `X scripts found: ${d.bundleCount} · On-device AI: ${ai ? 'ready ✓' : 'built-in scorer'}`,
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

  async function runQueue(resuming = false) {
    if (State.status === 'running') return;
    if (!State.queue.length) { toast('Nothing queued to clean yet.', 'warn'); return; }
    const dry = !!Settings.dryRun;
    if (!dry && !getCookie('ct0')) {
      State.lastErrorCard = humanizeError('auth', 'NO_AUTH');
      renderRun();
      return;
    }

    State.status = 'running';
    State.abort = false;
    State.lastErrorCard = null;
    goToStep(3);
    if (!resuming) {
      State.progress = { done: 0, failed: 0, skipped: 0, total: State.queue.length, startedAt: nowSec() };
    } else {
      if (State.progress.skipped == null) State.progress.skipped = 0;
      State.progress.total = State.progress.done + State.progress.failed + State.progress.skipped + State.queue.length;
      State.progress.startedAt = nowSec();
    }
    renderRun();
    updateFabBadge();
    if (!dry) persist();

    if (dry) {
      logLine(`DRY RUN: simulating ${fmt(State.queue.length)} item(s) — zero changes will be made.`, 'warn');
    } else {
      logLine('Checking X endpoints…');
      await api.ensureAdapter();
      await api.discoverQueryIds();
      logLine(OPS.slice(0, 3).map((op) => `${op}=${api.activeQuery(op)} (${api.querySource(op)})`).join(', '));
      logLine(`Cleaning ${fmt(State.queue.length)} item(s)…`, 'ok');
    }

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

    while (State.queue.length && !State.abort) {
      if (State.pauseUntil > nowSec()) {
        State.status = 'paused';
        const wait = State.pauseUntil - nowSec();
        renderRun(`Taking a short break for X limits — resuming automatically in ${formatCountdown(wait)}`);
        updateFabBadge(wait);
        await abortableSleep(1000);
        continue;
      } else if (State.status === 'paused' && !State.abort) {
        State.status = 'running';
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
          await api.ensureAdapter(true);
          await api.discoverQueryIds(true);
        }
        const bad = api.failedQueryIds.get(r.op);
        const nextQid = api.queryCandidates(r.op).find((q) => !bad || !bad.has(q));
        if (nextQid) {
          logLine(`Retrying ${r.op} with updated ID ${nextQid}…`, 'warn');
          continue;
        }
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
        State.pauseUntil = r.retry;
        logLine(`X rate limit reached. Auto-resuming at ${new Date(r.retry * 1000).toLocaleTimeString()}.`, 'warn');
        persist();
        continue;
      }

      if (r.state === 'neterr') {
        netErrStreak++;
        const backoff = Math.min(30000, 2000 * Math.pow(2, Math.min(netErrStreak - 1, 4)));
        logLine(`Connection hiccup on ${item.id} — retrying in ${Math.round(backoff / 1000)}s…`, 'warn');
        if (netErrStreak >= 8) {
          State.lastErrorCard = humanizeError('neterr', r.msg);
          pauseRun();
          break;
        }
        await abortableSleep(backoff);
        continue;
      }
      netErrStreak = 0;

      if (r.state === 'auth') {
        State.lastErrorCard = humanizeError('auth', r.msg);
        logLine(`X rejected the request (${r.msg}).`, 'err');
        pauseRun();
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
          pauseRun();
          break;
        }
      }

      const proPause = api.proactivePauseUntil(lastOp);
      if (proPause > nowSec() && State.queue.length) {
        State.pauseUntil = proPause;
        logLine(`Proactively pausing before X's rate limit until ${new Date(proPause * 1000).toLocaleTimeString()}.`, 'warn');
        persist();
      }

      if (State.progress.done > 0 && State.progress.done % 10 === 0) {
        persist();
        saveDeletedKeys();
      }
      renderRun();
      updateFabBadge();
      const baseMs = api.suggestedPacingMs(lastOp, Settings.delayMs);
      await abortableSleep(randomizedDelay(baseMs));
    }

    if (!dry) saveDeletedKeys();
    const sk = State.progress.skipped || 0;
    if (State.abort) {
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
    renderPool();
    renderRun();
    updateFabBadge();
  }

  function formatCountdown(sec) {
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}m ${s}s`;
    }
    return `${sec}s`;
  }

  function pauseRun() { State.abort = true; State.status = 'paused'; if (!Settings.dryRun) persist(); updateFabBadge(); }
  function stopRun() {
    State.abort = true;
    State.status = 'idle';
    State.lastErrorCard = null;
    State.queue = [];
    State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0 };
    clearPersisted();
    renderRun();
    updateFabBadge();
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
      keepAboveLikes: ac.keepAboveLikes || '', mediaFilter: 'all',
      protectIds: Settings.protectIds || '', protectPinned: true,
    };
  }

  function autoCleanDue() {
    const ac = Settings.autoClean;
    if (!ac.enabled) return false;
    return nowSec() - (Settings.lastAutoRun || 0) >= (ac.everyHours || 24) * 3600;
  }

  async function runAutoClean({ navigate = false } = {}) {
    if (State.status === 'running' || State.status === 'scanning') return;
    State.handle = detectHandle() || State.handle;
    if (!isOwnProfilePage()) {
      if (navigate && State.handle) {
        sessionStorage.setItem('xc_autorun', '1');
        location.assign(`https://${location.host}/${State.handle}/with_replies`);
        return;
      }
      try { const p = chrome.storage.local.set({ xtraclean_autoclean_pending: true }); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      toast('Auto-Clean is ready — open your profile to let it sweep.', 'warn');
      return;
    }
    toast('Auto-Clean: scanning your profile…');
    await liveScan({ silent: true });
    const matched = State.items.filter(buildMatcher(autoCleanCfg()));
    State._matchedItems = matched;
    State.queue = matched.map((i) => itemKey(i));
    Settings.lastAutoRun = nowSec();
    saveSettingsOnly();
    try { const p = chrome.storage.local.remove('xtraclean_autoclean_pending'); if (p && p.catch) p.catch(() => {}); } catch (e) {}
    renderAutoClean();
    if (!matched.length) { toast('Auto-Clean: nothing old to remove ✨', 'ok'); return; }
    toast(`Auto-Clean: cleaning ${matched.length} old item(s)…`);
    const prevDry = Settings.dryRun;
    Settings.dryRun = false;
    try { await runQueue(false); } finally { Settings.dryRun = prevDry; }
  }

  async function maybeRunAutoClean() {
    if (State.status === 'running' || State.status === 'scanning') return;
    if (!isOwnProfilePage()) return;
    const flagged = sessionStorage.getItem('xc_autorun');
    if (flagged) { sessionStorage.removeItem('xc_autorun'); runAutoClean(); return; }
    let pending = false;
    try {
      const d = await chrome.storage.local.get('xtraclean_autoclean_pending');
      pending = !!d.xtraclean_autoclean_pending;
    } catch (e) {}
    if (Settings.autoClean.enabled && (pending || autoCleanDue())) runAutoClean();
  }

  // ===========================================================================
  // TRIAGE CONTROLLER (auto-scans if pool is empty!)
  // ===========================================================================
  async function runTriage({ autoScan = false } = {}) {
    let tweets = State.items.filter((i) => i.kind === 'tweet');
    if (!tweets.length) {
      if (autoScan) {
        await startGoal('triage');
        return;
      }
      toast('Collecting your posts first…', 'info');
      await startGoal('triage');
      return;
    }
    State.triage.results = tweets.map((it) => ({ it, ...TriageMod.scoreItem(it) })).sort((a, b) => b.score - a.score);
    State.triage.sel = new Set();
    renderTriage();
    const flagged = State.triage.results.filter((r) => r.score >= State.triage.threshold).length;
    const pii = State.triage.results.filter((r) => r.categories.includes('privacy')).length;
    toast(`Checked ${fmt(tweets.length)} posts — ${fmt(flagged)} flagged${pii ? ` (${fmt(pii)} privacy leaks!)` : ''}.`, 'ok');
  }

  async function triageDeleteSelected() {
    const ids = [...State.triage.sel];
    if (!ids.length) { toast('Tick the posts you want gone first.', 'warn'); return; }
    const byId = new Map(State.items.filter((i) => i.kind === 'tweet').map((i) => [i.id, i]));
    const matched = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!matched.length) { toast('Selected posts are no longer in the pool — check again.', 'warn'); return; }
    const ok = await askConfirm({
      title: Settings.dryRun ? `Simulate deleting ${fmt(matched.length)} post(s)?` : `Permanently delete ${fmt(matched.length)} post(s)?`,
      body: Settings.dryRun
        ? 'Dry-run mode is on — nothing will actually be deleted.'
        : 'These posts will be permanently removed from X and cannot be restored.',
      confirmText: Settings.dryRun ? 'Run dry-run test' : `Delete ${fmt(matched.length)} post(s)`,
      danger: !Settings.dryRun,
    });
    if (!ok) return;
    State._matchedItems = matched;
    State.queue = matched.map((i) => itemKey(i));
    switchView('clean');
    runQueue(false);
  }

  // ===========================================================================
  // TOAST, CONFETTI, NOTIFY
  // ===========================================================================
  function toast(msg, kind = 'info') {
    logLine(msg, kind === 'info' ? 'info' : kind);
    if (!root) return;
    let host = $('#toast', root);
    if (!host) { host = document.createElement('div'); host.id = 'toast'; ($('.panel', root) || root).appendChild(host); }
    const el = document.createElement('div');
    el.className = 'toast-item ' + kind;
    el.textContent = msg;
    host.appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, 3400);
  }

  function notify(title, message) {
    try { chrome.runtime.sendMessage({ type: 'XC_NOTIFY', title, message }); } catch (e) {}
  }

  function confetti() {
    if (!root) return;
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
  // SHADOW DOM UI (v3.0 — Guided 3-Step Simplicity)
  // ===========================================================================
  let root;
  let panelOpen = false;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .fab {
      position: fixed; right: 22px; bottom: 22px; z-index: 2147483646;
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
    .coach { position: fixed; right: 94px; bottom: 32px; z-index: 2147483646; max-width: 240px;
      background:#0d1117; border:1px solid #2dd4bf; color:#e6edf3; padding:10px 14px; border-radius:13px;
      font-size:13px; font-weight:600; line-height:1.35; box-shadow:0 10px 30px rgba(0,0,0,.55);
      animation:xccoachin .45s cubic-bezier(.2,1.3,.5,1); cursor:pointer; }
    .coach small { display:block; font-weight:500; color:#9aa6b6; font-size:11px; margin-top:2px; }
    .coach::after { content:''; position:absolute; right:-8px; top:50%; transform:translateY(-50%);
      border:8px solid transparent; border-left-color:#2dd4bf; }
    .coach .cx { position:absolute; top:4px; right:7px; color:#6b7688; font-size:13px; }
    @keyframes xccoachin { from{opacity:0; transform:translateX(10px) scale(.96)} to{opacity:1; transform:none} }

    .panel {
      position: fixed; right: 20px; bottom: 90px; z-index: 2147483647;
      width: 410px; max-width: calc(100vw - 32px); max-height: 85vh; overflow:hidden; display:flex; flex-direction:column;
      background:#0d1117; color:#e6edf3; border:1px solid #232a36; border-radius:18px;
      box-shadow: 0 24px 64px rgba(0,0,0,.7); font-size:13px;
    }
    .hd { padding:13px 15px; background:linear-gradient(135deg,#141a26,#1c1838); display:flex; align-items:center; gap:10px; border-bottom:1px solid #232a36; }
    .hd .logo { width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#2dd4bf,#8b5cf6);display:grid;place-items:center;flex:none;}
    .hd .logo svg{width:18px;height:18px}
    .hd h1 { font-size:15px; margin:0; font-weight:700; display:flex; align-items:center; gap:6px; }
    .hd .vpill { font-size:9.5px; color:#7ee3c7; background:rgba(45,212,191,.12); border:1px solid rgba(45,212,191,.28); padding:1px 6px; border-radius:10px; font-weight:700; }
    .hd .sub { font-size:10.5px; color:#8b95a5; margin-top:1px;}
    .hd .x { margin-left:auto; background:none;border:none;color:#8b95a5;font-size:20px;cursor:pointer;line-height:1;padding:4px;}
    .hd .x:hover{color:#fff}

    .tabs{ display:flex; gap:2px; padding:6px 10px 0; background:#0d1117; border-bottom:1px solid #232a36;}
    .tabs button{ flex:1; background:none; border:none; color:#8b95a5; padding:8px 5px; border-radius:8px 8px 0 0; cursor:pointer; font-size:11.5px; font-weight:700; border-bottom:2px solid transparent; transition:.12s;}
    .tabs button:hover{ color:#cdd6e0;}
    .tabs button.on{ color:#fff; border-bottom-color:#2dd4bf;}
    .view{ display:none;} .view.on{ display:block;}

    .body { overflow-y:auto; padding:14px 15px; flex:1; }
    .body::-webkit-scrollbar{width:7px} .body::-webkit-scrollbar-thumb{background:#2a3240;border-radius:4px}

    /* Guided 3-step stepper */
    .stepper { display:flex; gap:6px; margin-bottom:13px; background:#0a0e15; border:1px solid #1e2633; border-radius:12px; padding:5px; }
    .stepper button { flex:1; background:none; border:none; color:#7e8aa0; padding:6px 6px; border-radius:8px; cursor:pointer; font-size:11px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:5px; transition:.12s; }
    .stepper button .num { width:17px; height:17px; border-radius:50%; background:#1b2230; color:#8b95a5; display:grid; place-items:center; font-size:10px; font-weight:800; flex:none; }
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
    .goal .gd { font-size:11px; color:#8b95a5; margin-top:2px; }
    .goal .gbadge { font-size:9.5px; padding:1px 6px; border-radius:10px; background:rgba(45,212,191,.16); color:#7ee3c7; font-weight:700; }
    .goal .garr { color:#6b7688; font-size:14px; flex:none; }

    .sec { margin-bottom:14px; }
    .sec > .lbl { font-size:11px; text-transform:uppercase; letter-spacing:.6px; color:#8b95a5; font-weight:700; margin-bottom:8px; display:flex; align-items:center; gap:6px;}
    .sec > .lbl .n { background:#232a36;border-radius:10px;padding:1px 7px;font-size:10px;color:#cdd6e0;}
    .row { display:flex; gap:8px; margin-bottom:8px; }
    button.btn { flex:1; background:#1b2230; border:1px solid #2a3240; color:#e6edf3; padding:9px 11px; border-radius:10px; cursor:pointer; font-size:12px; font-weight:600; transition:.12s; }
    button.btn:hover{ background:#222b3b; border-color:#3a4658; }
    button.btn.primary{ background:linear-gradient(135deg,#2dd4bf,#14b8a6); border:none; color:#04201b; font-weight:700; }
    button.btn.primary:hover{ filter:brightness(1.08); }
    button.btn.danger{ background:linear-gradient(135deg,#ef4444,#dc2626); border:none; color:#fff; font-weight:700; }
    button.btn.ghost{ background:transparent; }
    button.btn.sm{ padding:6px 9px; font-size:11px; border-radius:8px; }
    button.btn:disabled{ opacity:.45; cursor:not-allowed; }
    .seg{ display:flex; background:#161c28; border:1px solid #2a3240; border-radius:10px; padding:3px; gap:3px; }
    .seg button{ flex:1; background:none;border:none;color:#8b95a5;padding:7px 5px;border-radius:7px;cursor:pointer;font-size:11px;font-weight:600;}
    .seg button.on{ background:#2a3346; color:#fff; }
    label.f{ display:block; font-size:11px; color:#9aa6b6; margin:8px 0 3px; }
    input[type=text],input[type=date],input[type=number],input[type=search],select{
      width:100%; background:#0a0e15; border:1px solid #2a3240; color:#e6edf3; border-radius:8px; padding:7.5px 9px; font-size:12px; }
    input:focus,select:focus{ outline:none; border-color:#2dd4bf; }
    .two{ display:flex; gap:8px;} .two>div{flex:1}
    .chk{ display:flex;align-items:center;gap:7px; font-size:12px; color:#cdd6e0; cursor:pointer; padding:4px 0;}
    .chk input{ accent-color:#2dd4bf; width:15px;height:15px; }
    .chips{ display:flex; flex-wrap:wrap; gap:5px; }
    .chip{ display:flex;align-items:center;gap:4px; background:#161c28; border:1px solid #2a3240; border-radius:20px; padding:4.5px 9.5px; font-size:11px; cursor:pointer; user-select:none; color:#cdd6e0;}
    .chip.on{ background:rgba(45,212,191,.14); border-color:#2dd4bf; color:#7ee3c7;}

    .card{ background:#0a0e15; border:1px solid #232a36; border-radius:12px; padding:12px; margin-bottom:10px; }
    .card.safe{ border-color:rgba(45,212,191,.35); background:rgba(45,212,191,.06); }
    .card.warn{ border-color:rgba(240,198,116,.4); background:rgba(240,198,116,.06); }
    .card.err{ border-color:rgba(239,68,68,.45); background:rgba(239,68,68,.08); }
    .card .top{ display:flex; align-items:center; gap:10px;}
    .card .top h3{ font-size:13px; margin:0;} .card .top p{ font-size:11px; color:#9aa6b6; margin:2px 0 0; line-height:1.4; }

    .dropzone{ border:1.5px dashed #334055; border-radius:11px; padding:13px 12px; text-align:center; background:#0a0e15; cursor:pointer; transition:.15s; margin-top:8px; }
    .dropzone:hover,.dropzone.over{ border-color:#2dd4bf; background:rgba(45,212,191,.06); }
    .dropzone b{ color:#e6edf3; display:block; font-size:12px; margin-bottom:2px; }
    .dropzone small{ color:#8b95a5; font-size:10.5px; }

    .adv-toggle{ width:100%; background:#111722; border:1px solid #232a36; color:#cdd6e0; font-size:11.5px; font-weight:700; cursor:pointer; display:flex; align-items:center; padding:8.5px 11px; border-radius:10px; }
    .adv-toggle:hover{ border-color:#3a4658; color:#fff;}
    .adv-toggle .chev{ margin-left:auto; transition:transform .15s ease; font-size:10px; color:#8b95a5; }
    .adv-toggle.open .chev{ transform:rotate(90deg);}

    .summary-sentence { font-size:13px; font-weight:700; color:#fff; line-height:1.45; margin-bottom:7px; }
    .pills{ display:flex; flex-wrap:wrap; gap:5px; margin-bottom:8px; }
    .pill{ font-size:10px; padding:2px 7px; border-radius:10px; background:#161c28; border:1px solid #232a36; color:#9aa6b6; }
    .pill b{ color:#e6edf3; }
    .sample{ margin-top:7px; max-height:170px; overflow-y:auto; font-size:11.5px; color:#b4bfd0;}
    .srow{ display:flex; align-items:center; gap:6px; padding:5px 0; border-top:1px solid #1a2130; }
    .srow .stxt{ flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .srow .sact{ background:#161c28; border:1px solid #2a3240; color:#cdd6e0; border-radius:6px; padding:2px 7px; font-size:10.5px; font-weight:600; cursor:pointer; text-decoration:none; flex:none; }
    .srow .sact:hover{ border-color:#2dd4bf; color:#7ee3c7; }

    .prog { height:10px; background:#0a0e15; border-radius:6px; overflow:hidden; border:1px solid #2a3240; }
    .prog > i{ display:block; height:100%; background:linear-gradient(90deg,#2dd4bf,#8b5cf6); width:0%; transition:width .25s; }
    .stats{ display:flex; gap:6px; margin-top:8px; }
    .stat{ flex:1; background:#0a0e15; border:1px solid #2a3240; border-radius:8px; padding:7px 5px; text-align:center;}
    .stat b{ display:block; font-size:17px; color:#fff;} .stat small{ font-size:9px; color:#8b95a5; text-transform:uppercase; letter-spacing:.4px;}
    .ratemeter{ font-size:10.5px; color:#7ee3c7; margin-top:6px; min-height:13px; }
    .run-headline { font-size:13.5px; font-weight:700; color:#fff; margin-bottom:8px; line-height:1.4; }
    .log{ margin-top:8px; max-height:120px; overflow-y:auto; font-size:10.5px; font-family:ui-monospace,Menlo,monospace; background:#0a0e15; border:1px solid #1f2734; border-radius:8px; padding:6px 8px; }
    .log div{ padding:2px 0; color:#7e8aa0;}
    .log .ok{color:#7ee3c7}.log .err{color:#ff8585}.log .warn{color:#f0c674}
    .hint{ font-size:11px; color:#8b95a5; line-height:1.5; }
    a.link{ color:#2dd4bf; text-decoration:none; font-weight:600; } a.link:hover{text-decoration:underline;}
    .hidden{ display:none !important; }

    .switch{ position:relative; display:inline-block; width:42px; height:24px; flex:none;}
    .switch input{ display:none;}
    .switch .sl{ position:absolute; inset:0; background:#2a3240; border-radius:24px; transition:.2s; cursor:pointer;}
    .switch .sl:before{ content:''; position:absolute; width:18px; height:18px; left:3px; top:3px; background:#fff; border-radius:50%; transition:.2s;}
    .switch input:checked + .sl{ background:linear-gradient(135deg,#2dd4bf,#14b8a6);}
    .switch input:checked + .sl:before{ transform:translateX(18px);}
    .statusdot{ display:inline-block; width:7px; height:7px; border-radius:50%; background:#3a4658; margin-right:5px; vertical-align:middle;}
    .statusdot.on{ background:#2dd4bf; box-shadow:0 0 6px #2dd4bf;}

    .dmlist{ max-height:220px; overflow-y:auto; border:1px solid #2a3240; border-radius:10px; margin-top:8px;}
    .dmrow{ display:flex; align-items:center; gap:8px; padding:8px 10px; border-bottom:1px solid #1a2130; font-size:12px; cursor:pointer;}
    .dmrow:last-child{ border-bottom:none;} .dmrow:hover{ background:#131a26;}
    .dmrow input{ accent-color:#2dd4bf; width:15px; height:15px;}
    .dmrow .nm{ flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .dmrow .dt{ font-size:10px; color:#7e8aa0;}

    .trow{ display:flex; gap:8px; padding:8px 10px; border-bottom:1px solid #1a2130; font-size:12px; cursor:pointer; align-items:flex-start;}
    .trow:last-child{ border-bottom:none;} .trow:hover{ background:#131a26;}
    .trow input{ accent-color:#2dd4bf; width:15px; height:15px; margin-top:2px; flex:none;}
    .trow .body{ flex:1; min-width:0;}
    .trow .txt{ color:#cdd6e0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;}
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

    #toast{ position:absolute; left:12px; right:12px; bottom:12px; display:flex; flex-direction:column; gap:6px; pointer-events:none; z-index:15;}
    .toast-item{ background:#1b2230; border:1px solid #2a3240; color:#e6edf3; border-radius:10px; padding:9px 12px; font-size:11.5px; opacity:0; transform:translateY(8px); transition:.25s; box-shadow:0 8px 20px rgba(0,0,0,.45);}
    .toast-item.show{ opacity:1; transform:none;}
    .toast-item.ok{ border-color:rgba(45,212,191,.5);} .toast-item.warn{ border-color:rgba(240,198,116,.5);} .toast-item.err{ border-color:rgba(239,68,68,.5);}
    .confetti{ position:fixed; inset:0; pointer-events:none; z-index:2147483647; overflow:hidden;}
    .confetti i{ position:absolute; top:-12px; width:9px; height:14px; border-radius:2px; animation:xcfall 2.6s linear forwards;}
    @keyframes xcfall{ to{ transform:translateY(106vh) rotate(680deg); opacity:.15;} }
  `;

  const FAB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="white" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const MARK_SVG = `<svg viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="#04201b" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const GOAL_CARDS_HTML = GOALS.map((g) => `
    <button class="goal${g.danger ? ' danger' : ''}" data-goal="${g.id}">
      <span class="gic">${g.icon}</span>
      <span class="gtxt">
        <span class="gt">${escapeHtml(g.title)}${g.badge ? `<span class="gbadge">${escapeHtml(g.badge)}</span>` : ''}</span>
        <span class="gd">${escapeHtml(g.desc)}</span>
      </span>
      <span class="garr">›</span>
    </button>
  `).join('');

  const PANEL_HTML = `
    <div class="hd">
      <div class="logo">${MARK_SVG}</div>
      <div>
        <h1>XtraClean <span class="vpill">v${VERSION}</span></h1>
        <div class="sub" id="acct">Detecting your X account…</div>
      </div>
      <button class="x" id="close" title="Close (Esc)">×</button>
    </div>
    <div class="tabs" id="tabs">
      <button data-view="clean" class="on">Clean</button>
      <button data-view="triage">Privacy</button>
      <button data-view="auto">Auto</button>
      <button data-view="dm">DMs</button>
      <button data-view="fp">More</button>
    </div>
    <div class="body">
      <div class="scan-banner hidden" id="scanBanner">
        <div class="spin"></div>
        <div class="st" id="scanText">Collecting your posts…</div>
        <button class="btn sm ghost" id="stopScanBtn" style="flex:0 0 auto;">Stop</button>
      </div>

      <!-- ============================ CLEAN VIEW (GUIDED 3-STEP) ============================ -->
      <div class="view on" id="view-clean">
        <div class="stepper" id="stepper">
          <button data-step="1" class="on"><span class="num">1</span>Pick goal</button>
          <button data-step="2"><span class="num">2</span>Review</button>
          <button data-step="3"><span class="num">3</span>Clean</button>
        </div>

        <!-- STEP 1: PICK GOAL -->
        <div class="step-pane on" id="step-1">
          <div class="trust">🔒 100% private in your browser · <b>Nothing deletes until Step 3</b> — you’ll always preview &amp; back up first.</div>
          <div class="step-head">What would you like to clean?</div>
          <div class="step-sub">Tap any goal below — XtraClean automatically opens the right X page and gathers your posts for review.</div>
          <div class="goals" id="goalCards">${GOAL_CARDS_HTML}</div>

          <div style="margin-top:12px;">
            <button class="adv-toggle" id="archiveToggle">📦 Have 3,200+ posts? Import your X Archive<span class="chev">▸</span></button>
            <div id="archiveDrawer" class="hidden" style="margin-top:8px;">
              <div class="card">
                <div class="hint" style="margin-bottom:8px;">
                  <b>Why use an archive?</b> X only lets you scroll back ~3,200 posts on your profile. Your official X data download reaches <b>every post you ever made</b>.<br>
                  1. <a class="link" href="https://x.com/settings/download_your_data" target="_blank" rel="noopener">Open X Archive Settings ↗</a> and request your data.<br>
                  2. When X emails your <b>.zip</b> file, drop it right below (no unzipping needed!).
                </div>
                <div class="dropzone" id="dropzone">
                  <b>Drop your X archive .zip, tweets.js, like.js, or backup .json</b>
                  <small>Handles multi-GB archives without freezing Chrome</small>
                </div>
                <input type="file" id="fileInput" multiple accept=".zip,.js,.json,application/javascript,application/zip,application/json" class="hidden" />
              </div>
            </div>
          </div>
          <div class="hint" id="poolLine" style="margin-top:9px;"></div>
        </div>

        <!-- STEP 2: REVIEW & BACK UP -->
        <div class="step-pane" id="step-2">
          <div class="card">
            <div class="summary-sentence" id="selectionSentence">Scanning…</div>
            <div class="pills" id="matchPills"></div>
            <input type="search" id="previewSearch" placeholder="Search these items or click Keep on anything to save it…">
            <div class="sample" id="sample"></div>
          </div>

          <div class="card safe" id="backupCard">
            <div class="top">
              <div style="flex:1">
                <h3 id="backupTitle">🛡️ Save a copy before deleting (recommended)</h3>
                <p id="backupSub">Downloads a searchable offline webpage of your posts to your computer.</p>
              </div>
            </div>
            <div class="row" style="margin-top:9px;margin-bottom:0;">
              <button class="btn primary sm" id="archiveBtn">⤓ Save offline backup (.html)</button>
              <button class="btn sm" id="csvBtn" style="flex:0 0 auto;" title="Excel / Google Sheets">CSV</button>
              <button class="btn sm" id="backupBtn" style="flex:0 0 auto;" title="Re-importable JSON">JSON</button>
            </div>
          </div>

          <div class="sec" style="margin-top:10px;">
            <button class="adv-toggle" id="advToggle">🎛️ Fine-tune what’s included<span class="chev">▸</span></button>
            <div id="advBody" class="hidden" style="margin-top:8px;">
              <div class="card">
                <label class="f" style="margin-top:0;">Item types</label>
                <div class="chips" id="typeChips">
                  <span class="chip on" data-type="post">Posts</span>
                  <span class="chip on" data-type="reply">Replies</span>
                  <span class="chip on" data-type="repost">Reposts</span>
                  <span class="chip on" data-type="quote">Quotes</span>
                  <span class="chip on" data-kind="like">Likes</span>
                </div>
                <label class="f">Quick age filter</label>
                <div class="chips" id="quickAge">
                  <span class="chip" data-age="all">All dates</span>
                  <span class="chip" data-age="30">30+ days old</span>
                  <span class="chip" data-age="90">90+ days old</span>
                  <span class="chip" data-age="365">1+ year old</span>
                </div>
                <div class="two" style="margin-top:6px;">
                  <div><label class="f">From date</label><input type="date" id="dateFrom"></div>
                  <div><label class="f">To date</label><input type="date" id="dateTo"></div>
                </div>
                <label class="f">Keep posts containing these words <span style="color:#6b7688">(comma-sep)</span></label>
                <input type="search" id="excludeKeyword" placeholder="e.g. portfolio, launch, wedding">
                <label class="f">Only delete posts containing <span style="color:#6b7688">(optional)</span></label>
                <input type="search" id="keyword" placeholder="word, phrase, or @handle">
                <label class="chk" style="margin-top:3px;"><input type="checkbox" id="useRegex"> Use regular expression</label>
                <div class="two" style="margin-top:4px;">
                  <div><label class="f">Keep posts with ≥ likes</label><input type="number" id="keepAbove" placeholder="e.g. 50" min="0"></div>
                  <div>
                    <label class="f">Media</label>
                    <select id="mediaFilter">
                      <option value="all">All</option>
                      <option value="only">Photos/videos only</option>
                      <option value="none">Text only</option>
                    </select>
                  </div>
                </div>
                <label class="chk" style="margin-top:6px;"><input type="checkbox" id="protectPinned" checked> Always keep my pinned post</label>
                <label class="f">Protected post IDs <span style="color:#6b7688">(never deleted)</span></label>
                <input type="text" id="protectIds" placeholder="Added automatically when you click Keep">
              </div>
            </div>
          </div>

          <div class="row" style="margin-top:10px;">
            <button class="btn primary" id="toStep3Btn">Continue to clean →</button>
          </div>
          <div class="row" style="margin-bottom:0;">
            <button class="btn sm" id="quickDryRunBtn">🧪 Safe test first (Dry Run)</button>
            <button class="btn sm ghost" id="rescanBtn" style="flex:0 0 auto;">⟳ Re-scan</button>
            <button class="btn sm ghost" id="backTo1Btn" style="flex:0 0 auto;">← Goals</button>
          </div>
        </div>

        <!-- STEP 3: CLEAN -->
        <div class="step-pane" id="step-3">
          <!-- Pre-run confirmation card -->
          <div id="preRunCard">
            <div class="card">
              <div class="step-head" style="margin-bottom:4px;">Final check</div>
              <div class="hint" id="step3Summary" style="color:#cdd6e0;">Nothing selected yet.</div>
              <div class="hint" id="step3BackupNote" style="margin-top:6px;"></div>
            </div>
            <div class="card">
              <label class="f" style="margin-top:0;">Cleaning speed</label>
              <div class="seg" id="speedSeg" style="margin-bottom:6px;">
                <button data-speed="stealth">🐢 Gentle</button>
                <button data-speed="safe" class="on">🛡️ Balanced</button>
                <button data-speed="fast">⚡ Fast</button>
              </div>
              <div class="hint" id="delayVal">1.2s (random 0.7–1.7s) · Automatically slows down if X rate limits you.</div>
              <input type="range" id="delay" min="300" max="4000" step="100" value="1200" style="width:100%; accent-color:#2dd4bf; margin-top:6px;">
              <label class="chk" style="margin-top:6px;"><input type="checkbox" id="dryRun"> 🧪 Safe test mode (simulate without deleting)</label>
            </div>
            <div class="row">
              <button class="btn danger" id="startBtn">Permanently delete</button>
            </div>
            <div class="row" style="margin-bottom:0;">
              <button class="btn sm ghost" id="backTo2Btn">← Back to review</button>
            </div>
          </div>

          <!-- Active / Paused / Done card -->
          <div id="activeRunCard" class="hidden">
            <div class="card">
              <div class="run-headline" id="runHeadline">Cleaning your X…</div>
              <div class="prog"><i id="bar"></i></div>
              <div class="stats">
                <div class="stat"><b id="sDone">0</b><small id="sDoneLbl">Removed</small></div>
                <div class="stat"><b id="sLeft">0</b><small>Left</small></div>
                <div class="stat"><b id="sFail">0</b><small>Failed</small></div>
                <div class="stat"><b id="sEta">–</b><small>Time left</small></div>
              </div>
              <div class="ratemeter" id="rateMeter"></div>
            </div>

            <!-- Plain-English Error Recovery Card -->
            <div class="card err hidden" id="errCard">
              <div class="top"><div style="flex:1"><h3 id="errTitle"></h3><p id="errBody"></p></div></div>
              <button class="btn primary sm hidden" id="errActionBtn" style="margin-top:8px;width:100%;"></button>
            </div>

            <!-- Controls while running or paused -->
            <div id="runControls">
              <div class="row">
                <button class="btn primary" id="pauseBtn">Pause (save progress)</button>
                <button class="btn ghost" id="stopBtn" style="flex:0 0 auto;">Cancel</button>
              </div>
              <div class="hint" style="text-align:center;margin-bottom:10px;">Tip: Click <b>Pause</b> if you want to close Chrome or restart your PC and continue later.</div>
            </div>

            <!-- Completion card -->
            <div id="doneCard" class="card safe hidden">
              <div class="top"><div style="flex:1"><h3 id="doneTitle">🎉 All done!</h3><p id="doneSub"></p></div></div>
              <div class="row" style="margin-top:10px;margin-bottom:6px;">
                <button class="btn primary sm" id="nextStepBtn">Now clean your Likes →</button>
              </div>
              <div class="row" style="margin-bottom:0;">
                <button class="btn sm" id="doneReceiptBtn">⤓ Save receipt</button>
                <button class="btn sm ghost" id="startOverBtn">Clean something else</button>
              </div>
            </div>

            <button class="adv-toggle" id="logToggle" style="margin-top:6px;">Technical log <span class="n" id="logCount" style="margin-left:6px;background:#232a36;padding:1px 6px;border-radius:10px;font-size:10px;">0</span><span class="chev">▸</span></button>
            <div class="log hidden" id="log"></div>
          </div>
        </div>
      </div>

      <!-- ============================ PRIVACY / TRIAGE VIEW ============================ -->
      <div class="view" id="view-triage">
        <div class="sec">
          <div class="step-head">Privacy &amp; Regret Scanner <span class="vpill" id="aiBadge" style="margin-left:4px;">on-device</span></div>
          <div class="step-sub">Automatically finds leaked emails, phone numbers, API keys, profanity, and risky old posts so you can review &amp; delete only the ones you want gone.</div>
          <div class="card err hidden" id="piiAlert"></div>
          <div class="row">
            <button class="btn primary" id="triageRun">🔍 Scan &amp; check my posts</button>
            <button class="btn" id="triageAI" style="flex:0 0 auto;" title="Refine top 50 with Chrome's on-device AI">🧠 AI</button>
          </div>
          <div class="chips" id="triageCats" style="margin-top:6px;">
            <span class="chip on" data-cat="all">All</span>
            <span class="chip" data-cat="privacy">🔐 Privacy/PII</span>
            <span class="chip" data-cat="profanity">Profanity</span>
            <span class="chip" data-cat="hostile">Hostile</span>
            <span class="chip" data-cat="political">Political</span>
            <span class="chip" data-cat="risky">Risky</span>
            <span class="chip" data-cat="spam">Promo</span>
          </div>
          <div class="two" style="margin-top:6px;align-items:center;">
            <div><label class="f">Risk level ≥ <b id="thVal">35</b></label>
              <input type="range" id="thresh" min="10" max="90" step="5" value="35" style="width:100%;accent-color:#2dd4bf;"></div>
            <div style="display:flex;gap:5px;justify-content:flex-end;padding-top:14px;">
              <button class="btn sm" id="triageAll" style="flex:0 0 auto;">Select all</button>
              <button class="btn sm ghost" id="triageNone" style="flex:0 0 auto;">Clear</button>
            </div>
          </div>
          <div id="triageList" class="dmlist" style="max-height:280px;"><div class="hint" style="padding:12px;">Click <b>Scan &amp; check my posts</b> above — we’ll automatically collect your posts and highlight anything risky.</div></div>
          <button class="btn danger" id="triageDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div>

      <!-- ============================ AUTO-CLEAN VIEW ============================ -->
      <div class="view" id="view-auto">
        <div class="sec">
          <div class="step-head">Auto-Clean (Set &amp; Forget)</div>
          <div class="step-sub">Automatically sweeps old posts whenever you visit your X profile, so your history stays clean without effort.</div>
          <div class="card">
            <div class="top">
              <div style="flex:1">
                <h3>Keep my X clean automatically</h3>
                <p id="acStatus"><span class="statusdot"></span>Off</p>
              </div>
              <label class="switch"><input type="checkbox" id="acEnabled"><span class="sl"></span></label>
            </div>
            <label class="f" style="margin-top:10px;">Delete anything older than</label>
            <div class="chips" id="acAge">
              <span class="chip" data-days="1">24 hours</span>
              <span class="chip" data-days="7">7 days</span>
              <span class="chip on" data-days="30">30 days</span>
              <span class="chip" data-days="90">90 days</span>
              <span class="chip" data-days="365">1 year</span>
            </div>
            <label class="f" style="margin-top:8px;">What to include</label>
            <div class="chips" id="acTypes">
              <span class="chip on" data-ac="posts">Posts</span>
              <span class="chip on" data-ac="replies">Replies</span>
              <span class="chip on" data-ac="reposts">Reposts</span>
              <span class="chip" data-ac="likes">Likes</span>
            </div>
            <div class="two" style="margin-top:8px;">
              <div><label class="f">Keep posts with ≥ likes</label><input type="number" id="acKeepAbove" min="0" placeholder="e.g. 50"></div>
              <div><label class="f">Sweep at most every</label>
                <select id="acEvery">
                  <option value="6">6 hours</option>
                  <option value="24">24 hours</option>
                  <option value="168">Weekly</option>
                </select>
              </div>
            </div>
            <button class="btn primary" id="acRunNow" style="margin-top:12px;width:100%;">Run a sweep right now</button>
          </div>
          <div class="hint" id="acLast"></div>
        </div>
      </div>

      <!-- ============================ DM VIEW ============================ -->
      <div class="view" id="view-dm">
        <div class="sec">
          <div class="step-head">Clean Direct Messages <span class="vpill" id="dmCount" style="margin-left:4px;">0</span></div>
          <div class="step-sub">Scans both your main inbox and message requests. Deletes selected chats for you (the other person keeps their copy).</div>
          <div class="row">
            <button class="btn primary" id="dmScanBtn">⟳ Scan my inbox</button>
            <button class="btn ghost" id="dmStopBtn" style="flex:0 0 auto;">Stop</button>
          </div>
          <div class="two" style="margin-bottom:7px;">
            <input type="search" id="dmSearch" placeholder="Search @handle or group…">
            <select id="dmTypeFilter" style="max-width:110px;">
              <option value="all">All chats</option>
              <option value="ONE_TO_ONE">1:1 only</option>
              <option value="GROUP_DM">Groups</option>
            </select>
          </div>
          <div class="chips" id="dmAgeChips" style="margin-bottom:8px;">
            <span class="chip on" data-dmage="0">All dates</span>
            <span class="chip" data-dmage="30">Older than 30d</span>
            <span class="chip" data-dmage="365">Older than 1y</span>
          </div>
          <div class="row">
            <button class="btn sm" id="dmAll">Select shown</button>
            <button class="btn sm" id="dmNone">Clear selection</button>
          </div>
          <div class="prog hidden" id="dmProgWrap" style="margin-bottom:6px;"><i id="dmBar"></i></div>
          <div class="dmlist" id="dmList"><div class="hint" style="padding:12px;">1. Click <b>Scan my inbox</b> above.<br>2. Tick the chats you want removed (or click <b>Select shown</b>).<br>3. Click <b>Delete selected</b>.</div></div>
          <button class="btn danger" id="dmDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div>

      <!-- ============================ MORE / HELP / DIAGNOSTICS VIEW ============================ -->
      <div class="view" id="view-fp">
        <div class="sec">
          <div class="step-head">More Cleanup Tools</div>
          <div class="step-sub">Clear bookmarks, mutes, and blocks in one click — 100% locally in your browser.</div>
          <button class="btn" id="fpBookmarks" style="width:100%;margin-bottom:7px;">🔖 Clear all bookmarks</button>
          <button class="btn" id="fpMutes" style="width:100%;margin-bottom:7px;">🔇 Unmute everyone</button>
          <button class="btn" id="fpBlocks" style="width:100%;margin-bottom:7px;">🚫 Unblock everyone</button>
          <div class="row" style="justify-content:space-between;align-items:center;">
            <div class="hint" id="fpStatus"></div>
            <button class="btn ghost sm" id="fpStop" style="flex:0 0 auto;">Stop</button>
          </div>
        </div>

        <div class="sec">
          <button class="adv-toggle" id="faqToggle">❓ Quick Help &amp; FAQ<span class="chev">▸</span></button>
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
                <dd>Never. There is no XtraClean server. Everything runs inside your browser tab using your own logged-in X session.</dd>
              </dl>
            </div>
          </div>
        </div>

        <div class="sec">
          <button class="adv-toggle" id="diagToggle">🩺 Troubleshooting &amp; Settings Backup<span class="chev">▸</span></button>
          <div id="diagBody" class="hidden" style="margin-top:8px;">
            <div class="card">
              <div class="row">
                <button class="btn sm" id="diagRun">Check health</button>
                <button class="btn sm" id="diagRefresh">⟳ Refresh X IDs</button>
                <button class="btn sm ghost" id="diagExport" style="flex:0 0 auto;">Export</button>
              </div>
              <div class="diag" id="diagOut">Click “Check health” to check your X session &amp; endpoints.</div>
              <div class="row" style="margin-top:10px;margin-bottom:0;">
                <button class="btn sm" id="fpReport">⤓ Wipe receipt</button>
                <button class="btn sm" id="expSettings">⤓ Export rules</button>
                <button class="btn sm" id="impSettingsBtn">⤒ Import rules</button>
              </div>
              <input type="file" id="impSettingsFile" accept=".json,application/json" class="hidden" />
            </div>
          </div>
        </div>
      </div>

      <div class="hint" style="text-align:center;margin-top:6px;">XtraClean v${VERSION} · 100% private · Press Alt+Shift+X anytime</div>
    </div>

    <!-- Sleek inline confirmation modal (replaces browser confirm()) -->
    <div class="modal-bg hidden" id="xcModal">
      <div class="modal-box">
        <h3 id="mTitle">Confirm</h3>
        <p id="mBody"></p>
        <div class="modal-tip hidden" id="mTip"></div>
        <div class="row" style="margin-bottom:0;">
          <button class="btn ghost" id="mCancel">Cancel</button>
          <button class="btn danger" id="mOk">Confirm</button>
        </div>
      </div>
    </div>
  `;

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'xtraclean-root';
    root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.title = 'XtraClean — bulk-delete your X activity (Alt+Shift+X)';
    fab.innerHTML = FAB_ICON_SVG + '<span class="fab-badge" id="fabBadge"></span>';
    fab.setAttribute('aria-label', 'Open XtraClean');
    fab.onclick = togglePanel;
    root.appendChild(fab);

    const coach = document.createElement('div');
    coach.className = 'coach hidden';
    coach.innerHTML = '<span class="cx">×</span>👋 Clean your X in 3 easy steps<small>Click here — always previews before deleting</small>';
    coach.onclick = () => { dismissCoach(); openPanel(); };
    root.appendChild(coach);

    const panel = document.createElement('div');
    panel.className = 'panel hidden';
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
    };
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
        root.querySelectorAll('#quickAge .chip').forEach((x) => x.classList.remove('on'));
        c.classList.add('on');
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
        c.classList.toggle('on');
        if (c.dataset.type) Settings.types[c.dataset.type] = c.classList.contains('on');
        if (c.dataset.kind === 'like') Settings.deleteLikes = c.classList.contains('on');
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

    $('#archiveBtn', root).onclick = () => {
      const items = State.items.length ? State.items : (State._matchedItems || []);
      if (!items.length) { toast('Nothing to back up yet.', 'warn'); return; }
      const h = State.handle || 'you';
      downloadFile(buildArchiveHTML(h, items), `xtraclean-archive-${h}-${Date.now()}.html`, 'text/html');
      markBackedUp();
      toast(`Saved searchable HTML backup (${fmt(items.length)} items).`, 'ok');
    };
    $('#csvBtn', root).onclick = () => {
      const items = State._matchedItems?.length ? State._matchedItems : State.items;
      if (!items.length) { toast('Nothing to export yet.', 'warn'); return; }
      const h = State.handle || 'x';
      downloadFile(buildCsvBackup(State.handle, items), `xtraclean-export-${h}-${Date.now()}.csv`, 'text/csv;charset=utf-8');
      markBackedUp();
      toast(`Exported ${fmt(items.length)} item(s) to CSV.`, 'ok');
    };
    $('#backupBtn', root).onclick = () => {
      const items = State._matchedItems?.length ? State._matchedItems : State.items;
      if (!items.length) { toast('Nothing to back up yet.', 'warn'); return; }
      const h = State.handle || 'x';
      downloadFile(buildJsonBackup(State.handle, items), `xtraclean-backup-${h}-${Date.now()}.json`, 'application/json');
      markBackedUp();
      toast(`Saved JSON backup (${fmt(items.length)} items).`, 'ok');
    };

    // Step navigation buttons
    $('#toStep3Btn', root).onclick = () => {
      const matched = applyFilters();
      if (!matched.length) { toast('0 items selected — adjust filters or scan a page first.', 'warn'); return; }
      goToStep(3);
    };
    $('#quickDryRunBtn', root).onclick = () => {
      const matched = applyFilters();
      if (!matched.length) { toast('0 items selected to test.', 'warn'); return; }
      Settings.dryRun = true;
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
        const sp = SPEED_PRESETS[b.dataset.speed];
        if (!sp) return;
        Settings.delayMs = sp.delayMs;
        $('#delay', root).value = sp.delayMs;
        $('#delayVal', root).textContent = formatDelayRange(sp.delayMs) + ' · Auto-slows if X throttles you.';
        root.querySelectorAll('#speedSeg button').forEach((x) => x.classList.toggle('on', x === b));
        saveSettingsOnly();
      };
    });
    $('#delay', root).addEventListener('input', (e) => {
      Settings.delayMs = parseInt(e.target.value, 10);
      $('#delayVal', root).textContent = formatDelayRange(Settings.delayMs) + ' · Auto-slows if X throttles you.';
      syncSpeedButtons();
      saveSettingsOnly();
    });
    $('#dryRun', root).addEventListener('change', (e) => {
      Settings.dryRun = e.target.checked;
      saveSettingsOnly();
      renderStep3Summary();
    });

    $('#startBtn', root).onclick = async () => {
      const matched = applyFilters();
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
      if (State.status === 'paused' && State.queue.length) { State.pauseUntil = 0; State.lastErrorCard = null; runQueue(true); }
      else pauseRun();
    };
    $('#stopBtn', root).onclick = async () => {
      const ok = await askConfirm({
        title: 'Cancel this cleanup job?',
        body: 'This clears the remaining queue. Items already deleted stay deleted (and are remembered so they won’t be re-queued).',
        tip: 'Want to continue after restarting Chrome or your PC? Click Keep Running and use Pause instead.',
        confirmText: 'Yes, cancel job',
        cancelText: 'Keep running',
        danger: true,
      });
      if (ok) { stopRun(); goToStep(1); }
    };

    $('#doneReceiptBtn', root).onclick = () => {
      const text = buildWipeReport({
        handle: State.handle, done: State.progress.done, failed: State.progress.failed,
        skipped: State.progress.skipped, footprint: State.footprint, dryRun: Settings.dryRun,
      });
      downloadFile(text, `xtraclean-receipt-${State.handle || 'x'}-${Date.now()}.txt`, 'text/plain');
      toast('Saved wipe receipt.', 'ok');
    };
    $('#startOverBtn', root).onclick = () => { State.status = 'idle'; goToStep(1); renderRun(); };

    // Auto-clean controls
    $('#acEnabled', root).addEventListener('change', (e) => {
      Settings.autoClean.enabled = e.target.checked;
      saveSettingsOnly();
      renderAutoClean();
      toast(e.target.checked ? 'Auto-Clean is ON.' : 'Auto-Clean paused.', e.target.checked ? 'ok' : 'info');
    });
    root.querySelectorAll('#acAge .chip').forEach((c) => {
      c.onclick = () => {
        root.querySelectorAll('#acAge .chip').forEach((x) => x.classList.remove('on'));
        c.classList.add('on');
        Settings.autoClean.maxAgeDays = parseInt(c.dataset.days, 10);
        saveSettingsOnly();
        renderAutoClean();
      };
    });
    root.querySelectorAll('#acTypes .chip').forEach((c) => {
      c.onclick = () => { c.classList.toggle('on'); Settings.autoClean[c.dataset.ac] = c.classList.contains('on'); saveSettingsOnly(); renderAutoClean(); };
    });
    $('#acKeepAbove', root).addEventListener('input', (e) => { Settings.autoClean.keepAboveLikes = e.target.value; saveSettingsOnly(); renderAutoClean(); });
    $('#acEvery', root).addEventListener('change', (e) => { Settings.autoClean.everyHours = parseInt(e.target.value, 10); saveSettingsOnly(); renderAutoClean(); });
    $('#acRunNow', root).onclick = () => runAutoClean({ navigate: true });

    // DM controls
    $('#dmScanBtn', root).onclick = async () => {
      toast('Scanning your inbox (main + message requests)…');
      try {
        State.dmConvs = await dmScanAll((n) => { const el = $('#dmCount', root); if (el) el.textContent = fmt(n); });
        renderDM();
        toast(`Found ${State.dmConvs.length} conversation(s).`, 'ok');
      } catch (e) {
        const msg =
          e.message === 'NO_AUTH' ? 'Sign in to X first.' :
          /DM_HTTP_(403|404)/.test(e.message) ? 'X blocked legacy DM inbox scanning for this account.' :
          'Inbox scan failed (' + e.message + ').';
        toast(msg, 'err');
      }
    };
    $('#dmStopBtn', root).onclick = () => { State.abort = true; };
    $('#dmSearch', root).addEventListener('input', (e) => { State.dmSearch = e.target.value; renderDM(); });
    $('#dmTypeFilter', root).addEventListener('change', (e) => { State.dmTypeFilter = e.target.value; renderDM(); });
    root.querySelectorAll('#dmAgeChips .chip').forEach((c) => {
      c.onclick = () => {
        root.querySelectorAll('#dmAgeChips .chip').forEach((x) => x.classList.remove('on'));
        c.classList.add('on');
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
        root.querySelectorAll('#triageCats .chip').forEach((x) => x.classList.remove('on'));
        c.classList.add('on');
        State.triage.category = c.dataset.cat;
        renderTriage();
      };
    });
    $('#triageAll', root).onclick = () => { filteredTriageResults().forEach((r) => State.triage.sel.add(r.it.id)); renderTriage(); };
    $('#triageNone', root).onclick = () => { State.triage.sel.clear(); renderTriage(); };
    $('#triageDelete', root).onclick = () => triageDeleteSelected();
    $('#triageAI', root).onclick = async () => {
      if (!State.triage.results.length) { toast('Click “Scan & check my posts” first.', 'warn'); return; }
      State.abort = false;
      const top = State.triage.results.slice(0, 50);
      const ok = await TriageMod.aiRefine(top, {
        isAborted: () => State.abort,
        onStatus: (m, k) => toast(m, k),
        onProgress: (i, n) => { const b = $('#triageAI', root); if (b) b.textContent = `🧠 ${i}/${n}`; },
      });
      const b = $('#triageAI', root);
      if (b) b.textContent = '🧠 AI';
      if (ok) { State.triage.results.sort((a, b2) => b2.score - a.score); toast('AI deep-scan complete.', 'ok'); renderTriage(); }
    };

    // More / Diagnostics controls
    $('#fpBookmarks', root).onclick = () => clearBookmarks();
    $('#fpMutes', root).onclick = () => wipeUsers('mutes/users', 'mutes');
    $('#fpBlocks', root).onclick = () => wipeUsers('blocks', 'blocks');
    $('#fpStop', root).onclick = () => { State.abort = true; toast('Stopping…', 'warn'); };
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
        skipped: State.progress.skipped, footprint: State.footprint, dryRun: Settings.dryRun,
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
      try {
        const j = JSON.parse(await f.text());
        const src = j && j.settings ? j.settings : j;
        if (!src || typeof src !== 'object') throw new Error('Invalid rules file');
        if (src.types) Settings.types = { ...Settings.types, ...src.types };
        if (src.autoClean) Settings.autoClean = { ...Settings.autoClean, ...src.autoClean };
        for (const k of ['delayMs', 'dryRun', 'dateFrom', 'dateTo', 'keyword', 'excludeKeyword', 'useRegex', 'deleteLikes', 'deleteTweets', 'keepAboveLikes', 'mediaFilter', 'protectIds', 'protectPinned']) {
          if (k in src) Settings[k] = src[k];
        }
        saveSettingsOnly();
        syncSettingsToUI();
        applyFilters();
        toast('Imported filter rules.', 'ok');
      } catch (err) { toast('Invalid rules JSON: ' + err.message, 'err'); }
    };
  }

  // --- renderers -------------------------------------------------------------
  function goToStep(step) {
    State.step = clamp(step, 1, 3);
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
    root.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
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
      b.classList.toggle('on', !!sp && sp.delayMs === Settings.delayMs);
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
    $('#delayVal', root).textContent = formatDelayRange(Settings.delayMs) + ' · Auto-slows if X throttles you.';
    syncSpeedButtons();
    root.querySelectorAll('#typeChips .chip').forEach((c) => {
      if (c.dataset.type) c.classList.toggle('on', !!Settings.types[c.dataset.type]);
      if (c.dataset.kind === 'like') c.classList.toggle('on', Settings.deleteLikes);
    });
    renderStep3Summary();
    renderAutoClean();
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
      if (State.status === 'running' || State.status === 'scanning') return;
      if (State.status === 'paused') { State.status = 'idle'; clearPersisted(); }
      State.items = []; State._matchedItems = []; State.queue = []; State.backedUp = false;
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
      s.innerHTML = `<div class="hint" style="padding:8px 0;">${matched.length ? 'No items match your search.' : 'Nothing matched — try adjusting “Fine-tune what’s included” below.'}</div>`;
      return;
    }
    s.innerHTML =
      view.slice(0, 60).map((i) => {
        const d = i.time ? new Date(i.time).toLocaleDateString() : '—';
        const tag = i.kind === 'like' ? '♥ like' : i.type;
        const txt = (i.text || '(no text)').replace(/\n/g, ' ').slice(0, 52);
        return `<div class="srow"><span class="stxt">[${escapeHtml(tag)}] ${escapeHtml(d)} — ${escapeHtml(txt)}</span><button class="sact" data-protect="${escapeHtml(i.id)}" title="Keep this post safe forever">Keep</button><a class="sact" href="${escapeHtml(itemUrl(i, State.handle))}" target="_blank" rel="noopener" title="Open on X">↗</a></div>`;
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
    if (el) el.textContent = describeSelection(sum, State.items.length, Settings.dryRun);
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
    if (lbl) lbl.textContent = Settings.dryRun ? 'Tested' : 'Removed';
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
      if (badge) { badge.textContent = short; badge.classList.add('show'); badge.classList.toggle('warn', rateWaitSec > 0 || State.status === 'paused'); }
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
    $('#bar', root).style.width = pct + '%';
    $('#sDone', root).textContent = fmt(p.done);
    $('#sLeft', root).textContent = fmt(State.queue.length);
    $('#sFail', root).textContent = fmt(p.failed);
    $('#sEta', root).textContent = etaText();

    const paused = State.status === 'paused';
    const done = State.status === 'done';
    const hl = $('#runHeadline', root);
    if (hl) {
      if (msg) hl.textContent = msg;
      else if (done) hl.textContent = Settings.dryRun ? `🧪 Safe test complete (${fmt(p.done)} checked)` : `✓ Finished — ${fmt(p.done)} item(s) removed`;
      else if (paused) hl.textContent = `⏸ Paused — ${fmt(State.queue.length)} left (safe to close Chrome)`;
      else hl.textContent = `${Settings.dryRun ? 'Testing' : 'Cleaning your X'}… ${fmt(p.done)} of ${fmt(totalForBar)} done`;
    }

    const ctrl = $('#runControls', root);
    if (ctrl) ctrl.classList.toggle('hidden', done);
    const pauseBtn = $('#pauseBtn', root);
    if (pauseBtn) pauseBtn.textContent = paused ? '▶ Resume' : '⏸ Pause (save progress)';

    // Plain-English error recovery card
    const ec = $('#errCard', root);
    if (ec) {
      if (State.lastErrorCard) {
        ec.classList.remove('hidden');
        $('#errTitle', root).textContent = State.lastErrorCard.title;
        $('#errBody', root).textContent = State.lastErrorCard.body;
        const ab = $('#errActionBtn', root);
        if (State.lastErrorCard.action && State.lastErrorCard.actionLabel) {
          ab.textContent = State.lastErrorCard.actionLabel;
          ab.classList.remove('hidden');
          ab.onclick = async () => {
            if (State.lastErrorCard.action === 'reload') location.reload();
            else if (State.lastErrorCard.action === 'refresh_ids') {
              await runDiagnostics(true);
              State.lastErrorCard = null;
              toast('Refreshed X endpoints — press Resume to continue.', 'ok');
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
        $('#doneTitle', root).textContent = Settings.dryRun ? '🧪 Safe test passed!' : '🎉 All clean!';
        $('#doneSub', root).textContent = Settings.dryRun
          ? `Simulated ${fmt(p.done)} item(s) with zero changes. Go back to Step 3 and uncheck Safe test mode when ready.`
          : `Removed ${fmt(p.done)} item(s) from @${State.handle || 'your account'}.${State.lastHadLikes ? ' (Note: X’s Likes page may cache old likes for a short time.)' : ''}`;
        const next = suggestNextStep({ page: pageContext().page, hadLikes: State.lastHadLikes, autoCleanEnabled: Settings.autoClean.enabled });
        const nb = $('#nextStepBtn', root);
        if (nb) {
          nb.textContent = Settings.dryRun ? 'Switch to real delete →' : next.label;
          nb.onclick = () => {
            if (Settings.dryRun) {
              Settings.dryRun = false;
              State.status = 'idle';
              syncSettingsToUI();
              applyFilters();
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
    if (State.status !== 'running' || !p.startedAt || p.done === 0) return '–';
    const rate = p.done / Math.max(nowSec() - p.startedAt, 1);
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
    root.querySelectorAll('#acAge .chip').forEach((c) => c.classList.toggle('on', parseInt(c.dataset.days, 10) === ac.maxAgeDays));
    root.querySelectorAll('#acTypes .chip').forEach((c) => c.classList.toggle('on', !!ac[c.dataset.ac]));
    const ka = $('#acKeepAbove', root); if (ka) ka.value = ac.keepAboveLikes || '';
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
      if (ageCut && c.time && new Date(c.time).getTime() > ageCut) return false;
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
      if (progressTotal > 0) { pw.classList.remove('hidden'); bar.style.width = clamp((progressDone / progressTotal) * 100, 0, 100) + '%'; }
      else pw.classList.add('hidden');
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

  function scoreColor(s) {
    if (s >= 70) return '#dc2626';
    if (s >= 45) return '#d97706';
    if (s >= 25) return '#ca8a04';
    return '#4b5563';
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
        return `<label class="trow"><input type="checkbox" data-id="${escapeHtml(r.it.id)}" ${sel.has(r.it.id) ? 'checked' : ''}>
          <div class="sbadge" style="background:${scoreColor(r.score)}">${r.score}</div>
          <div class="body"><div class="txt">${txt}</div><div class="why">${why}${d ? `<span>${d}</span>` : ''}${r.ai ? '<span style="color:#c4b5fd">AI</span>' : ''}<button class="sact" data-tprotect="${escapeHtml(r.it.id)}" title="Keep forever">Keep</button></div></div></label>`;
      }).join('') + (shown.length > 300 ? `<div class="hint" style="padding:8px 10px;">Showing first 300 of ${fmt(shown.length)}.</div>` : '');
      list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        cb.onchange = () => { if (cb.checked) sel.add(cb.dataset.id); else sel.delete(cb.dataset.id); updateTriageBtn(); };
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
    btn.textContent = n ? `${Settings.dryRun ? 'Test deleting' : 'Delete'} ${n} selected post${n === 1 ? '' : 's'}` : 'Delete selected';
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

  // ===========================================================================
  // BOOT
  // ===========================================================================
  async function boot() {
    State.handle = detectHandle();
    try { buildUI(); } catch (e) { console.error('[XtraClean] Failed to build UI:', e); return; }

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
      if (e.altKey && e.shiftKey && (e.key === 'X' || e.key === 'x')) { e.preventDefault(); togglePanel(); }
      else if (e.key === 'Escape' && panelOpen) {
        const modal = $('#xcModal', root);
        if (modal && !modal.classList.contains('hidden')) $('#mCancel', root)?.click();
        else closePanel();
      }
    });

    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg?.type === 'XC_OPEN_PANEL') {
          openPanel();
          if (msg.goal) startGoal(msg.goal);
          sendResponse && sendResponse({ ok: true });
          return true;
        }
        if (msg?.type === 'XC_AUTOCLEAN_RUN' && autoCleanDue()) runAutoClean();
      });
    } catch (e) {}

    // Honor pending goal or open-on-load triggered from popup or auto-navigation!
    try {
      const d = await chrome.storage.local.get(['xc_open_on_load', 'xc_pending_goal']);
      if (d.xc_open_on_load) { chrome.storage.local.remove('xc_open_on_load'); openPanel(); }
      if (d.xc_pending_goal) {
        chrome.storage.local.remove('xc_pending_goal');
        openPanel();
        setTimeout(() => startGoal(d.xc_pending_goal), 1800);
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
