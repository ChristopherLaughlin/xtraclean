/* ============================================================================
 * XtraClean — X Web API Engine
 *
 * Handles authenticated session calls (GraphQL mutations + v1.1 DM/mutes/blocks),
 * live bundle query-ID discovery (legacy Webpack + modern x-web Relay), hosted
 * adapter validation, candidate rotation on 404/PersistedQueryNotFound, and
 * proactive x-rate-limit-remaining pacing.
 * ========================================================================== */
((root) => {
  'use strict';

  const DEFAULT_BEARER =
    'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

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
  const ADAPTER_URL = 'https://christopherlaughlin.github.io/xtraclean/adapter.json';
  const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
  const SAFE_BEARER = /^[A-Za-z0-9%]+$/;
  const isSafeId = (v) => typeof v === 'string' && SAFE_ID.test(v);
  const nowSec = () => Math.floor(Date.now() / 1000);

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

  function extractQueryId(txt, op) {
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

  function collectBundleUrls(doc = root.document, perf = root.performance) {
    const urls = new Set();
    const isTwimgJs = (u) => typeof u === 'string' && /^https:\/\/[^/]*twimg\.com\/.+\.js(\?|$)/.test(u);
    if (doc && doc.querySelectorAll) {
      doc.querySelectorAll('script[src]').forEach((s) => { if (isTwimgJs(s.src)) urls.add(s.src); });
      doc.querySelectorAll('link[rel="modulepreload"][href], link[rel="preload"][as="script"][href]').forEach((l) => {
        if (isTwimgJs(l.href)) urls.add(l.href);
      });
    }
    try {
      if (perf && perf.getEntriesByType) {
        for (const e of perf.getEntriesByType('resource')) {
          if (isTwimgJs(e.name)) urls.add(e.name);
        }
      }
    } catch (e) {}
    const rank = (u) =>
      (/api[._-]/.test(u) ? 4 : 0) +
      (/main[._-]/.test(u) ? 3 : 0) +
      (/x-web/.test(u) ? 2 : 0) +
      (/(client-web|responsive-web|bundle)/.test(u) ? 1 : 0);
    return [...urls].sort((a, b) => rank(b) - rank(a));
  }

  function getCookie(name, doc = root.document) {
    const cookieStr = (doc && doc.cookie) || '';
    const m = cookieStr.match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
    return m ? decodeURIComponent(m[1]) : null;
  }

  function selfUserId(doc = root.document) {
    const twid = getCookie('twid', doc);
    if (!twid) return null;
    const m = twid.match(/(\d{3,})/);
    return m ? m[1] : null;
  }

  function transactionId() {
    const bytes = new Uint8Array(70);
    crypto.getRandomValues(bytes);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/[+/=]/g, (c) => ({ '+': 'A', '/': 'B', '=': '' }[c])).slice(0, 95);
  }

  function readHeader(res, name) {
    if (!res || !res.headers || typeof res.headers.get !== 'function') return null;
    return res.headers.get(name);
  }

  function rateReset(res) {
    const reset = parseInt(readHeader(res, 'x-rate-limit-reset') || '0', 10);
    const retryAfter = parseInt(readHeader(res, 'retry-after') || '0', 10);
    return reset > nowSec() ? reset : nowSec() + (retryAfter || 900);
  }

  function createClient({ fetchFn, storage, doc, loc, perf } = {}) {
    const doFetch = (...args) => (fetchFn || root.fetch)(...args);
    const getDoc = () => doc || root.document;
    const getHost = () => (loc || root.location).host;
    const getStorage = () => storage || (root.chrome && root.chrome.storage && root.chrome.storage.local);

    let bearer = DEFAULT_BEARER;
    let remoteQueries = null;
    let adapterFetchedAt = 0;
    let resolvedQueries = null;
    const failedQueryIds = new Map();
    const rateState = {}; // op -> { limit, remaining, reset, updatedAt }

    function recordRateHeaders(op, res) {
      const remRaw = readHeader(res, 'x-rate-limit-remaining');
      const limRaw = readHeader(res, 'x-rate-limit-limit');
      const rstRaw = readHeader(res, 'x-rate-limit-reset');
      if (remRaw == null && limRaw == null && rstRaw == null) return null;
      const entry = {
        limit: limRaw != null ? parseInt(limRaw, 10) : (rateState[op]?.limit ?? null),
        remaining: remRaw != null ? parseInt(remRaw, 10) : null,
        reset: rstRaw != null ? parseInt(rstRaw, 10) : null,
        updatedAt: nowSec(),
      };
      if (!Number.isNaN(entry.remaining) || !Number.isNaN(entry.reset)) {
        rateState[op] = entry;
      }
      return rateState[op] || null;
    }

    // Proactive pacing: when X's x-rate-limit-remaining drops low, smoothly
    // space requests or pause before hitting HTTP 429.
    function proactivePauseUntil(op) {
      const st = rateState[op];
      if (!st || st.remaining == null || st.reset == null) return 0;
      if (st.reset <= nowSec()) return 0;
      if (st.remaining <= 1) return st.reset + 2;
      return 0;
    }

    function suggestedPacingMs(op, baseDelayMs) {
      const st = rateState[op];
      if (!st || st.remaining == null || st.reset == null) return baseDelayMs;
      const secsLeft = st.reset - nowSec();
      if (secsLeft <= 0) return baseDelayMs;
      // When quota gets tight (<= 10 remaining), stretch delay gently so we stay under the cap.
      if (st.remaining > 1 && st.remaining <= 10) {
        const spreadMs = Math.min(15000, Math.round((secsLeft * 1000) / Math.max(st.remaining - 1, 1)));
        return Math.max(baseDelayMs, spreadMs);
      }
      return baseDelayMs;
    }

    async function ensureAdapter(force = false) {
      if (remoteQueries && !force) return;
      let cfg = null;
      const st = getStorage();
      if (!force && st) {
        try {
          const d = await st.get('xtraclean_adapter');
          const c = d && d.xtraclean_adapter;
          if (c && Date.now() - c.at < 6 * 3600 * 1000) {
            cfg = c.cfg;
            adapterFetchedAt = c.at;
          }
        } catch (e) {}
      }
      if (!cfg) {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 4000);
          const r = await doFetch(ADAPTER_URL, { credentials: 'omit', cache: force ? 'no-store' : 'default', signal: ctrl.signal });
          clearTimeout(t);
          if (r.ok) {
            cfg = await r.json();
            if (validateAdapter(cfg)) {
              adapterFetchedAt = Date.now();
              if (st) {
                const p = st.set({ xtraclean_adapter: { at: adapterFetchedAt, cfg } });
                if (p && p.catch) p.catch(() => {});
              }
            }
          }
        } catch (e) {}
      }
      const safe = validateAdapter(cfg);
      remoteQueries = safe ? safe.queries : {};
      if (safe && safe.bearer) bearer = safe.bearer;
    }

    async function discoverQueryIds(force = false) {
      if (resolvedQueries && !force) return resolvedQueries;
      const found = {};
      try {
        const srcs = collectBundleUrls(getDoc(), perf || root.performance);
        let tried = 0;
        const deadline = Date.now() + 12000;
        for (const url of srcs) {
          if (OPS.every((op) => found[op])) break;
          if (tried++ >= 40 || Date.now() > deadline) break;
          let txt;
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 4000);
            const resp = await doFetch(url, { credentials: 'omit', signal: ctrl.signal });
            clearTimeout(t);
            if (!resp.ok) continue;
            txt = await resp.text();
          } catch (e) { continue; }
          for (const op of OPS) {
            if (!found[op]) {
              const id = extractQueryId(txt, op);
              if (id) found[op] = id;
            }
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

    function querySource(op) {
      const qid = activeQuery(op);
      const disc = resolvedQueries && resolvedQueries._discovered;
      if (disc && disc[op] === qid) return 'live';
      if (remoteQueries && remoteQueries[op] === qid) return 'hosted';
      return 'fallback';
    }

    function markQueryFailed(op, qid) {
      if (!qid) return false;
      let set = failedQueryIds.get(op);
      if (!set) { set = new Set(); failedQueryIds.set(op, set); }
      set.add(qid);
      return queryCandidates(op).some((id) => !set.has(id));
    }

    function resetFailedQueries() {
      failedQueryIds.clear();
    }

    function authHeaders(ct0, json = true) {
      const h = {
        authorization: bearer,
        'x-csrf-token': ct0,
        'x-client-transaction-id': transactionId(),
        'x-twitter-active-user': 'yes',
        'x-twitter-auth-type': 'OAuth2Session',
        'x-twitter-client-language': 'en',
      };
      if (json) h['content-type'] = 'application/json';
      return h;
    }

    async function callGraphQL(op, variables, explicitQid = null) {
      const ct0 = getCookie('ct0', getDoc());
      if (!ct0) throw new Error('NO_AUTH');
      const qid = explicitQid || activeQuery(op);
      const res = await doFetch(`https://${getHost()}/i/api/graphql/${qid}/${op}`, {
        method: 'POST',
        credentials: 'include',
        headers: authHeaders(ct0),
        body: JSON.stringify({ variables, queryId: qid }),
      });
      recordRateHeaders(op, res);
      return { res, qid };
    }

    async function interpret(res, op) {
      let body = null;
      try { body = await res.json(); } catch (e) {}

      if (res.status === 429) return { state: 'rate', retry: rateReset(res) };
      if (res.status === 401 || res.status === 403) return { state: 'auth', msg: 'HTTP ' + res.status };
      if (res.status === 404) return { state: 'stale', msg: 'Endpoint 404 — query ID for ' + op + ' is stale/unresolved' };

      const errs = body && body.errors;
      if (Array.isArray(errs) && errs.length) {
        const msg = errs.map((e) => e.message || ('code ' + e.code)).join('; ');
        if (errs.some((e) => e.code === 88) || /rate limit/i.test(msg)) return { state: 'rate', retry: nowSec() + 900 };
        if (/persistedquerynotfound|operation not found/i.test(msg)) return { state: 'stale', msg };
        if (errs.some((e) => e.code === 32 || e.code === 89 || e.code === 215) || /authenticate|token|bad guest|transaction/i.test(msg))
          return { state: 'auth', msg };
        if (errs.some((e) => e.code === 183) || /another user'?s status|not delete another user/i.test(msg)) return { state: 'notmine', msg };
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

    async function deleteOne(item) {
      let op, p;
      if (item.kind === 'like') { op = 'UnfavoriteTweet'; p = callGraphQL(op, { tweet_id: item.id }); }
      else if (item.action === 'unretweet') { op = 'DeleteRetweet'; p = callGraphQL(op, { source_tweet_id: item.id, dark_request: false }); }
      else { op = 'DeleteTweet'; p = callGraphQL(op, { tweet_id: item.id, dark_request: false }); }
      try {
        const { res, qid } = await p;
        const out = await interpret(res, op);
        out.op = op;
        out.qid = qid;
        out.rate = rateState[op] || null;
        return out;
      } catch (e) {
        if (e.message === 'NO_AUTH') return { state: 'auth', msg: 'not logged in (no ct0 cookie)' };
        return { state: 'neterr', msg: e.message };
      }
    }

    async function getJSON(path, errPrefix = 'HTTP_') {
      const ct0 = getCookie('ct0', getDoc());
      if (!ct0) throw new Error('NO_AUTH');
      const r = await doFetch(`https://${getHost()}${path}`, {
        credentials: 'include',
        headers: authHeaders(ct0),
      });
      if (!r.ok) throw new Error(errPrefix + r.status);
      return r.json();
    }

    function postForm(path) {
      const ct0 = getCookie('ct0', getDoc());
      if (!ct0) throw new Error('NO_AUTH');
      return doFetch(`https://${getHost()}${path}`, {
        method: 'POST',
        credentials: 'include',
        headers: { ...authHeaders(ct0, false), 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
      });
    }

    function getDiagnostics() {
      const endpoints = {};
      for (const op of OPS) {
        endpoints[op] = { queryId: activeQuery(op), source: querySource(op) };
      }
      return {
        hasCt0: !!getCookie('ct0', getDoc()),
        hasTwid: !!selfUserId(getDoc()),
        host: getHost(),
        bundleCount: collectBundleUrls(getDoc(), perf || root.performance).length,
        adapterCachedAt: adapterFetchedAt ? new Date(adapterFetchedAt).toISOString() : null,
        endpoints,
        rateLimits: { ...rateState },
      };
    }

    return {
      ensureAdapter,
      discoverQueryIds,
      queryCandidates,
      activeQuery,
      querySource,
      markQueryFailed,
      resetFailedQueries,
      callGraphQL,
      interpret,
      deleteOne,
      getJSON,
      postForm,
      rateState,
      proactivePauseUntil,
      suggestedPacingMs,
      getDiagnostics,
      get resolvedQueries() { return resolvedQueries; },
      get remoteQueries() { return remoteQueries; },
      get failedQueryIds() { return failedQueryIds; },
    };
  }

  const api = {
    DEFAULT_BEARER,
    QUERY,
    FALLBACK_QUERIES,
    OPS,
    ADAPTER_URL,
    SAFE_ID,
    SAFE_BEARER,
    isSafeId,
    validateAdapter,
    extractQueryId,
    collectBundleUrls,
    getCookie,
    selfUserId,
    transactionId,
    rateReset,
    createClient,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__XCModules = root.__XCModules || {};
  root.__XCModules.xapi = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
