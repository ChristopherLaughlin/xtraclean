#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const CONTENT_PATH = path.join(ROOT, 'src', 'content.js');
const BG_PATH = path.join(ROOT, 'src', 'background.js');

// Load src/content.js inside a controlled VM exposing internals for testing.
function loadContent(overrides = {}) {
  let code = fs.readFileSync(CONTENT_PATH, 'utf8');
  code = code.replace(
    "boot().catch((e) => console.error('[XtraClean] boot error:', e));",
    `globalThis.__XC = {
      VERSION, QUERY, FALLBACK_QUERIES, OPS,
      validateAdapter, ensureAdapter, discoverQueryIds, extractQueryId, collectBundleUrls,
      queryCandidates, activeQuery, markQueryFailed, failedQueryIds,
      detectHandle, isOwnProfilePage, scrapeArticle, liveScan,
      parseArchiveFile, importArchiveFiles, extractArchiveZip,
      buildMatcher, applyFilters, runQueue, clearBookmarks, wipeUsers,
      dmScanAll, dmDeleteSelected, applyPreset, triageDeleteSelected,
      loadPersisted, persist, clearPersisted, compactItemsForStorage,
      recordDeletedKey, saveDeletedKeys, clearDeletedKeys,
      interpret, deleteOne, itemKey, itemUrl, State, Settings,
      maybeRunAutoClean,
    };`
  );

  const storage = {};
  const fetchCalls = [];
  const mockChrome = {
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (k in storage) out[k] = storage[k];
          return out;
        },
        set: async (obj) => { Object.assign(storage, obj); },
        remove: async (k) => {
          for (const key of (Array.isArray(k) ? k : [k])) delete storage[key];
        },
      },
    },
    runtime: {
      onMessage: { addListener: () => {} },
      sendMessage: () => {},
      getURL: (p) => 'chrome-extension://test/' + p,
    },
  };

  const defaultDoc = {
    cookie: 'ct0=testcsrf123; twid=u%3D999000',
    querySelector: () => null,
    querySelectorAll: () => [],
    documentElement: { appendChild: () => {} },
    createElement: () => ({
      attachShadow: () => ({ appendChild: () => {}, querySelector: () => null, querySelectorAll: () => [] }),
      classList: { add: () => {}, remove: () => {}, toggle: () => false },
      setAttribute: () => {},
      appendChild: () => {},
      style: {},
    }),
  };

  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    URL,
    Blob,
    Response,
    TextDecoder,
    TextEncoder,
    DataView,
    Uint8Array,
    AbortController,
    DecompressionStream: globalThis.DecompressionStream,
    crypto: globalThis.crypto,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    confirm: () => true,
    requestAnimationFrame: (fn) => fn(),
    location: { host: 'x.com', pathname: '/alice', assign: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    performance: { getEntriesByType: () => [] },
    chrome: mockChrome,
    document: defaultDoc,
    window: { innerHeight: 800, scrollBy: () => {}, scrollTo: () => {}, addEventListener: () => {} },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      if (overrides.fetch) return overrides.fetch(url, opts);
      return { ok: false, status: 404, headers: new Map(), json: async () => ({}), text: async () => '' };
    },
    ...overrides,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(code, sandbox);
  return { xc: sandbox.__XC, storage, fetchCalls, sandbox };
}

