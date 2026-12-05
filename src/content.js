/* ============================================================================
 * XtraClean v2.0.0 — Bulk delete your X / Twitter activity, privately.
 *
 * Runs 100% locally in your logged-in x.com browser session. Uses modular core
 * engines (src/core/{zip,filters,triage,export,xapi}.js) with zero servers and
 * zero external dependencies.
 * ========================================================================== */
(() => {
  'use strict';
  if (window.__xtracleanLoaded) return;
  window.__xtracleanLoaded = true;
  const VERSION = '2.0.0';
  console.log('%c[XtraClean] v' + VERSION + ' content script loaded on ' + location.host, 'color:#2dd4bf');

  const MODS = globalThis.__XCModules || {};
  const ZipMod = MODS.zip;
  const FiltersMod = MODS.filters;
  const TriageMod = MODS.triage;
  const ExportMod = MODS.exporter;
  const XApiMod = MODS.xapi;

  if (!ZipMod || !FiltersMod || !TriageMod || !ExportMod || !XApiMod) {
    console.error('[XtraClean] Core modules missing — check manifest.json content_scripts order.');
    return;
  }

  const { itemKey, cutoffDate, addProtectedId, buildMatcher, summarizeItems, PRESETS, SPEED_PRESETS, formatDelayRange, randomizedDelay } = FiltersMod;
  const { escapeHtml, itemUrl, buildJsonBackup, buildCsvBackup, buildArchiveHTML, buildWipeReport } = ExportMod;
  const { getCookie, selfUserId, rateReset, OPS } = XApiMod;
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

  // --- tiny helpers ----------------------------------------------------------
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
    try {
      chrome.runtime.sendMessage({ type: 'XC_BADGE', text: text || '', color });
    } catch (e) {}
  }

  function detectHandle() {
    // 1. Profile nav link is present even when X's sidebar is collapsed to icons.
    const prof = $('a[data-testid="AppTabBar_Profile_Link"]') || $('a[aria-label="Profile"][href^="/"]');
    if (prof) {
      const m = (prof.getAttribute('href') || '').match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
      if (m && !RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
    }
    // 2. Account switcher button (expanded sidebar shows @handle in text or aria-label).
    const acct = $('[data-testid="SideNav_AccountSwitcher_Button"]');
    if (acct) {
      const src = (acct.textContent || '') + ' ' + (acct.getAttribute('aria-label') || '');
      const m = src.match(/@([A-Za-z0-9_]{1,15})/);
      if (m) return m[1];
    }
    // 3. Fallback to URL path only when not a reserved route.
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
    if (m && !RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
    return null;
  }

  function pageContext() {
    const h = (detectHandle() || State.handle || '').toLowerCase();
    const p = location.pathname.toLowerCase().replace(/\/$/, '');
    if (h && p === '/' + h) return { own: true, page: 'posts', label: `@${h} · Posts` };
    if (h && p === '/' + h + '/with_replies') return { own: true, page: 'replies', label: `@${h} · Replies` };
    if (h && p === '/' + h + '/likes') return { own: true, page: 'likes', label: `@${h} · Likes` };
    return { own: false, page: 'other', label: location.pathname === '/home' ? 'Home feed' : location.pathname || '/' };
  }

  function isOwnProfilePage() {
    return pageContext().own;
  }

  function navigateToSection(target) {
    const h = detectHandle() || State.handle;
    if (!h) { toast('Sign in to X first so I can detect your @handle.', 'warn'); return; }
    const path = target === 'likes' ? `/${h}/likes` : target === 'replies' ? `/${h}/with_replies` : `/${h}`;
    if (location.pathname.toLowerCase().replace(/\/$/, '') === path.toLowerCase()) return;
    try {
      const p = chrome.storage.local.set({ xc_open_on_load: true });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
    location.assign(`https://${location.host}${path}`);
  }

  // ===========================================================================
  // STATE & PERSISTENCE
  // ===========================================================================
  const State = {
    handle: null,
    source: 'live', // 'live' | 'archive'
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
    dmTypeFilter: 'all', // all | ONE_TO_ONE | GROUP_DM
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
      if (p && p.catch) {
        p.catch((err) => logLine('Warning: could not save checkpoint (' + (err?.message || err) + ').', 'warn'));
      }
    } catch (e) {}
  }

  function saveSettingsOnly() {
    try {
      const p = chrome.storage.local.set({ [SETTINGS_KEY]: Settings });
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  function clearPersisted() {
    try {
      const p = chrome.storage.local.remove(STORAGE_KEY);
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
  }

  function logLine(msg, kind = 'info') {
    const t = new Date().toLocaleTimeString();
    State.log.unshift({ t, msg, kind });
    if (State.log.length > 400) State.log.pop();
    renderLog();
  }

  // ===========================================================================
  // LIVE DOM SCANNER (MutationObserver + auto-scroll, zero missed tweets)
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

    if (!isOwnProfilePage()) {
      logLine('You’re not on your own profile/Likes page — scanning here collects posts you can’t delete. Open x.com/<you> first.', 'warn');
      if (!silent) toast('Open your own Profile or Likes page before scanning.', 'warn');
    }
    if (!silent && !onLikes && Settings.deleteLikes) {
      logLine('Heads up: this is your profile — it does NOT include your Likes. To remove likes, jump to Likes and scan there too.', 'warn');
    }
    logLine(`Scanning ${onLikes ? 'Likes' : 'profile'} timeline…`);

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

    // MutationObserver captures virtualized tweets immediately as X renders them.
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
      updateFabBadge();
    }

    logLine(`Scan complete — pool has ${fmt(State.items.length)} item(s)${skipped ? ` (skipped ${fmt(skipped)} not yours)` : ''}.`, 'ok');
    renderPool();
    if (!silent) applyFilters();
  }

  // ===========================================================================
  // ARCHIVE IMPORT (streaming ZIP/ZIP64 + .js + XtraClean .json backups)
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
        logLine(`Reading ${file.name} (streaming ZIP)…`);
        try {
          const got = await ZipMod.extractArchiveZip(file, (msg) => logLine(msg));
          if (!got.length) logLine('No tweets/likes files found inside the .zip.', 'warn');
          entries.push(...got);
        } catch (e) {
          logLine(`Couldn't read ${file.name}: ${e.message}`, 'err');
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
        logLine(e.message, 'err');
      }
    }
    State.items = [...seen.values()];
    if (skippedDeleted) logLine(`Skipped ${fmt(skippedDeleted)} item(s) already deleted in earlier sessions.`, 'ok');
    logLine(`Archive pool: ${fmt(State.items.length)} item(s).`, 'ok');
    renderPool();
    applyFilters();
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
    toast(`Protected post ${id} — it won't be deleted.`, 'ok');
  }

  // ===========================================================================
  // DIRECT MESSAGES ENGINE
  // ===========================================================================
  function collectConvs(state, map, users) {
    if (!state) return;
    Object.assign(users, state.users || {});
    const convs = state.conversations || {};
    for (const id of Object.keys(convs)) {
      if (!map.has(id)) map.set(id, convs[id]);
    }
  }

  function convLabel(conv, users) {
    if (conv.name) return conv.name + (conv.type === 'GROUP_DM' ? ' (group)' : '');
    const me = selfUserId();
    const others = (conv.participants || [])
      .map((p) => users[p.user_id])
      .filter((u) => u && u.id_str !== me);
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
    if (!ids.length) { toast('Select at least one conversation.', 'warn'); return; }
    if (!confirm(`Delete ${ids.length} conversation(s) from your inbox?\n\nThis removes them for you and cannot be undone.`)) return;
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
            toast(`Rate limited — pausing ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000);
            i--;
            continue;
          } else if (res.status === 401 || res.status === 403) {
            failed++;
            toast(`X rejected DM delete (HTTP ${res.status}). Reload X and try again.`, 'err');
            break;
          } else {
            failed++; consecFail++;
            if (consecFail >= 5) { toast(`Stopping DM delete — X returned HTTP ${res.status} repeatedly.`, 'err'); break; }
          }
        } catch (e) {
          failed++; consecFail++;
          if (e.message === 'NO_AUTH') { toast('Log in to X first.', 'err'); break; }
          if (consecFail >= 5) { toast(`Stopping DM delete — network errors (${e.message}).`, 'err'); break; }
        }
        await abortableSleep(600);
      }
    } finally {
      State.status = 'idle';
      State.footprint.dms = (State.footprint.dms || 0) + done;
      renderDM();
    }
    toast(`Done — deleted ${done}, failed ${failed}.`, done ? 'ok' : (failed ? 'err' : 'warn'));
    if (done) { confetti(); notify('DMs cleared', `Deleted ${done} conversation(s).`); }
  }

  // ===========================================================================
  // FOOTPRINT ENGINE (bookmarks, mutes, blocks, diagnostics)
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
    if (!getCookie('ct0')) { toast('Log in to X in this tab first.', 'err'); return; }
    if (!confirm(`Remove ALL ${label}? This can't be undone.`)) return;
    State.abort = false;
    State.status = 'running';
    let done = 0, failed = 0, consecFail = 0;
    try {
      toast(`Finding ${label}…`);
      let ids;
      try { ids = await listIds(kind); } catch (e) { toast(`Couldn't list ${label} (${e.message}).`, 'err'); return; }
      if (!ids.length) { toast(`No ${label} found.`, 'ok'); return; }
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
            toast(`Rate limited — pausing ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000);
            i--;
            continue;
          } else if (r.status === 401 || r.status === 403) {
            toast(`X rejected ${label} removal (HTTP ${r.status}). Reload X and try again.`, 'err');
            break;
          } else {
            failed++; consecFail++;
            if (consecFail >= 5) { toast(`Stopping ${label} — X returned HTTP ${r.status} repeatedly.`, 'err'); break; }
          }
        } catch (e) {
          failed++; consecFail++;
          if (consecFail >= 5) { toast(`Stopping ${label} — network errors (${e.message}).`, 'err'); break; }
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
    if (!getCookie('ct0')) { toast('Log in to X in this tab first.', 'err'); return; }
    if (!confirm('Delete ALL your bookmarks? This cannot be undone.')) return;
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
      } catch (e) {
        lastMsg = e.message;
        break;
      }
    }
    toast('Bookmark wipe failed: ' + lastMsg, 'err');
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
      `Session: ct0=${d.hasCt0 ? 'OK' : 'MISSING'} · twid=${d.hasTwid ? 'OK' : 'MISSING'}`,
      `Account: ${State.handle ? '@' + State.handle : 'not detected'} · Page: ${ctx.label}`,
      `X JS bundles found: ${d.bundleCount} · On-device AI: ${ai ? 'available' : 'heuristic only'}`,
      `Pool: ${fmt(State.items.length)} · Remembered deleted: ${fmt(State.deletedKeys.size)}`,
      ...OPS.map((op) => `· ${op}: ${d.endpoints[op].queryId} (${d.endpoints[op].source})`),
    ];
    if (outEl) outEl.textContent = lines.join('\n');
    return { version: VERSION, page: ctx.page, handleDetected: !!State.handle, aiAvailable: ai, poolSize: State.items.length, deletedHistorySize: State.deletedKeys.size, ...d };
  }

  // ===========================================================================
  // QUEUE RUNNER (Dry-Run + Self-Healing + Proactive Rate-Limit Pacing)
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
    if (!State.queue.length) { logLine('Queue is empty. Scan or import first.', 'warn'); return; }
    const dry = !!Settings.dryRun;
    if (!dry && !getCookie('ct0')) { logLine('Not logged in to X in this tab. Log in and reload.', 'err'); return; }

    State.status = 'running';
    State.abort = false;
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
      logLine(`DRY RUN: simulating ${fmt(State.queue.length)} item(s) — ZERO requests will be sent to X.`, 'warn');
    } else {
      logLine('Resolving X endpoints…');
      await api.ensureAdapter();
      await api.discoverQueryIds();
      logLine(OPS.slice(0, 3).map((op) => `${op}=${api.activeQuery(op)} (${api.querySource(op)})`).join(', '));
      logLine(`Starting deletion of ${fmt(State.queue.length)} item(s)…`, 'ok');
    }

    const byKey = new Map(State.items.map((i) => [itemKey(i), i]));
    const byId = new Map(State.items.map((i) => [i.id, i]));
    const hadLikes = State.queue.some((entry) => lookupQueueItem(byKey, byId, entry).kind === 'like');
    let consecFail = 0;
    let netErrStreak = 0;
    let lastErr = '';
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
        renderRun(`Rate limited by X — resuming in ${wait}s`);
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

      // DRY-RUN SIMULATION: zero network calls, zero state mutation of deletedKeys
      if (dry) {
        State.queue.shift();
        State.progress.done++;
        if (State.progress.done <= 15 || State.progress.done % 25 === 0) {
          logLine(`[DRY RUN] Would ${item.kind === 'like' ? 'unlike' : item.action === 'unretweet' ? 'un-repost' : 'delete'} ${item.id}`, 'info');
        }
        renderRun('🧪 Dry-run simulation (nothing deleted)');
        updateFabBadge();
        await abortableSleep(Math.min(120, Math.max(20, Math.round(Settings.delayMs / 15))));
        continue;
      }

      const r = await api.deleteOne(item);
      if (r.op) lastOp = r.op;
      renderRateMeter(lastOp);

      if (r.state === 'stale') {
        api.markQueryFailed(r.op, r.qid);
        if (!refreshedEndpoints) {
          refreshedEndpoints = true;
          logLine(`Endpoint ${r.op} returned 404/stale (${r.qid}) — refreshing X bundles & adapter…`, 'warn');
          await api.ensureAdapter(true);
          await api.discoverQueryIds(true);
        }
        const bad = api.failedQueryIds.get(r.op);
        const nextQid = api.queryCandidates(r.op).find((q) => !bad || !bad.has(q));
        if (nextQid) {
          logLine(`Retrying ${r.op} with alternate query ID ${nextQid}…`, 'warn');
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
        logLine(`Skipped ${item.id} — not your post, can't delete.`, 'warn');
        removeItemFromState(entry, item);
        renderRun();
        updateFabBadge();
        await abortableSleep(120);
        continue;
      }

      if (r.state === 'rate') {
        State.pauseUntil = r.retry;
        logLine(`Hit X rate limit. Auto-pausing until ${new Date(r.retry * 1000).toLocaleTimeString()}.`, 'warn');
        persist();
        continue;
      }

      if (r.state === 'neterr') {
        netErrStreak++;
        const backoff = Math.min(30000, 2000 * Math.pow(2, Math.min(netErrStreak - 1, 4)));
        logLine(`Network error on ${item.id} (${r.msg}) — retrying in ${Math.round(backoff / 1000)}s…`, 'warn');
        if (netErrStreak >= 8) {
          logLine('Too many consecutive network errors — pausing job. Check your connection and press Resume.', 'err');
          pauseRun();
          break;
        }
        await abortableSleep(backoff);
        continue;
      }
      netErrStreak = 0;

      if (r.state === 'auth') {
        logLine(`X rejected the request: ${r.msg}. Reload x.com (and confirm you're logged in), then resume.`, 'err');
        toast('X rejected the request — see log.', 'err');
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
        logLine(`Failed ${item.id}: ${lastErr}`, 'err');
        if (consecFail >= 5) {
          logLine(`Stopping — X rejected the last ${consecFail} deletions. Reason: ${lastErr}.`, 'err');
          toast('Deletions are failing — stopped. See the log.', 'err');
          pauseRun();
          break;
        }
      }

      // Proactive rate-limit check: pause cleanly right BEFORE hitting 429!
      const proPause = api.proactivePauseUntil(lastOp);
      if (proPause > nowSec() && State.queue.length) {
        State.pauseUntil = proPause;
        logLine(`Proactive rate-limit pause (quota nearly empty) until ${new Date(proPause * 1000).toLocaleTimeString()}.`, 'warn');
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
      logLine(dry ? 'Dry run paused.' : 'Paused. Progress is saved — you can close or restart and press Resume later.', 'warn');
      if (!dry) persist();
    } else if (dry) {
      State.status = 'done';
      logLine(`Dry run complete! Simulated ${fmt(State.progress.done)} item(s). Uncheck Dry-run to perform real deletions.`, 'ok');
      toast(`🧪 Dry run finished — ${fmt(State.progress.done)} item(s) simulated.`, 'ok');
    } else if (State.progress.done === 0 && State.progress.failed > 0) {
      State.status = 'done';
      clearPersisted();
      saveSettingsOnly();
      logLine(`Nothing was deleted — all ${fmt(State.progress.failed)} attempt(s) failed. Reason: ${lastErr || 'see errors above'}.`, 'err');
      toast('Nothing was deleted — X rejected every request. See the log.', 'err');
    } else if (State.progress.done === 0 && sk > 0) {
      State.status = 'done';
      clearPersisted();
      saveSettingsOnly();
      logLine(`Nothing deleted — skipped ${fmt(sk)} item(s) that aren’t yours. Re-scan your own profile and try again.`, 'warn');
      toast(`Skipped ${fmt(sk)} item(s) that aren’t yours.`, 'warn');
    } else {
      State.status = 'done';
      logLine(`Done! Deleted ${fmt(State.progress.done)}, failed ${fmt(State.progress.failed)}${sk ? `, skipped ${fmt(sk)}` : ''}.`, 'ok');
      clearPersisted();
      saveSettingsOnly();
      if (State.progress.done > 0) {
        confetti();
        toast(`🎉 Deleted ${fmt(State.progress.done)} item(s). Your X is cleaner.`, 'ok');
        notify('XtraClean finished', `Deleted ${fmt(State.progress.done)} item(s) from @${State.handle || 'your account'}.`);
      }
      if (hadLikes) logLine("Note: unlikes apply immediately, but X's Likes page is cached and may keep showing them for a while.", 'warn');
    }
    renderPool();
    renderRun();
    updateFabBadge();
  }

  function pauseRun() { State.abort = true; State.status = 'paused'; if (!Settings.dryRun) persist(); updateFabBadge(); }
  function stopRun() {
    State.abort = true;
    State.status = 'idle';
    State.queue = [];
    State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0 };
    clearPersisted();
    renderRun();
    updateFabBadge();
  }

  // ===========================================================================
  // QUICK ACTIONS & AUTO-CLEAN
  // ===========================================================================
  async function applyPreset(name) {
    const p = PRESETS[name];
    if (!p) return;
    p.apply(Settings);
    saveSettingsOnly();
    syncSettingsToUI();
    toast(`Preset: ${p.label}`);
    const hasLikes = State.items.some((i) => i.kind === 'like');
    const hasTweets = State.items.some((i) => i.kind === 'tweet');
    const onLikes = /\/likes\/?$/i.test(location.pathname);
    if (p.needsLikes && !hasLikes) {
      if (!onLikes) { toast('Jump to your Likes page, then I’ll scan it.', 'warn'); scrollToSection('sec-source'); return; }
      await liveScan();
    } else if (!p.needsLikes && !hasTweets) {
      if (isOwnProfilePage() && !onLikes) await liveScan();
      else { toast('Open your profile (or drop your archive), then Scan.', 'warn'); scrollToSection('sec-source'); return; }
    }
    applyFilters();
    scrollToSection('sec-preview');
  }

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
    toast('Auto-Clean: scanning this page…');
    await liveScan({ silent: true });
    const matched = State.items.filter(buildMatcher(autoCleanCfg()));
    State._matchedItems = matched;
    State.queue = matched.map((i) => itemKey(i));
    Settings.lastAutoRun = nowSec();
    saveSettingsOnly();
    try { const p = chrome.storage.local.remove('xtraclean_autoclean_pending'); if (p && p.catch) p.catch(() => {}); } catch (e) {}
    renderAutoClean();
    if (!matched.length) { toast('Auto-Clean: nothing old to remove ✨', 'ok'); return; }
    toast(`Auto-Clean: removing ${matched.length} old item(s)…`);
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
  // TRIAGE CONTROLLER
  // ===========================================================================
  function runTriage() {
    const tweets = State.items.filter((i) => i.kind === 'tweet');
    if (!tweets.length) { toast('Scan or import your posts first.', 'warn'); switchView('clean'); scrollToSection('sec-source'); return; }
    State.triage.results = tweets.map((it) => ({ it, ...TriageMod.scoreItem(it) })).sort((a, b) => b.score - a.score);
    State.triage.sel = new Set();
    renderTriage();
    const flagged = State.triage.results.filter((r) => r.score >= State.triage.threshold).length;
    const pii = State.triage.results.filter((r) => r.categories.includes('privacy')).length;
    toast(`Analyzed ${fmt(tweets.length)} posts — ${fmt(flagged)} flagged${pii ? ` (${fmt(pii)} possible privacy leaks)` : ''}.`, 'ok');
  }

  function triageDeleteSelected() {
    const ids = [...State.triage.sel];
    if (!ids.length) { toast('Tick the posts you want gone first.', 'warn'); return; }
    const byId = new Map(State.items.filter((i) => i.kind === 'tweet').map((i) => [i.id, i]));
    const matched = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!matched.length) { toast('Selected posts are no longer in the pool — re-analyze first.', 'warn'); return; }
    const verb = Settings.dryRun ? 'Simulate deleting' : 'Permanently delete';
    if (!confirm(`${verb} ${matched.length} reviewed post(s)?${Settings.dryRun ? '' : ' This cannot be undone.'}`)) return;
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
    setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 300); }, 3200);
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
  // SHADOW DOM UI (v2.0)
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
      display:grid; place-items:center;
      transition: transform .15s ease, box-shadow .15s ease;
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
    .coach { position: fixed; right: 94px; bottom: 34px; z-index: 2147483646; max-width: 230px;
      background:#0d1117; border:1px solid #2dd4bf; color:#e6edf3; padding:10px 13px; border-radius:13px;
      font-size:13px; font-weight:600; line-height:1.35; box-shadow:0 10px 30px rgba(0,0,0,.55);
      animation:xccoachin .45s cubic-bezier(.2,1.3,.5,1); cursor:pointer; }
    .coach small { display:block; font-weight:500; color:#9aa6b6; font-size:11px; margin-top:2px; }
    .coach::after { content:''; position:absolute; right:-8px; top:50%; transform:translateY(-50%);
      border:8px solid transparent; border-left-color:#2dd4bf; }
    .coach .cx { position:absolute; top:4px; right:7px; color:#6b7688; font-size:13px; }
    @keyframes xccoachin { from{opacity:0; transform:translateX(10px) scale(.96)} to{opacity:1; transform:none} }
    .panel {
      position: fixed; right: 20px; bottom: 90px; z-index: 2147483647;
      width: 400px; max-width: calc(100vw - 32px); max-height: 84vh; overflow:hidden; display:flex; flex-direction:column;
      background:#0d1117; color:#e6edf3; border:1px solid #232a36; border-radius:18px;
      box-shadow: 0 24px 64px rgba(0,0,0,.68); font-size:13px;
    }
    .hd { padding:13px 15px; background:linear-gradient(135deg,#141a26,#1c1838); display:flex; align-items:center; gap:10px; border-bottom:1px solid #232a36; }
    .hd .logo { width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#2dd4bf,#8b5cf6);display:grid;place-items:center;flex:none;}
    .hd .logo svg{width:18px;height:18px}
    .hd h1 { font-size:15px; margin:0; font-weight:700; letter-spacing:.2px; display:flex; align-items:center; gap:6px; }
    .hd .vpill { font-size:9.5px; color:#7ee3c7; background:rgba(45,212,191,.12); border:1px solid rgba(45,212,191,.28); padding:1px 6px; border-radius:10px; font-weight:700; }
    .hd .sub { font-size:10.5px; color:#8b95a5; margin-top:1px;}
    .hd .x { margin-left:auto; background:none;border:none;color:#8b95a5;font-size:20px;cursor:pointer;line-height:1;padding:4px;}
    .hd .x:hover{color:#fff}
    .ctxbar { display:flex; align-items:center; gap:6px; padding:7px 14px; background:#0a0e15; border-bottom:1px solid #1d2430; font-size:11px; color:#9aa6b6; }
    .ctxbar .ctx-lbl { flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .ctxbar .ctx-lbl.ok { color:#7ee3c7; }
    .ctxbar button { background:#161c28; border:1px solid #2a3240; color:#cdd6e0; border-radius:6px; padding:3px 7px; font-size:10.5px; font-weight:600; cursor:pointer; }
    .ctxbar button:hover { border-color:#2dd4bf; color:#fff; }
    .body { overflow-y:auto; padding:14px 15px; }
    .body::-webkit-scrollbar{width:8px} .body::-webkit-scrollbar-thumb{background:#2a3240;border-radius:4px}
    .sec { margin-bottom:15px; }
    .sec > .lbl { font-size:11px; text-transform:uppercase; letter-spacing:.6px; color:#8b95a5; font-weight:700; margin-bottom:8px; display:flex; align-items:center; gap:6px;}
    .sec > .lbl .n { background:#232a36;border-radius:10px;padding:1px 7px;font-size:10px;color:#cdd6e0;}
    .row { display:flex; gap:8px; margin-bottom:8px; }
    button.btn { flex:1; background:#1b2230; border:1px solid #2a3240; color:#e6edf3; padding:8.5px 10px; border-radius:10px; cursor:pointer; font-size:12px; font-weight:600; transition:.12s; }
    button.btn:hover{ background:#222b3b; border-color:#3a4658; }
    button.btn.primary{ background:linear-gradient(135deg,#2dd4bf,#14b8a6); border:none; color:#04201b; }
    button.btn.primary:hover{ filter:brightness(1.08); }
    button.btn.danger{ background:linear-gradient(135deg,#ef4444,#dc2626); border:none; color:#fff;}
    button.btn.ghost{ background:transparent; }
    button.btn.sm{ padding:5px 8px; font-size:11px; border-radius:7px; }
    button.btn:disabled{ opacity:.45; cursor:not-allowed; }
    .seg{ display:flex; background:#161c28; border:1px solid #2a3240; border-radius:10px; padding:3px; gap:3px; }
    .seg button{ flex:1; background:none;border:none;color:#8b95a5;padding:6.5px;border-radius:7px;cursor:pointer;font-size:11.5px;font-weight:600;}
    .seg button.on{ background:#2a3346; color:#fff; }
    label.f{ display:block; font-size:11px; color:#9aa6b6; margin:8px 0 3px; }
    input[type=text],input[type=date],input[type=number],input[type=search],select{
      width:100%; background:#0a0e15; border:1px solid #2a3240; color:#e6edf3; border-radius:8px; padding:7px 9px; font-size:12px; }
    input:focus,select:focus{ outline:none; border-color:#2dd4bf; }
    .two{ display:flex; gap:8px;} .two>div{flex:1}
    .chk{ display:flex;align-items:center;gap:6px; font-size:12px; color:#cdd6e0; cursor:pointer; padding:4px 0;}
    .chk input{ accent-color:#2dd4bf; width:15px;height:15px; }
    .chips{ display:flex; flex-wrap:wrap; gap:5px; }
    .chip{ display:flex;align-items:center;gap:4px; background:#161c28; border:1px solid #2a3240; border-radius:20px; padding:4px 9px; font-size:11px; cursor:pointer; user-select:none; color:#cdd6e0;}
    .chip.on{ background:rgba(45,212,191,.14); border-color:#2dd4bf; color:#7ee3c7;}
    .dropzone{ border:1.5px dashed #334055; border-radius:11px; padding:14px 12px; text-align:center; background:#0a0e15; cursor:pointer; transition:.15s; margin-top:8px; }
    .dropzone:hover,.dropzone.over{ border-color:#2dd4bf; background:rgba(45,212,191,.06); }
    .dropzone b{ color:#e6edf3; display:block; font-size:12px; margin-bottom:3px; }
    .dropzone small{ color:#8b95a5; font-size:10.5px; }
    .adv-toggle{ width:100%; background:none; border:none; color:#8b95a5; font-size:11px; text-transform:uppercase; letter-spacing:.6px; font-weight:700; cursor:pointer; display:flex; align-items:center; padding:0;}
    .adv-toggle:hover{ color:#cdd6e0;}
    .adv-toggle .chev{ margin-left:auto; transition:transform .15s ease; font-size:10px;}
    .adv-toggle.open .chev{ transform:rotate(90deg);}
    .preview{ background:#0a0e15; border:1px solid #2a3240; border-radius:10px; padding:10px; }
    .preview .big{ font-size:24px; font-weight:800; color:#fff; display:flex; align-items:baseline; gap:6px; }
    .preview .big span{ font-size:12px; color:#8b95a5; font-weight:500; }
    .pills{ display:flex; flex-wrap:wrap; gap:5px; margin:6px 0 8px; }
    .pill{ font-size:10px; padding:2px 7px; border-radius:10px; background:#161c28; border:1px solid #232a36; color:#9aa6b6; }
    .pill b{ color:#e6edf3; }
    .sample{ margin-top:7px; max-height:150px; overflow-y:auto; font-size:11px; color:#9aa6b6;}
    .srow{ display:flex; align-items:center; gap:6px; padding:4px 0; border-top:1px solid #1a2130; }
    .srow .stxt{ flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .srow .sact{ background:none; border:1px solid #2a3240; color:#9aa6b6; border-radius:5px; padding:1px 5px; font-size:10px; cursor:pointer; text-decoration:none; }
    .srow .sact:hover{ border-color:#2dd4bf; color:#7ee3c7; }
    .prog { height:10px; background:#0a0e15; border-radius:6px; overflow:hidden; border:1px solid #2a3240; }
    .prog > i{ display:block; height:100%; background:linear-gradient(90deg,#2dd4bf,#8b5cf6); width:0%; transition:width .25s; }
    .stats{ display:flex; gap:6px; margin-top:8px; }
    .stat{ flex:1; background:#0a0e15; border:1px solid #2a3240; border-radius:8px; padding:6px; text-align:center;}
    .stat b{ display:block; font-size:17px; color:#fff;} .stat small{ font-size:9px; color:#8b95a5; text-transform:uppercase; letter-spacing:.4px;}
    .ratemeter{ font-size:10.5px; color:#7ee3c7; margin-top:6px; min-height:13px; }
    .runbar{ font-size:11px; color:#f0c674; margin-top:5px; min-height:14px; }
    .log{ margin-top:8px; max-height:120px; overflow-y:auto; font-size:10.5px; font-family:ui-monospace,Menlo,monospace; }
    .log div{ padding:2px 0; color:#7e8aa0;}
    .log .ok{color:#7ee3c7}.log .err{color:#ff8585}.log .warn{color:#f0c674}
    .hint{ font-size:10.5px; color:#7e8aa0; line-height:1.5; }
    a.link{ color:#2dd4bf; text-decoration:none;} a.link:hover{text-decoration:underline;}
    .danger-note{ font-size:10.5px; color:#ff9d9d; background:rgba(239,68,68,.08); border:1px solid rgba(239,68,68,.25); padding:7px 9px; border-radius:8px; margin:8px 0;}
    .dry-note{ font-size:10.5px; color:#7ee3c7; background:rgba(45,212,191,.09); border:1px solid rgba(45,212,191,.3); padding:7px 9px; border-radius:8px; margin:8px 0; }
    .hidden{ display:none !important; }
    .tabs{ display:flex; gap:2px; padding:6px 10px 0; background:#0d1117; border-bottom:1px solid #232a36;}
    .tabs button{ flex:1; background:none; border:none; color:#8b95a5; padding:8px 5px; border-radius:8px 8px 0 0; cursor:pointer; font-size:11.5px; font-weight:700; border-bottom:2px solid transparent; transition:.12s;}
    .tabs button:hover{ color:#cdd6e0;}
    .tabs button.on{ color:#fff; border-bottom-color:#2dd4bf;}
    .view{ display:none;} .view.on{ display:block;}
    .qa{ display:grid; grid-template-columns:1fr 1fr; gap:7px;}
    .qa button{ text-align:left; background:#161c28; border:1px solid #2a3240; color:#e6edf3; border-radius:11px; padding:10px 11px; cursor:pointer; font-size:11.5px; font-weight:700; transition:.12s; display:flex; flex-direction:column; gap:2px;}
    .qa button:hover{ border-color:#2dd4bf; transform:translateY(-1px);}
    .qa button .ic{ font-size:16px;}
    .qa button small{ font-weight:500; color:#8b95a5; font-size:10px;}
    .qa button.full{ grid-column:1/-1; background:linear-gradient(135deg,rgba(239,68,68,.16),rgba(220,38,38,.07)); border-color:rgba(239,68,68,.35);}
    .qa button.full:hover{ border-color:#ef4444;}
    .switch{ position:relative; display:inline-block; width:42px; height:24px; flex:none;}
    .switch input{ display:none;}
    .switch .sl{ position:absolute; inset:0; background:#2a3240; border-radius:24px; transition:.2s; cursor:pointer;}
    .switch .sl:before{ content:''; position:absolute; width:18px; height:18px; left:3px; top:3px; background:#fff; border-radius:50%; transition:.2s;}
    .switch input:checked + .sl{ background:linear-gradient(135deg,#2dd4bf,#14b8a6);}
    .switch input:checked + .sl:before{ transform:translateX(18px);}
    .card{ background:#0a0e15; border:1px solid #2a3240; border-radius:12px; padding:12px;}
    .card .top{ display:flex; align-items:center; gap:10px;}
    .card .top h3{ font-size:13px; margin:0;} .card .top p{ font-size:10.5px; color:#8b95a5; margin:2px 0 0;}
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
    #toast{ position:absolute; left:12px; right:12px; bottom:12px; display:flex; flex-direction:column; gap:6px; pointer-events:none; z-index:9;}
    .toast-item{ background:#1b2230; border:1px solid #2a3240; color:#e6edf3; border-radius:10px; padding:9px 12px; font-size:11.5px; opacity:0; transform:translateY(8px); transition:.25s; box-shadow:0 8px 20px rgba(0,0,0,.45);}
    .toast-item.show{ opacity:1; transform:none;}
    .toast-item.ok{ border-color:rgba(45,212,191,.5);} .toast-item.warn{ border-color:rgba(240,198,116,.5);} .toast-item.err{ border-color:rgba(239,68,68,.5);}
    .confetti{ position:fixed; inset:0; pointer-events:none; z-index:2147483647; overflow:hidden;}
    .confetti i{ position:absolute; top:-12px; width:9px; height:14px; border-radius:2px; animation:xcfall 2.6s linear forwards;}
    @keyframes xcfall{ to{ transform:translateY(106vh) rotate(680deg); opacity:.15;} }
    .ob{ background:linear-gradient(135deg,rgba(45,212,191,.1),rgba(139,92,246,.08)); border:1px solid rgba(45,212,191,.25); border-radius:12px; padding:12px; margin-bottom:13px;}
    .ob h3{ margin:0 0 5px; font-size:13px;} .ob p{ margin:0; font-size:11px; color:#aab4c2; line-height:1.55;}
  `;

  const FAB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="white" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const MARK_SVG = `<svg viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="#04201b" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  const PANEL_HTML = `
    <div class="hd">
      <div class="logo">${MARK_SVG}</div>
      <div>
        <h1>XtraClean <span class="vpill">v${VERSION}</span></h1>
        <div class="sub" id="acct">Detecting account…</div>
      </div>
      <button class="x" id="close" title="Close (Esc)">×</button>
    </div>
    <div class="ctxbar">
      <span class="ctx-lbl" id="ctxLabel">Checking page…</span>
      <button data-jump="posts" title="Go to your Posts">Posts</button>
      <button data-jump="replies" title="Go to your Replies">Replies</button>
      <button data-jump="likes" title="Go to your Likes">Likes</button>
    </div>
    <div class="tabs" id="tabs">
      <button data-view="clean" class="on">Clean</button>
      <button data-view="triage">Triage</button>
      <button data-view="auto">Auto</button>
      <button data-view="dm">DMs</button>
      <button data-view="fp">More</button>
    </div>
    <div class="body">
      <!-- ============================ CLEAN VIEW ============================ -->
      <div class="view on" id="view-clean">
        <div id="onboard"></div>

        <div class="sec">
          <div class="lbl">⚡ Quick actions</div>
          <div class="qa" id="qa">
            <button data-preset="deleteAllPosts"><span class="ic">🗑️</span>Delete all posts<small>posts, reposts &amp; quotes</small></button>
            <button data-preset="deleteAllReplies"><span class="ic">💬</span>Delete replies<small>every reply you made</small></button>
            <button data-preset="unlikeAll"><span class="ic">💔</span>Unlike everything<small>open your Likes page</small></button>
            <button data-preset="older1y"><span class="ic">📅</span>Older than 1 year<small>keep the recent stuff</small></button>
            <button data-preset="older30"><span class="ic">🧹</span>Older than 30 days<small>rolling fresh start</small></button>
            <button data-preset="wipeEverything" class="full"><span class="ic">☢️</span>Wipe EVERYTHING<small>posts, replies, reposts &amp; likes</small></button>
          </div>
        </div>

        <div class="sec" id="sec-source">
          <div class="lbl">What to clean</div>
          <div class="seg" id="srcSeg">
            <button data-src="live" class="on">Scan this page</button>
            <button data-src="archive">Import archive</button>
          </div>
          <div id="liveBox" style="margin-top:9px;">
            <div class="hint">Jump to <b>Posts</b>, <b>Replies</b>, or <b>Likes</b> above, then scan. Live MutationObserver captures every post as it scrolls.</div>
            <div class="row" style="margin-top:8px;">
              <button class="btn primary" id="scanBtn">⟳ Scan this page</button>
              <button class="btn ghost" id="stopScanBtn" style="flex:0 0 auto;">Stop</button>
            </div>
          </div>
          <div id="archiveBox" class="hidden" style="margin-top:9px;">
            <div class="dropzone" id="dropzone">
              <b>Drop X archive .zip, tweets.js, like.js, or backup .json</b>
              <small>Streaming ZIP64 reader — even multi-GB archives import in seconds</small>
            </div>
            <input type="file" id="fileInput" multiple accept=".zip,.js,.json,application/javascript,application/zip,application/json" class="hidden" />
          </div>
          <div class="hint" id="poolLine" style="margin-top:8px;"></div>
        </div>

        <div class="sec">
          <button class="adv-toggle" id="advToggle">Filters &amp; protection<span class="chev" id="advChev">▸</span></button>
          <div id="advBody" class="hidden" style="margin-top:10px;">
            <div class="chips" id="typeChips">
              <span class="chip on" data-type="post">Posts</span>
              <span class="chip on" data-type="reply">Replies</span>
              <span class="chip on" data-type="repost">Reposts</span>
              <span class="chip on" data-type="quote">Quotes</span>
              <span class="chip on" data-kind="like">Likes</span>
            </div>
            <div class="two" style="margin-top:8px;">
              <div><label class="f">From date</label><input type="date" id="dateFrom"></div>
              <div><label class="f">To date</label><input type="date" id="dateTo"></div>
            </div>
            <label class="f">Delete only if text contains <span style="color:#6b7688">(optional)</span></label>
            <input type="search" id="keyword" placeholder="word, phrase, or @handle">
            <label class="chk" style="margin-top:4px;"><input type="checkbox" id="useRegex"> Treat as regular expression</label>
            <label class="f">Keep (protect) if text contains <span style="color:#6b7688">(comma-sep)</span></label>
            <input type="search" id="excludeKeyword" placeholder="e.g. launch, portfolio, wedding">
            <div class="two" style="margin-top:6px;">
              <div><label class="f">Keep posts with ≥ likes</label><input type="number" id="keepAbove" placeholder="e.g. 100" min="0"></div>
              <div>
                <label class="f">Media</label>
                <select id="mediaFilter">
                  <option value="all">All</option>
                  <option value="only">With media only</option>
                  <option value="none">Text only</option>
                </select>
              </div>
            </div>
            <label class="chk" style="margin-top:6px;"><input type="checkbox" id="protectPinned" checked> Protect my pinned post</label>
            <label class="f">Never delete these IDs <span style="color:#6b7688">(comma-sep)</span></label>
            <input type="text" id="protectIds" placeholder="1234567890, 9876543210">
          </div>
        </div>

        <div class="sec" id="sec-preview">
          <div class="lbl">Preview &amp; backup</div>
          <div class="preview">
            <div class="big"><b id="matchBig">0</b> <span>item(s) selected</span></div>
            <div class="pills" id="matchPills"></div>
            <input type="search" id="previewSearch" placeholder="Search preview or click 🛡️ to protect a post…" style="margin-top:2px;">
            <div class="sample" id="sample"></div>
          </div>
          <div class="row" style="margin-top:8px;">
            <button class="btn sm" id="archiveBtn" title="Offline searchable webpage">⤓ HTML Archive</button>
            <button class="btn sm" id="csvBtn" title="Spreadsheet (Excel / Google Sheets)">⤓ CSV</button>
            <button class="btn sm" id="backupBtn" title="Re-importable raw JSON">⤓ JSON</button>
          </div>
        </div>

        <div class="sec">
          <div class="lbl">Delete</div>
          <div class="seg" id="speedSeg" style="margin-bottom:8px;">
            <button data-speed="stealth">🐢 Stealth</button>
            <button data-speed="safe" class="on">🛡️ Safe</button>
            <button data-speed="fast">⚡ Fast</button>
          </div>
          <label class="f" style="margin-top:2px;">Delay: <b id="delayVal">1.2s</b></label>
          <input type="range" id="delay" min="300" max="4000" step="100" value="1200" style="width:100%; accent-color:#2dd4bf;">
          <label class="chk" style="margin-top:6px;"><input type="checkbox" id="dryRun"> 🧪 Dry-run mode (simulate without deleting)</label>
          <div class="danger-note" id="modeNote">⚠️ Deletion is permanent and cannot be undone by X. Back up first or test with Dry-run.</div>
          <div class="prog"><i id="bar"></i></div>
          <div class="stats">
            <div class="stat"><b id="sDone">0</b><small id="sDoneLbl">Deleted</small></div>
            <div class="stat"><b id="sLeft">0</b><small>Remaining</small></div>
            <div class="stat"><b id="sFail">0</b><small>Failed</small></div>
            <div class="stat"><b id="sEta">–</b><small>ETA</small></div>
          </div>
          <div class="ratemeter" id="rateMeter"></div>
          <div class="runbar" id="runbar"></div>
          <div class="row" style="margin-top:8px;">
            <button class="btn danger" id="startBtn">Start deleting</button>
            <button class="btn" id="pauseBtn" disabled>Pause</button>
            <button class="btn ghost" id="stopBtn" style="flex:0 0 auto;" disabled>Stop</button>
          </div>
          <div class="log" id="log"></div>
        </div>
      </div>

      <!-- ============================ TRIAGE VIEW ============================ -->
      <div class="view" id="view-triage">
        <div class="sec">
          <div class="lbl">🧠 Smart triage <span class="n" id="aiBadge">heuristic</span></div>
          <div class="hint">Flags privacy leaks (emails, phone numbers, API keys), profanity, hostility, political takes, and risky overshares — 100% on your device.</div>
          <div class="row" style="margin-top:10px;">
            <button class="btn primary" id="triageRun">Analyze my posts</button>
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
            <div><label class="f">Show score ≥ <b id="thVal">35</b></label>
              <input type="range" id="thresh" min="10" max="90" step="5" value="35" style="width:100%;accent-color:#2dd4bf;"></div>
            <div style="display:flex;gap:5px;justify-content:flex-end;padding-top:14px;">
              <button class="btn sm" id="triageAll" style="flex:0 0 auto;">Select all</button>
              <button class="btn sm ghost" id="triageNone" style="flex:0 0 auto;">Clear</button>
            </div>
          </div>
          <div id="triageList" class="dmlist" style="max-height:290px;"><div class="hint" style="padding:12px;">No analysis yet — hit “Analyze my posts”.</div></div>
          <button class="btn danger" id="triageDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div>

      <!-- ============================ AUTO-CLEAN VIEW ============================ -->
      <div class="view" id="view-auto">
        <div class="sec">
          <div class="lbl">🤖 Auto-Clean</div>
          <div class="card">
            <div class="top">
              <div style="flex:1">
                <h3>Keep my X clean, automatically</h3>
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
            <label class="f" style="margin-top:8px;">Apply to</label>
            <div class="chips" id="acTypes">
              <span class="chip on" data-ac="posts">Posts</span>
              <span class="chip on" data-ac="replies">Replies</span>
              <span class="chip on" data-ac="reposts">Reposts</span>
              <span class="chip" data-ac="likes">Likes</span>
            </div>
            <div class="two" style="margin-top:8px;">
              <div><label class="f">Keep posts ≥ likes</label><input type="number" id="acKeepAbove" min="0" placeholder="e.g. 50"></div>
              <div><label class="f">Run at most every</label>
                <select id="acEvery">
                  <option value="6">6 hours</option>
                  <option value="24">24 hours</option>
                  <option value="168">Weekly</option>
                </select>
              </div>
            </div>
            <div class="hint" style="margin-top:10px;">Triggers automatically when you visit your profile inside X's SPA (or on schedule). Runs 100% locally.</div>
            <button class="btn primary" id="acRunNow" style="margin-top:10px;width:100%;">Run a sweep now</button>
          </div>
          <div class="hint" id="acLast" style="margin-top:8px;"></div>
        </div>
      </div>

      <!-- ============================ DM VIEW ============================ -->
      <div class="view" id="view-dm">
        <div class="sec">
          <div class="lbl">✉️ Direct messages <span class="n" id="dmCount">0</span></div>
          <div class="hint">Scans both primary inbox &amp; message requests. Deletes conversations <b>for you</b> (the other person keeps their copy).</div>
          <div class="row" style="margin-top:9px;">
            <button class="btn primary" id="dmScanBtn">⟳ Scan my inbox</button>
            <button class="btn ghost" id="dmStopBtn" style="flex:0 0 auto;">Stop</button>
          </div>
          <div class="two" style="margin-bottom:8px;">
            <input type="search" id="dmSearch" placeholder="Filter by @handle or group…">
            <select id="dmTypeFilter" style="max-width:110px;">
              <option value="all">All DMs</option>
              <option value="ONE_TO_ONE">1:1 only</option>
              <option value="GROUP_DM">Groups</option>
            </select>
          </div>
          <div class="row">
            <button class="btn sm" id="dmAll">Select shown</button>
            <button class="btn sm" id="dmNone">Clear</button>
          </div>
          <div class="prog hidden" id="dmProgWrap" style="margin-bottom:6px;"><i id="dmBar"></i></div>
          <div class="dmlist" id="dmList"><div class="hint" style="padding:12px;">No conversations yet — hit “Scan my inbox”.</div></div>
          <button class="btn danger" id="dmDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div>

      <!-- ============================ MORE / DIAGNOSTICS VIEW ============================ -->
      <div class="view" id="view-fp">
        <div class="sec">
          <div class="lbl">🧹 Footprint</div>
          <div class="hint">Clear the rest of your X trail locally in your session — permanent, can't be undone.</div>
          <button class="btn" id="fpBookmarks" style="width:100%;margin-top:10px;">🔖 Clear all bookmarks</button>
          <button class="btn" id="fpMutes" style="width:100%;margin-top:8px;">🔇 Unmute everyone</button>
          <button class="btn" id="fpBlocks" style="width:100%;margin-top:8px;">🚫 Unblock everyone</button>
          <div class="row" style="margin-top:8px;justify-content:flex-end;">
            <button class="btn ghost sm" id="fpStop" style="flex:0 0 auto;">Stop</button>
          </div>
          <div class="hint" id="fpStatus" style="margin-top:4px;"></div>
        </div>
        <div class="sec">
          <div class="lbl">🩺 Diagnostics &amp; endpoints</div>
          <div class="row">
            <button class="btn sm" id="diagRun">Check health</button>
            <button class="btn sm" id="diagRefresh">⟳ Refresh X IDs</button>
            <button class="btn sm ghost" id="diagExport" style="flex:0 0 auto;">Export</button>
          </div>
          <div class="diag" id="diagOut">Click “Check health” to inspect session, X bundles &amp; query IDs.</div>
        </div>
        <div class="sec">
          <div class="lbl">📄 Reports &amp; settings</div>
          <div class="row">
            <button class="btn primary sm" id="fpReport">⤓ Wipe report</button>
            <button class="btn sm" id="expSettings">⤓ Export rules</button>
            <button class="btn sm" id="impSettingsBtn">⤒ Import rules</button>
          </div>
          <input type="file" id="impSettingsFile" accept=".json,application/json" class="hidden" />
        </div>
      </div>

      <div class="hint" style="text-align:center;margin-top:4px;">XtraClean v${VERSION} · 100% local · Alt+Shift+X to toggle</div>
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
    coach.innerHTML = '<span class="cx">×</span>👋 XtraClean is here<small>Bulk-delete posts, likes, DMs &amp; PII locally</small>';
    coach.onclick = () => { dismissCoach(); openPanel(); };
    root.appendChild(coach);

    const panel = document.createElement('div');
    panel.className = 'panel hidden';
    panel.innerHTML = PANEL_HTML;
    root.appendChild(panel);
    document.documentElement.appendChild(host);

    wireEvents();
    syncSettingsToUI();
    renderContextBar();
    renderPool();
    renderRun();
  }

  function wireEvents() {
    $('#close', root).onclick = togglePanel;

    root.querySelectorAll('.ctxbar button[data-jump]').forEach((b) => {
      b.onclick = () => navigateToSection(b.dataset.jump);
    });

    root.querySelectorAll('#srcSeg button').forEach((b) => {
      b.onclick = () => {
        root.querySelectorAll('#srcSeg button').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        State.source = b.dataset.src;
        $('#liveBox', root).classList.toggle('hidden', State.source !== 'live');
        $('#archiveBox', root).classList.toggle('hidden', State.source !== 'archive');
      };
    });

    $('#scanBtn', root).onclick = () => liveScan();
    $('#stopScanBtn', root).onclick = () => { State.abort = true; };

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

    // Speed presets & slider
    root.querySelectorAll('#speedSeg button').forEach((b) => {
      b.onclick = () => {
        const sp = SPEED_PRESETS[b.dataset.speed];
        if (!sp) return;
        Settings.delayMs = sp.delayMs;
        $('#delay', root).value = sp.delayMs;
        $('#delayVal', root).textContent = formatDelayRange(sp.delayMs);
        root.querySelectorAll('#speedSeg button').forEach((x) => x.classList.toggle('on', x === b));
        saveSettingsOnly();
      };
    });
    $('#delay', root).addEventListener('input', (e) => {
      Settings.delayMs = parseInt(e.target.value, 10);
      $('#delayVal', root).textContent = formatDelayRange(Settings.delayMs);
      syncSpeedButtons();
      saveSettingsOnly();
    });

    $('#dryRun', root).addEventListener('change', (e) => {
      Settings.dryRun = e.target.checked;
      saveSettingsOnly();
      renderDryRunMode();
    });

    $('#advToggle', root).onclick = () => {
      const body = $('#advBody', root);
      const open = !body.classList.toggle('hidden');
      $('#advToggle', root).classList.toggle('open', open);
    };

    $('#archiveBtn', root).onclick = () => {
      const items = State.items.length ? State.items : (State._matchedItems || []);
      if (!items.length) { toast('Nothing to archive yet — scan or import first.', 'warn'); return; }
      const h = State.handle || 'you';
      downloadFile(buildArchiveHTML(h, items), `xtraclean-archive-${h}-${Date.now()}.html`, 'text/html');
      toast(`Saved searchable HTML archive (${fmt(items.length)} items).`, 'ok');
    };
    $('#csvBtn', root).onclick = () => {
      const items = State._matchedItems?.length ? State._matchedItems : State.items;
      if (!items.length) { toast('Nothing to export — scan or import first.', 'warn'); return; }
      const h = State.handle || 'x';
      downloadFile(buildCsvBackup(State.handle, items), `xtraclean-export-${h}-${Date.now()}.csv`, 'text/csv;charset=utf-8');
      toast(`Exported ${fmt(items.length)} item(s) to CSV.`, 'ok');
    };
    $('#backupBtn', root).onclick = () => {
      const items = State._matchedItems?.length ? State._matchedItems : State.items;
      if (!items.length) { toast('Nothing to back up — scan or import first.', 'warn'); return; }
      const h = State.handle || 'x';
      downloadFile(buildJsonBackup(State.handle, items), `xtraclean-backup-${h}-${Date.now()}.json`, 'application/json');
      toast(`Backed up ${fmt(items.length)} item(s) to JSON.`, 'ok');
    };

    $('#startBtn', root).onclick = () => {
      const matched = applyFilters();
      if (!matched.length) { logLine('No items match your filters.', 'warn'); return; }
      if (Settings.dryRun) { runQueue(false); return; }
      const ok = confirm(
        `XtraClean will permanently delete ${fmt(matched.length)} item(s) from @${State.handle || 'your account'}.\n\nThis cannot be undone. Continue?`
      );
      if (ok) runQueue(false);
    };
    $('#pauseBtn', root).onclick = () => {
      if (State.status === 'paused' && State.queue.length) { State.pauseUntil = 0; runQueue(true); }
      else pauseRun();
    };
    $('#stopBtn', root).onclick = () => {
      if (confirm('Stop and permanently clear this deletion job?\n\nTip: Use Pause instead if you want to close Chrome or restart your PC and resume later.')) stopRun();
    };

    root.querySelectorAll('#tabs button').forEach((b) => { b.onclick = () => switchView(b.dataset.view); });
    root.querySelectorAll('#qa button').forEach((b) => { b.onclick = () => applyPreset(b.dataset.preset); });

    // Auto-clean controls
    $('#acEnabled', root).addEventListener('change', (e) => {
      Settings.autoClean.enabled = e.target.checked;
      saveSettingsOnly();
      renderAutoClean();
      toast(e.target.checked ? 'Auto-Clean is ON.' : 'Auto-Clean turned off.', e.target.checked ? 'ok' : 'info');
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
      c.onclick = () => { c.classList.toggle('on'); Settings.autoClean[c.dataset.ac] = c.classList.contains('on'); saveSettingsOnly(); };
    });
    $('#acKeepAbove', root).addEventListener('input', (e) => { Settings.autoClean.keepAboveLikes = e.target.value; saveSettingsOnly(); });
    $('#acEvery', root).addEventListener('change', (e) => { Settings.autoClean.everyHours = parseInt(e.target.value, 10); saveSettingsOnly(); });
    $('#acRunNow', root).onclick = () => runAutoClean({ navigate: true });

    // DM controls
    $('#dmScanBtn', root).onclick = async () => {
      toast('Scanning your inbox (primary + requests)…');
      try {
        State.dmConvs = await dmScanAll((n) => { const el = $('#dmCount', root); if (el) el.textContent = fmt(n); });
        renderDM();
        toast(`Found ${State.dmConvs.length} conversation(s).`, 'ok');
      } catch (e) {
        const msg =
          e.message === 'NO_AUTH' ? 'Log in to X first.' :
          /DM_HTTP_(403|404)/.test(e.message) ? `Inbox scan blocked by X (${e.message}) — X may have disabled legacy DM access for this account.` :
          'Inbox scan failed (' + e.message + ').';
        toast(msg, 'err');
      }
    };
    $('#dmStopBtn', root).onclick = () => { State.abort = true; };
    $('#dmSearch', root).addEventListener('input', (e) => { State.dmSearch = e.target.value; renderDM(); });
    $('#dmTypeFilter', root).addEventListener('change', (e) => { State.dmTypeFilter = e.target.value; renderDM(); });
    $('#dmAll', root).onclick = () => {
      filteredDmConvs().forEach((c) => State.dmSelected.add(c.id));
      renderDM();
    };
    $('#dmNone', root).onclick = () => { State.dmSelected = new Set(); renderDM(); };
    $('#dmDelete', root).onclick = () => dmDeleteSelected();

    // Triage controls
    $('#triageRun', root).onclick = () => runTriage();
    $('#thresh', root).addEventListener('input', (e) => { State.triage.threshold = parseInt(e.target.value, 10); $('#thVal', root).textContent = State.triage.threshold; renderTriage(); });
    root.querySelectorAll('#triageCats .chip').forEach((c) => {
      c.onclick = () => {
        root.querySelectorAll('#triageCats .chip').forEach((x) => x.classList.remove('on'));
        c.classList.add('on');
        State.triage.category = c.dataset.cat;
        renderTriage();
      };
    });
    $('#triageAll', root).onclick = () => {
      filteredTriageResults().forEach((r) => State.triage.sel.add(r.it.id));
      renderTriage();
    };
    $('#triageNone', root).onclick = () => { State.triage.sel.clear(); renderTriage(); };
    $('#triageDelete', root).onclick = () => triageDeleteSelected();
    $('#triageAI', root).onclick = async () => {
      if (!State.triage.results.length) { toast('Analyze first.', 'warn'); return; }
      State.abort = false;
      const top = State.triage.results.slice(0, 50);
      const ok = await TriageMod.aiRefine(top, {
        isAborted: () => State.abort,
        onStatus: (m, k) => toast(m, k),
        onProgress: (i, n) => { const b = $('#triageAI', root); if (b) b.textContent = `🧠 ${i}/${n}`; },
      });
      const b = $('#triageAI', root);
      if (b) b.textContent = '🧠 AI';
      if (ok) {
        State.triage.results.sort((a, b2) => b2.score - a.score);
        toast('AI deep-scan complete.', 'ok');
        renderTriage();
      }
    };

    // Footprint & Diagnostics controls
    $('#fpBookmarks', root).onclick = () => clearBookmarks();
    $('#fpMutes', root).onclick = () => wipeUsers('mutes/users', 'mutes');
    $('#fpBlocks', root).onclick = () => wipeUsers('blocks', 'blocks');
    $('#fpStop', root).onclick = () => { State.abort = true; toast('Stopping…', 'warn'); };
    $('#diagRun', root).onclick = () => runDiagnostics(false);
    $('#diagRefresh', root).onclick = async () => { await runDiagnostics(true); toast('Refreshed X endpoints & adapter.', 'ok'); };
    $('#diagExport', root).onclick = async () => {
      const snap = await runDiagnostics(false);
      downloadFile(JSON.stringify(snap, null, 2), `xtraclean-diagnostics-${Date.now()}.json`, 'application/json');
      toast('Saved redacted diagnostics JSON.', 'ok');
    };
    $('#fpReport', root).onclick = () => {
      const text = buildWipeReport({
        handle: State.handle,
        done: State.progress.done,
        failed: State.progress.failed,
        skipped: State.progress.skipped,
        footprint: State.footprint,
        dryRun: Settings.dryRun,
      });
      downloadFile(text, `xtraclean-wipe-report-${State.handle || 'x'}-${Date.now()}.txt`, 'text/plain');
      toast('Wipe report saved.', 'ok');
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
        toast('Imported filter rules & protected IDs.', 'ok');
      } catch (err) {
        toast('Invalid rules JSON: ' + err.message, 'err');
      }
    };
  }

  // --- renderers -------------------------------------------------------------
  function switchView(name) {
    root.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
    root.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === 'view-' + name));
    if (name === 'auto') renderAutoClean();
    if (name === 'dm') renderDM();
    if (name === 'triage') renderTriage();
    if (name === 'fp') renderFootprint();
  }

  function renderContextBar() {
    if (!root) return;
    const ctx = pageContext();
    const el = $('#ctxLabel', root);
    if (el) {
      el.textContent = ctx.own ? `✓ ${ctx.label}` : `Viewing ${ctx.label}`;
      el.classList.toggle('ok', ctx.own);
    }
  }

  function syncSpeedButtons() {
    if (!root) return;
    root.querySelectorAll('#speedSeg button').forEach((b) => {
      const sp = SPEED_PRESETS[b.dataset.speed];
      b.classList.toggle('on', !!sp && sp.delayMs === Settings.delayMs);
    });
  }

  function renderDryRunMode() {
    if (!root) return;
    const dry = !!Settings.dryRun;
    const note = $('#modeNote', root);
    if (note) {
      note.className = dry ? 'dry-note' : 'danger-note';
      note.textContent = dry
        ? '🧪 Dry-run ON: simulates the full run without calling X or deleting anything.'
        : '⚠️ Deletion is permanent and cannot be undone by X. Back up first or test with Dry-run.';
    }
    const startBtn = $('#startBtn', root);
    if (startBtn) {
      startBtn.textContent = dry ? 'Simulate dry run' : 'Start deleting';
      startBtn.classList.toggle('danger', !dry);
      startBtn.classList.toggle('primary', dry);
    }
    const lbl = $('#sDoneLbl', root);
    if (lbl) lbl.textContent = dry ? 'Simulated' : 'Deleted';
  }

  function syncSettingsToUI() {
    if (!root) return;
    const set = (id, v) => { const el = $('#' + id, root); if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; } };
    set('dateFrom', Settings.dateFrom); set('dateTo', Settings.dateTo);
    set('keyword', Settings.keyword); set('excludeKeyword', Settings.excludeKeyword);
    set('useRegex', Settings.useRegex); set('keepAbove', Settings.keepAboveLikes);
    set('mediaFilter', Settings.mediaFilter); set('protectPinned', Settings.protectPinned);
    set('protectIds', Settings.protectIds); set('delay', Settings.delayMs); set('dryRun', Settings.dryRun);
    $('#delayVal', root).textContent = formatDelayRange(Settings.delayMs);
    syncSpeedButtons();
    renderDryRunMode();
    root.querySelectorAll('#typeChips .chip').forEach((c) => {
      if (c.dataset.type) c.classList.toggle('on', !!Settings.types[c.dataset.type]);
      if (c.dataset.kind === 'like') c.classList.toggle('on', Settings.deleteLikes);
    });
    renderAutoClean();
    renderOnboard();
  }

  function renderPool() {
    if (!root) return;
    const el = $('#poolLine', root);
    if (!el) return;
    const bits = [];
    if (State.items.length) {
      const s = summarizeItems(State.items);
      const sub = [
        s.post && `${fmt(s.post)} posts`,
        s.reply && `${fmt(s.reply)} replies`,
        s.repost && `${fmt(s.repost)} reposts`,
        s.quote && `${fmt(s.quote)} quotes`,
        s.like && `${fmt(s.like)} likes`,
      ].filter(Boolean).join(', ');
      bits.push(`Pool: <b style="color:#e6edf3">${fmt(State.items.length)}</b> (${sub}) <a href="#" class="link" id="clearPool">Clear</a>`);
    }
    if (State.deletedKeys.size) {
      bits.push(`<span style="color:#7e8aa0">${fmt(State.deletedKeys.size)} deleted remembered</span> <a href="#" class="link" id="clearHist">Reset</a>`);
    }
    el.innerHTML = bits.join(' · ');
    const cp = el.querySelector('#clearPool');
    if (cp) cp.onclick = (e) => {
      e.preventDefault();
      if (State.status === 'running' || State.status === 'scanning') return;
      if (State.status === 'paused') { State.status = 'idle'; clearPersisted(); }
      State.items = []; State._matchedItems = []; State.queue = [];
      renderPool(); renderPreview([]); renderRun(); updateFabBadge();
    };
    const ch = el.querySelector('#clearHist');
    if (ch) ch.onclick = (e) => {
      e.preventDefault();
      if (confirm(`Forget ${fmt(State.deletedKeys.size)} remembered deleted ID(s)? Re-imported archives will include them again.`)) {
        clearDeletedKeys();
        renderPool();
        toast('Cleared remembered deleted history.', 'ok');
      }
    };
  }

  function renderPreview(matched) {
    if (!root) return;
    $('#matchBig', root).textContent = fmt(matched.length);
    const pills = $('#matchPills', root);
    if (pills) {
      const sum = summarizeItems(matched);
      const protectedCount = Math.max(0, State.items.length - matched.length);
      const parts = [];
      if (sum.post) parts.push(`<span class="pill"><b>${fmt(sum.post)}</b> posts</span>`);
      if (sum.reply) parts.push(`<span class="pill"><b>${fmt(sum.reply)}</b> replies</span>`);
      if (sum.repost) parts.push(`<span class="pill"><b>${fmt(sum.repost)}</b> reposts</span>`);
      if (sum.quote) parts.push(`<span class="pill"><b>${fmt(sum.quote)}</b> quotes</span>`);
      if (sum.like) parts.push(`<span class="pill"><b>${fmt(sum.like)}</b> likes</span>`);
      if (protectedCount) parts.push(`<span class="pill">🛡️ <b>${fmt(protectedCount)}</b> kept</span>`);
      pills.innerHTML = parts.join('');
    }
    const q = (State.previewSearch || '').trim().toLowerCase();
    const view = q ? matched.filter((i) => (i.text || '').toLowerCase().includes(q) || i.id.includes(q)) : matched;
    const s = $('#sample', root);
    if (!view.length) {
      s.innerHTML = `<div class="hint" style="padding:6px 0;">${matched.length ? 'No preview items match your search.' : 'Scan a page or import an archive to preview items.'}</div>`;
      return;
    }
    s.innerHTML =
      view.slice(0, 60).map((i) => {
        const d = i.time ? new Date(i.time).toLocaleDateString() : '—';
        const tag = i.kind === 'like' ? '♥ like' : i.type;
        const txt = (i.text || '(no text)').replace(/\n/g, ' ').slice(0, 58);
        return `<div class="srow"><span class="stxt">[${escapeHtml(tag)}] ${escapeHtml(d)} — ${escapeHtml(txt)}</span><button class="sact" data-protect="${escapeHtml(i.id)}" title="Protect (keep forever)">🛡️</button><a class="sact" href="${escapeHtml(itemUrl(i, State.handle))}" target="_blank" rel="noopener" title="Open on X">↗</a></div>`;
      }).join('') +
      (view.length > 60 ? `<div class="hint" style="padding-top:5px;">…and ${fmt(view.length - 60)} more</div>` : '');
    s.querySelectorAll('button[data-protect]').forEach((b) => {
      b.onclick = () => protectSingleItem(b.dataset.protect);
    });
  }

  function renderRateMeter(op) {
    if (!root) return;
    const el = $('#rateMeter', root);
    if (!el) return;
    const st = api.rateState[op];
    if (!st || st.remaining == null) { el.textContent = ''; return; }
    const lim = st.limit ? `/${st.limit}` : '';
    const rst = st.reset && st.reset > nowSec() ? ` · resets ${new Date(st.reset * 1000).toLocaleTimeString()}` : '';
    el.textContent = `X quota (${op}): ${st.remaining}${lim} remaining${rst}`;
  }

  function updateFabBadge(rateWaitSec = 0) {
    const badge = root && $('#fabBadge', root);
    if (State.status === 'running' || (State.status === 'paused' && State.queue.length)) {
      const n = State.queue.length;
      const short = rateWaitSec > 0 ? `⏸${rateWaitSec}` : n > 999 ? Math.floor(n / 1000) + 'k' : String(n);
      if (badge) {
        badge.textContent = short;
        badge.classList.add('show');
        badge.classList.toggle('warn', rateWaitSec > 0 || State.status === 'paused');
      }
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
    const p = State.progress;
    const processed = p.done + p.failed + (p.skipped || 0);
    const totalForBar = p.total || (processed + State.queue.length) || 1;
    const pct = clamp((processed / totalForBar) * 100, 0, 100);
    $('#bar', root).style.width = pct + '%';
    $('#sDone', root).textContent = fmt(p.done);
    $('#sLeft', root).textContent = fmt(State.queue.length);
    $('#sFail', root).textContent = fmt(p.failed);
    $('#sEta', root).textContent = etaText();
    const running = State.status === 'running';
    const paused = State.status === 'paused';
    $('#startBtn', root).disabled = running || paused;
    $('#pauseBtn', root).disabled = !(running || (paused && State.queue.length));
    $('#pauseBtn', root).textContent = paused ? 'Resume' : 'Pause';
    $('#stopBtn', root).disabled = !(running || paused);
    const rb = $('#runbar', root);
    if (msg) rb.textContent = msg;
    else if (State.status === 'done') rb.textContent = Settings.dryRun ? '✓ Dry run finished.' : '✓ Finished.';
    else if (paused) rb.textContent = '⏸ Paused — press Resume to continue.';
    else rb.textContent = '';
  }

  function renderLog() {
    if (!root) return;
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
    if (st) st.innerHTML = `<span class="statusdot ${ac.enabled ? 'on' : ''}"></span>${ac.enabled ? `On — removing anything older than ${ac.maxAgeDays} days` : 'Off'}`;
    root.querySelectorAll('#acAge .chip').forEach((c) => c.classList.toggle('on', parseInt(c.dataset.days, 10) === ac.maxAgeDays));
    root.querySelectorAll('#acTypes .chip').forEach((c) => c.classList.toggle('on', !!ac[c.dataset.ac]));
    const ka = $('#acKeepAbove', root); if (ka) ka.value = ac.keepAboveLikes || '';
    const ev = $('#acEvery', root); if (ev) ev.value = String(ac.everyHours || 24);
    const last = $('#acLast', root);
    if (last) last.textContent = Settings.lastAutoRun ? `Last sweep: ${new Date(Settings.lastAutoRun * 1000).toLocaleString()}` : 'No sweeps yet.';
  }

  function filteredDmConvs() {
    const q = (State.dmSearch || '').trim().toLowerCase();
    const tf = State.dmTypeFilter || 'all';
    return (State.dmConvs || []).filter((c) => {
      if (tf !== 'all' && c.type !== tf) return false;
      if (q && !(c.label || '').toLowerCase().includes(q)) return false;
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
        pw.classList.remove('hidden');
        bar.style.width = clamp((progressDone / progressTotal) * 100, 0, 100) + '%';
      } else {
        pw.classList.add('hidden');
      }
    }
    if (!list) return;
    if (!convs.length) {
      list.innerHTML = `<div class="hint" style="padding:12px;">${(State.dmConvs || []).length ? 'No conversations match your filter.' : 'No conversations yet — hit “Scan my inbox”.'}</div>`;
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
    btn.textContent = n ? `Delete ${n} conversation(s)` : 'Delete selected';
  }

  function filteredTriageResults() {
    const cat = State.triage.category || 'all';
    const th = State.triage.threshold;
    return (State.triage.results || []).filter((r) => {
      if (r.score < th) return false;
      if (cat !== 'all' && !(r.categories || []).includes(cat)) return false;
      return true;
    });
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
    const shown = filteredTriageResults();
    if (!results.length) {
      list.innerHTML = '<div class="hint" style="padding:12px;">No analysis yet — hit “Analyze my posts”.</div>';
    } else if (!shown.length) {
      list.innerHTML = `<div class="hint" style="padding:12px;">Nothing matches score ≥ ${State.triage.threshold}${State.triage.category !== 'all' ? ' in ' + escapeHtml(State.triage.category) : ''}. Lower the threshold or switch category ✨</div>`;
    } else {
      list.innerHTML = shown.slice(0, 300).map((r) => {
        const d = r.it.time ? new Date(r.it.time).toLocaleDateString() : '';
        const txt = escapeHtml((r.it.text || '(no text)').replace(/\n/g, ' ').slice(0, 180));
        const isPii = (r.categories || []).includes('privacy');
        const why = r.reasons.map((x) => `<span class="${isPii && /email|phone|key|PII/i.test(x) ? 'pii' : ''}">${escapeHtml(x)}</span>`).join('');
        return `<label class="trow"><input type="checkbox" data-id="${escapeHtml(r.it.id)}" ${sel.has(r.it.id) ? 'checked' : ''}>
          <div class="sbadge" style="background:${scoreColor(r.score)}">${r.score}</div>
          <div class="body"><div class="txt">${txt}</div><div class="why">${why}${d ? `<span>${d}</span>` : ''}${r.ai ? '<span style="color:#c4b5fd">AI</span>' : ''}<button class="sact" data-tprotect="${escapeHtml(r.it.id)}" title="Protect (keep forever)">🛡️</button></div></div></label>`;
      }).join('') + (shown.length > 300 ? `<div class="hint" style="padding:8px 10px;">Showing first 300 of ${fmt(shown.length)}.</div>` : '');
      list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        cb.onchange = () => { if (cb.checked) sel.add(cb.dataset.id); else sel.delete(cb.dataset.id); updateTriageBtn(); };
      });
      list.querySelectorAll('button[data-tprotect]').forEach((b) => {
        b.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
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
    btn.textContent = n ? `${Settings.dryRun ? 'Simulate deleting' : 'Delete'} ${n} selected post(s)` : 'Delete selected';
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
    el.textContent = bits.length ? 'Cleared this session — ' + bits.join(' · ') : '';
  }

  function renderOnboard() {
    if (!root) return;
    const el = $('#onboard', root); if (!el) return;
    if (Settings.onboarded) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="ob"><h3>👋 XtraClean v2 — faster, safer, 100% local.</h3>
      <p>1. Jump to <b>Posts</b>, <b>Replies</b>, or <b>Likes</b> (or drop a full X archive <b>.zip</b>).<br>2. Review in <b>Preview</b> or <b>Triage</b> (finds leaked emails/phone/API keys), back up to HTML/CSV.<br>3. Try <b>Dry-run</b> first, then delete with proactive rate-limit protection.</p>
      <button class="btn primary sm" id="obDone" style="margin-top:8px;">Got it — let’s go</button></div>`;
    const done = el.querySelector('#obDone');
    if (done) done.addEventListener('click', () => { Settings.onboarded = true; saveSettingsOnly(); renderOnboard(); });
  }

  function scrollToSection(id) {
    switchView('clean');
    const el = $('#' + id, root);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function togglePanel() {
    panelOpen = !panelOpen;
    $('.panel', root).classList.toggle('hidden', !panelOpen);
    if (panelOpen) {
      markFabSeen();
      State.handle = detectHandle() || State.handle;
      $('#acct', root).textContent = State.handle ? `@${State.handle}` : 'No profile detected — open your profile';
      renderContextBar();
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
    try {
      buildUI();
    } catch (e) {
      console.error('[XtraClean] Failed to build UI:', e);
      return;
    }

    TriageMod.getAIModel().then((lm) => {
      if (lm && root) {
        const b = $('#aiBadge', root);
        if (b) { b.textContent = 'AI ready'; const p = $('.panel', root); if (p) p.classList.add('ai-on'); }
      }
    }).catch(() => {});

    let resumable = false;
    try { resumable = await loadPersisted(); } catch (e) { console.warn('[XtraClean] loadPersisted failed:', e); }
    syncSettingsToUI();
    renderPool();
    updateFabBadge();
    if (resumable) {
      openPanel();
      logLine(`Resumable job found: ${fmt(State.queue.length)} item(s) left. Press Resume.`, 'warn');
      renderRun('⏸ Resume your previous job');
    }

    // Keyboard shortcuts: Alt+Shift+X toggles panel, Esc closes panel.
    window.addEventListener('keydown', (e) => {
      if (e.altKey && e.shiftKey && (e.key === 'X' || e.key === 'x')) {
        e.preventDefault();
        togglePanel();
      } else if (e.key === 'Escape' && panelOpen) {
        closePanel();
      }
    });

    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg?.type === 'XC_OPEN_PANEL') {
          if (msg.nav) { navigateToSection(msg.nav); }
          else { openPanel(); }
          sendResponse && sendResponse({ ok: true });
          return true;
        }
        if (msg?.type === 'XC_AUTOCLEAN_RUN' && autoCleanDue()) runAutoClean();
      });
    } catch (e) {}

    try {
      const d = await chrome.storage.local.get('xc_open_on_load');
      if (d.xc_open_on_load) { chrome.storage.local.remove('xc_open_on_load'); openPanel(); }
    } catch (e) {}

    try {
      const seen = await chrome.storage.local.get('xc_fab_seen');
      if (seen.xc_fab_seen) { const fab = $('.fab', root); if (fab) fab.classList.add('seen'); }
      else if (!panelOpen) { const c = $('.coach', root); if (c) { c.classList.remove('hidden'); setTimeout(dismissCoach, 9000); } }
    } catch (e) {}

    // SPA navigation watcher for handle updates, context bar, and Auto-Clean.
    setTimeout(maybeRunAutoClean, 3500);
    let lastPath = location.pathname;
    const onNav = () => {
      if (location.pathname === lastPath) return;
      lastPath = location.pathname;
      const h = detectHandle();
      if (h) {
        State.handle = h;
        if (panelOpen && root) { const a = $('#acct', root); if (a) a.textContent = `@${h}`; }
      }
      renderContextBar();
      setTimeout(maybeRunAutoClean, 2500);
    };
    window.addEventListener('popstate', onNav);
    setInterval(onNav, 2000);
  }

  boot().catch((e) => console.error('[XtraClean] boot error:', e));
})();
