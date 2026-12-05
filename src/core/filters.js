/* ============================================================================
 * XtraClean — Filter matcher, presets, item keys, and pool statistics
 * ========================================================================== */
((root) => {
  'use strict';

  const itemKey = (it) => `${it.kind || 'tweet'}:${it.id}`;

  function cutoffDate(daysAgo) {
    return new Date(Date.now() - daysAgo * 86400 * 1000).toISOString().slice(0, 10);
  }

  function parseProtectedIds(str) {
    return new Set(
      (str || '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
  }

  function addProtectedId(str, id) {
    const clean = String(id || '').trim();
    if (!clean) return str || '';
    const set = parseProtectedIds(str);
    set.add(clean);
    return [...set].join(', ');
  }

  function safeRegex(src, onWarn) {
    try {
      return new RegExp(src, 'i');
    } catch (e) {
      onWarn?.('Invalid regex — ignoring.');
      return { test: () => true };
    }
  }

  function buildMatcher(cfg, onWarn) {
    const from = cfg.dateFrom ? new Date(cfg.dateFrom + 'T00:00:00') : null;
    const to = cfg.dateTo ? new Date(cfg.dateTo + 'T23:59:59') : null;
    const parsedKeep =
      cfg.keepAboveLikes !== '' && cfg.keepAboveLikes != null
        ? parseInt(cfg.keepAboveLikes, 10)
        : null;
    const keepAbove = parsedKeep != null && !Number.isNaN(parsedKeep) ? parsedKeep : null;
    const protect = parseProtectedIds(cfg.protectIds);

    let kw = null;
    if ((cfg.keyword || '').trim()) {
      kw = cfg.useRegex
        ? safeRegex(cfg.keyword, onWarn)
        : { test: (s) => s.toLowerCase().includes(cfg.keyword.toLowerCase()) };
    }

    let excludeKw = null;
    if ((cfg.excludeKeyword || '').trim()) {
      const terms = cfg.excludeKeyword
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (terms.length) {
        excludeKw = { test: (s) => { const low = s.toLowerCase(); return terms.some((t) => low.includes(t)); } };
      }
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
      // keyword include / exclude
      const text = it.text || '';
      if (kw && !kw.test(text)) return false;
      if (excludeKw && excludeKw.test(text)) return false;
      return true;
    };
  }

  function summarizeItems(items) {
    const counts = { total: items.length, post: 0, reply: 0, repost: 0, quote: 0, like: 0 };
    for (const it of items) {
      if (it.kind === 'like') counts.like++;
      else if (counts[it.type] != null) counts[it.type]++;
      else counts.post++;
    }
    return counts;
  }

  const PRESETS = {
    deleteAllPosts: {
      label: 'Delete all my posts',
      apply: (s) => {
        s.types = { post: true, reply: false, repost: true, quote: true };
        s.deleteLikes = false;
        s.deleteTweets = true;
        s.dateFrom = '';
        s.dateTo = '';
        s.keyword = '';
        s.keepAboveLikes = '';
      },
    },
    deleteAllReplies: {
      label: 'Delete all my replies',
      apply: (s) => {
        s.types = { post: false, reply: true, repost: false, quote: false };
        s.deleteLikes = false;
        s.deleteTweets = true;
        s.dateFrom = '';
        s.dateTo = '';
        s.keyword = '';
      },
    },
    unlikeAll: {
      label: 'Unlike everything',
      needsLikes: true,
      apply: (s) => {
        s.types = { post: false, reply: false, repost: false, quote: false };
        s.deleteLikes = true;
        s.deleteTweets = false;
        s.dateFrom = '';
        s.dateTo = '';
        s.keyword = '';
      },
    },
    older1y: {
      label: 'Older than 1 year',
      apply: (s) => {
        s.types = { post: true, reply: true, repost: true, quote: true };
        s.deleteTweets = true;
        s.deleteLikes = false;
        s.dateFrom = '';
        s.dateTo = cutoffDate(365);
        s.keyword = '';
      },
    },
    older30: {
      label: 'Older than 30 days',
      apply: (s) => {
        s.types = { post: true, reply: true, repost: true, quote: true };
        s.deleteTweets = true;
        s.deleteLikes = false;
        s.dateFrom = '';
        s.dateTo = cutoffDate(30);
        s.keyword = '';
      },
    },
    wipeEverything: {
      label: 'Wipe EVERYTHING',
      danger: true,
      apply: (s) => {
        s.types = { post: true, reply: true, repost: true, quote: true };
        s.deleteTweets = true;
        s.deleteLikes = true;
        s.dateFrom = '';
        s.dateTo = '';
        s.keyword = '';
        s.keepAboveLikes = '';
      },
    },
  };

  const SPEED_PRESETS = {
    stealth: { label: 'Stealth', delayMs: 3000 },
    safe: { label: 'Safe', delayMs: 1200 },
    fast: { label: 'Fast', delayMs: 600 },
  };

  function formatDelayRange(ms) {
    const lo = ((ms * 0.6) / 1000).toFixed(1);
    const hi = ((ms * 1.4) / 1000).toFixed(1);
    return `${(ms / 1000).toFixed(1)}s (random ${lo}–${hi}s)`;
  }

  function randomizedDelay(ms) {
    return Math.round(ms * (0.6 + Math.random() * 0.8));
  }

  const api = {
    itemKey,
    cutoffDate,
    parseProtectedIds,
    addProtectedId,
    safeRegex,
    buildMatcher,
    summarizeItems,
    PRESETS,
    SPEED_PRESETS,
    formatDelayRange,
    randomizedDelay,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__XCModules = root.__XCModules || {};
  root.__XCModules.filters = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
