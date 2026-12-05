#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const CORE_FILES = ['zip.js', 'filters.js', 'triage.js', 'export.js', 'xapi.js', 'ux.js'];
const CONTENT_PATH = path.join(ROOT, 'src', 'content.js');
const BG_PATH = path.join(ROOT, 'src', 'background.js');

const ZipMod = require(path.join(ROOT, 'src', 'core', 'zip.js'));
const FiltersMod = require(path.join(ROOT, 'src', 'core', 'filters.js'));
const TriageMod = require(path.join(ROOT, 'src', 'core', 'triage.js'));
const ExportMod = require(path.join(ROOT, 'src', 'core', 'export.js'));
const XApiMod = require(path.join(ROOT, 'src', 'core', 'xapi.js'));
const UxMod = require(path.join(ROOT, 'src', 'core', 'ux.js'));

// Load all content_scripts (core modules + src/content.js) inside a clean VM.
function loadExtension(overrides = {}) {
  const storage = {};
  const fetchCalls = [];
  const sentMessages = [];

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
      sendMessage: (m) => { sentMessages.push(m); },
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

  const ctx = vm.createContext(sandbox);
  for (const f of CORE_FILES) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'core', f), 'utf8'), ctx);
  }
  let contentCode = fs.readFileSync(CONTENT_PATH, 'utf8');
  contentCode = contentCode.replace(
    "boot().catch((e) => console.error('[XtraClean] boot error:', e));",
    `globalThis.__XC = {
      VERSION, api, detectHandle, isOwnProfilePage, pageContext, scrapeArticle, liveScan,
      importArchiveFiles, applyFilters, protectSingleItem, runQueue, clearBookmarks, wipeUsers,
      dmScanAll, dmDeleteSelected, startGoal, goToStep, triageDeleteSelected, runTriage, runDiagnostics,
      loadPersisted, persist, clearPersisted, compactItemsForStorage,
      recordDeletedKey, saveDeletedKeys, clearDeletedKeys,
      itemKey, State, Settings, maybeRunAutoClean,
    };`
  );
  vm.runInContext(contentCode, ctx);
  return { xc: sandbox.__XC, storage, fetchCalls, sentMessages, sandbox };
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

  // --- Manifest & Config ---
  await test('manifest.json lists all core modules before content.js and version matches', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    const adapter = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'adapter.json'), 'utf8'));
    const { xc } = loadExtension();
    assert.strictEqual(manifest.version, xc.VERSION);
    assert.deepStrictEqual(manifest.content_scripts[0].js, [
      'src/core/zip.js',
      'src/core/filters.js',
      'src/core/triage.js',
      'src/core/export.js',
      'src/core/xapi.js',
      'src/core/ux.js',
      'src/content.js',
    ]);
    assert(XApiMod.validateAdapter(adapter), 'docs/adapter.json must pass validation');
  });

  // --- Core: xapi.js ---
  await test('xapi.validateAdapter accepts valid config and rejects malformed inputs', async () => {
    const ok = XApiMod.validateAdapter({
      bearer: 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      queries: { DeleteTweet: 'VaenaVgh5q5ih7kvyVjgtg', UnknownOp: 'abc12345' },
    });
    assert.strictEqual(ok.queries.DeleteTweet, 'VaenaVgh5q5ih7kvyVjgtg');
    assert.strictEqual(ok.queries.UnknownOp, undefined);
    assert(ok.bearer.startsWith('Bearer AAAA'));

    assert.strictEqual(XApiMod.validateAdapter({ queries: { DeleteTweet: '../evil' } }), null);
    assert.strictEqual(XApiMod.validateAdapter({ bearer: 'bad token with spaces' }), null);
    assert.strictEqual(XApiMod.validateAdapter(['array']), null);
  });

  await test('xapi.extractQueryId parses Webpack AND modern x-web Relay ConcreteRequest safely', async () => {
    const bundle =
      `{queryId:"LiveDel123456",operationName:"DeleteTweet"},` +
      `{operationName:'UnfavoriteTweet', queryId: 'LiveFav123456'},` +
      `params:{id:\`RelayRt123456\`,metadata:{},name:\`DeleteRetweet\`,operationKind:\`mutation\`};` +
      `params:{id:\`RelayBm12345678\`,metadata:{},name:\`BookmarksAllDelete\`,operationKind:\`mutation\`}`;
    assert.strictEqual(XApiMod.extractQueryId(bundle, 'DeleteTweet'), 'LiveDel123456');
    assert.strictEqual(XApiMod.extractQueryId(bundle, 'UnfavoriteTweet'), 'LiveFav123456');
    assert.strictEqual(XApiMod.extractQueryId(bundle, 'DeleteRetweet'), 'RelayRt123456');
    assert.strictEqual(XApiMod.extractQueryId(bundle, 'BookmarksAllDelete'), 'RelayBm12345678');
  });

  await test('xapi proactive rate-limit tracking reads x-rate-limit-remaining and pauses before 429', async () => {
    const futureReset = Math.floor(Date.now() / 1000) + 120;
    const headers = new Map([
      ['x-rate-limit-limit', '50'],
      ['x-rate-limit-remaining', '1'],
      ['x-rate-limit-reset', String(futureReset)],
    ]);
    const client = XApiMod.createClient({
      doc: { cookie: 'ct0=abc; twid=u%3D12345' },
      loc: { host: 'x.com' },
      fetchFn: async () => ({
        ok: true, status: 200, headers,
        json: async () => ({ data: { delete_tweet: { tweet_results: {} } } }),
      }),
    });
    const res = await client.deleteOne({ id: '99', kind: 'tweet', action: 'delete' });
    assert.strictEqual(res.state, 'ok');
    assert.strictEqual(client.rateState.DeleteTweet.remaining, 1);
    assert.strictEqual(client.proactivePauseUntil('DeleteTweet'), futureReset + 2);

    // When remaining is 5 (tight quota), suggestedPacingMs stretches delay smoothly
    client.rateState.DeleteTweet.remaining = 5;
    assert(client.suggestedPacingMs('DeleteTweet', 1000) > 1000);
  });

  await test('xapi.interpret classifies 404 & PersistedQueryNotFound as stale (not auth/gone)', async () => {
    const client = XApiMod.createClient({ doc: { cookie: 'ct0=abc' }, loc: { host: 'x.com' } });
    const r404 = await client.interpret({ ok: false, status: 404, headers: new Map(), json: async () => ({ errors: [{ message: 'Not found' }] }) }, 'DeleteTweet');
    assert.strictEqual(r404.state, 'stale');
    const rPq = await client.interpret({ ok: true, status: 200, headers: new Map(), json: async () => ({ errors: [{ message: 'PersistedQueryNotFound' }] }) }, 'DeleteTweet');
    assert.strictEqual(rPq.state, 'stale');
    const rAuth = await client.interpret({ ok: false, status: 403, headers: new Map(), json: async () => ({}) }, 'DeleteTweet');
    assert.strictEqual(rAuth.state, 'auth');
    const rGone = await client.interpret({ ok: true, status: 200, headers: new Map(), json: async () => ({ errors: [{ code: 144, message: 'No status found' }] }) }, 'DeleteTweet');
    assert.strictEqual(rGone.state, 'gone');
  });

  // --- Core: zip.js ---
  await test('zip.extractArchiveZip reads standard ZIP & ZIP64 via slice() without loading full file', async () => {
    const tweetsJs = 'window.YTD.tweets.part0 = [{"tweet":{"id_str":"100","full_text":"first","created_at":"Mon Jan 01 12:00:00 +0000 2024"}},{"tweet":{"id_str":"101","full_text":"bad date","created_at":"not-a-date"}}];';
    const likeJs = 'window.YTD.like.part0 = [{"like":{"tweetId":"100","fullText":"liked own"}}];';
    for (const zip64 of [false, true]) {
      const buf = makeZip([
        { name: 'data/tweets.js', content: tweetsJs, deflate: true },
        { name: 'data/like.js', content: likeJs, deflate: false },
        { name: 'data/bigvideo.mp4', content: 'ignored', deflate: false },
      ], { zip64 });
      const entries = await ZipMod.extractArchiveZip(makeStreamingFile('archive.zip', buf));
      assert.strictEqual(entries.length, 2);
      const tweets = ZipMod.parseArchiveFile(entries[0].name, entries[0].text, 'alice');
      const likes = ZipMod.parseArchiveFile(entries[1].name, entries[1].text, 'alice');
      assert.strictEqual(tweets.length, 2);
      assert.strictEqual(tweets[1].time, null);
      assert.strictEqual(likes.length, 1);
      assert.strictEqual(likes[0].kind, 'like');
    }
  });

  await test('zip.parseArchiveFile re-imports XtraClean JSON backups seamlessly', async () => {
    const backup = ExportMod.buildJsonBackup('alice', [
      { id: '77', kind: 'tweet', type: 'post', text: 'saved memory', time: '2024-05-01T00:00:00Z', likes: 42 },
      { id: '88', kind: 'like', type: 'post', text: 'cool post', time: null, likes: 0 },
    ]);
    const parsed = ZipMod.parseArchiveFile('xtraclean-backup.json', backup);
    assert.strictEqual(parsed.length, 2);
    assert.strictEqual(parsed[0].id, '77');
    assert.strictEqual(parsed[0].likes, 42);
    assert.strictEqual(parsed[1].kind, 'like');
  });

  // --- Core: filters.js ---
  await test('filters.buildMatcher handles excludeKeyword, date exclusion of undated items, and protectIds', async () => {
    const match = FiltersMod.buildMatcher({
      dateTo: '2025-01-01',
      keyword: '',
      excludeKeyword: 'wedding, launch',
      deleteLikes: true,
      deleteTweets: true,
      types: { post: true, reply: true, repost: true, quote: true },
      protectIds: '999',
      protectPinned: true,
      keepAboveLikes: '50',
      mediaFilter: 'all',
    });
    assert.strictEqual(match({ id: '1', kind: 'like', type: 'post', time: null, text: 'old like', likes: 0 }), false);
    assert.strictEqual(match({ id: '2', kind: 'tweet', type: 'post', time: '2024-02-01T00:00:00Z', text: 'our wedding day', likes: 2 }), false);
    assert.strictEqual(match({ id: '999', kind: 'tweet', type: 'post', time: '2024-02-01T00:00:00Z', text: 'protected', likes: 0 }), false);
    assert.strictEqual(match({ id: '3', kind: 'tweet', type: 'post', time: '2024-02-01T00:00:00Z', text: 'viral hit', likes: 50 }), false);
    assert.strictEqual(match({ id: '4', kind: 'tweet', type: 'post', time: '2024-02-01T00:00:00Z', text: 'normal old post', likes: 3 }), true);
  });

  await test('filters.addProtectedId deduplicates and summarizes pool correctly', async () => {
    let ids = FiltersMod.addProtectedId('111, 222', '333');
    ids = FiltersMod.addProtectedId(ids, '222');
    assert.strictEqual(ids, '111, 222, 333');
    const sum = FiltersMod.summarizeItems([
      { kind: 'tweet', type: 'post' },
      { kind: 'tweet', type: 'reply' },
      { kind: 'like', type: 'post' },
    ]);
    assert.deepStrictEqual(sum, { total: 3, post: 1, reply: 1, repost: 0, quote: 0, like: 1 });
  });

  // --- Core: triage.js ---
  await test('triage.scoreItem flags Privacy/PII leaks (email, phone, API keys) with privacy category', async () => {
    const rEmail = TriageMod.scoreItem({ text: 'Reach me at alice@example.com anytime!', type: 'post', likes: 5 });
    assert(rEmail.categories.includes('privacy'));
    assert(rEmail.score >= 40);

    const rKey = TriageMod.scoreItem({ text: 'Oops pasted sk-1234567890abcdefghijklmnop', type: 'post', likes: 5 });
    assert(rKey.categories.includes('privacy'));
    assert(rKey.score >= 60);

    const rPhone = TriageMod.scoreItem({ text: 'Call me at 555-867-5309', type: 'post', likes: 5 });
    assert(rPhone.categories.includes('privacy'));

    const rClean = TriageMod.scoreItem({ text: 'Beautiful sunset over the bay today!', type: 'post', likes: 15, retweets: 2 });
    assert.strictEqual(rClean.score, 0);
  });

  // --- Core: export.js ---
  await test('export.buildCsvBackup produces UTF-8 BOM RFC-4180 CSV & HTML archive escapes safely', async () => {
    const csv = ExportMod.buildCsvBackup('alice', [
      { id: '1', kind: 'tweet', type: 'post', text: 'Hello, "world"\nline2', time: '2024-01-01T00:00:00Z', likes: 7 },
    ]);
    assert(csv.startsWith('\uFEFFid,kind,type,'));
    assert(csv.includes('"Hello, ""world""\nline2"'));

    const html = ExportMod.buildArchiveHTML('alice', [
      { id: '1', kind: 'tweet', type: 'post', text: '</script><script>alert(1)</script>', time: '2024-01-01T00:00:00Z', likes: 1 },
    ]);
    assert(!html.includes('</script><script>alert(1)</script>'));
    assert(html.includes('themeBtn'));
    assert(html.includes('dfrom'));
  });

  // --- Full Extension Integration Tests ---
  await test('Dry-run mode simulates full queue with ZERO network requests and leaves deletedKeys untouched', async () => {
    const { xc, fetchCalls } = loadExtension();
    xc.Settings.dryRun = true;
    xc.Settings.delayMs = 5;
    xc.State.items = [
      { id: '10', kind: 'tweet', type: 'post', text: 'a', action: 'delete' },
      { id: '20', kind: 'like', type: 'post', text: 'b', action: 'delete' },
    ];
    xc.State.queue = ['tweet:10', 'like:20'];
    await xc.runQueue(false);
    assert.strictEqual(fetchCalls.length, 0);
    assert.strictEqual(xc.State.progress.done, 2);
    assert.strictEqual(xc.State.deletedKeys.size, 0);
  });

  await test('runQueue self-heals on 404, clears storage cleanly, records deletedKeys & emits badge updates', async () => {
    const seenUrls = [];
    const { xc, storage, sentMessages } = loadExtension({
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
    assert(seenUrls.some((u) => u.includes('nxpZCY2K-I6QoFHAHeojFQ/DeleteTweet')));
    assert.strictEqual(storage.xtraclean_state_v2, undefined);
    assert(xc.State.deletedKeys.has('tweet:111'));
    assert(sentMessages.some((m) => m.type === 'XC_BADGE'));
  });

  await test('clearBookmarks self-heals across fallback query IDs on 404', async () => {
    const { xc } = loadExtension({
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
    await xc.clearBookmarks();
    assert.strictEqual(xc.State.footprint.bookmarks, 'all cleared');
  });

  await test('detectHandle works on collapsed sidebar & rejects reserved routes like /bookmarks', async () => {
    const { xc } = loadExtension({
      location: { host: 'x.com', pathname: '/bookmarks' },
      document: {
        cookie: 'ct0=abc',
        querySelector: (sel) =>
          sel === 'a[data-testid="AppTabBar_Profile_Link"]' ? { getAttribute: () => '/realuser' } : null,
        querySelectorAll: () => [],
      },
    });
    assert.strictEqual(xc.detectHandle(), 'realuser');

    const { xc: xc2 } = loadExtension({
      location: { host: 'x.com', pathname: '/bookmarks' },
      document: { cookie: 'ct0=abc', querySelector: () => null, querySelectorAll: () => [] },
    });
    assert.strictEqual(xc2.detectHandle(), null);
  });

  await test('scrapeArticle detects non-English reposts & avoids false reply match on tweet body', async () => {
    const { xc } = loadExtension({ location: { host: 'x.com', pathname: '/alice' } });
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

  await test('importArchiveFiles skips already-deleted keys and keeps tweet:100 + like:100 separate', async () => {
    const tweetsJs = 'window.YTD.tweets.part0 = [{"tweet":{"id_str":"100","full_text":"hi"}},{"tweet":{"id_str":"101","full_text":"gone"}}];';
    const likeJs = 'window.YTD.like.part0 = [{"like":{"tweetId":"100","fullText":"liked"}}];';
    const buf = makeZip([
      { name: 'data/tweets.js', content: tweetsJs },
      { name: 'data/like.js', content: likeJs },
    ]);
    const { xc } = loadExtension();
    xc.recordDeletedKey('tweet:101');
    await xc.importArchiveFiles([makeStreamingFile('archive.zip', buf)]);
    assert.deepStrictEqual(Array.from(xc.State.items.map(xc.itemKey)).sort(), ['like:100', 'tweet:100']);
  });

  await test('protectSingleItem adds ID to protectIds and removes item from active queue immediately', async () => {
    const { xc } = loadExtension();
    xc.State.items = [
      { id: '1', kind: 'tweet', type: 'post', text: 'keep me' },
      { id: '2', kind: 'tweet', type: 'post', text: 'delete me' },
    ];
    xc.applyFilters();
    assert.strictEqual(xc.State.queue.length, 2);
    xc.protectSingleItem('1');
    assert(xc.Settings.protectIds.includes('1'));
    assert.deepStrictEqual(Array.from(xc.State.queue), ['tweet:2']);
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
    const { xc } = loadExtension({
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
    const { xc: xc2 } = loadExtension({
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
    await xc2.wipeUsers('mutes/users', 'mutes');
    assert.deepStrictEqual(unmuted, ['u1', 'u2']);
    assert.strictEqual(xc2.State.footprint.mutes, 2);
  });

  await test('dmScanAll scans both trusted and untrusted inbox timelines', async () => {
    let fakeNow = Date.now();
    const FakeDate = class extends Date {
      constructor(...a) { super(...(a.length ? a : [fakeNow])); }
      static now() { return fakeNow; }
    };
    const { xc } = loadExtension({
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

  await test('runDiagnostics returns redacted session & endpoint report without leaking cookies', async () => {
    const { xc } = loadExtension();
    const snap = await xc.runDiagnostics(false);
    const json = JSON.stringify(snap);
    assert.strictEqual(snap.hasCt0, true);
    assert.strictEqual(snap.hasTwid, true);
    assert(!json.includes('testcsrf123'), 'Diagnostics must never expose ct0 token');
    assert(snap.endpoints.DeleteTweet.queryId.length >= 8);
  });

  await test('triageDeleteSelected does not mutate queue if user cancels confirm', async () => {
    const { xc } = loadExtension({ confirm: () => false });
    xc.State.items = [{ id: '1', kind: 'tweet', type: 'post', text: 'bad' }];
    xc.State.queue = ['tweet:existing'];
    xc.State.triage = { results: [], sel: new Set(['1']), threshold: 35, category: 'all' };
    xc.triageDeleteSelected();
    assert.deepStrictEqual(Array.from(xc.State.queue), ['tweet:existing']);
  });

  await test('compactItemsForStorage strips heavy text for 5000+ item queues', async () => {
    const { xc } = loadExtension();
    const items = [];
    const queue = [];
    for (let i = 0; i < 5000; i++) {
      items.push({ id: String(i), kind: 'tweet', type: 'post', text: 'x'.repeat(280), action: 'delete' });
      queue.push('tweet:' + i);
    }
    const compact = xc.compactItemsForStorage(items, queue);
    assert.strictEqual(compact.length, 5000);
    assert.strictEqual(compact[0].text, undefined);
  });

  await test('background.js sets pending flag on failed tab nudge and updates toolbar badge', async () => {
    const bgCode = fs.readFileSync(BG_PATH, 'utf8');
    const bgStorage = { xtraclean_settings_v1: { autoClean: { enabled: true } } };
    let onAlarmCb = null;
    let onMsgCb = null;
    const badgeCalls = [];
    const sandbox = {
      chrome: {
        runtime: {
          onInstalled: { addListener: () => {} },
          onStartup: { addListener: () => {} },
          onMessage: { addListener: (cb) => { onMsgCb = cb; } },
          getURL: (p) => p,
        },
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
        action: {
          setBadgeText: (o) => badgeCalls.push(o),
          setBadgeBackgroundColor: (o) => badgeCalls.push(o),
        },
        notifications: { create: () => {} },
      },
    };
    vm.runInNewContext(bgCode, sandbox);
    await onAlarmCb({ name: 'xtraclean-autoclean' });
    assert.strictEqual(bgStorage.xtraclean_autoclean_pending, true);
    onMsgCb({ type: 'XC_BADGE', text: '42', color: '#14b8a6' }, { tab: { id: 7 } });
    assert.strictEqual(badgeCalls[0].text, '42');
    assert.strictEqual(badgeCalls[0].tabId, 7);
  });

  // --- Core: ux.js & Guided 3-Step Flow ---
  await test('ux.needsNavigationForGoal routes users automatically from /home to the right X page', async () => {
    const empty = { total: 0, post: 0, reply: 0, repost: 0, quote: 0, like: 0 };
    assert.strictEqual(UxMod.needsNavigationForGoal(UxMod.getGoal('unlikeAll'), 'other', empty), 'likes');
    assert.strictEqual(UxMod.needsNavigationForGoal(UxMod.getGoal('unlikeAll'), 'likes', empty), null);
    assert.strictEqual(UxMod.needsNavigationForGoal(UxMod.getGoal('older30'), 'other', empty), 'replies');
    assert.strictEqual(UxMod.needsNavigationForGoal(UxMod.getGoal('triage'), 'other', empty), 'replies');
    assert.strictEqual(UxMod.needsNavigationForGoal(UxMod.getGoal('older30'), 'other', { total: 5, post: 5, reply: 0, repost: 0, quote: 0, like: 0 }), null);
  });

  await test('ux.describeSelection, describeAutoClean & humanizeError produce plain-English guidance', async () => {
    const s = UxMod.describeSelection({ total: 10, post: 6, reply: 4, repost: 0, quote: 0, like: 0 }, 15, false);
    assert(s.includes('Ready to remove 10 items (6 posts, 4 replies)'));
    assert(s.includes('Keeping 5 safe'));

    const ac = UxMod.describeAutoClean({ enabled: true, maxAgeDays: 30, posts: true, replies: true, reposts: false, likes: false, everyHours: 24, keepAboveLikes: '50' });
    assert(ac.includes('Active · Removes posts, replies older than 30 days'));
    assert(ac.includes('≥ 50 likes'));

    const eAuth = UxMod.humanizeError('auth', 'HTTP 403');
    assert.strictEqual(eAuth.action, 'reload');
    const eStale = UxMod.humanizeError('stale', 'Endpoint 404');
    assert.strictEqual(eStale.action, 'refresh_ids');
    assert.strictEqual(UxMod.suggestNextStep({ page: 'replies', hadLikes: false, autoCleanEnabled: false }).action, 'goal_likes');
  });

  await test('startGoal auto-navigates from /home to /alice/likes and stores pending goal for auto-scan', async () => {
    let navigatedTo = null;
    const { xc, storage } = loadExtension({
      location: { host: 'x.com', pathname: '/home', assign: (u) => { navigatedTo = u; } },
      document: {
        cookie: 'ct0=abc',
        querySelector: (sel) => sel === 'a[data-testid="AppTabBar_Profile_Link"]' ? { getAttribute: () => '/alice' } : null,
        querySelectorAll: () => [],
      },
    });
    await xc.startGoal('unlikeAll');
    assert.strictEqual(navigatedTo, 'https://x.com/alice/likes');
    assert.strictEqual(storage.xc_pending_goal, 'unlikeAll');
    assert.strictEqual(storage.xc_open_on_load, true);
  });

  await test('startGoal jumps straight to Step 2 Review when items are already loaded', async () => {
    const { xc } = loadExtension();
    xc.State.items = [
      { id: '1', kind: 'tweet', type: 'post', text: 'old', time: '2020-01-01T00:00:00Z', likes: 0 },
    ];
    await xc.startGoal('older30');
    assert.strictEqual(xc.State.step, 2);
    assert.strictEqual(xc.State.queue.length, 1);
  });

  console.log(`\nALL ${passed} TESTS PASSED!`);
}

main().catch((err) => { console.error(err); process.exit(1); });
