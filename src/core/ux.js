/* ============================================================================
 * XtraClean — First-Time UX Engine
 *
 * Plain-English goal definitions, automatic target-page routing, human-friendly
 * preview/plan summaries, Auto-Clean sentence builder, and actionable error
 * translator so a brand-new user never hits jargon or dead ends.
 * ========================================================================== */
((root) => {
  'use strict';

  const GOALS = [
    {
      id: 'older30',
      preset: 'older30',
      icon: '🧹',
      title: 'Fresh start (older than 30 days)',
      desc: 'Keep the last month, remove older posts & replies',
      targetPage: 'replies', // /with_replies shows posts, reposts, quotes AND replies
      badge: 'Popular',
    },
    {
      id: 'older1y',
      preset: 'older1y',
      icon: '📅',
      title: 'Clear old history (1+ year old)',
      desc: 'Keep the past year, clean up older posts & replies',
      targetPage: 'replies',
    },
    {
      id: 'triage',
      preset: null,
      icon: '🔐',
      title: 'Find embarrassing or private posts',
      desc: 'Flags leaked emails, phone numbers, profanity & regrets',
      targetPage: 'replies',
      openView: 'triage',
      badge: 'Smart',
    },
    {
      id: 'deleteAllPosts',
      preset: 'deleteAllPosts',
      icon: '🗑️',
      title: 'Delete all posts & reposts',
      desc: 'Clears your main timeline (keeps pinned post safe)',
      targetPage: 'posts',
    },
    {
      id: 'deleteAllReplies',
      preset: 'deleteAllReplies',
      icon: '💬',
      title: 'Delete all my replies',
      desc: 'Removes replies you left on other people’s posts',
      targetPage: 'replies',
    },
    {
      id: 'unlikeAll',
      preset: 'unlikeAll',
      icon: '💔',
      title: 'Unlike everything',
      desc: 'Opens your Likes page and removes your likes',
      targetPage: 'likes',
    },
    {
      id: 'wipeEverything',
      preset: 'wipeEverything',
      icon: '☢️',
      title: 'Wipe everything',
      desc: 'Removes all posts, replies & reposts (then guides you to Likes)',
      targetPage: 'replies',
      danger: true,
      full: true,
    },
  ];

  function getGoal(id) {
    return GOALS.find((g) => g.id === id) || null;
  }

  // Determine if the user's current page matches the goal's required X page.
  function needsNavigationForGoal(goal, currentPage, poolSummary, poolSource = 'live') {
    if (!goal) return null;
    if (goal.id === 'unlikeAll') {
      if (poolSummary && poolSummary.like > 0) return null;
      return currentPage === 'likes' ? null : 'likes';
    }
    if (goal.id === 'deleteAllReplies') {
      if (poolSummary && poolSummary.reply > 0) return null;
      return currentPage === 'replies' ? null : 'replies';
    }
    const existingTweets = poolSummary ? (poolSummary.post + poolSummary.reply + poolSummary.repost + poolSummary.quote) : 0;
    // Archive pools already contain posts + replies together.
    if (existingTweets > 0 && poolSource === 'archive') return null;
    // If a live goal needs /with_replies, don't silently reuse a /posts-only pool that has 0 replies.
    if (goal.targetPage === 'replies') {
      if (existingTweets > 0 && (currentPage === 'replies' || (poolSummary && poolSummary.reply > 0))) return null;
      return currentPage === 'replies' ? null : 'replies';
    }
    if (existingTweets > 0) return null;
    if (goal.targetPage === 'posts' && (currentPage === 'posts' || currentPage === 'replies')) return null;
    return goal.targetPage || 'replies';
  }

  // Plain-English sentence describing what is currently selected for deletion.
  function describeSelection(matchedSummary, totalPoolCount, dryRun = false) {
    const n = matchedSummary.total || 0;
    const kept = Math.max(0, (totalPoolCount || 0) - n);
    if (!totalPoolCount) {
      return 'Nothing scanned yet. Pick a goal in Step 1 or drop your X archive.';
    }
    if (!n) {
      return `All ${totalPoolCount.toLocaleString()} item(s) are currently protected by your filters — nothing will be deleted.`;
    }
    const parts = [];
    if (matchedSummary.post) parts.push(`${matchedSummary.post.toLocaleString()} ${matchedSummary.post === 1 ? 'post' : 'posts'}`);
    if (matchedSummary.reply) parts.push(`${matchedSummary.reply.toLocaleString()} ${matchedSummary.reply === 1 ? 'reply' : 'replies'}`);
    if (matchedSummary.repost) parts.push(`${matchedSummary.repost.toLocaleString()} ${matchedSummary.repost === 1 ? 'repost' : 'reposts'}`);
    if (matchedSummary.quote) parts.push(`${matchedSummary.quote.toLocaleString()} ${matchedSummary.quote === 1 ? 'quote' : 'quotes'}`);
    if (matchedSummary.like) parts.push(`${matchedSummary.like.toLocaleString()} ${matchedSummary.like === 1 ? 'like' : 'likes'}`);
    const verb = dryRun ? 'Ready to simulate' : 'Ready to remove';
    const breakdown = parts.length ? ` (${parts.join(', ')})` : '';
    const keptBit = kept ? ` · Keeping ${kept.toLocaleString()} safe.` : '.';
    return `${verb} ${n.toLocaleString()} item${n === 1 ? '' : 's'}${breakdown}${keptBit}`;
  }

  // Plain-English sentence for the Auto-Clean tab.
  function describeAutoClean(ac) {
    if (!ac) return 'Off';
    const types = [];
    if (ac.posts) types.push('posts');
    if (ac.replies) types.push('replies');
    if (ac.reposts) types.push('reposts');
    if (ac.likes) types.push('likes (when visiting /likes)');
    const what = types.length ? types.join(', ') : 'nothing (pick at least one type)';
    const age = ac.maxAgeDays === 1 ? '24 hours' : ac.maxAgeDays === 365 ? '1 year' : `${ac.maxAgeDays || 30} days`;
    const freq = ac.everyHours === 168 ? 'once a week' : `every ${ac.everyHours || 24} hours`;
    const hasKeep = ac.keepAboveLikes !== '' && ac.keepAboveLikes != null && !Number.isNaN(parseInt(ac.keepAboveLikes, 10));
    const keep = hasKeep ? ` — keeping pinned posts & anything with ≥ ${parseInt(ac.keepAboveLikes, 10)} likes` : ' — keeping your pinned post';
    if (!ac.enabled) return `Paused · Would remove ${what} older than ${age} (${freq})${keep}.`;
    return `Active · Removes ${what} older than ${age} (${freq})${keep}.`;
  }

  // Translate technical API/network errors into calm, plain-English guidance + action.
  function humanizeError(state, rawMsg = '') {
    const msg = String(rawMsg || '');
    if (state === 'auth' || /NO_AUTH|401|403|authenticate|ct0/i.test(msg)) {
      return {
        title: 'X needs a fresh sign-in',
        body: 'Your X session expired or isn’t active in this tab. Refresh this page, make sure you’re logged in, then press Resume.',
        action: 'reload',
        actionLabel: 'Refresh X page',
      };
    }
    if (state === 'stale' || /404|persistedquerynotfound|operation not found|stale/i.test(msg)) {
      return {
        title: 'X updated its website endpoints',
        body: 'X periodically rotates its internal addresses. Refreshing endpoints usually fixes this immediately without losing your progress.',
        action: 'refresh_ids',
        actionLabel: 'Refresh X endpoints',
      };
    }
    if (state === 'rate' || /429|rate limit/i.test(msg)) {
      return {
        title: 'Taking a short break for X rate limits',
        body: 'X limits how fast items can be deleted. XtraClean will automatically resume when the timer hits zero — just leave this tab open.',
        action: null,
        actionLabel: null,
      };
    }
    if (state === 'neterr' || /network|failed to fetch|timeout|abort/i.test(msg)) {
      return {
        title: 'Temporary connection hiccup',
        body: 'Couldn’t reach X right now. Check your internet connection and press Resume — your progress is safely saved.',
        action: null,
        actionLabel: null,
      };
    }
    return {
      title: 'X rejected the request',
      body: msg ? `X returned: ${msg}. Try refreshing the page or running a health check in the More tab.` : 'Something unexpected happened. Try refreshing X and pressing Resume.',
      action: 'diagnostics',
      actionLabel: 'Open Health Check',
    };
  }

  // Suggest a helpful next step after a deletion run finishes.
  function suggestNextStep({ page, hadLikes, autoCleanEnabled }) {
    if (!hadLikes && page !== 'likes') {
      return { label: 'Now clean your Likes →', action: 'goal_likes' };
    }
    if (!autoCleanEnabled) {
      return { label: 'Keep it clean automatically (Auto-Clean) →', action: 'open_auto' };
    }
    return { label: 'Scan for private / regrettable posts →', action: 'open_triage' };
  }

  const api = {
    GOALS,
    getGoal,
    needsNavigationForGoal,
    describeSelection,
    describeAutoClean,
    humanizeError,
    suggestNextStep,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__XCModules = root.__XCModules || {};
  root.__XCModules.ux = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
