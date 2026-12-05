/* ============================================================================
 * XtraClean — Bulk delete your X / Twitter activity, privately.
 *
 * Everything in this file runs inside YOUR browser, in YOUR logged-in x.com
 * session. No data is ever sent to any third-party server. Deletions use X's
 * own internal GraphQL endpoints with your own session — exactly what the X
 * web app does when you click "Delete" yourself, just automated and in bulk.
 * ========================================================================== */
(() => {
  'use strict';
  if (window.__xtracleanLoaded) return;
  window.__xtracleanLoaded = true;
  const VERSION = '1.7.4';
  console.log('%c[XtraClean] v' + VERSION + ' content script loaded on ' + location.host, 'color:#2dd4bf');

  // --- X web app constants ---------------------------------------------------
  // The public web bearer token shipped in X's own JS bundle (not a secret).
  let BEARER =
    'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  // Fallback query IDs. X rotates these, so at runtime we DISCOVER the current
  // ones from X's own JS bundles (see discoverQueryIds), check our hosted
  // adapter, and fall back through known IDs if an endpoint returns 404.
  const QUERY = {
    DeleteTweet: 'VaenaVgh5q5ih7kvyVjgtg',
    UnfavoriteTweet: 'ZYKSe-w7KEslx3JhSIk5LA',
    DeleteRetweet: 'iQtK4dl5hBmXewYZuEOKVw',
    BookmarksAllDelete: 'Wlmlj2-xzyS1GN3a6cj-mQ',
  };
  const FALLBACK_QUERIES = {
    DeleteTweet: ['VaenaVgh5q5ih7kvyVjgtg', 'nxpZCY2K-I6QoFHAHeojFQ'],
    UnfavoriteTweet: ['ZYKSe-w7KEslx3JhSIk5LA'],
    DeleteRetweet: ['iQtK4dl5hBmXewYZuEOKVw', 'ZyZigVsNiFO6v1dEks1eWg'],
    BookmarksAllDelete: ['Wlmlj2-xzyS1GN3a6cj-mQ', 'skiACZKC1GDYli-M8RzEPQ'],
  };
  const OPS = Object.keys(QUERY);

  // Self-healing adapter: a tiny config hosted on our GitHub Pages. If X rotates
  // endpoints or the bearer, we push a fix there and every user is healed within
  // hours — no reinstall, no store review. Precedence: live bundle > hosted > fallback.
  const ADAPTER_URL = 'https://christopherlaughlin.github.io/xtraclean/adapter.json';
  let remoteQueries = null; // {DeleteTweet,...} from the hosted config, if any
  // Remote/discovered values end up in the path and headers of credentialed
  // requests to X, so they are strictly validated before use.
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/; // query ids and operation names
  const SAFE_BEARER = /^[A-Za-z0-9%]+$/;
  const isSafeId = (v) => typeof v === 'string' && SAFE_ID.test(v);
  // Returns { queries, bearer } if the hosted config is entirely well-formed,
  // otherwise null (the whole adapter is ignored and built-in defaults apply).
  function validateAdapter(cfg) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    const queries = {};
    if (cfg.queries != null) {
      if (typeof cfg.queries !== 'object' || Array.isArray(cfg.queries)) return null;
      for (const op of Object.keys(cfg.queries)) {
        if (!isSafeId(op) || !isSafeId(cfg.queries[op])) return null;
        if (Object.prototype.hasOwnProperty.call(QUERY, op)) queries[op] = cfg.queries[op];
      }
    }
    let bearer = null;
    if (cfg.bearer != null) {
      if (typeof cfg.bearer !== 'string') return null;
      const token = cfg.bearer.replace(/^Bearer /, '');
      if (!SAFE_BEARER.test(token)) return null;
      bearer = 'Bearer ' + token;
    }
    return { queries, bearer };
  }
  async function ensureAdapter(force = false) {
    if (remoteQueries && !force) return;
    let cfg = null;
    if (!force) {
      try {
        const d = await chrome.storage.local.get('xtraclean_adapter');
        const c = d.xtraclean_adapter;
        if (c && Date.now() - c.at < 6 * 3600 * 1000) cfg = c.cfg; // 6h cache
      } catch (e) {}
    }
    if (!cfg) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 4000);
        const r = await fetch(ADAPTER_URL, { credentials: 'omit', cache: force ? 'no-store' : 'default', signal: ctrl.signal });
        clearTimeout(t);
        if (r.ok) {
          cfg = await r.json();
          // Only cache a config that passes validation.
          if (validateAdapter(cfg)) {
            chrome.storage.local.set({ xtraclean_adapter: { at: Date.now(), cfg } }).catch(() => {});
          }
        }
      } catch (e) {}
    }
    // Validate on every load (the cached copy too). Anything malformed means
    // the whole adapter is ignored: built-in query ids and bearer stay in use.
    const safe = validateAdapter(cfg);
    remoteQueries = safe ? safe.queries : {};
    if (safe && safe.bearer) BEARER = safe.bearer;
  }
  let resolvedQueries = null; // populated by discoverQueryIds()
  const failedQueryIds = new Map(); // op -> Set<qid> rejected with 404/PersistedQueryNotFound

  // Ordered, deduplicated list of valid candidate query IDs for an operation.
  // Precedence: live bundle (X's current code) > hosted adapter > built-in fallbacks.
  function queryCandidates(op) {
    const out = [];
    const push = (id) => { if (isSafeId(id) && !out.includes(id)) out.push(id); };
    const disc = resolvedQueries && resolvedQueries._discovered;
    if (disc && disc[op]) push(disc[op]);
    if (remoteQueries && remoteQueries[op]) push(remoteQueries[op]);
    for (const id of (FALLBACK_QUERIES[op] || [QUERY[op]])) push(id);
    return out;
  }

  function activeQuery(op) {
    const bad = failedQueryIds.get(op);
    const cands = queryCandidates(op);
    const pick = bad ? cands.find((id) => !bad.has(id)) : cands[0];
    return pick || cands[0] || QUERY[op];
  }

  function markQueryFailed(op, qid) {
    if (!qid) return false;
    let set = failedQueryIds.get(op);
    if (!set) { set = new Set(); failedQueryIds.set(op, set); }
    set.add(qid);
    return queryCandidates(op).some((id) => !set.has(id));
  }

  function extractQueryId(txt, op) {
    // X bundles list operations as {queryId:"X",operationName:"DeleteTweet",...}
    // — quote style, whitespace, and key order vary across Webpack / Vite builds.
    const q = '["\'`]';
    const relayGap = '(?:[^{};]|\\{[^{}]*\\}){0,120}?';
    let m =
      txt.match(new RegExp('queryId\\s*:\\s*' + q + '([a-zA-Z0-9_-]{8,64})' + q + '[^}]{0,120}?operationName\\s*:\\s*' + q + op + q)) ||
      txt.match(new RegExp('operationName\\s*:\\s*' + q + op + q + '[^}]{0,220}?queryId\\s*:\\s*' + q + '([a-zA-Z0-9_-]{8,64})' + q)) ||
      txt.match(new RegExp(q + op + q + '[^}]{0,220}?queryId\\s*:\\s*' + q + '([a-zA-Z0-9_-]{8,64})' + q)) ||
      // Modern x-web Vite/Relay ConcreteRequest: {id:`...`,metadata:{},name:`DeleteTweet`}
      txt.match(new RegExp('\\bid\\s*:\\s*' + q + '([a-zA-Z0-9_-]{8,64})' + q + relayGap + '\\bname\\s*:\\s*' + q + op + q)) ||
      txt.match(new RegExp('\\bname\\s*:\\s*' + q + op + q + relayGap + '\\bid\\s*:\\s*' + q + '([a-zA-Z0-9_-]{8,64})' + q));
    return m && isSafeId(m[1]) ? m[1] : null;
  }

  function collectBundleUrls() {
    const urls = new Set();
    const isTwimgJs = (u) => typeof u === 'string' && /^https:\/\/[^/]*twimg\.com\/.+\.js(\?|$)/.test(u);
    document.querySelectorAll('script[src]').forEach((s) => { if (isTwimgJs(s.src)) urls.add(s.src); });
    document.querySelectorAll('link[rel="modulepreload"][href], link[rel="preload"][as="script"][href]').forEach((l) => {
      if (isTwimgJs(l.href)) urls.add(l.href);
    });
    try {
      if (typeof performance !== 'undefined' && performance.getEntriesByType) {
        for (const e of performance.getEntriesByType('resource')) {
          if (isTwimgJs(e.name)) urls.add(e.name);
        }
      }
    } catch (e) {}
    // Bundles most likely to hold the operation->queryId map come first.
    const rank = (u) =>
      (/api[._-]/.test(u) ? 4 : 0) +
      (/main[._-]/.test(u) ? 3 : 0) +
      (/x-web/.test(u) ? 2 : 0) +
      (/(client-web|responsive-web|bundle)/.test(u) ? 1 : 0);
    return [...urls].sort((a, b) => rank(b) - rank(a));
  }

  async function discoverQueryIds(force = false) {
    if (resolvedQueries && !force) return resolvedQueries;
    const found = {};
    try {
      const srcs = collectBundleUrls();
      let tried = 0;
      const deadline = Date.now() + 12000; // never block a run more than ~12s
      for (const url of srcs) {
        if (OPS.every((op) => found[op])) break;
        if (tried++ >= 40 || Date.now() > deadline) break;
        let txt;
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 4000); // per-bundle timeout
          const resp = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
          clearTimeout(t);
          if (!resp.ok) continue;
          txt = await resp.text();
        } catch (e) { continue; }
        for (const op of OPS) {
          if (!found[op]) { const id = extractQueryId(txt, op); if (id) found[op] = id; }
        }
      }
    } catch (e) {}
    resolvedQueries = {
      DeleteTweet: found.DeleteTweet || QUERY.DeleteTweet,
      UnfavoriteTweet: found.UnfavoriteTweet || QUERY.UnfavoriteTweet,
      DeleteRetweet: found.DeleteRetweet || QUERY.DeleteRetweet,
      BookmarksAllDelete: found.BookmarksAllDelete || QUERY.BookmarksAllDelete,
    };
    resolvedQueries._discovered = found;
    return resolvedQueries;
  }

  const STORAGE_KEY = 'xtraclean_state_v2'; // v2: drops pre-ownership-filter queues
  const SETTINGS_KEY = 'xtraclean_settings_v1';
  const DELETED_KEY = 'xtraclean_deleted_v1'; // compact record of already-deleted kind:id keys
  const RESERVED_PATHS = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings',
    'bookmarks', 'lists', 'communities', 'compose', 'grok', 'jobs', 'premium',
    'tos', 'privacy', 'hashtag', 'intent', 'login', 'logout', 'signup', 'account',
    'verified', 'download', 'share', 'spaces', 'articles', 'chat',
  ]);

  // --- tiny helpers ----------------------------------------------------------
  const $ = (sel, root = document) => root.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function abortableSleep(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end && !State.abort) {
      await sleep(Math.min(500, end - Date.now()));
    }
  }
  const fmt = (n) => (n == null ? '0' : n.toLocaleString());
  const nowSec = () => Math.floor(Date.now() / 1000);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const itemKey = (it) => `${it.kind || 'tweet'}:${it.id}`;

  function getCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
    return m ? decodeURIComponent(m[1]) : null;
  }

  // X requires an x-client-transaction-id header; for these mutation endpoints
  // a well-formed random value is accepted (mirrors known-good open-source tools).
  function transactionId() {
    const bytes = new Uint8Array(70);
    crypto.getRandomValues(bytes);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/[+/=]/g, (c) => ({ '+': 'A', '/': 'B', '=': '' }[c])).slice(0, 95);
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
    // 3. Fallback to URL path only when not a reserved route (e.g. direct profile load).
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
    if (m && !RESERVED_PATHS.has(m[1].toLowerCase())) return m[1];
    return null;
  }

  // ===========================================================================
  // DELETION ENGINE
  // ===========================================================================
  function authHeaders(ct0, json = true) {
    const h = {
      authorization: BEARER,
      'x-csrf-token': ct0,
      'x-client-transaction-id': transactionId(),
      'x-twitter-active-user': 'yes',
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-client-language': 'en',
    };
    if (json) h['content-type'] = 'application/json';
    return h;
  }

  function selfUserId() {
    // The "twid" cookie holds your own numeric user id as  u=1234567890
    const twid = getCookie('twid');
    if (!twid) return null;
    const m = twid.match(/(\d{3,})/);
    return m ? m[1] : null;
  }

  const Engine = {
    async call(op, variables, explicitQid = null) {
      const ct0 = getCookie('ct0');
      if (!ct0) throw new Error('NO_AUTH');
      const qid = explicitQid || activeQuery(op);
      const res = await fetch(`https://${location.host}/i/api/graphql/${qid}/${op}`, {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders(ct0),
        body: JSON.stringify({ variables, queryId: qid }),
      });
      return { res, qid };
    },
    deleteTweet(id, qid) {
      return this.call('DeleteTweet', { tweet_id: id, dark_request: false }, qid);
    },
    unlike(id, qid) {
      return this.call('UnfavoriteTweet', { tweet_id: id }, qid);
    },
    unretweet(sourceId, qid) {
      // Undo a repost — needs the ORIGINAL (source) tweet id, not your repost id.
      return this.call('DeleteRetweet', { source_tweet_id: sourceId, dark_request: false }, qid);
    },
    bookmarksAllDelete(qid) {
      return this.call('BookmarksAllDelete', {}, qid);
    },
  };

  // Interpret a GraphQL mutation response. X returns HTTP 200 even on failure
  // (with an `errors` array), so we MUST inspect the body — never trust the
  // status code alone. Returns: {state, msg, retry}
  //   state: 'ok' | 'gone' | 'rate' | 'auth' | 'stale' | 'notmine' | 'fail' | 'neterr'
  async function interpret(res, op) {
    let body = null;
    try { body = await res.json(); } catch (e) { /* non-JSON (e.g. 404 route) */ }

    if (res.status === 429) return { state: 'rate', retry: rateReset(res) };
    if (res.status === 401 || res.status === 403) return { state: 'auth', msg: 'HTTP ' + res.status };
    // A 404 is an ENDPOINT problem (stale query ID), NOT a deleted item — even
    // when X attaches an error body. Never let it look like success.
    if (res.status === 404) return { state: 'stale', msg: 'Endpoint 404 — query ID for ' + op + ' is stale/unresolved' };

    const errs = body && body.errors;
    if (Array.isArray(errs) && errs.length) {
      const msg = errs.map((e) => e.message || ('code ' + e.code)).join('; ');
      if (errs.some((e) => e.code === 88) || /rate limit/i.test(msg)) return { state: 'rate', retry: nowSec() + 900 };
      if (/persistedquerynotfound|operation not found/i.test(msg)) return { state: 'stale', msg };
      if (errs.some((e) => e.code === 32 || e.code === 89 || e.code === 215) || /authenticate|token|bad guest|transaction/i.test(msg))
        return { state: 'auth', msg };
      if (errs.some((e) => e.code === 183) || /another user'?s status|not delete another user/i.test(msg)) return { state: 'notmine', msg };
      // "gone" = the item genuinely no longer exists. Keep this NARROW so a
      // wrong-endpoint / wrong-id error is never mistaken for a success.
      if (errs.some((e) => e.code === 144 || e.code === 34) || /no status found|does not exist|already unfavorited|already deleted/i.test(msg)) return { state: 'gone', msg };
      return { state: 'fail', msg };
    }

    if (res.ok && body && body.data) {
      const d = body.data;
      if (op === 'DeleteTweet' && !d.delete_tweet) return { state: 'fail', msg: 'No delete_tweet in response' };
      if (op === 'DeleteRetweet' && !d.unretweet) return { state: 'fail', msg: 'No unretweet in response' };
      if (op === 'UnfavoriteTweet' && d.unfavorite_tweet == null) return { state: 'fail', msg: 'No unfavorite_tweet in response' };
      return { state: 'ok' };
    }
    if (res.ok) return { state: 'fail', msg: 'Empty/HTML response (not logged in or wrong endpoint)' };
    return { state: 'fail', msg: 'HTTP ' + res.status };
  }

  function rateReset(res) {
    const reset = parseInt(res.headers.get('x-rate-limit-reset') || '0', 10);
    const retryAfter = parseInt(res.headers.get('retry-after') || '0', 10);
    return reset > nowSec() ? reset : nowSec() + (retryAfter || 900);
  }

  async function deleteOne(item) {
    let op, p;
    if (item.kind === 'like') { op = 'UnfavoriteTweet'; p = Engine.unlike(item.id); }
    else if (item.action === 'unretweet') { op = 'DeleteRetweet'; p = Engine.unretweet(item.id); }
    else { op = 'DeleteTweet'; p = Engine.deleteTweet(item.id); }
    try {
      const { res, qid } = await p;
      const out = await interpret(res, op);
      out.op = op;
      out.qid = qid;
      return out;
    } catch (e) {
      if (e.message === 'NO_AUTH') return { state: 'auth', msg: 'not logged in (no ct0 cookie)' };
      return { state: 'neterr', msg: e.message };
    }
  }

  // ===========================================================================
  // DIRECT MESSAGES ENGINE  (v1.1 endpoints)
  // ===========================================================================
  const DM = {
    async get(path) {
      const ct0 = getCookie('ct0');
      if (!ct0) throw new Error('NO_AUTH');
      const res = await fetch(`https://${location.host}${path}`, {
        credentials: 'include',
        headers: authHeaders(ct0),
      });
      if (!res.ok) throw new Error('DM_HTTP_' + res.status);
      return res.json();
    },
    async deleteConversation(id) {
      const ct0 = getCookie('ct0');
      if (!ct0) throw new Error('NO_AUTH');
      return fetch(`https://${location.host}/i/api/1.1/dm/conversation/${id}/delete.json`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...authHeaders(ct0, false), 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
      });
    },
  };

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
    let j = await DM.get('/i/api/1.1/dm/inbox_initial_state.json?include_groups=true&filter_low_quality=false&include_quality=all');
    const initState = j.inbox_initial_state || {};
    collectConvs(initState, map, users);
    onProgress?.(map.size);
    // Walk both primary ("trusted") and message-request ("untrusted") timelines.
    for (const bucket of ['trusted', 'untrusted']) {
      if (State.abort) break;
      const tl = initState.inbox_timelines?.[bucket];
      let cursor = tl?.min_entry_id;
      let status = tl?.status;
      let guard = 0;
      while (cursor && status === 'HAS_MORE' && !State.abort && guard < 200) {
        guard++;
        try {
          let t = await DM.get(`/i/api/1.1/dm/inbox_timeline/${bucket}.json?max_id=${cursor}&include_groups=true`);
          const it = t.inbox_timeline || {};
          collectConvs(it, map, users);
          cursor = it.min_entry_id;
          status = it.status;
          onProgress?.(map.size);
          await abortableSleep(450);
        } catch (e) {
          if (bucket === 'untrusted') break; // optional message-request bucket
          throw e;
        }
      }
    }
    State._dmUsers = users;
    return [...map.values()].map((c) => ({
      id: c.conversation_id,
      label: convLabel(c, users),
      type: c.type,
      time: c.sort_timestamp ? new Date(parseInt(c.sort_timestamp, 10)).toISOString() : null,
    }));
  }

  // ===========================================================================
  // FOOTPRINT ENGINE — the rest of your trail: bookmarks (GraphQL one-shot),
  // mutes & blocks (stable v1.1 list + destroy).
  // ===========================================================================
  const FP = {
    async getJSON(path) {
      const ct0 = getCookie('ct0');
      if (!ct0) throw new Error('NO_AUTH');
      const r = await fetch(`https://${location.host}${path}`, { credentials: 'include', headers: authHeaders(ct0) });
      if (!r.ok) throw new Error('HTTP_' + r.status);
      return r.json();
    },
    post(path) {
      const ct0 = getCookie('ct0');
      if (!ct0) throw new Error('NO_AUTH');
      return fetch(`https://${location.host}${path}`, {
        method: 'POST', credentials: 'include',
        headers: { ...authHeaders(ct0, false), 'content-type': 'application/x-www-form-urlencoded' }, body: '',
      });
    },
    async listIds(kind) { // kind: 'mutes/users' | 'blocks'
      let cursor = '-1'; const ids = []; let guard = 0;
      while (cursor && cursor !== '0' && guard < 200 && !State.abort) {
        guard++;
        const j = await this.getJSON(`/i/api/1.1/${kind}/ids.json?stringify_ids=true&count=5000&cursor=${cursor}`);
        (j.ids || []).forEach((x) => ids.push(String(x)));
        cursor = j.next_cursor_str || '0';
      }
      return ids;
    },
    bookmarksAllDelete(qid) {
      return Engine.bookmarksAllDelete(qid);
    },
  };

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
      try { ids = await FP.listIds(kind); } catch (e) { toast(`Couldn't list ${label} (${e.message}).`, 'err'); return; }
      if (!ids.length) { toast(`No ${label} found.`, 'ok'); return; }
      const ep = kind === 'mutes/users' ? 'mutes/users/destroy' : 'blocks/destroy';
      for (let i = 0; i < ids.length; i++) {
        if (State.abort) break;
        const id = ids[i];
        try {
          const r = await FP.post(`/i/api/1.1/${ep}.json?user_id=${id}`);
          if (r.ok || r.status === 404) {
            done++; consecFail = 0;
            if (done % 5 === 0) { toast(`${label}: ${fmt(done)}/${fmt(ids.length)}`); renderFootprint(); }
          } else if (r.status === 429) {
            const waitSec = clamp(rateReset(r) - nowSec(), 15, 900);
            toast(`Rate limited — pausing ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000);
            i--; // retry this same user after rate-limit pause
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
    await ensureAdapter(); await discoverQueryIds();
    let refreshed = false;
    let lastMsg = 'unknown error';
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const { res, qid } = await FP.bookmarksAllDelete();
        const out = await interpret(res, 'BookmarksAllDelete');
        if (out.state === 'ok') {
          State.footprint.bookmarks = 'all cleared';
          toast('All bookmarks cleared. 🎉', 'ok'); confetti();
          renderFootprint();
          return;
        }
        lastMsg = out.msg || out.state;
        if (out.state === 'stale') {
          const hasMore = markQueryFailed('BookmarksAllDelete', qid);
          if (!refreshed) {
            refreshed = true;
            await ensureAdapter(true);
            await discoverQueryIds(true);
          }
          if (hasMore || queryCandidates('BookmarksAllDelete').some((id) => !(failedQueryIds.get('BookmarksAllDelete')?.has(id)))) {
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

  function downloadWipeReport() {
    const f = State.footprint || {};
    const lines = [
      'XtraClean — wipe report',
      'Account: @' + (State.handle || 'you'),
      'Generated: ' + new Date().toLocaleString(),
      '',
      'Removed via XtraClean (this session):',
      '· Posts / replies / reposts / likes deleted: ' + fmt(State.progress.done || 0),
    ];
    if (f.bookmarks) lines.push('· Bookmarks: ' + f.bookmarks);
    if (f.mutes) lines.push('· Unmuted accounts: ' + fmt(f.mutes));
    if (f.blocks) lines.push('· Unblocked accounts: ' + fmt(f.blocks));
    lines.push('', 'All actions ran locally in your own browser session. No data left your device.');
    const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `xtraclean-wipe-report-${State.handle || 'x'}-${Date.now()}.txt`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('Wipe report saved.', 'ok');
  }

  // ===========================================================================
  // STATE
  // ===========================================================================
  const State = {
    handle: null,
    source: 'live', // 'live' | 'archive'
    items: [], // scanned/imported pool: {id,kind,type,text,time,likes,retweets,replies,media,pinned,author,action}
    queue: [], // filtered itemKeys ("kind:id") queued for deletion
    deletedKeys: new Set(), // persisted record of already-deleted kind:id keys
    status: 'idle', // idle|scanning|running|paused|done
    progress: { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0 },
    pauseUntil: 0, // epoch sec, when rate-limited
    log: [],
    abort: false,
  };

  const Settings = {
    delayMs: 900, // base delay between deletions
    dateFrom: '',
    dateTo: '',
    keyword: '',
    useRegex: false,
    types: { post: true, reply: true, repost: true, quote: true },
    deleteLikes: true,
    deleteTweets: true,
    keepAboveLikes: '', // protect popular posts: keep if likes >= N
    mediaFilter: 'all', // all | only | none
    protectIds: '', // comma separated ids to never delete
    protectPinned: true,
    maxScroll: 0, // 0 = unlimited
    onboarded: false,
    autoClean: {
      enabled: false,
      maxAgeDays: 30, // delete anything older than this
      posts: true,
      replies: true,
      reposts: true,
      likes: false,
      keepAboveLikes: '', // protect popular posts in auto mode too
      keyword: '',
      everyHours: 24, // minimum gap between auto runs
    },
    lastAutoRun: 0, // epoch sec
  };

  function recordDeletedKey(key) {
    if (!key) return;
    State.deletedKeys.add(key);
    // Cap history at 200k entries (~4.5MB max) to stay comfortably within storage quota.
    if (State.deletedKeys.size > 200000) {
      const first = State.deletedKeys.values().next().value;
      if (first) State.deletedKeys.delete(first);
    }
  }

  function saveDeletedKeys() {
    try {
      const text = [...State.deletedKeys].join('\n');
      const p = chrome.storage.local.set({ [DELETED_KEY]: text });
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
        for (const k of data[DELETED_KEY].split('\n')) {
          if (k) State.deletedKeys.add(k);
        }
      }
      if (data[STORAGE_KEY]) {
        const s = data[STORAGE_KEY];
        if (s.queue?.length && (s.status === 'running' || s.status === 'paused')) {
          State.items = s.items || [];
          State.queue = s.queue || [];
          State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0, ...(s.progress || {}) };
          State.status = 'paused'; // resume manually
          State.handle = s.handle || detectHandle();
          return true; // had a resumable job
        }
      }
    } catch (e) {}
    return false;
  }

  function compactItemsForStorage(items, queue) {
    // Only persist items still in the remaining queue so large archives never
    // blow past chrome.storage.local's 10MB quota.
    const qSet = new Set(queue);
    const needed = items.filter((i) => qSet.has(itemKey(i)) || qSet.has(i.id));
    if (needed.length <= 4000) return needed;
    // For huge queues (e.g. 40k+ archive tweets), strip full text so resume stays tiny (<2MB).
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
        p.catch((err) => {
          console.warn('[XtraClean] persist failed:', err);
          logLine('Warning: could not save resume checkpoint (' + (err?.message || err) + ').', 'warn');
        });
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
  // LIVE DOM SCANNER  (no archive needed — works on your current profile tab)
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
    // On /with_replies, X connects replies to their parent tweet via a vertical
    // connector sibling immediately before the avatar column (or a "Replying to"
    // header outside tweetText). Checking outside tweetText avoids false positives
    // when a normal post happens to contain the words "Replying to".
    const textEl = article.querySelector('[data-testid="tweetText"]');
    const bodyText = textEl ? textEl.textContent : '';
    const rawHead = (article.textContent || '').slice(0, 450);
    const headWithoutBody = bodyText ? rawHead.replace(bodyText.slice(0, 200), '') : rawHead;
    if (/Replying to\b/i.test(headWithoutBody)) return true;
    // Detect thread connector line directly above the user's avatar on /with_replies.
    if (/\/with_replies\/?$/i.test(location.pathname)) {
      const av = article.querySelector('[data-testid="Tweet-User-Avatar"]');
      const prev = av && av.parentElement && av.parentElement.previousElementSibling;
      if (prev && prev.childElementCount === 0 && (prev.textContent || '').trim() === '') return true;
    }
    return false;
  }

  function scrapeArticle(article, kind, me = '') {
    // canonical status id + timestamp come from the <time>'s anchor
    const timeEl = article.querySelector('time[datetime]');
    let id = null,
      time = timeEl?.getAttribute('datetime') || null;
    const link =
      timeEl?.closest('a[href*="/status/"]') ||
      article.querySelector('a[href*="/status/"]');
    let author = null;
    if (link) {
      // href is /<authorHandle>/status/<id> (or full URL) — gives BOTH id and author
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
    // Repost detection works across locales: English text OR active unretweet
    // button with a non-pinned socialContext / other author on your profile.
    const isRepost =
      /repost|retweet/i.test(social) ||
      (kind === 'tweet' && hasUnretweetBtn && (isOtherAuthor || (!!socialEl && !pinned)));
    const isReply = !isRepost && isThreadedReplyArticle(article);
    const hasQuote = article.querySelectorAll('[data-testid="tweetText"]').length > 1 ||
      !!article.querySelector('div[role="link"] time');
    const media =
      !!article.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"], video, [data-testid="card.layoutLarge.media"]');

    // engagement from the action group aria-label e.g. "3 replies, 5 reposts, 12 likes"
    // with per-button fallback for non-English locales / layout changes.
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
      if (!b) return 0;
      return parseCount(b.textContent || b.getAttribute('aria-label') || '');
    };
    if (!likes) likes = btnCount('[data-testid="like"], [data-testid="unlike"]');
    if (!retweets) retweets = btnCount('[data-testid="retweet"], [data-testid="unretweet"]');
    if (!replies) replies = btnCount('[data-testid="reply"]');

    let type = 'post';
    if (isRepost) type = 'repost';
    else if (hasQuote) type = 'quote';
    else if (isReply) type = 'reply';

    // action: reposts need un-repost (with the source id); everything else is a delete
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
    // Guard: scanning anything other than YOUR OWN profile/likes will collect
    // tweets you can't delete — X will reject them. Warn loudly.
    if (!isOwnProfilePage()) {
      logLine('You’re not on your own profile/Likes page — scanning here collects posts you can’t delete. Open x.com/<you> first.', 'warn');
      if (!silent) toast('Open your own Profile or Likes page before scanning.', 'warn');
    }
    // Likes live ONLY on the Likes page. If the user wants likes gone but is
    // scanning their profile, they'll collect zero likes — call it out loudly.
    if (!silent && !onLikes && Settings.deleteLikes) {
      logLine('Heads up: this is your profile — it does NOT include your Likes. To remove likes, open your Likes page (x.com/you/likes) and scan there.', 'warn');
      toast('To delete Likes, scan your Likes page — they’re not on your profile.', 'warn');
    }
    logLine(`Scanning ${onLikes ? 'Likes' : 'profile'} timeline…`);
    const me = (State.handle || detectHandle() || '').toLowerCase();
    const seen = new Map(State.items.map((i) => [itemKey(i), i]));
    let stagnant = 0,
      spinnerWaits = 0,
      iterations = 0,
      skipped = 0;
    const maxStagnant = 10;

    try {
      while (!State.abort) {
        const articles = document.querySelectorAll('article[data-testid="tweet"], article[role="article"]');
        let added = 0;
        for (const a of articles) {
          const item = scrapeArticle(a, kind, me);
          if (!item) continue;
          const key = itemKey(item);
          if (seen.has(key)) continue;
          // Ownership filter: on the profile, only keep things you can actually act on.
          // - reposts (you can un-repost, even though the author shown is someone else)
          // - tweets/replies authored by YOU
          // Skip context tweets (the parent you replied to, others' quoted tweets, etc.).
          if (kind === 'tweet' && me) {
            const mine = item.author && item.author.toLowerCase() === me;
            if (item.action !== 'unretweet' && !mine) { skipped++; continue; }
          }
          seen.set(key, item);
          added++;
        }
        State.items = [...seen.values()];
        renderPool();
        if (added === 0) {
          // Don't give up prematurely while X is visibly loading the next timeline page.
          const loading = !!document.querySelector('main [role="progressbar"]');
          if (loading && spinnerWaits < 12) {
            spinnerWaits++;
          } else {
            stagnant++;
          }
        } else {
          stagnant = 0;
          spinnerWaits = 0;
        }
        if (stagnant >= maxStagnant) break;
        if (Settings.maxScroll && State.items.length >= Settings.maxScroll) break;
        window.scrollBy(0, window.innerHeight * 0.9);
        iterations++;
        await abortableSleep(900);
        // nudge: sometimes X needs a tiny scroll-up to trigger loading
        if (iterations % 6 === 0 && !State.abort) { window.scrollBy(0, -60); await abortableSleep(250); }
      }
      window.scrollTo(0, 0);
    } finally {
      State.status = 'idle';
    }
    logLine(`Scan complete — found ${fmt(State.items.length)} item(s)${skipped ? ` (skipped ${fmt(skipped)} you can’t delete)` : ''}.`, 'ok');
    renderPool();
    if (!silent) applyFilters();
  }

  // ===========================================================================
  // ARCHIVE PARSER  (tweets.js / like.js from your official X data export)
  // ===========================================================================
  function parseArchiveFile(filename, text) {
    // Files look like:  window.YTD.tweets.part0 = [ ... ] (optionally with trailing ;)
    const eq = text.indexOf('=');
    const json = (eq >= 0 ? text.slice(eq + 1) : text).trim().replace(/;+\s*$/, '');
    let data;
    try {
      data = JSON.parse(json);
    } catch (e) {
      throw new Error(`Couldn't parse ${filename}: ${e.message}`);
    }
    if (!Array.isArray(data)) throw new Error(`Unexpected format in ${filename}: expected a JSON array.`);
    const out = [];
    const nameIsLike = /like/i.test(filename);
    for (const row of data) {
      if (!row || typeof row !== 'object') continue;
      const isLike = nameIsLike || (row.like && !row.tweet);
      if (isLike) {
        const l = row.like || row;
        const id = l.tweetId || l.tweet_id;
        if (id) out.push({ id: String(id), kind: 'like', type: 'post', text: l.fullText || '', time: null, likes: 0, retweets: 0, replies: 0, media: false, pinned: false, author: null, action: 'delete' });
      } else {
        const t = row.tweet || row;
        const id = t.id_str || t.id || t.tweet_id;
        if (!id) continue;
        const text = t.full_text || t.text || '';
        let time = null;
        if (t.created_at) {
          const dt = new Date(t.created_at);
          if (!Number.isNaN(dt.getTime())) time = dt.toISOString();
        }
        const isReply = !!(t.in_reply_to_status_id_str || t.in_reply_to_user_id_str);
        const isRepost = /^RT @/.test(text);
        const isQuote = !!(t.is_quote_status);
        const media = !!(t.entities?.media || t.extended_entities?.media);
        out.push({
          id: String(id), kind: 'tweet',
          type: isRepost ? 'repost' : isQuote ? 'quote' : isReply ? 'reply' : 'post',
          text, time,
          likes: parseInt(t.favorite_count || 0, 10) || 0,
          retweets: parseInt(t.retweet_count || 0, 10) || 0,
          replies: 0, media, pinned: false, author: State.handle || null,
          // archive doesn't carry the source-tweet id for reposts, so we can only
          // attempt a normal delete; live-scan handles un-reposting properly.
          action: 'delete',
        });
      }
    }
    return out;
  }

  async function importArchiveFiles(fileList) {
    State.source = 'archive';
    const seen = new Map(State.items.map((i) => [itemKey(i), i]));
    let total = 0;
    let skippedDeleted = 0;
    // Expand any .zip into its relevant .js entries; pass .js straight through.
    const entries = [];
    for (const file of fileList) {
      const name = file.name.toLowerCase();
      if (name.endsWith('.zip')) {
        logLine(`Reading ${file.name}…`);
        try {
          const got = await extractArchiveZip(file);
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
        const parsed = parseArchiveFile(name, text);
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
    if (skippedDeleted) {
      logLine(`Skipped ${fmt(skippedDeleted)} item(s) already deleted in earlier sessions.`, 'ok');
    }
    logLine(`Archive pool: ${fmt(State.items.length)} item(s).`, 'ok');
    renderPool();
    applyFilters();
    return total;
  }

  // Read a 64-bit unsigned little-endian integer as a JS Number (safe up to 9PB).
  function readU64(dv, off) {
    const lo = dv.getUint32(off, true);
    const hi = dv.getUint32(off + 4, true);
    return hi * 4294967296 + lo;
  }

  async function readSliceBytes(file, start, end) {
    const ab = await file.slice(start, end).arrayBuffer();
    return new Uint8Array(ab);
  }

  // Dependency-free streaming ZIP + ZIP64 reader: uses file.slice() so even
  // multi-gigabyte X archives with media never load the whole .zip into RAM.
  async function extractArchiveZip(file) {
    const size = file.size;
    if (size < 22) throw new Error('not a valid .zip');
    const want = /(^|\/)(tweets?|likes?)(-part\d+)?\.js$/i;
    const td = new TextDecoder('utf-8');

    // 1. Read only the tail (up to 65557 bytes) to locate EOCD (0x06054b50).
    const tailLen = Math.min(size, 65557);
    const tailStart = size - tailLen;
    const tail = await readSliceBytes(file, tailStart, size);
    const tdv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let eocdRel = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tdv.getUint32(i, true) === 0x06054b50) { eocdRel = i; break; }
    }
    if (eocdRel < 0) throw new Error('not a valid .zip');

    let cdSize = tdv.getUint32(eocdRel + 12, true);
    let cdOffset = tdv.getUint32(eocdRel + 16, true);

    // 2. ZIP64 EOCD Locator (0x07064b50) sits 20 bytes before EOCD when used.
    if ((cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocdRel >= 20 && tdv.getUint32(eocdRel - 20, true) === 0x07064b50) {
      const z64Off = readU64(tdv, eocdRel - 12);
      const z64 = await readSliceBytes(file, z64Off, z64Off + 56);
      const zdv = new DataView(z64.buffer, z64.byteOffset, z64.byteLength);
      if (zdv.getUint32(0, true) === 0x06064b50) {
        cdSize = readU64(zdv, 40);
        cdOffset = readU64(zdv, 48);
      }
    }

    // 3. Read ONLY the Central Directory bytes.
    const cdBuf = await readSliceBytes(file, cdOffset, Math.min(size, cdOffset + cdSize));
    const cdv = new DataView(cdBuf.buffer, cdBuf.byteOffset, cdBuf.byteLength);
    const out = [];
    let pos = 0;
    while (pos + 46 <= cdBuf.length && cdv.getUint32(pos, true) === 0x02014b50) {
      const method = cdv.getUint16(pos + 10, true);
      let compSize = cdv.getUint32(pos + 20, true);
      let uncompSize = cdv.getUint32(pos + 24, true);
      const fnLen = cdv.getUint16(pos + 28, true);
      const extraLen = cdv.getUint16(pos + 30, true);
      const cmtLen = cdv.getUint16(pos + 32, true);
      let lho = cdv.getUint32(pos + 42, true);
      const name = td.decode(cdBuf.subarray(pos + 46, pos + 46 + fnLen));

      // Parse ZIP64 extra field (header id 0x0001) if any 32-bit field overflowed.
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || lho === 0xffffffff) {
        let ex = pos + 46 + fnLen;
        const exEnd = Math.min(cdBuf.length, ex + extraLen);
        while (ex + 4 <= exEnd) {
          const eid = cdv.getUint16(ex, true);
          const esz = cdv.getUint16(ex + 2, true);
          if (eid === 0x0001) {
            let p64 = ex + 4;
            if (uncompSize === 0xffffffff && p64 + 8 <= exEnd) { uncompSize = readU64(cdv, p64); p64 += 8; }
            if (compSize === 0xffffffff && p64 + 8 <= exEnd) { compSize = readU64(cdv, p64); p64 += 8; }
            if (lho === 0xffffffff && p64 + 8 <= exEnd) { lho = readU64(cdv, p64); }
            break;
          }
          ex += 4 + esz;
        }
      }

      if (want.test(name)) {
        // Read only this entry's local header + compressed bytes.
        const lh = await readSliceBytes(file, lho, lho + 30);
        const ldv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
        const lfn = ldv.getUint16(26, true);
        const lex = ldv.getUint16(28, true);
        const start = lho + 30 + lfn + lex;
        const comp = await readSliceBytes(file, start, start + compSize);
        const raw = method === 0 ? comp : await inflateRaw(comp);
        out.push({ name: name.toLowerCase(), text: td.decode(raw) });
      }
      pos += 46 + fnLen + extraLen + cmtLen;
    }
    return out;
  }

  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([u8]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  // ===========================================================================
  // FILTERS  →  build the deletion queue
  // ===========================================================================
  function buildMatcher(cfg = Settings) {
    const from = cfg.dateFrom ? new Date(cfg.dateFrom + 'T00:00:00') : null;
    const to = cfg.dateTo ? new Date(cfg.dateTo + 'T23:59:59') : null;
    const parsedKeep = cfg.keepAboveLikes !== '' && cfg.keepAboveLikes != null ? parseInt(cfg.keepAboveLikes, 10) : null;
    const keepAbove = parsedKeep != null && !Number.isNaN(parsedKeep) ? parsedKeep : null;
    const protect = new Set(
      (cfg.protectIds || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
    );
    let kw = null;
    if ((cfg.keyword || '').trim()) {
      kw = cfg.useRegex
        ? safeRegex(cfg.keyword)
        : { test: (s) => s.toLowerCase().includes(cfg.keyword.toLowerCase()) };
    }

    return (it) => {
      if (protect.has(it.id)) return false;
      if (it.pinned && cfg.protectPinned) return false;
      // kind gates
      if (it.kind === 'like' && !cfg.deleteLikes) return false;
      if (it.kind === 'tweet' && !cfg.deleteTweets) return false;
      // type gates (only for tweets)
      if (it.kind === 'tweet' && cfg.types && !cfg.types[it.type]) return false;
      // date: when a date filter is active, never delete undated items (e.g. archive likes)
      if (from || to) {
        if (!it.time) return false;
        const d = new Date(it.time);
        if (Number.isNaN(d.getTime())) return false;
        if (from && d < from) return false;
        if (to && d > to) return false;
      }
      // protect popular
      if (keepAbove != null && (it.likes || 0) >= keepAbove) return false;
      // media
      if (cfg.mediaFilter === 'only' && !it.media) return false;
      if (cfg.mediaFilter === 'none' && it.media) return false;
      // keyword
      if (kw && !kw.test(it.text || '')) return false;
      return true;
    };
  }

  function safeRegex(src) {
    try { return new RegExp(src, 'i'); } catch (e) { logLine('Invalid regex — ignoring.', 'warn'); return { test: () => true }; }
  }

  function applyFilters() {
    const match = buildMatcher();
    const matched = State.items.filter(match);
    State.queue = matched.map((i) => itemKey(i));
    State._matchedItems = matched;
    renderPreview(matched);
    return matched;
  }

  // ===========================================================================
  // BACKUP  (download everything matched before you nuke it — solves "no undo")
  // ===========================================================================
  function itemUrl(i) {
    const h = i.author || (i.kind === 'tweet' && i.action !== 'unretweet' ? State.handle : null);
    return h ? `https://x.com/${h}/status/${i.id}` : `https://x.com/i/status/${i.id}`;
  }

  function downloadBackup() {
    const items = State._matchedItems || State.items;
    if (!items.length) { logLine('Nothing to back up — run a scan/import and apply filters first.', 'warn'); return; }
    const payload = {
      app: 'XtraClean',
      exportedAt: new Date().toISOString(),
      handle: State.handle,
      count: items.length,
      items: items.map((i) => ({
        id: i.id, kind: i.kind, type: i.type, date: i.time,
        text: i.text, likes: i.likes, retweets: i.retweets,
        url: itemUrl(i),
      })),
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xtraclean-backup-${State.handle || 'x'}-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    logLine(`Backed up ${fmt(items.length)} item(s) to your downloads.`, 'ok');
  }

  // ===========================================================================
  // LOCAL ARCHIVE — "own it, then erase it." Export a self-contained, searchable
  // HTML copy of your history before deleting it from X. Opens offline forever.
  // ===========================================================================
  const ARCHIVE_CSS = `
    :root{color-scheme:dark}
    *{box-sizing:border-box;margin:0}
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0a0e15;color:#e6edf3;line-height:1.5}
    header{padding:28px 24px 14px;max-width:820px;margin:0 auto}
    header h1{font-size:26px}header p{color:#8b95a5;font-size:13px;margin-top:4px}
    .bar{position:sticky;top:0;background:#0a0e15;border-bottom:1px solid #232a36;padding:12px 24px;display:flex;gap:10px;flex-wrap:wrap;max-width:820px;margin:0 auto}
    .bar input,.bar select{background:#0d1117;border:1px solid #2a3240;color:#e6edf3;border-radius:9px;padding:9px 11px;font-size:13px}
    .bar input{flex:1;min-width:180px}
    #wrap{max-width:820px;margin:0 auto;padding:16px 24px 60px}
    #count{color:#8b95a5;font-size:12px;margin:6px 2px 12px}
    .card{background:#0d1117;border:1px solid #232a36;border-radius:12px;padding:13px 15px;margin-bottom:10px}
    .card .m{display:flex;gap:10px;align-items:center;font-size:11px;color:#8b95a5;margin-bottom:6px}
    .card .tag{background:#1b2230;border-radius:10px;padding:2px 8px;color:#cdd6e0;text-transform:capitalize}
    .card .lk{color:#7ee3c7}.card a{margin-left:auto;color:#2dd4bf;text-decoration:none}
    .card .tx{white-space:pre-wrap;word-wrap:break-word;font-size:14px}
    .more{color:#8b95a5;text-align:center;padding:14px;font-size:12px}
  `;
  // No template literals inside — this function is embedded verbatim via .toString().
  function ARCHIVE_VIEWER() {
    var data = JSON.parse(document.getElementById('data').textContent);
    var list = document.getElementById('list'), q = document.getElementById('q'), sort = document.getElementById('sort'), ft = document.getElementById('ftype');
    document.getElementById('meta').textContent = data.length + ' items · exported ' + new Date().toLocaleString();
    function esc(s){ return (s||'').replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
    function render(){
      var term=q.value.toLowerCase(), tf=ft.value;
      var rows=data.filter(function(d){ return (!term||(d.text||'').toLowerCase().indexOf(term)>=0) && (tf==='all'||(tf==='like'?d.kind==='like':d.type===tf)); });
      rows.sort(function(a,b){ return sort.value==='likes'?(b.likes-a.likes):sort.value==='old'?(new Date(a.date)-new Date(b.date)):(new Date(b.date)-new Date(a.date)); });
      document.getElementById('count').textContent=rows.length+' shown';
      list.innerHTML=rows.slice(0,5000).map(function(d){
        var dt=d.date?new Date(d.date).toLocaleDateString():'';
        var tag=d.kind==='like'?'♥ like':d.type;
        return '<div class="card"><div class="m"><span class="tag">'+esc(tag)+'</span><span class="dt">'+esc(dt)+'</span>'+(d.likes?'<span class="lk">♥ '+esc(String(d.likes))+'</span>':'')+'<a href="'+esc(d.url)+'" target="_blank" rel="noopener">open ↗</a></div><div class="tx">'+esc(d.text||'(no text)')+'</div></div>';
      }).join('')+(rows.length>5000?'<p class="more">Showing first 5000 of '+rows.length+'</p>':'');
    }
    q.addEventListener('input',render); sort.addEventListener('change',render); ft.addEventListener('change',render); render();
  }
  function buildArchiveHTML(handle, data) {
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    const h = escapeHtml('@' + handle);
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + h + ' — XtraClean archive</title><style>' + ARCHIVE_CSS + '</style></head><body>' +
      '<header><h1>' + h + '</h1><p id="meta"></p></header>' +
      '<div class="bar"><input id="q" placeholder="Search your history…">' +
      '<select id="sort"><option value="new">Newest</option><option value="old">Oldest</option><option value="likes">Most liked</option></select>' +
      '<select id="ftype"><option value="all">All</option><option value="post">Posts</option><option value="reply">Replies</option><option value="repost">Reposts</option><option value="quote">Quotes</option><option value="like">Likes</option></select>' +
      '</div><div id="wrap"><div id="count"></div><div id="list"></div></div>' +
      '<script id="data" type="application/json">' + json + '<\/script>' +
      '<script>(' + ARCHIVE_VIEWER.toString() + ')()<\/script></body></html>';
  }
  function downloadArchiveHTML() {
    const items = State.items.length ? State.items : (State._matchedItems || []);
    if (!items.length) { toast('Nothing to archive yet — scan or import first.', 'warn'); return; }
    const handle = State.handle || 'you';
    const data = items.map((i) => ({
      id: i.id, kind: i.kind, type: i.type, date: i.time, text: i.text,
      likes: i.likes || 0, rt: i.retweets || 0,
      url: itemUrl(i),
    }));
    const blob = new Blob([buildArchiveHTML(handle, data)], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `xtraclean-archive-${handle}-${Date.now()}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`Saved a searchable archive of ${fmt(items.length)} item(s).`, 'ok');
    logLine(`Saved searchable .html archive (${fmt(items.length)} items).`, 'ok');
  }

  // ===========================================================================
  // AI TRIAGE — find the regrets, keep the gems. Runs 100% on your machine:
  // a transparent heuristic scorer everywhere, optionally refined by Chrome's
  // on-device model (Gemini Nano) when available. Nothing is sent anywhere.
  // ===========================================================================
  const RX = {
    profanity: /\b(f+u+c+k+|sh[i1]t|b[i1]tch|assh[o0]le|c[u*]nt|dick|piss|bastard|wtf|stfu)\b/i,
    hostile: /\b(idiot|stupid|moron|hate|kill|loser|trash|pathetic|shut ?up|dumb|clown|disgusting|worst)\b/i,
    political: /\b(trump|biden|maga|liberal|conservative|democrat|republican|election|abortion|vaccine|covid|guns?|immigration|woke|nazi|fascist|antifa|palestin|israel)\b/i,
    risky: /\b(drunk|wasted|hungover|high af|hate myself|depress|suicid|nsfw|nude|onlyfans|my address|my number)\b/i,
  };
  function scoreItem(it) {
    const t = it.text || '';
    const reasons = [];
    let s = 0;
    if (RX.profanity.test(t)) { s += 30; reasons.push('profanity'); }
    if (RX.hostile.test(t)) { s += 28; reasons.push('hostile / insulting'); }
    if (RX.political.test(t)) { s += 22; reasons.push('political / divisive'); }
    if (RX.risky.test(t)) { s += 32; reasons.push('personal / risky'); }
    const letters = t.replace(/[^a-zA-Z]/g, ''); const caps = t.replace(/[^A-Z]/g, '');
    if (letters.length > 15 && caps.length / letters.length > 0.6) { s += 14; reasons.push('all-caps shouting'); }
    if (it.time) { const h = new Date(it.time).getHours(); if (h <= 4) { s += 12; reasons.push('posted 12–4am'); } }
    if ((it.likes || 0) > 0 && (it.replies || 0) > it.likes * 3) { s += 20; reasons.push('possibly ratio’d'); }
    if ((it.likes || 0) === 0 && (it.retweets || 0) === 0 && it.type === 'post') { s += 8; reasons.push('no engagement'); }
    if (((t.match(/@\w+/g) || []).length) >= 3) { s += 8; reasons.push('mention pile-on'); }
    if (it.type === 'reply') { s += 4; }
    return { score: Math.min(s, 100), reasons };
  }

  // Detect Chrome's on-device model across the API shapes it has shipped under.
  async function getAIModel() {
    try {
      const LM = self.LanguageModel || (self.ai && self.ai.languageModel) || null;
      if (!LM) return null;
      let avail = null;
      if (LM.availability) avail = await LM.availability();
      else if (LM.capabilities) { const c = await LM.capabilities(); avail = c && (c.available === 'readily' ? 'available' : c.available); }
      if (avail === 'unavailable' || avail === 'no') return null;
      return LM;
    } catch (e) { return null; }
  }

  async function aiRefine(top, onProgress) {
    const LM = await getAIModel();
    if (!LM) { toast('On-device AI not available — using the built-in scorer.', 'warn'); return false; }
    let session;
    try {
      session = await LM.create({ initialPrompts: [{ role: 'system', content: 'You judge whether a past tweet could be embarrassing, offensive, or risky to keep public. Reply with ONLY compact JSON.' }] });
    } catch (e) { toast('Couldn’t start on-device AI — using the built-in scorer.', 'warn'); return false; }
    toast(`AI deep-scanning top ${top.length}…`);
    for (let i = 0; i < top.length; i++) {
      if (State.abort) break;
      const r = top[i];
      try {
        const out = await session.prompt(`Rate 0-100 how risky/regrettable this tweet is to keep public, plus a 2-4 word reason.\nTweet: """${(r.it.text || '').slice(0, 480)}"""\nReply JSON only: {"score":<0-100>,"reason":"..."}`);
        const m = out.match(/\{[\s\S]*?\}/);
        if (m) { const j = JSON.parse(m[0]); if (typeof j.score === 'number') { r.score = Math.round(j.score); r.reasons = [String(j.reason || 'AI flagged').slice(0, 40)]; r.ai = true; } }
      } catch (e) { /* keep heuristic score for this one */ }
      onProgress?.(i + 1, top.length);
    }
    try { session.destroy && session.destroy(); } catch (e) {}
    State.triage.results.sort((a, b) => b.score - a.score);
    return true;
  }

  function runTriage() {
    const tweets = State.items.filter((i) => i.kind === 'tweet');
    if (!tweets.length) { toast('Scan or import your posts first.', 'warn'); switchView('clean'); scrollToSection('sec-source'); return; }
    State.triage.results = tweets.map((it) => ({ it, ...scoreItem(it) })).sort((a, b) => b.score - a.score);
    State.triage.sel = new Set(); // review-first: nothing pre-selected
    renderTriage();
    const flagged = State.triage.results.filter((r) => r.score >= State.triage.threshold).length;
    toast(`Analyzed ${fmt(tweets.length)} posts — ${fmt(flagged)} flagged for review.`, 'ok');
  }

  function triageDeleteSelected() {
    const ids = [...State.triage.sel];
    if (!ids.length) { toast('Tick the posts you want gone first.', 'warn'); return; }
    const byId = new Map(State.items.filter((i) => i.kind === 'tweet').map((i) => [i.id, i]));
    const matched = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!matched.length) { toast('Selected posts are no longer in the pool — re-analyze first.', 'warn'); return; }
    if (!confirm(`Delete ${matched.length} reviewed post(s)? This is permanent.`)) return;
    State._matchedItems = matched;
    State.queue = matched.map((i) => itemKey(i));
    switchView('clean');
    runQueue(false);
  }

  function lookupQueueItem(byKey, byId, entry) {
    if (byKey.has(entry)) return byKey.get(entry);
    if (byId.has(entry)) return byId.get(entry);
    const sep = String(entry).indexOf(':');
    if (sep > 0) return { kind: entry.slice(0, sep), id: entry.slice(sep + 1) };
    return { kind: 'tweet', id: String(entry) };
  }

  // ===========================================================================
  // QUEUE RUNNER — rate-limit aware, self-healing, resumable
  // ===========================================================================
  async function runQueue(resuming = false) {
    if (State.status === 'running') return;
    if (!State.queue.length) { logLine('Queue is empty. Apply filters first.', 'warn'); return; }
    if (!getCookie('ct0')) { logLine('Not logged in to X in this tab. Log in and reload.', 'err'); return; }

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
    persist();

    // Resolve CURRENT query IDs: live bundle first, then hosted adapter, then fallbacks.
    logLine('Resolving X endpoints…');
    await ensureAdapter();
    await discoverQueryIds();
    const disc = resolvedQueries._discovered || {};
    const src = (op) => disc[op] ? 'live' : (remoteQueries && remoteQueries[op]) ? 'hosted' : 'fallback';
    const tag = (op) => `${op}=${activeQuery(op)} (${src(op)})`;
    logLine(`${tag('DeleteTweet')}, ${tag('DeleteRetweet')}, ${tag('UnfavoriteTweet')}`);
    logLine(`Starting deletion of ${fmt(State.queue.length)} item(s)…`, 'ok');

    const byKey = new Map(State.items.map((i) => [itemKey(i), i]));
    const byId = new Map(State.items.map((i) => [i.id, i]));
    const hadLikes = State.queue.some((entry) => lookupQueueItem(byKey, byId, entry).kind === 'like');
    let consecFail = 0; // stop pretending — bail out if X rejects everything
    let lastErr = '';
    let refreshedEndpoints = false;
    const forceUnretweet = new Set(); // keys we'll retry as un-repost after a 183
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
      // honour rate-limit pause
      if (State.pauseUntil > nowSec()) {
        State.status = 'paused';
        const wait = State.pauseUntil - nowSec();
        renderRun(`Rate limited by X — resuming in ${wait}s`);
        await abortableSleep(1000);
        continue;
      } else if (State.status === 'paused' && !State.abort) {
        State.status = 'running';
      }

      const entry = State.queue[0];
      const item = lookupQueueItem(byKey, byId, entry);
      const key = itemKey(item);
      if (forceUnretweet.has(key)) item.action = 'unretweet';
      const r = await deleteOne(item);

      // Stale query ID (404 or PersistedQueryNotFound): self-heal by refreshing
      // live bundles + hosted adapter and rotating to the next candidate ID.
      if (r.state === 'stale') {
        markQueryFailed(r.op, r.qid);
        if (!refreshedEndpoints) {
          refreshedEndpoints = true;
          logLine(`Endpoint ${r.op} returned 404/stale (${r.qid}) — refreshing X bundles & adapter…`, 'warn');
          await ensureAdapter(true);
          await discoverQueryIds(true);
        }
        const bad = failedQueryIds.get(r.op);
        const nextQid = queryCandidates(r.op).find((q) => !bad || !bad.has(q));
        if (nextQid) {
          logLine(`Retrying ${r.op} with alternate query ID ${nextQid}…`, 'warn');
          continue; // retry same item with next candidate query ID
        }
      }

      // 183 = "not your status". Most often a repost we should un-repost instead.
      // Try that once; if it still won't go, it's genuinely not yours → skip it
      // softly (don't count as a failure, don't trip the stop-everything guard).
      if (r.state === 'notmine') {
        if (item.kind !== 'like' && item.action !== 'unretweet' && !triedUnretweet.has(key)) {
          triedUnretweet.add(key);
          forceUnretweet.add(key);
          continue; // retry same item as an un-repost
        }
        State.queue.shift();
        State.progress.skipped++;
        consecFail = 0; // a skip is not a systemic failure
        logLine(`Skipped ${item.id} — not your post, can't delete.`, 'warn');
        removeItemFromState(entry, item);
        renderRun();
        await abortableSleep(120);
        continue;
      }

      if (r.state === 'rate') {
        State.pauseUntil = r.retry;
        logLine(`Hit X rate limit. Auto-pausing until ${new Date(r.retry * 1000).toLocaleTimeString()}.`, 'warn');
        persist();
        continue; // do not pop — retry after pause
      }

      if (r.state === 'neterr') {
        logLine(`Network error on ${item.id} (${r.msg}) — retrying…`, 'warn');
        await abortableSleep(3000);
        continue; // retry same item
      }

      if (r.state === 'auth') {
        logLine(`X rejected the request: ${r.msg}. Reload x.com (and confirm you're logged in), then resume.`, 'err');
        toast('X rejected the request — see log.', 'err');
        pauseRun();
        break;
      }

      if (r.state === 'ok' || r.state === 'gone') {
        // VERIFIED removed (or confirmed already-gone by X) — only now count it
        State.queue.shift();
        State.progress.done++;
        recordDeletedKey(key);
        removeItemFromState(entry, item);
        consecFail = 0;
      } else {
        // genuine failure — record the real reason, don't fake success
        State.queue.shift();
        State.progress.failed++;
        consecFail++;
        lastErr = r.msg || 'unknown';
        logLine(`Failed ${item.id}: ${lastErr}`, 'err');
        if (consecFail >= 5) {
          logLine(`Stopping — X rejected the last ${consecFail} deletions. Reason: ${lastErr}. Nothing further will be attempted.`, 'err');
          toast('Deletions are failing — stopped. See the log for the reason.', 'err');
          pauseRun();
          break;
        }
      }

      if (State.progress.done > 0 && State.progress.done % 10 === 0) {
        persist();
        saveDeletedKeys();
      }
      renderRun();
      // Natural randomized delay (±40%) around configured base delay
      const jitter = Settings.delayMs * (0.6 + Math.random() * 0.8);
      await abortableSleep(jitter);
    }

    saveDeletedKeys();
    const sk = State.progress.skipped || 0;
    if (State.abort) {
      State.status = 'paused';
      logLine('Paused. Your progress is saved — you can safely close or restart and press Resume later.', 'warn');
      persist();
    } else if (State.progress.done === 0 && State.progress.failed > 0) {
      // Everything failed — do NOT report success. Surface the real reason.
      State.status = 'done';
      clearPersisted();
      saveSettingsOnly();
      logLine(`Nothing was deleted — all ${fmt(State.progress.failed)} attempt(s) failed. Reason: ${lastErr || 'see errors above'}.`, 'err');
      toast('Nothing was deleted — X rejected every request. See the log.', 'err');
    } else if (State.progress.done === 0 && sk > 0) {
      // Everything was skipped as "not yours" — likely a stale/foreign queue.
      State.status = 'done';
      clearPersisted();
      saveSettingsOnly();
      logLine(`Nothing deleted — skipped ${fmt(sk)} item(s) that aren’t yours. Re-scan your own profile and try again.`, 'warn');
      toast(`Skipped ${fmt(sk)} item(s) that aren’t yours — re-scan your profile.`, 'warn');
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
      if (hadLikes) logLine('Note: your unlikes are applied immediately, but X\'s Likes page is cached and may keep showing them for a while — that\'s X, not a failure.', 'warn');
    }
    renderPool();
    renderRun();
  }

  function pauseRun() { State.abort = true; State.status = 'paused'; persist(); }
  function stopRun() {
    State.abort = true;
    State.status = 'idle';
    State.queue = [];
    State.progress = { done: 0, failed: 0, skipped: 0, total: 0, startedAt: 0 };
    clearPersisted();
    renderRun();
  }

  // ===========================================================================
  // QUICK ACTIONS — one tap to set up the most common jobs
  // ===========================================================================
  const PRESETS = {
    deleteAllPosts: {
      label: 'Delete all my posts',
      apply: (s) => { s.types = { post: true, reply: false, repost: true, quote: true }; s.deleteLikes = false; s.deleteTweets = true; s.dateFrom = ''; s.dateTo = ''; s.keyword = ''; s.keepAboveLikes = ''; },
    },
    deleteAllReplies: {
      label: 'Delete all my replies',
      apply: (s) => { s.types = { post: false, reply: true, repost: false, quote: false }; s.deleteLikes = false; s.deleteTweets = true; s.dateFrom = ''; s.dateTo = ''; s.keyword = ''; },
    },
    unlikeAll: {
      label: 'Unlike everything',
      needsLikes: true,
      apply: (s) => { s.types = { post: false, reply: false, repost: false, quote: false }; s.deleteLikes = true; s.deleteTweets = false; s.dateFrom = ''; s.dateTo = ''; s.keyword = ''; },
    },
    older1y: {
      label: 'Older than 1 year',
      apply: (s) => { s.types = { post: true, reply: true, repost: true, quote: true }; s.deleteTweets = true; s.deleteLikes = false; s.dateFrom = ''; s.dateTo = cutoffDate(365); s.keyword = ''; },
    },
    older30: {
      label: 'Older than 30 days',
      apply: (s) => { s.types = { post: true, reply: true, repost: true, quote: true }; s.deleteTweets = true; s.deleteLikes = false; s.dateFrom = ''; s.dateTo = cutoffDate(30); s.keyword = ''; },
    },
    wipeEverything: {
      label: 'Wipe EVERYTHING',
      danger: true,
      apply: (s) => { s.types = { post: true, reply: true, repost: true, quote: true }; s.deleteTweets = true; s.deleteLikes = true; s.dateFrom = ''; s.dateTo = ''; s.keyword = ''; s.keepAboveLikes = ''; },
    },
  };

  function cutoffDate(daysAgo) {
    return new Date(Date.now() - daysAgo * 86400 * 1000).toISOString().slice(0, 10);
  }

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
    // Make sure the pool actually has the kind of content this preset targets.
    if (p.needsLikes && !hasLikes) {
      if (!onLikes) {
        toast('Open your Likes page (x.com/you/likes), then I’ll scan it.', 'warn');
        scrollToSection('sec-source');
        return;
      }
      await liveScan();
    } else if (!p.needsLikes && !hasTweets) {
      if (isOwnProfilePage() && !onLikes) {
        await liveScan();
      } else {
        toast('Open your profile (or import your archive), then Scan.', 'warn');
        scrollToSection('sec-source');
        return;
      }
    }
    applyFilters();
    scrollToSection('sec-preview');
  }

  // ===========================================================================
  // AUTO-CLEAN — set a rule once, XtraClean enforces it on a schedule
  // ===========================================================================
  function isOwnProfilePage() {
    const h = (detectHandle() || State.handle || '').toLowerCase();
    if (!h) return false;
    const p = location.pathname.toLowerCase().replace(/\/$/, '');
    return p === '/' + h || p === '/' + h + '/with_replies' || p === '/' + h + '/likes';
  }

  function autoCleanCfg() {
    const ac = Settings.autoClean;
    return {
      dateFrom: '', dateTo: cutoffDate(ac.maxAgeDays),
      keyword: ac.keyword || '', useRegex: false,
      types: { post: ac.posts, reply: ac.replies, repost: ac.reposts, quote: ac.posts },
      deleteLikes: ac.likes, deleteTweets: true,
      keepAboveLikes: ac.keepAboveLikes || '', mediaFilter: 'all',
      protectIds: Settings.protectIds || '', protectPinned: true,
    };
  }

  function autoCleanDue() {
    const ac = Settings.autoClean;
    if (!ac.enabled) return false;
    const gap = (ac.everyHours || 24) * 3600;
    return nowSec() - (Settings.lastAutoRun || 0) >= gap;
  }

  async function runAutoClean({ silent = true, navigate = false } = {}) {
    if (State.status === 'running' || State.status === 'scanning') return; // never clobber an active job
    State.handle = detectHandle() || State.handle;
    if (!isOwnProfilePage()) {
      if (navigate && State.handle) {
        sessionStorage.setItem('xc_autorun', '1');
        location.assign(`https://${location.host}/${State.handle}/with_replies`);
        return;
      }
      try {
        const p = chrome.storage.local.set({ xtraclean_autoclean_pending: true });
        if (p && p.catch) p.catch(() => {});
      } catch (e) {}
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
    try {
      const p = chrome.storage.local.remove('xtraclean_autoclean_pending');
      if (p && p.catch) p.catch(() => {});
    } catch (e) {}
    renderAutoClean();
    if (!matched.length) { toast('Auto-Clean: nothing old to remove ✨', 'ok'); return; }
    toast(`Auto-Clean: removing ${matched.length} old item(s)…`);
    await runQueue(false); // runQueue handles its own completion toast + notification
  }

  // ===========================================================================
  // DM RUNNER
  // ===========================================================================
  async function dmDeleteSelected() {
    if (State.status === 'running') { toast('Another job is already running.', 'warn'); return; }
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
          const res = await DM.deleteConversation(id);
          if (res.ok || res.status === 404) {
            done++; consecFail = 0;
            State.dmConvs = State.dmConvs.filter((c) => c.id !== id);
            State.dmSelected.delete(id);
            renderDM();
            if (done % 5 === 0 || done === ids.length) toast(`Deleted ${done}/${ids.length} conversation(s)…`, 'ok');
          } else if (res.status === 429) {
            const waitSec = clamp(rateReset(res) - nowSec(), 15, 900);
            toast(`Rate limited — pausing ${waitSec}s…`, 'warn');
            await abortableSleep(waitSec * 1000);
            i--; // retry this same conversation after rate-limit pause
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
      renderDM();
    }
    toast(`Done — deleted ${done}, failed ${failed}.`, done ? 'ok' : (failed ? 'err' : 'warn'));
    if (done) { confetti(); notify('DMs cleared', `Deleted ${done} conversation(s).`); }
  }

  // ===========================================================================
  // TOAST + CONFETTI + NOTIFY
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
  // UI  (Shadow DOM so X's CSS can't touch us and ours can't leak)
  // ===========================================================================
  let root; // shadow root
  let panelOpen = false;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .fab {
      position: fixed; right: 22px; bottom: 22px; z-index: 2147483646;
      width: 62px; height: 62px; border-radius: 18px; border: 2px solid rgba(255,255,255,.18); cursor: pointer;
      background: linear-gradient(135deg,#2dd4bf,#8b5cf6); color:#fff;
      box-shadow: 0 10px 30px rgba(0,0,0,.5), 0 0 22px rgba(45,212,191,.45);
      display:grid; place-items:center;
      transition: transform .15s ease, box-shadow .15s ease;
    }
    .fab:hover { transform: translateY(-2px) scale(1.06); box-shadow:0 14px 36px rgba(0,0,0,.55), 0 0 30px rgba(139,92,246,.55); }
    .fab svg { width: 32px; height: 32px; filter: drop-shadow(0 1px 2px rgba(0,0,0,.4)); }
    /* attention pulse until the user opens the panel once */
    .fab::after { content:''; position:absolute; inset:0; border-radius:inherit; pointer-events:none;
      box-shadow:0 0 0 0 rgba(45,212,191,.55); animation:xcpulse 2s ease-out infinite; }
    .fab.seen::after { animation:none; }
    @keyframes xcpulse { 0%{box-shadow:0 0 0 0 rgba(45,212,191,.5)} 70%{box-shadow:0 0 0 18px rgba(45,212,191,0)} 100%{box-shadow:0 0 0 0 rgba(45,212,191,0)} }
    /* first-run coach bubble pointing at the FAB */
    .coach { position: fixed; right: 96px; bottom: 36px; z-index: 2147483646; max-width: 220px;
      background:#0d1117; border:1px solid #2dd4bf; color:#e6edf3; padding:10px 13px; border-radius:13px;
      font-size:13px; font-weight:600; line-height:1.35; box-shadow:0 10px 30px rgba(0,0,0,.55);
      animation:xccoachin .45s cubic-bezier(.2,1.3,.5,1); cursor:pointer; }
    .coach small { display:block; font-weight:500; color:#9aa6b6; font-size:11px; margin-top:2px; }
    .coach::after { content:''; position:absolute; right:-8px; top:50%; transform:translateY(-50%);
      border:8px solid transparent; border-left-color:#2dd4bf; }
    .coach .cx { position:absolute; top:4px; right:7px; color:#6b7688; font-size:13px; }
    @keyframes xccoachin { from{opacity:0; transform:translateX(10px) scale(.96)} to{opacity:1; transform:none} }
    .panel {
      position: fixed; right: 20px; bottom: 88px; z-index: 2147483647;
      width: 380px; max-height: 82vh; overflow:hidden; display:flex; flex-direction:column;
      background:#0d1117; color:#e6edf3; border:1px solid #232a36; border-radius:18px;
      box-shadow: 0 24px 60px rgba(0,0,0,.6); font-size:13px;
    }
    .hd { padding:14px 16px; background:linear-gradient(135deg,#141a26,#1c1838); display:flex; align-items:center; gap:10px; border-bottom:1px solid #232a36; }
    .hd .logo { width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#2dd4bf,#8b5cf6);display:grid;place-items:center;flex:none;}
    .hd .logo svg{width:18px;height:18px}
    .hd h1 { font-size:15px; margin:0; font-weight:700; letter-spacing:.2px; }
    .hd .sub { font-size:10.5px; color:#8b95a5; margin-top:1px;}
    .hd .x { margin-left:auto; background:none;border:none;color:#8b95a5;font-size:20px;cursor:pointer;line-height:1;padding:4px;}
    .hd .x:hover{color:#fff}
    .body { overflow-y:auto; padding:14px 16px; }
    .body::-webkit-scrollbar{width:8px} .body::-webkit-scrollbar-thumb{background:#2a3240;border-radius:4px}
    .priv { font-size:10.5px; color:#7ee3c7; background:rgba(45,212,191,.08); border:1px solid rgba(45,212,191,.2); padding:6px 9px; border-radius:8px; margin-bottom:12px; display:flex;gap:6px;align-items:center;}
    .sec { margin-bottom:16px; }
    .sec > .lbl { font-size:11px; text-transform:uppercase; letter-spacing:.6px; color:#8b95a5; font-weight:700; margin-bottom:8px; display:flex; align-items:center; gap:6px;}
    .sec > .lbl .n { background:#232a36;border-radius:10px;padding:1px 7px;font-size:10px;color:#cdd6e0;}
    .row { display:flex; gap:8px; margin-bottom:8px; }
    .row.wrap{flex-wrap:wrap}
    button.btn { flex:1; background:#1b2230; border:1px solid #2a3240; color:#e6edf3; padding:9px 10px; border-radius:10px; cursor:pointer; font-size:12px; font-weight:600; transition:.12s; }
    button.btn:hover{ background:#222b3b; border-color:#3a4658; }
    button.btn.primary{ background:linear-gradient(135deg,#2dd4bf,#14b8a6); border:none; color:#04201b; }
    button.btn.primary:hover{ filter:brightness(1.08); }
    button.btn.danger{ background:linear-gradient(135deg,#ef4444,#dc2626); border:none; color:#fff;}
    button.btn.ghost{ background:transparent; }
    button.btn:disabled{ opacity:.45; cursor:not-allowed; }
    .seg{ display:flex; background:#161c28; border:1px solid #2a3240; border-radius:10px; padding:3px; gap:3px; }
    .seg button{ flex:1; background:none;border:none;color:#8b95a5;padding:7px;border-radius:7px;cursor:pointer;font-size:11.5px;font-weight:600;}
    .seg button.on{ background:#2a3346; color:#fff; }
    label.f{ display:block; font-size:11px; color:#9aa6b6; margin:8px 0 3px; }
    input[type=text],input[type=date],input[type=number],input[type=search]{
      width:100%; background:#0a0e15; border:1px solid #2a3240; color:#e6edf3; border-radius:8px; padding:7px 9px; font-size:12px; }
    input:focus{ outline:none; border-color:#2dd4bf; }
    .two{ display:flex; gap:8px;} .two>div{flex:1}
    .chk{ display:flex;align-items:center;gap:6px; font-size:12px; color:#cdd6e0; cursor:pointer; padding:4px 0;}
    .chk input{ accent-color:#2dd4bf; width:15px;height:15px; }
    .chips{ display:flex; flex-wrap:wrap; gap:6px; }
    .chip{ display:flex;align-items:center;gap:5px; background:#161c28; border:1px solid #2a3240; border-radius:20px; padding:5px 10px; font-size:11.5px; cursor:pointer; user-select:none;}
    .chip.on{ background:rgba(45,212,191,.14); border-color:#2dd4bf; color:#7ee3c7;}
    .adv-toggle{ width:100%; background:none; border:none; color:#8b95a5; font-size:11px; text-transform:uppercase; letter-spacing:.6px; font-weight:700; cursor:pointer; display:flex; align-items:center; padding:0;}
    .adv-toggle:hover{ color:#cdd6e0;}
    .adv-toggle .chev{ margin-left:auto; transition:transform .15s ease; font-size:10px;}
    .adv-toggle.open .chev{ transform:rotate(90deg);}
    .preview{ background:#0a0e15; border:1px solid #2a3240; border-radius:10px; padding:10px; }
    .preview .big{ font-size:26px; font-weight:800; color:#fff; }
    .preview .big span{ font-size:13px; color:#8b95a5; font-weight:500; }
    .sample{ margin-top:8px; max-height:120px; overflow-y:auto; font-size:11px; color:#9aa6b6;}
    .sample div{ padding:3px 0; border-top:1px solid #1a2130; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .prog { height:10px; background:#0a0e15; border-radius:6px; overflow:hidden; border:1px solid #2a3240; }
    .prog > i{ display:block; height:100%; background:linear-gradient(90deg,#2dd4bf,#8b5cf6); width:0%; transition:width .3s; }
    .stats{ display:flex; gap:8px; margin-top:8px; }
    .stat{ flex:1; background:#0a0e15; border:1px solid #2a3240; border-radius:8px; padding:7px; text-align:center;}
    .stat b{ display:block; font-size:18px; color:#fff;} .stat small{ font-size:9.5px; color:#8b95a5; text-transform:uppercase; letter-spacing:.4px;}
    .runbar{ font-size:11px; color:#f0c674; margin-top:8px; min-height:14px; }
    .log{ margin-top:10px; max-height:120px; overflow-y:auto; font-size:10.5px; font-family:ui-monospace,Menlo,monospace; }
    .log div{ padding:2px 0; color:#7e8aa0;}
    .log .ok{color:#7ee3c7}.log .err{color:#ff8585}.log .warn{color:#f0c674}
    .hint{ font-size:10.5px; color:#7e8aa0; line-height:1.5; }
    a.link{ color:#2dd4bf; text-decoration:none;} a.link:hover{text-decoration:underline;}
    .danger-note{ font-size:10.5px; color:#ff9d9d; background:rgba(239,68,68,.08); border:1px solid rgba(239,68,68,.25); padding:7px 9px; border-radius:8px; margin:8px 0;}
    .hidden{ display:none !important; }
    select{ width:100%; background:#0a0e15; border:1px solid #2a3240; color:#e6edf3; border-radius:8px; padding:7px; font-size:12px; }
    /* tabs */
    .tabs{ display:flex; gap:2px; padding:8px 12px 0; background:#0d1117; border-bottom:1px solid #232a36;}
    .tabs button{ flex:1; background:none; border:none; color:#8b95a5; padding:9px 6px; border-radius:8px 8px 0 0; cursor:pointer; font-size:12px; font-weight:700; border-bottom:2px solid transparent; transition:.12s;}
    .tabs button:hover{ color:#cdd6e0;}
    .tabs button.on{ color:#fff; border-bottom-color:#2dd4bf;}
    .view{ display:none;} .view.on{ display:block;}
    /* quick actions */
    .qa{ display:grid; grid-template-columns:1fr 1fr; gap:8px;}
    .qa button{ text-align:left; background:#161c28; border:1px solid #2a3240; color:#e6edf3; border-radius:12px; padding:11px 12px; cursor:pointer; font-size:12px; font-weight:700; transition:.12s; display:flex; flex-direction:column; gap:3px;}
    .qa button:hover{ border-color:#2dd4bf; transform:translateY(-1px);}
    .qa button .ic{ font-size:17px;}
    .qa button small{ font-weight:500; color:#8b95a5; font-size:10px;}
    .qa button.full{ grid-column:1/-1; background:linear-gradient(135deg,rgba(239,68,68,.16),rgba(220,38,38,.07)); border-color:rgba(239,68,68,.35);}
    .qa button.full:hover{ border-color:#ef4444;}
    /* toggle switch */
    .switch{ position:relative; display:inline-block; width:44px; height:25px; flex:none;}
    .switch input{ display:none;}
    .switch .sl{ position:absolute; inset:0; background:#2a3240; border-radius:25px; transition:.2s; cursor:pointer;}
    .switch .sl:before{ content:''; position:absolute; width:19px; height:19px; left:3px; top:3px; background:#fff; border-radius:50%; transition:.2s;}
    .switch input:checked + .sl{ background:linear-gradient(135deg,#2dd4bf,#14b8a6);}
    .switch input:checked + .sl:before{ transform:translateX(19px);}
    .card{ background:#0a0e15; border:1px solid #2a3240; border-radius:12px; padding:12px;}
    .card .top{ display:flex; align-items:center; gap:10px;}
    .card .top h3{ font-size:13px; margin:0;} .card .top p{ font-size:10.5px; color:#8b95a5; margin:2px 0 0;}
    .statusdot{ display:inline-block; width:7px; height:7px; border-radius:50%; background:#3a4658; margin-right:5px; vertical-align:middle;}
    .statusdot.on{ background:#2dd4bf; box-shadow:0 0 6px #2dd4bf;}
    /* dm list */
    .dmlist{ max-height:210px; overflow-y:auto; border:1px solid #2a3240; border-radius:10px; margin-top:8px;}
    .dmrow{ display:flex; align-items:center; gap:8px; padding:8px 10px; border-bottom:1px solid #1a2130; font-size:12px; cursor:pointer;}
    .dmrow:last-child{ border-bottom:none;} .dmrow:hover{ background:#131a26;}
    .dmrow input{ accent-color:#2dd4bf; width:15px; height:15px;}
    .dmrow .nm{ flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;}
    .dmrow .dt{ font-size:10px; color:#7e8aa0;}
    /* triage */
    .trow{ display:flex; gap:9px; padding:9px 10px; border-bottom:1px solid #1a2130; font-size:12px; cursor:pointer; align-items:flex-start;}
    .trow:last-child{ border-bottom:none;} .trow:hover{ background:#131a26;}
    .trow input{ accent-color:#2dd4bf; width:15px; height:15px; margin-top:2px; flex:none;}
    .trow .body{ flex:1; min-width:0;}
    .trow .txt{ color:#cdd6e0; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden;}
    .trow .why{ margin-top:4px; display:flex; flex-wrap:wrap; gap:4px;}
    .trow .why span{ font-size:9.5px; color:#9aa6b6; background:#161c28; border:1px solid #2a3240; border-radius:10px; padding:1px 6px;}
    .sbadge{ flex:none; width:34px; height:34px; border-radius:9px; display:grid; place-items:center; font-weight:800; font-size:13px; color:#fff;}
    .ai-on #aiBadge{ background:rgba(139,92,246,.2); color:#c4b5fd; border:1px solid rgba(139,92,246,.4);}
    /* toast */
    #toast{ position:absolute; left:12px; right:12px; bottom:12px; display:flex; flex-direction:column; gap:6px; pointer-events:none; z-index:9;}
    .toast-item{ background:#1b2230; border:1px solid #2a3240; color:#e6edf3; border-radius:10px; padding:9px 12px; font-size:11.5px; opacity:0; transform:translateY(8px); transition:.25s; box-shadow:0 8px 20px rgba(0,0,0,.45);}
    .toast-item.show{ opacity:1; transform:none;}
    .toast-item.ok{ border-color:rgba(45,212,191,.5);} .toast-item.warn{ border-color:rgba(240,198,116,.5);} .toast-item.err{ border-color:rgba(239,68,68,.5);}
    /* confetti */
    .confetti{ position:fixed; inset:0; pointer-events:none; z-index:2147483647; overflow:hidden;}
    .confetti i{ position:absolute; top:-12px; width:9px; height:14px; border-radius:2px; animation:xcfall 2.6s linear forwards;}
    @keyframes xcfall{ to{ transform:translateY(106vh) rotate(680deg); opacity:.15;} }
    /* onboarding */
    .ob{ background:linear-gradient(135deg,rgba(45,212,191,.1),rgba(139,92,246,.08)); border:1px solid rgba(45,212,191,.25); border-radius:12px; padding:13px; margin-bottom:14px;}
    .ob h3{ margin:0 0 5px; font-size:13.5px;} .ob p{ margin:0; font-size:11px; color:#aab4c2; line-height:1.55;}
  `;

  // The floating button is the XtraClean app launcher, so it wears the app mark
  // (same gradient + checkmark used in the toolbar, store, and website).
  const FAB_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="white" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const MARK_SVG = `<svg viewBox="0 0 24 24" fill="none"><path d="M5 12l4 4L19 6" stroke="#04201b" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'xtraclean-root';
    root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    root.appendChild(style);

    const fab = document.createElement('button');
    fab.className = 'fab';
    fab.title = 'XtraClean — bulk-delete your X activity';
    fab.innerHTML = FAB_ICON_SVG;
    fab.setAttribute('aria-label', 'Open XtraClean');
    fab.onclick = togglePanel;
    root.appendChild(fab);

    // First-run coach bubble pointing at the FAB
    const coach = document.createElement('div');
    coach.className = 'coach hidden';
    coach.innerHTML = '<span class="cx">×</span>👋 Clean your X is here<small>Click to bulk-delete posts, likes &amp; DMs</small>';
    coach.onclick = () => { dismissCoach(); openPanel(); };
    root.appendChild(coach);

    const panel = document.createElement('div');
    panel.className = 'panel hidden';
    panel.innerHTML = PANEL_HTML;
    root.appendChild(panel);
    document.documentElement.appendChild(host);

    wireEvents();
    syncSettingsToUI();
    renderPool();
    renderRun();
  }

  const PANEL_HTML = `
    <div class="hd">
      <div class="logo">${MARK_SVG}</div>
      <div>
        <h1>XtraClean</h1>
        <div class="sub" id="acct">Detecting account…</div>
      </div>
      <button class="x" id="close">×</button>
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
        <div id="liveBox" style="margin-top:10px;">
          <div class="hint">Open your <b>Profile</b> (Posts / Replies tab) or your <b>Likes</b> page, then scan. XtraClean auto-scrolls and collects everything it can see.</div>
          <div class="row" style="margin-top:8px;">
            <button class="btn primary" id="scanBtn">⟳ Scan this page</button>
            <button class="btn ghost" id="stopScanBtn" style="flex:0 0 auto;">Stop</button>
          </div>
        </div>
        <div id="archiveBox" class="hidden" style="margin-top:10px;">
          <div class="hint">Drop your whole X data-archive <b>.zip</b> here (Settings → Your account → Download an archive) — no unzipping needed. Or drop the <b>tweets.js</b> / <b>like.js</b> files directly. Reaches <b>every</b> post, beyond the 3,200 limit.</div>
          <input type="file" id="fileInput" multiple accept=".zip,.js,application/javascript,application/zip" style="margin-top:8px; font-size:11px; color:#9aa6b6;" />
        </div>
        <div class="hint" id="poolLine" style="margin-top:8px;"></div>
      </div>

      <div class="sec">
        <button class="adv-toggle" id="advToggle">Advanced filters<span class="chev" id="advChev">▸</span></button>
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
          <label class="f">Contains text <span style="color:#6b7688">(optional)</span></label>
          <input type="search" id="keyword" placeholder="word, phrase, or @handle">
          <label class="chk" style="margin-top:6px;"><input type="checkbox" id="useRegex"> Treat as regular expression</label>
          <div class="two" style="margin-top:6px;">
            <div>
              <label class="f">Keep posts with ≥ likes</label>
              <input type="number" id="keepAbove" placeholder="e.g. 100" min="0">
            </div>
            <div>
              <label class="f">Media</label>
              <select id="mediaFilter" style="width:100%;background:#0a0e15;border:1px solid #2a3240;color:#e6edf3;border-radius:8px;padding:7px;font-size:12px;">
                <option value="all">All</option>
                <option value="only">With media only</option>
                <option value="none">Text only</option>
              </select>
            </div>
          </div>
          <label class="chk" style="margin-top:6px;"><input type="checkbox" id="protectPinned" checked> Protect my pinned post</label>
          <label class="f">Never delete these IDs <span style="color:#6b7688">(comma-sep)</span></label>
          <input type="text" id="protectIds" placeholder="1234567890, 9876543210">
          <button class="btn" id="applyBtn" style="margin-top:10px;">Apply filters &amp; preview</button>
          <button class="btn" id="backupBtn" style="margin-top:8px;">⤓ Export raw data (.json)</button>
        </div>
      </div>

      <div class="sec" id="sec-preview">
        <div class="lbl">Preview</div>
        <div class="preview">
          <div class="big"><span id="matchBig">0</span> <span>item(s) selected</span></div>
          <div class="sample" id="sample"></div>
        </div>
        <button class="btn" id="archiveBtn" style="width:100%;margin-top:8px;">⤓ Back up first — searchable archive (.html)</button>
      </div>

      <div class="sec">
        <div class="lbl">Delete</div>
        <label class="f">Speed — delay between deletions: <b id="delayVal">0.9s</b></label>
        <input type="range" id="delay" min="300" max="3000" step="100" value="900" style="width:100%; accent-color:#2dd4bf;">
        <div class="hint">Slower = safer against X's rate limits. XtraClean auto-pauses & resumes if X throttles you.</div>
        <div class="danger-note">⚠️ Deletion is permanent and cannot be undone by X. Back up first if unsure.</div>
        <div class="prog"><i id="bar"></i></div>
        <div class="stats">
          <div class="stat"><b id="sDone">0</b><small>Deleted</small></div>
          <div class="stat"><b id="sLeft">0</b><small>Remaining</small></div>
          <div class="stat"><b id="sFail">0</b><small>Failed</small></div>
          <div class="stat"><b id="sEta">–</b><small>ETA</small></div>
        </div>
        <div class="runbar" id="runbar"></div>
        <div class="row" style="margin-top:10px;">
          <button class="btn danger" id="startBtn">Start deleting</button>
          <button class="btn" id="pauseBtn" disabled>Pause</button>
          <button class="btn ghost" id="stopBtn" style="flex:0 0 auto;" disabled>Stop</button>
        </div>
        <div class="log" id="log"></div>
      </div>
      </div><!-- /view-clean -->

      <!-- ============================ TRIAGE VIEW ============================ -->
      <div class="view" id="view-triage">
        <div class="sec">
          <div class="lbl">🧠 Smart triage <span class="n" id="aiBadge">heuristic</span></div>
          <div class="hint">Finds your most likely-to-regret posts so you can review and delete just those — keeping the gems. Runs entirely on your machine. Scan or import your posts first (Clean tab).</div>
          <div class="row" style="margin-top:10px;">
            <button class="btn primary" id="triageRun">Analyze my posts</button>
            <button class="btn" id="triageAI" style="flex:0 0 auto;" title="Refine top results with Chrome's on-device AI">🧠 AI</button>
          </div>
          <div class="two" style="margin-top:6px;align-items:center;">
            <div><label class="f">Show score ≥ <b id="thVal">40</b></label>
              <input type="range" id="thresh" min="10" max="90" step="5" value="40" style="width:100%;accent-color:#2dd4bf;"></div>
            <div style="text-align:right;padding-top:14px;">
              <button class="btn" id="triageAll" style="flex:0 0 auto;">Select all shown</button>
            </div>
          </div>
          <div id="triageList" class="dmlist" style="max-height:300px;"><div class="hint" style="padding:12px;">No analysis yet — hit “Analyze my posts”.</div></div>
          <button class="btn danger" id="triageDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div><!-- /view-triage -->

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
            <div class="hint" style="margin-top:10px;">Set it once. XtraClean sweeps old content whenever you open X — and reminds you daily so nothing piles up. Runs only on your machine.</div>
            <button class="btn primary" id="acRunNow" style="margin-top:10px;">Run a sweep now</button>
          </div>
          <div class="hint" id="acLast" style="margin-top:8px;"></div>
        </div>
      </div><!-- /view-auto -->

      <!-- ============================ DM VIEW ============================ -->
      <div class="view" id="view-dm">
        <div class="sec">
          <div class="lbl">✉️ Direct messages <span class="n" id="dmCount">0</span></div>
          <div class="hint">Scan your inbox, then wipe whole conversations. Deleting removes the conversation <b>for you</b> (the other person keeps their copy) and can't be undone.</div>
          <div class="row" style="margin-top:10px;">
            <button class="btn primary" id="dmScanBtn">⟳ Scan my inbox</button>
            <button class="btn ghost" id="dmStopBtn" style="flex:0 0 auto;">Stop</button>
          </div>
          <div class="row">
            <button class="btn" id="dmAll">Select all</button>
            <button class="btn" id="dmNone">Clear</button>
          </div>
          <div class="dmlist" id="dmList"><div class="hint" style="padding:12px;">No conversations yet — hit “Scan my inbox”.</div></div>
          <button class="btn danger" id="dmDelete" style="margin-top:10px;width:100%;" disabled>Delete selected</button>
        </div>
      </div><!-- /view-dm -->

      <!-- ============================ FOOTPRINT VIEW ============================ -->
      <div class="view" id="view-fp">
        <div class="sec">
          <div class="lbl">🧹 Footprint</div>
          <div class="hint">Clear the rest of your X trail. Runs through X's own endpoints in your session — permanent, can't be undone.</div>
          <button class="btn" id="fpBookmarks" style="width:100%;margin-top:10px;">🔖 Clear all bookmarks</button>
          <button class="btn" id="fpMutes" style="width:100%;margin-top:8px;">🔇 Unmute everyone</button>
          <button class="btn" id="fpBlocks" style="width:100%;margin-top:8px;">🚫 Unblock everyone</button>
          <div class="row" style="margin-top:8px;justify-content:flex-end;">
            <button class="btn ghost" id="fpStop" style="flex:0 0 auto;">Stop</button>
          </div>
          <div class="hint" id="fpStatus" style="margin-top:6px;"></div>
        </div>
        <div class="sec">
          <div class="lbl">📄 Wipe report</div>
          <div class="hint">A summary of everything XtraClean removed this session — handy proof you cleaned up.</div>
          <button class="btn primary" id="fpReport" style="width:100%;margin-top:10px;">⤓ Download wipe report</button>
        </div>
      </div><!-- /view-fp -->

      <div class="hint" style="text-align:center;margin-top:4px;">XtraClean · free &amp; open · your data stays yours</div>
    </div>
  `;

  // --- event wiring ----------------------------------------------------------
  function wireEvents() {
    $('#close', root).onclick = togglePanel;

    // source segmented control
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
    $('#fileInput', root).onchange = async (e) => {
      const files = [...(e.target.files || [])];
      if (files.length) await importArchiveFiles(files);
      e.target.value = '';
    };

    // type chips
    root.querySelectorAll('#typeChips .chip').forEach((c) => {
      c.onclick = () => {
        c.classList.toggle('on');
        if (c.dataset.type) Settings.types[c.dataset.type] = c.classList.contains('on');
        if (c.dataset.kind === 'like') Settings.deleteLikes = c.classList.contains('on');
        // keep the tweet master-gate in sync with the per-type chips
        Settings.deleteTweets = Object.values(Settings.types).some(Boolean);
        saveSettingsOnly();
      };
    });

    const bind = (id, key, ev = 'input', transform = (v) => v) => {
      const el = $('#' + id, root);
      if (!el) return;
      el.addEventListener(ev, () => { Settings[key] = transform(el.type === 'checkbox' ? el.checked : el.value); saveSettingsOnly(); });
    };
    bind('dateFrom', 'dateFrom');
    bind('dateTo', 'dateTo');
    bind('keyword', 'keyword');
    bind('useRegex', 'useRegex', 'change');
    bind('keepAbove', 'keepAboveLikes');
    bind('mediaFilter', 'mediaFilter', 'change');
    bind('protectPinned', 'protectPinned', 'change');
    bind('protectIds', 'protectIds');

    const formatDelay = (ms) => {
      const lo = ((ms * 0.6) / 1000).toFixed(1);
      const hi = ((ms * 1.4) / 1000).toFixed(1);
      return `${(ms / 1000).toFixed(1)}s (random ${lo}–${hi}s)`;
    };
    $('#delay', root).addEventListener('input', (e) => {
      Settings.delayMs = parseInt(e.target.value, 10);
      $('#delayVal', root).textContent = formatDelay(Settings.delayMs);
      saveSettingsOnly();
    });

    $('#applyBtn', root).onclick = () => applyFilters();
    $('#advToggle', root).onclick = () => {
      const body = $('#advBody', root);
      const open = !body.classList.toggle('hidden');
      $('#advToggle', root).classList.toggle('open', open);
    };
    $('#backupBtn', root).onclick = () => downloadBackup();
    $('#archiveBtn', root).onclick = () => downloadArchiveHTML();

    $('#startBtn', root).onclick = () => {
      const matched = applyFilters();
      if (!matched.length) { logLine('No items match your filters.', 'warn'); return; }
      const ok = confirm(
        `XtraClean will permanently delete ${matched.length} item(s) from @${State.handle || 'your account'}.\n\nThis cannot be undone. Continue?`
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

    // tabs
    root.querySelectorAll('#tabs button').forEach((b) => { b.onclick = () => switchView(b.dataset.view); });

    // quick actions
    root.querySelectorAll('#qa button').forEach((b) => { b.onclick = () => applyPreset(b.dataset.preset); });

    // auto-clean controls
    $('#acEnabled', root).addEventListener('change', (e) => {
      Settings.autoClean.enabled = e.target.checked;
      saveSettingsOnly(); renderAutoClean();
      toast(e.target.checked ? 'Auto-Clean is ON — I’ll sweep when you open X.' : 'Auto-Clean turned off.', e.target.checked ? 'ok' : 'info');
    });
    root.querySelectorAll('#acAge .chip').forEach((c) => {
      c.onclick = () => { root.querySelectorAll('#acAge .chip').forEach((x) => x.classList.remove('on')); c.classList.add('on'); Settings.autoClean.maxAgeDays = parseInt(c.dataset.days, 10); saveSettingsOnly(); renderAutoClean(); };
    });
    root.querySelectorAll('#acTypes .chip').forEach((c) => {
      c.onclick = () => { c.classList.toggle('on'); Settings.autoClean[c.dataset.ac] = c.classList.contains('on'); saveSettingsOnly(); };
    });
    $('#acKeepAbove', root).addEventListener('input', (e) => { Settings.autoClean.keepAboveLikes = e.target.value; saveSettingsOnly(); });
    $('#acEvery', root).addEventListener('change', (e) => { Settings.autoClean.everyHours = parseInt(e.target.value, 10); saveSettingsOnly(); });
    $('#acRunNow', root).onclick = () => runAutoClean({ silent: false, navigate: true });

    // DM controls
    $('#dmScanBtn', root).onclick = async () => {
      State.dmConvs = State.dmConvs || []; State.dmSelected = State.dmSelected || new Set();
      toast('Scanning your inbox…');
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
    $('#dmAll', root).onclick = () => { State.dmSelected = new Set((State.dmConvs || []).map((c) => c.id)); renderDM(); };
    $('#dmNone', root).onclick = () => { State.dmSelected = new Set(); renderDM(); };
    $('#dmDelete', root).onclick = () => dmDeleteSelected();

    // Triage controls
    $('#triageRun', root).onclick = () => runTriage();
    $('#thresh', root).addEventListener('input', (e) => { State.triage.threshold = parseInt(e.target.value, 10); $('#thVal', root).textContent = State.triage.threshold; renderTriage(); });
    $('#triageAll', root).onclick = () => {
      const shown = State.triage.results.filter((r) => r.score >= State.triage.threshold);
      shown.forEach((r) => State.triage.sel.add(r.it.id));
      renderTriage();
    };
    $('#triageDelete', root).onclick = () => triageDeleteSelected();
    $('#triageAI', root).onclick = async () => {
      if (!State.triage.results.length) { toast('Analyze first.', 'warn'); return; }
      State.abort = false;
      const top = State.triage.results.slice(0, 50);
      const ok = await aiRefine(top, (i, n) => { const b = $('#triageAI', root); if (b) b.textContent = `🧠 ${i}/${n}`; });
      const b = $('#triageAI', root); if (b) b.textContent = '🧠 AI';
      if (ok) { toast('AI deep-scan complete.', 'ok'); renderTriage(); }
    };

    // Footprint controls
    $('#fpBookmarks', root).onclick = () => clearBookmarks();
    $('#fpMutes', root).onclick = () => wipeUsers('mutes/users', 'mutes');
    $('#fpBlocks', root).onclick = () => wipeUsers('blocks', 'blocks');
    $('#fpStop', root).onclick = () => { State.abort = true; toast('Stopping…', 'warn'); };
    $('#fpReport', root).onclick = () => downloadWipeReport();
  }

  function switchView(name) {
    root.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
    root.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === 'view-' + name));
    if (name === 'auto') renderAutoClean();
    if (name === 'dm') renderDM();
    if (name === 'triage') renderTriage();
    if (name === 'fp') renderFootprint();
  }

  function renderFootprint() {
    if (!root) return;
    const el = $('#fpStatus', root); if (!el) return;
    const f = State.footprint || {};
    const bits = [];
    if (f.bookmarks) bits.push(`Bookmarks: ${f.bookmarks}`);
    if (f.mutes) bits.push(`Unmuted: ${fmt(f.mutes)}`);
    if (f.blocks) bits.push(`Unblocked: ${fmt(f.blocks)}`);
    el.innerHTML = bits.length ? 'Cleared this session — ' + bits.join(' · ') : '';
  }

  function scrollToSection(id) {
    switchView('clean');
    const el = $('#' + id, root);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function syncSettingsToUI() {
    const set = (id, v) => { const el = $('#' + id, root); if (el) { if (el.type === 'checkbox') el.checked = !!v; else el.value = v; } };
    set('dateFrom', Settings.dateFrom); set('dateTo', Settings.dateTo);
    set('keyword', Settings.keyword); set('useRegex', Settings.useRegex);
    set('keepAbove', Settings.keepAboveLikes); set('mediaFilter', Settings.mediaFilter);
    set('protectPinned', Settings.protectPinned); set('protectIds', Settings.protectIds);
    set('delay', Settings.delayMs);
    $('#delayVal', root).textContent = `${(Settings.delayMs / 1000).toFixed(1)}s (random ${((Settings.delayMs * 0.6) / 1000).toFixed(1)}–${((Settings.delayMs * 1.4) / 1000).toFixed(1)}s)`;
    root.querySelectorAll('#typeChips .chip').forEach((c) => {
      if (c.dataset.type) c.classList.toggle('on', !!Settings.types[c.dataset.type]);
      if (c.dataset.kind === 'like') c.classList.toggle('on', Settings.deleteLikes);
    });
    renderAutoClean();
    renderOnboard();
  }

  // --- renderers -------------------------------------------------------------
  function renderPool() {
    if (!root) return;
    const el = $('#poolLine', root);
    if (!el) return;
    const bits = [];
    if (State.items.length) {
      bits.push(`Pool: <b style="color:#e6edf3">${fmt(State.items.length)}</b> item(s) collected. <a href="#" class="link" id="clearPool">Clear</a>`);
    }
    if (State.deletedKeys.size) {
      bits.push(`<span style="color:#7e8aa0">${fmt(State.deletedKeys.size)} previously deleted remembered</span> <a href="#" class="link" id="clearHist">Reset</a>`);
    }
    el.innerHTML = bits.join(' · ');
    const cp = el.querySelector('#clearPool');
    if (cp) cp.onclick = (e) => {
      e.preventDefault();
      if (State.status === 'running' || State.status === 'scanning') return;
      if (State.status === 'paused') { State.status = 'idle'; clearPersisted(); }
      State.items = []; State._matchedItems = []; State.queue = [];
      renderPool(); renderPreview([]); renderRun();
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
    const mn = $('#matchN', root); if (mn) mn.textContent = fmt(matched.length);
    $('#matchBig', root).textContent = fmt(matched.length);
    const s = $('#sample', root);
    s.innerHTML = matched.slice(0, 40).map((i) => {
      const d = i.time ? new Date(i.time).toLocaleDateString() : '—';
      const tag = i.kind === 'like' ? '♥ like' : i.type;
      const txt = (i.text || '(no text)').replace(/\n/g, ' ').slice(0, 60);
      return `<div>· [${tag}] ${d} — ${escapeHtml(txt)}</div>`;
    }).join('') + (matched.length > 40 ? `<div>…and ${fmt(matched.length - 40)} more</div>` : '');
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
    else if (State.status === 'done') rb.textContent = '✓ Finished.';
    else if (paused) rb.textContent = '⏸ Paused — press Resume to continue.';
    else rb.textContent = '';
  }
  function renderLog() {
    if (!root) return;
    const el = $('#log', root);
    if (el) el.innerHTML = State.log.slice(0, 60).map((l) => `<div class="${l.kind}">${l.t} ${escapeHtml(l.msg)}</div>`).join('');
  }
  function etaText() {
    const p = State.progress;
    if (State.status !== 'running' || !p.startedAt || p.done === 0) return '–';
    const elapsed = nowSec() - p.startedAt;
    const rate = p.done / Math.max(elapsed, 1); // per sec
    if (rate <= 0) return '–';
    const secLeft = Math.round(State.queue.length / rate);
    if (secLeft > 3600) return Math.round(secLeft / 3600) + 'h';
    if (secLeft > 60) return Math.round(secLeft / 60) + 'm';
    return secLeft + 's';
  }
  function escapeHtml(s) { return (s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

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

  function renderDM() {
    if (!root) return;
    const list = $('#dmList', root);
    const convs = State.dmConvs || [];
    const sel = State.dmSelected || new Set();
    const cnt = $('#dmCount', root); if (cnt) cnt.textContent = fmt(convs.length);
    if (!list) return;
    if (!convs.length) {
      list.innerHTML = '<div class="hint" style="padding:12px;">No conversations yet — hit “Scan my inbox”.</div>';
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
    const th = State.triage.threshold;
    const shown = results.filter((r) => r.score >= th);
    if (!results.length) {
      list.innerHTML = '<div class="hint" style="padding:12px;">No analysis yet — hit “Analyze my posts”.</div>';
    } else if (!shown.length) {
      list.innerHTML = `<div class="hint" style="padding:12px;">Nothing scores ≥ ${th}. Lower the threshold, or your posts look clean ✨</div>`;
    } else {
      list.innerHTML = shown.slice(0, 300).map((r) => {
        const d = r.it.time ? new Date(r.it.time).toLocaleDateString() : '';
        const txt = escapeHtml((r.it.text || '(no text)').replace(/\n/g, ' ').slice(0, 180));
        const why = r.reasons.map((x) => `<span>${escapeHtml(x)}</span>`).join('');
        return `<label class="trow"><input type="checkbox" data-id="${escapeHtml(r.it.id)}" ${sel.has(r.it.id) ? 'checked' : ''}>
          <div class="sbadge" style="background:${scoreColor(r.score)}">${r.score}</div>
          <div class="body"><div class="txt">${txt}</div><div class="why">${why}${d ? `<span>${d}</span>` : ''}${r.ai ? '<span style="color:#c4b5fd">AI</span>' : ''}</div></div></label>`;
      }).join('') + (shown.length > 300 ? `<div class="hint" style="padding:8px 10px;">Showing first 300 of ${fmt(shown.length)}.</div>` : '');
      list.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        cb.onchange = () => { if (cb.checked) sel.add(cb.dataset.id); else sel.delete(cb.dataset.id); updateTriageBtn(); };
      });
    }
    updateTriageBtn();
  }
  function updateTriageBtn() {
    const btn = $('#triageDelete', root); if (!btn) return;
    const n = (State.triage.sel || new Set()).size;
    btn.disabled = !n;
    btn.textContent = n ? `Delete ${n} selected post(s)` : 'Delete selected';
  }

  function renderOnboard() {
    if (!root) return;
    const el = $('#onboard', root); if (!el) return;
    if (Settings.onboarded) { el.innerHTML = ''; return; }
    el.innerHTML = `<div class="ob"><h3>👋 Wipe your X — safely, privately, free.</h3>
      <p>1. Open your <b>Profile</b> or <b>Likes</b> page on X.<br>2. Tap a <b>Quick action</b> below — or set your own filters.<br>3. <b>Back up</b>, preview, then delete. Nothing ever leaves your device.</p>
      <button class="btn primary" id="obDone" style="margin-top:9px;">Got it — let’s go</button></div>`;
    const done = el.querySelector('#obDone');
    if (done) done.addEventListener('click', () => { Settings.onboarded = true; saveSettingsOnly(); renderOnboard(); });
  }

  function togglePanel() {
    panelOpen = !panelOpen;
    $('.panel', root).classList.toggle('hidden', !panelOpen);
    if (panelOpen) {
      markFabSeen();
      State.handle = detectHandle() || State.handle;
      $('#acct', root).textContent = State.handle ? `@${State.handle}` : 'No profile detected — open your profile';
    }
  }
  function openPanel() { if (!panelOpen) togglePanel(); }
  function dismissCoach() { const c = $('.coach', root); if (c) c.classList.add('hidden'); }
  function markFabSeen() {
    dismissCoach();
    const fab = $('.fab', root); if (fab) fab.classList.add('seen'); // stop the pulse
    try { const p = chrome.storage.local.set({ xc_fab_seen: true }); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }

  async function maybeRunAutoClean() {
    if (State.status === 'running' || State.status === 'scanning') return;
    if (!isOwnProfilePage()) return;
    const flagged = sessionStorage.getItem('xc_autorun');
    if (flagged) {
      sessionStorage.removeItem('xc_autorun');
      runAutoClean({ silent: true });
      return;
    }
    let pending = false;
    try {
      const d = await chrome.storage.local.get('xtraclean_autoclean_pending');
      pending = !!d.xtraclean_autoclean_pending;
    } catch (e) {}
    if (Settings.autoClean.enabled && (pending || autoCleanDue())) {
      runAutoClean({ silent: true });
    }
  }

  // ===========================================================================
  // BOOT
  // ===========================================================================
  async function boot() {
    State.handle = detectHandle();
    State.dmConvs = [];
    State.dmSelected = new Set();
    State.triage = { results: [], sel: new Set(), threshold: 40 };
    State.footprint = {};
    try {
      buildUI();
    } catch (e) {
      console.error('[XtraClean] Failed to build UI:', e);
      return;
    }
    // light up the AI badge if Chrome's on-device model is present
    getAIModel().then((lm) => {
      if (lm && root) { const b = $('#aiBadge', root); if (b) { b.textContent = 'AI ready'; const p = $('.panel', root); if (p) p.classList.add('ai-on'); } }
    }).catch(() => {});
    let resumable = false;
    try { resumable = await loadPersisted(); } catch (e) { console.warn('[XtraClean] loadPersisted failed:', e); }
    syncSettingsToUI();
    renderPool();
    if (resumable) {
      togglePanel();
      logLine(`Resumable job found: ${fmt(State.queue.length)} item(s) left. Press Resume.`, 'warn');
      renderRun('⏸ Resume your previous job');
    }

    // Messages from the toolbar popup / background.
    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg?.type === 'XC_OPEN_PANEL') { openPanel(); sendResponse && sendResponse({ ok: true }); return true; }
        if (msg?.type === 'XC_AUTOCLEAN_RUN' && autoCleanDue()) runAutoClean({ silent: true });
      });
    } catch (e) {}

    // If the popup asked us to open (and had to reload the page to inject us), honor it now.
    try {
      const d = await chrome.storage.local.get('xc_open_on_load');
      if (d.xc_open_on_load) { chrome.storage.local.remove('xc_open_on_load'); openPanel(); }
    } catch (e) {}

    // First run: draw attention to the button. After they've opened it once, the
    // pulse + coach bubble never show again.
    try {
      const seen = await chrome.storage.local.get('xc_fab_seen');
      if (seen.xc_fab_seen) { const fab = $('.fab', root); if (fab) fab.classList.add('seen'); }
      else if (!panelOpen) { const c = $('.coach', root); if (c) { c.classList.remove('hidden'); setTimeout(dismissCoach, 9000); } }
    } catch (e) {}

    // Auto-Clean: check after initial load AND whenever X's SPA navigates to your profile.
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
      setTimeout(maybeRunAutoClean, 2500);
    };
    window.addEventListener('popstate', onNav);
    setInterval(onNav, 2000);
  }
  boot().catch((e) => console.error('[XtraClean] boot error:', e));
})();
