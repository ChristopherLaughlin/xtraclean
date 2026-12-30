/* ============================================================================
 * XtraClean — Filter matcher, presets, item keys, and pool statistics
 * ========================================================================== */
((root) => {
  'use strict';

  const MAX_REGEX_LEN = 200;
  const itemKey = (it) => `${it.kind || 'tweet'}:${it.id}`;

  // Local calendar date (YYYY-MM-DD) so dateTo matches buildMatcher()'s local
  // midnight/end-of-day bounds consistently across all timezones.
  function cutoffDate(daysAgo) {
    const d = new Date(Date.now() - daysAgo * 86400 * 1000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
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

  function validateRegex(src) {
    const s = String(src || '');
    if (s.length > MAX_REGEX_LEN) {
      return { ok: false, error: `Regex is too long (max ${MAX_REGEX_LEN} characters).` };
    }
    // Reject obvious nested quantifiers like (a+)+ or (.*)* to mitigate ReDoS.
    if (/\([^)]*[+*?][^)]*\)\s*[+*?{]/.test(s)) {
      return { ok: false, error: 'Regex contains nested quantifiers that could freeze the browser.' };
    }
    try {
      const re = new RegExp(s, 'i');
      return { ok: true, regex: re };
    } catch (e) {
      return { ok: false, error: 'Invalid regular expression: ' + e.message };
    }
  }

  // Fails CLOSED on invalid/unsafe regex so a typo never matches the entire timeline.
  function safeRegex(src, onWarn) {
    const v = validateRegex(src);
    if (!v.ok) {
      onWarn?.(v.error);
      return { test: () => false, invalid: true, error: v.error };
    }
    return v.regex;
  }

  function buildMatcher(cfg, onWarn) {
    const from = cfg.dateFrom ? new Date(cfg.dateFrom + 'T00:00:00') : null;
    const to = cfg.dateTo ? new Date(cfg.dateTo + 'T23:59:59.999') : null;
    const validFrom = from && !Number.isNaN(from.getTime()) ? from : null;
    const validTo = to && !Number.isNaN(to.getTime()) ? to : null;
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
      if (validFrom || validTo) {
        if (!it.time) return false;
        const d = new Date(it.time);
        if (Number.isNaN(d.getTime())) return false;
        if (validFrom && d < validFrom) return false;
        if (validTo && d > validTo) return false;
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
      else if (Object.prototype.hasOwnProperty.call(counts, it.type)) counts[it.type]++;
      else counts.post++;
    }
    return counts;
  }

  function resetCommonFilters(s) {
    s.dateFrom = '';
    s.dateTo = '';
    s.keyword = '';
    s.excludeKeyword = '';
    s.useRegex = false;
    s.mediaFilter = 'all';
    s.keepAboveLikes = '';
  }

  const PRESETS = {
    deleteAllPosts: {
      label: 'Delete all my posts',
      apply: (s) => {
        resetCommonFilters(s);
        s.types = { post: true, reply: false, repost: true, quote: true };
        s.deleteLikes = false;
        s.deleteTweets = true;
      },
    },
    deleteAllReplies: {
      label: 'Delete all my replies',
      apply: (s) => {
        resetCommonFilters(s);
        s.types = { post: false, reply: true, repost: false, quote: false };
        s.deleteLikes = false;
        s.deleteTweets = true;
      },
    },
    unlikeAll: {
      label: 'Unlike everything',
      needsLikes: true,
      apply: (s) => {
        resetCommonFilters(s);
        s.types = { post: false, reply: false, repost: false, quote: false };
        s.deleteLikes = true;
        s.deleteTweets = false;
      },
    },
    older1y: {
      label: 'Older than 1 year',
      apply: (s) => {
        resetCommonFilters(s);
        s.types = { post: true, reply: true, repost: true, quote: true };
        s.deleteTweets = true;
        s.deleteLikes = false;
        s.dateTo = cutoffDate(365);
      },
    },
    older30: {
      label: 'Older than 30 days',
      apply: (s) => {
        resetCommonFilters(s);
        s.types = { post: true, reply: true, repost: true, quote: true };
        s.deleteTweets = true;
        s.deleteLikes = false;
        s.dateTo = cutoffDate(30);
      },
    },
    wipeEverything: {
      label: 'Wipe EVERYTHING',
      danger: true,
      apply: (s) => {
        resetCommonFilters(s);
        s.types = { post: true, reply: true, repost: true, quote: true };
        s.deleteTweets = true;
        s.deleteLikes = true;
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

  const CUSTOM_MIN_SEC = 0.3;
  const CUSTOM_MAX_SEC = 60;

  // Validate a custom delay range (seconds). If min > max the values are swapped.
  // Returns { ok, min, max, swapped, error }; min/max are always usable numbers.
  function validateCustomRange(minSec, maxSec) {
    const lo0 = Number(minSec);
    const hi0 = Number(maxSec);
    if (minSec === '' || maxSec === '' || minSec == null || maxSec == null || !Number.isFinite(lo0) || !Number.isFinite(hi0)) {
      return { ok: false, min: 4, max: 9, swapped: false, error: 'Enter numbers for Min and Max seconds.' };
    }
    let lo = lo0;
    let hi = hi0;
    let swapped = false;
    if (lo > hi) { lo = hi0; hi = lo0; swapped = true; }
    if (lo < CUSTOM_MIN_SEC) {
      return { ok: false, min: CUSTOM_MIN_SEC, max: Math.min(Math.max(hi, CUSTOM_MIN_SEC), CUSTOM_MAX_SEC), swapped, error: `Min must be at least ${CUSTOM_MIN_SEC}s.` };
    }
    if (hi > CUSTOM_MAX_SEC) {
      return { ok: false, min: Math.min(lo, CUSTOM_MAX_SEC), max: CUSTOM_MAX_SEC, swapped, error: `Max must be at most ${CUSTOM_MAX_SEC}s.` };
    }
    return { ok: true, min: lo, max: hi, swapped, error: '' };
  }

  // Uniformly random wait in ms between min and max seconds.
  function customRandomDelay(minSec, maxSec, rng) {
    const v = validateCustomRange(minSec, maxSec);
    const r = typeof rng === 'function' ? rng() : Math.random();
    return Math.round((v.min + r * (v.max - v.min)) * 1000);
  }

  function formatCustomRange(minSec, maxSec) {
    const v = validateCustomRange(minSec, maxSec);
    return `random ${v.min.toFixed(1)}–${v.max.toFixed(1)}s`;
  }

  const api = {
    MAX_REGEX_LEN,
    CUSTOM_MIN_SEC,
    CUSTOM_MAX_SEC,
    validateCustomRange,
    customRandomDelay,
    formatCustomRange,
    itemKey,
    cutoffDate,
    parseProtectedIds,
    addProtectedId,
    validateRegex,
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