function makeZip(entries, { zip64 = false } = {}) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const { name, content, deflate = true } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.from(content, 'utf8');
    const compBuf = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(compBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compBuf);

    let extra = Buffer.alloc(0);
    let cdComp = compBuf.length;
    let cdUncomp = rawBuf.length;
    let cdLho = offset;
    if (zip64) {
      cdComp = 0xffffffff;
      cdUncomp = 0xffffffff;
      cdLho = 0xffffffff;
      extra = Buffer.alloc(28);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(rawBuf.length), 4);
      extra.writeBigUInt64LE(BigInt(compBuf.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(cdComp, 20);
    cd.writeUInt32LE(cdUncomp, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(extra.length, 30);
    cd.writeUInt32LE(cdLho, 42);
    cdParts.push(cd, nameBuf, extra);

    offset += lh.length + nameBuf.length + compBuf.length;
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(cdParts);
  const parts = [...localParts, cdBuf];

  if (zip64) {
    const z64Off = cdOffset + cdBuf.length;
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(BigInt(44), 4);
    z64.writeBigUInt64LE(BigInt(entries.length), 24);
    z64.writeBigUInt64LE(BigInt(entries.length), 32);
    z64.writeBigUInt64LE(BigInt(cdBuf.length), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);

    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(z64Off), 8);
    loc.writeUInt32LE(1, 16);

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    parts.push(z64, loc, eocd);
  } else {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    parts.push(eocd);
  }
  return Buffer.concat(parts);
}

function makeStreamingFile(name, buf) {
  return {
    name,
    size: buf.length,
    arrayBuffer: async () => { throw new Error('Should NOT read entire ZIP into memory'); },
    slice: (start, end) => ({
      arrayBuffer: async () => {
        const sub = buf.subarray(start, end);
        return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
      },
    }),
  };
}

async function main() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed++;
    console.log('✓', name);
  }

  await test('manifest.json and docs/adapter.json are valid and versions match', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const adapter = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'adapter.json'), 'utf8'));
    const { xc } = loadContent();
    assert.strictEqual(manifest.version, xc.VERSION);
    assert(xc.validateAdapter(adapter), 'docs/adapter.json must pass validateAdapter');
  });

  await test('validateAdapter accepts valid config and rejects malformed values', async () => {
    const { xc } = loadContent();
    const ok = xc.validateAdapter({
      bearer: 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      queries: { DeleteTweet: 'VaenaVgh5q5ih7kvyVjgtg', UnknownOp: 'abc12345' },
    });
    assert.strictEqual(ok.queries.DeleteTweet, 'VaenaVgh5q5ih7kvyVjgtg');
    assert.strictEqual(ok.queries.UnknownOp, undefined);
    assert(ok.bearer.startsWith('Bearer AAAA'));

    assert.strictEqual(xc.validateAdapter({ queries: { DeleteTweet: '../evil' } }), null);
    assert.strictEqual(xc.validateAdapter({ bearer: 'bad token with spaces' }), null);
    assert.strictEqual(xc.validateAdapter(['not', 'object']), null);
  });

  await test('discoverQueryIds handles legacy Webpack and modern x-web Relay ConcreteRequest chunks', async () => {
    const bundles = {
      'https://abs.twimg.com/responsive-web/client-web/api.111.js':
        `{queryId:"LiveDel123456",operationName:"DeleteTweet"},{operationName:'UnfavoriteTweet', queryId: 'LiveFav123456'}`,
      'https://abs.twimg.com/x-web/x-web/assets/mutations-999.js':
        `params:{id:\`RelayRt123456\`,metadata:{},name:\`DeleteRetweet\`,operationKind:\`mutation\`};params:{id:\`RelayBm12345678\`,metadata:{},name:\`BookmarksAllDelete\`,operationKind:\`mutation\`}`,
    };
    const { xc } = loadContent({
      document: {
        cookie: 'ct0=abc',
        querySelector: () => null,
        querySelectorAll: (sel) =>
          sel === 'script[src]' ? [{ src: 'https://abs.twimg.com/responsive-web/client-web/api.111.js' }] : [],
      },
      performance: {
        getEntriesByType: () => [{ name: 'https://abs.twimg.com/x-web/x-web/assets/mutations-999.js' }],
      },
      fetch: async (url) => ({
        ok: true, status: 200, text: async () => bundles[url] || '', json: async () => ({}), headers: new Map(),
      }),
    });
    const res = await xc.discoverQueryIds(true);
    assert.strictEqual(res._discovered.DeleteTweet, 'LiveDel123456');
    assert.strictEqual(res._discovered.UnfavoriteTweet, 'LiveFav123456');
    assert.strictEqual(res._discovered.DeleteRetweet, 'RelayRt123456');
    assert.strictEqual(res._discovered.BookmarksAllDelete, 'RelayBm12345678');
  });

  await test('interpret() classifies 404 & PersistedQueryNotFound as stale (not auth or gone)', async () => {
    const { xc } = loadContent();
    const r404 = await xc.interpret({ ok: false, status: 404, headers: new Map(), json: async () => ({ errors: [{ message: 'Not found' }] }) }, 'DeleteTweet');
    assert.strictEqual(r404.state, 'stale');

    const rPq = await xc.interpret({ ok: true, status: 200, headers: new Map(), json: async () => ({ errors: [{ message: 'PersistedQueryNotFound' }] }) }, 'DeleteTweet');
    assert.strictEqual(rPq.state, 'stale');

    const rAuth = await xc.interpret({ ok: false, status: 403, headers: new Map(), json: async () => ({}) }, 'DeleteTweet');
    assert.strictEqual(rAuth.state, 'auth');

    const rGone = await xc.interpret({ ok: true, status: 200, headers: new Map(), json: async () => ({ errors: [{ code: 144, message: 'No status found' }] }) }, 'DeleteTweet');
    assert.strictEqual(rGone.state, 'gone');
  });

  await test('runQueue self-heals on 404, clears storage cleanly, and records deletedKeys', async () => {
    const seenUrls = [];
    const { xc, storage } = loadContent({
      fetch: async (url) => {
        seenUrls.push(url);
        if (url.includes('VaenaVgh5q5ih7kvyVjgtg/DeleteTweet')) {
          return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
        }
        if (url.includes('nxpZCY2K-I6QoFHAHeojFQ/DeleteTweet')) {
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { delete_tweet: { tweet_results: {} } } }) };
        }
        return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
      },
    });
    xc.Settings.delayMs = 5;
    xc.State.items = [{ id: '111', kind: 'tweet', type: 'post', text: 'hello', action: 'delete' }];
    xc.State.queue = ['tweet:111'];
    await xc.runQueue(false);

    assert.strictEqual(xc.State.progress.done, 1);
    assert.strictEqual(xc.State.progress.failed, 0);
    assert(seenUrls.some((u) => u.includes('nxpZCY2K-I6QoFHAHeojFQ/DeleteTweet')));
    assert.strictEqual(storage.xtraclean_state_v2, undefined);
    assert(xc.State.deletedKeys.has('tweet:111'));
  });

  await test('clearBookmarks self-heals across fallback query IDs on 404', async () => {
    const { xc } = loadContent({
      fetch: async (url) => {
        if (url.includes('Wlmlj2-xzyS1GN3a6cj-mQ/BookmarksAllDelete')) {
          return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
        }
        if (url.includes('skiACZKC1GDYli-M8RzEPQ/BookmarksAllDelete')) {
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ data: { bookmark_all_delete: 'Done' } }) };
        }
        return { ok: false, status: 404, headers: new Map(), json: async () => ({}) };
      },
    });
    xc.State.footprint = {};
    await xc.clearBookmarks();
    assert.strictEqual(xc.State.footprint.bookmarks, 'all cleared');
  });

  await test('detectHandle uses AppTabBar_Profile_Link on collapsed sidebar & rejects reserved routes', async () => {
    const { xc } = loadContent({
      location: { host: 'x.com', pathname: '/bookmarks' },
      document: {
        cookie: 'ct0=abc',
        querySelector: (sel) =>
          sel === 'a[data-testid="AppTabBar_Profile_Link"]' ? { getAttribute: () => '/realuser' } : null,
        querySelectorAll: () => [],
      },
    });
    assert.strictEqual(xc.detectHandle(), 'realuser');

    const { xc: xc2 } = loadContent({
      location: { host: 'x.com', pathname: '/bookmarks' },
      document: { cookie: 'ct0=abc', querySelector: () => null, querySelectorAll: () => [] },
    });
    assert.strictEqual(xc2.detectHandle(), null);
  });

  await test('scrapeArticle detects non-English reposts and ignores "Replying to" inside tweet body', async () => {
    const { xc } = loadContent({ location: { host: 'x.com', pathname: '/alice' } });

    // Non-English repost of someone else's post (active unretweet button)
    const repostEl = {
      textContent: 'Vous avez republié @bob hello world',
      querySelector: (sel) => {
        if (sel === 'time[datetime]') return { getAttribute: () => '2025-01-01T00:00:00Z', closest: () => ({ getAttribute: () => '/bob/status/555' }) };
        if (sel === '[data-testid="tweetText"]') return { textContent: 'hello world' };
        if (sel === '[data-testid="socialContext"]') return { textContent: 'Vous avez republié' };
        if (sel === '[data-testid="unretweet"]') return { textContent: '12' };
        if (sel === '[data-testid="like"], [data-testid="unlike"]') return { textContent: '1.2K' };
        return null;
      },
      querySelectorAll: () => [{ textContent: 'hello world' }],
    };
    const rp = xc.scrapeArticle(repostEl, 'tweet', 'alice');
    assert.strictEqual(rp.type, 'repost');
    assert.strictEqual(rp.action, 'unretweet');
    assert.strictEqual(rp.likes, 1200);

    // Normal post whose body happens to say "Replying to emails all day"
    const postEl = {
      textContent: 'Alice @alice · 2h Replying to emails all day',
      querySelector: (sel) => {
        if (sel === 'time[datetime]') return { getAttribute: () => '2025-01-02T00:00:00Z', closest: () => ({ getAttribute: () => '/alice/status/556' }) };
        if (sel === '[data-testid="tweetText"]') return { textContent: 'Replying to emails all day' };
        return null;
      },
      querySelectorAll: () => [{ textContent: 'Replying to emails all day' }],
    };
    const p = xc.scrapeArticle(postEl, 'tweet', 'alice');
    assert.strictEqual(p.type, 'post');
    assert.strictEqual(p.action, 'delete');
  });

  await test('extractArchiveZip handles standard ZIP and ZIP64 via slice() + skips already-deleted items', async () => {
    const tweetsJs = 'window.YTD.tweets.part0 = [{"tweet":{"id_str":"100","full_text":"first","created_at":"Mon Jan 01 12:00:00 +0000 2024"}},{"tweet":{"id_str":"101","full_text":"second","created_at":"invalid-date"}}];';
    const likeJs = 'window.YTD.like.part0 = [{"like":{"tweetId":"100","fullText":"liked own tweet"}}];';

    for (const zip64 of [false, true]) {
      const zipBuf = makeZip([
        { name: 'data/tweets.js', content: tweetsJs, deflate: true },
        { name: 'data/like.js', content: likeJs, deflate: false },
        { name: 'data/ignored_media.mp4', content: 'binarydata', deflate: false },
      ], { zip64 });

      const { xc } = loadContent();
      xc.recordDeletedKey('tweet:101');
      const file = makeStreamingFile(zip64 ? 'archive-z64.zip' : 'archive.zip', zipBuf);
      await xc.importArchiveFiles([file]);

      const keys = Array.from(xc.State.items.map(xc.itemKey)).sort();
      assert.deepStrictEqual(keys, ['like:100', 'tweet:100']);
    }
  });

  await test('buildMatcher excludes undated items when a date filter is set', async () => {
    const { xc } = loadContent();
    const match = xc.buildMatcher({
      ...xc.Settings,
      dateTo: '2025-01-01',
      deleteLikes: true,
      deleteTweets: true,
    });
    assert.strictEqual(match({ id: '1', kind: 'like', type: 'post', time: null, text: 'hi', likes: 0 }), false);
    assert.strictEqual(match({ id: '2', kind: 'tweet', type: 'post', time: '2024-06-01T00:00:00Z', text: 'old', likes: 0 }), true);
    assert.strictEqual(match({ id: '3', kind: 'tweet', type: 'post', time: '2026-06-01T00:00:00Z', text: 'new', likes: 0 }), false);
  });

  await test('dmDeleteSelected & wipeUsers retry the exact same item after HTTP 429', async () => {
    let fakeNow = Date.now();
    const FakeDate = class extends Date {
      constructor(...a) { super(...(a.length ? a : [fakeNow])); }
      static now() { return fakeNow; }
    };
    const fastTimeout = (fn, ms = 0) => { fakeNow += ms; fn(); return 0; };

    let dmAttempts = 0;
    const deletedDmIds = [];
    const { xc } = loadContent({
      Date: FakeDate,
      setTimeout: fastTimeout,
      fetch: async (url) => {
        if (url.includes('/dm/conversation/')) {
          const id = url.match(/conversation\/([^/]+)/)[1];
          dmAttempts++;
          if (id === 'c1' && dmAttempts === 1) return { ok: false, status: 429, headers: { get: () => '1' } };
          deletedDmIds.push(id);
          return { ok: true, status: 200, headers: { get: () => null } };
        }
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
      },
    });
    xc.State.dmConvs = [{ id: 'c1', label: '@a' }, { id: 'c2', label: '@b' }];
    xc.State.dmSelected = new Set(['c1', 'c2']);
    await xc.dmDeleteSelected();
    assert.deepStrictEqual(deletedDmIds, ['c1', 'c2']);
    assert.strictEqual(xc.State.status, 'idle');

    let muteAttempts = 0;
    const unmuted = [];
    const { xc: xc2 } = loadContent({
      Date: FakeDate,
      setTimeout: fastTimeout,
      fetch: async (url) => {
        if (url.includes('mutes/users/ids.json')) {
          return { ok: true, status: 200, json: async () => ({ ids: ['u1', 'u2'], next_cursor_str: '0' }), headers: { get: () => null } };
        }
        if (url.includes('mutes/users/destroy.json')) {
          const id = url.split('user_id=')[1];
          muteAttempts++;
          if (id === 'u1' && muteAttempts === 1) return { ok: false, status: 429, headers: { get: () => '1' } };
          unmuted.push(id);
          return { ok: true, status: 200, headers: { get: () => null } };
        }
        return { ok: false, status: 404, headers: { get: () => null } };
      },
    });
    xc2.State.footprint = {};
    await xc2.wipeUsers('mutes/users', 'mutes');
    assert.deepStrictEqual(unmuted, ['u1', 'u2']);
    assert.strictEqual(xc2.State.footprint.mutes, 2);
    assert.strictEqual(xc2.State.status, 'idle');
  });

  await test('dmScanAll scans both trusted and untrusted inbox timelines', async () => {
    let fakeNow = Date.now();
    const FakeDate = class extends Date {
      constructor(...a) { super(...(a.length ? a : [fakeNow])); }
      static now() { return fakeNow; }
    };
    const { xc } = loadContent({
      Date: FakeDate,
      setTimeout: (fn, ms = 0) => { fakeNow += ms; fn(); return 0; },
      fetch: async (url) => {
        if (url.includes('inbox_initial_state.json')) {
          return {
            ok: true, status: 200,
            json: async () => ({
              inbox_initial_state: {
                users: { '1': { id_str: '1', screen_name: 'friend' } },
                conversations: { c1: { conversation_id: 'c1', participants: [{ user_id: '1' }] } },
                inbox_timelines: {
                  trusted: { status: 'AT_END' },
                  untrusted: { status: 'HAS_MORE', min_entry_id: '99' },
                },
              },
            }),
          };
        }
        if (url.includes('inbox_timeline/untrusted.json')) {
          return {
            ok: true, status: 200,
            json: async () => ({
              inbox_timeline: {
                users: { '2': { id_str: '2', screen_name: 'stranger' } },
                conversations: { c2: { conversation_id: 'c2', participants: [{ user_id: '2' }] } },
                status: 'AT_END',
              },
            }),
          };
        }
        return { ok: false, status: 404 };
      },
    });
    const convs = await xc.dmScanAll();
    assert.deepStrictEqual(Array.from(convs.map((c) => c.id)).sort(), ['c1', 'c2']);
  });

  await test('triageDeleteSelected does not mutate queue if user cancels confirm', async () => {
    const { xc } = loadContent({ confirm: () => false });
    xc.State.items = [{ id: '1', kind: 'tweet', type: 'post', text: 'bad' }];
    xc.State.queue = ['tweet:existing'];
    xc.State.triage = { results: [], sel: new Set(['1']), threshold: 40 };
    xc.triageDeleteSelected();
    assert.deepStrictEqual(Array.from(xc.State.queue), ['tweet:existing']);
  });

  await test('compactItemsForStorage strips heavy text for 5000+ item queues', async () => {
    const { xc } = loadContent();
    const items = [];
    const queue = [];
    for (let i = 0; i < 5000; i++) {
      items.push({ id: String(i), kind: 'tweet', type: 'post', text: 'x'.repeat(280), action: 'delete' });
      queue.push('tweet:' + i);
    }
    const compact = xc.compactItemsForStorage(items, queue);
    assert.strictEqual(compact.length, 5000);
    assert.strictEqual(compact[0].text, undefined);
    assert.strictEqual(compact[0].id, '0');
  });

  await test('background.js sets xtraclean_autoclean_pending when all open tabs reject sendMessage', async () => {
    const bgCode = fs.readFileSync(BG_PATH, 'utf8');
    const bgStorage = { xtraclean_settings_v1: { autoClean: { enabled: true } } };
    let onAlarmCb = null;
    const sandbox = {
      chrome: {
        runtime: { onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} }, onMessage: { addListener: () => {} }, getURL: (p) => p },
        alarms: { create: () => {}, onAlarm: { addListener: (cb) => { onAlarmCb = cb; } } },
        storage: {
          local: {
            get: async (k) => ({ [k]: bgStorage[k] }),
            set: async (obj) => Object.assign(bgStorage, obj),
          },
        },
        tabs: {
          query: async () => [{ id: 42 }],
          sendMessage: async () => { throw new Error('Receiving end does not exist'); },
        },
        notifications: { create: () => {} },
      },
    };
    vm.runInNewContext(bgCode, sandbox);
    await onAlarmCb({ name: 'xtraclean-autoclean' });
    assert.strictEqual(bgStorage.xtraclean_autoclean_pending, true);
  });

  console.log(`\nALL ${passed} TESTS PASSED!`);
}

main().catch((err) => { console.error(err); process.exit(1); });
