/* ============================================================================
 * XtraClean — Local exporters: JSON backup, CSV spreadsheet, offline HTML
 * archive (searchable, paginated, light/dark), and session wipe report.
 * ========================================================================== */
((root) => {
  'use strict';

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function itemUrl(i, fallbackHandle = null) {
    const rawHandle = i.author || (i.kind === 'tweet' && i.action !== 'unretweet' ? fallbackHandle : null);
    const cleanId = encodeURIComponent(String(i.id || ''));
    const cleanHandle = rawHandle ? String(rawHandle).replace(/^@/, '') : '';
    if (cleanHandle && /^[A-Za-z0-9_]{1,30}$/.test(cleanHandle)) {
      return `https://x.com/${encodeURIComponent(cleanHandle)}/status/${cleanId}`;
    }
    return `https://x.com/i/status/${cleanId}`;
  }

  function buildJsonBackup(handle, items) {
    return JSON.stringify(
      {
        app: 'XtraClean',
        version: 2,
        exportedAt: new Date().toISOString(),
        handle: handle || null,
        count: items.length,
        items: items.map((i) => ({
          id: i.id,
          kind: i.kind,
          type: i.type,
          date: i.time || null,
          author: i.author || null,
          text: i.text || '',
          likes: i.likes || 0,
          retweets: i.retweets || 0,
          replies: i.replies || 0,
          media: !!i.media,
          pinned: !!i.pinned,
          action: i.action || 'delete',
          url: itemUrl(i, handle),
        })),
      },
      null,
      2
    );
  }

  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR) and quote per RFC 4180.
  function csvCell(v) {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildCsvBackup(handle, items) {
    const header = ['id', 'kind', 'type', 'date', 'author', 'likes', 'retweets', 'replies', 'media', 'url', 'text'];
    const lines = [header.join(',')];
    for (const i of items) {
      lines.push(
        [
          i.id,
          i.kind || 'tweet',
          i.type || 'post',
          i.time || '',
          i.author || (i.kind === 'tweet' ? handle || '' : ''),
          i.likes || 0,
          i.retweets || 0,
          i.replies || 0,
          i.media ? 'yes' : 'no',
          itemUrl(i, handle),
          i.text || '',
        ]
          .map(csvCell)
          .join(',')
      );
    }
    // Prepend UTF-8 BOM so Excel opens emojis & non-ASCII cleanly.
    return '\uFEFF' + lines.join('\r\n');
  }

  const ARCHIVE_CSS = `
    :root{color-scheme:dark;--bg:#0a0e15;--card:#0d1117;--line:#232a36;--text:#e6edf3;--muted:#9aa6b6;--chip:#1b2230;--accent:#2dd4bf}
    body.light{color-scheme:light;--bg:#f6f8fa;--card:#ffffff;--line:#d8dee4;--text:#1f2328;--muted:#57606a;--chip:#eaeef2;--accent:#0f766e}
    *{box-sizing:border-box;margin:0}
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text);line-height:1.55}
    header{padding:28px 24px 12px;max-width:860px;margin:0 auto;display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap}
    header h1{font-size:26px}header p{color:var(--muted);font-size:13px;margin-top:4px}
    .theme-btn{margin-left:auto;background:var(--card);border:1px solid var(--line);color:var(--text);border-radius:9px;padding:7px 12px;font-size:12px;cursor:pointer}
    .stats{max-width:860px;margin:0 auto;padding:0 24px 12px;display:flex;gap:8px;flex-wrap:wrap}
    .pill{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:4px 11px;font-size:12px;color:var(--muted)}
    .pill b{color:var(--text)}
    .bar{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:12px 24px;display:flex;gap:8px;flex-wrap:wrap;max-width:860px;margin:0 auto;z-index:2}
    .bar input,.bar select{background:var(--card);border:1px solid var(--line);color:var(--text);border-radius:9px;padding:8px 10px;font-size:13px}
    .bar input[type=search]{flex:1;min-width:180px}
    button:focus-visible,input:focus-visible,select:focus-visible,a:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
    #wrap{max-width:860px;margin:0 auto;padding:14px 24px 60px}
    #count{color:var(--muted);font-size:12px;margin:6px 2px 12px}
    .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:13px 15px;margin-bottom:10px}
    .card .m{display:flex;gap:10px;align-items:center;font-size:11.5px;color:var(--muted);margin-bottom:6px;flex-wrap:wrap}
    .card .tag{background:var(--chip);border-radius:10px;padding:2px 8px;color:var(--text);text-transform:capitalize;font-weight:600}
    .card .au{color:var(--text);font-weight:600}
    .card .lk{color:var(--accent)}.card a{margin-left:auto;color:var(--accent);text-decoration:none}
    .card .tx{white-space:pre-wrap;word-wrap:break-word;font-size:14px}
    .more-btn{display:block;width:100%;margin-top:12px;padding:11px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--text);font-weight:600;cursor:pointer}
  `;

  // Embedded verbatim via .toString() — keep ES5-clean with no template literals.
  function ARCHIVE_VIEWER() {
    var dataEl = document.getElementById('data');
    var data = JSON.parse(dataEl.textContent);
    var exportedIso = dataEl.getAttribute('data-exported');
    var exportedLabel = exportedIso ? new Date(exportedIso).toLocaleString() : 'offline';
    var list = document.getElementById('list');
    var q = document.getElementById('q');
    var sort = document.getElementById('sort');
    var ft = document.getElementById('ftype');
    var dFrom = document.getElementById('dfrom');
    var dTo = document.getElementById('dto');
    var stats = document.getElementById('stats');
    var themeBtn = document.getElementById('themeBtn');
    var pageSize = 250;
    var limit = pageSize;
    var currentRows = [];
    var timer = null;

    var cnt = { post: 0, reply: 0, repost: 0, quote: 0, like: 0 };
    for (var i = 0; i < data.length; i++) {
      var x = data[i];
      x._ts = x.date ? new Date(x.date).getTime() : 0;
      if (isNaN(x._ts)) x._ts = 0;
      x._low = ((x.text || '') + ' ' + (x.author || '')).toLowerCase();
      if (x.kind === 'like') cnt.like++;
      else if (Object.prototype.hasOwnProperty.call(cnt, x.type)) cnt[x.type]++;
      else cnt.post++;
    }

    document.getElementById('meta').textContent = data.length.toLocaleString() + ' items · exported ' + exportedLabel + ' · 100% offline';
    stats.innerHTML =
      '<span class="pill"><b>' + cnt.post.toLocaleString() + '</b> posts</span>' +
      '<span class="pill"><b>' + cnt.reply.toLocaleString() + '</b> replies</span>' +
      '<span class="pill"><b>' + cnt.repost.toLocaleString() + '</b> reposts</span>' +
      '<span class="pill"><b>' + cnt.quote.toLocaleString() + '</b> quotes</span>' +
      '<span class="pill"><b>' + cnt.like.toLocaleString() + '</b> likes</span>';

    function esc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    function renderSlice() {
      var shown = currentRows.slice(0, limit);
      var html = shown
        .map(function (d) {
          var dt = d._ts ? new Date(d._ts).toLocaleDateString() : '—';
          var tag = d.kind === 'like' ? '♥ like' : d.type;
          return (
            '<article class="card"><div class="m"><span class="tag">' + esc(tag) + '</span>' +
            (d.author ? '<span class="au">@' + esc(d.author) + '</span>' : '') +
            '<span class="dt">' + esc(dt) + '</span>' +
            (d.likes ? '<span class="lk">♥ ' + esc(String(d.likes)) + '</span>' : '') +
            '<a href="' + esc(d.url) + '" target="_blank" rel="noopener">open ↗</a></div>' +
            '<div class="tx">' + esc(d.text || '(no text)') + '</div></article>'
          );
        })
        .join('');
      if (currentRows.length > limit) {
        html += '<button type="button" class="more-btn" id="loadMore">Show more (' + (currentRows.length - limit).toLocaleString() + ' remaining)</button>';
      }
      list.innerHTML = html || '<p style="color:var(--muted);text-align:center;padding:24px;">No items match your search.</p>';
      var btn = document.getElementById('loadMore');
      if (btn) btn.onclick = function () { limit += pageSize; renderSlice(); };
    }
    function render() {
      limit = pageSize;
      var term = q.value.trim().toLowerCase();
      var tf = ft.value;
      var fromTs = dFrom.value ? new Date(dFrom.value + 'T00:00:00').getTime() : null;
      var toTs = dTo.value ? new Date(dTo.value + 'T23:59:59.999').getTime() : null;
      currentRows = data.filter(function (d) {
        if (term && d._low.indexOf(term) < 0) return false;
        if (tf !== 'all' && (tf === 'like' ? d.kind !== 'like' : d.kind === 'like' || d.type !== tf)) return false;
        if (fromTs != null || toTs != null) {
          if (!d._ts) return false;
          if (fromTs != null && d._ts < fromTs) return false;
          if (toTs != null && d._ts > toTs) return false;
        }
        return true;
      });
      var mode = sort.value;
      currentRows.sort(function (a, b) {
        if (mode === 'likes') return (b.likes || 0) - (a.likes || 0);
        return mode === 'old' ? a._ts - b._ts : b._ts - a._ts;
      });
      document.getElementById('count').textContent = currentRows.length.toLocaleString() + ' matching item(s)';
      renderSlice();
    }
    function scheduleRender() {
      clearTimeout(timer);
      timer = setTimeout(render, 150);
    }
    themeBtn.onclick = function () {
      var light = document.body.classList.toggle('light');
      themeBtn.textContent = light ? '🌙 Dark' : '☀️ Light';
    };
    q.addEventListener('input', scheduleRender);
    sort.addEventListener('change', render);
    ft.addEventListener('change', render);
    dFrom.addEventListener('change', render);
    dTo.addEventListener('change', render);
    render();
  }

  function buildArchiveHTML(handle, items) {
    const cleanHandle = handle || 'you';
    const exportedAt = new Date().toISOString();
    const data = items.map((i) => ({
      id: i.id,
      kind: i.kind,
      type: i.type,
      author: i.author || (i.kind === 'tweet' ? handle || null : null),
      date: i.time || null,
      text: i.text || '',
      likes: i.likes || 0,
      rt: i.retweets || 0,
      url: itemUrl(i, handle),
    }));
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    const h = escapeHtml('@' + cleanHandle);
    return (
      '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + h + ' — XtraClean archive</title><style>' + ARCHIVE_CSS + '</style></head><body>' +
      '<header><div><h1>' + h + '</h1><p id="meta"></p></div><button type="button" class="theme-btn" id="themeBtn" aria-label="Toggle color theme">☀️ Light</button></header>' +
      '<div class="stats" id="stats"></div>' +
      '<div class="bar" role="search"><input type="search" id="q" aria-label="Search posts and authors" placeholder="Search your history…">' +
      '<input type="date" id="dfrom" aria-label="From date" title="From date"><input type="date" id="dto" aria-label="To date" title="To date">' +
      '<select id="sort" aria-label="Sort order"><option value="new">Newest</option><option value="old">Oldest</option><option value="likes">Most liked</option></select>' +
      '<select id="ftype" aria-label="Filter by type"><option value="all">All</option><option value="post">Posts</option><option value="reply">Replies</option><option value="repost">Reposts</option><option value="quote">Quotes</option><option value="like">Likes</option></select>' +
      '</div><main id="wrap"><div id="count" aria-live="polite"></div><div id="list"></div></main>' +
      '<script id="data" type="application/json" data-exported="' + escapeHtml(exportedAt) + '">' + json + '<\/script>' +
      '<script>(' + ARCHIVE_VIEWER.toString() + ')()<\/script></body></html>'
    );
  }

  function buildWipeReport({ handle, done = 0, failed = 0, skipped = 0, footprint = {}, dryRun = false }) {
    const lines = [
      'XtraClean — wipe report' + (dryRun ? ' (DRY RUN — simulation only)' : ''),
      'Account: @' + (handle || 'you'),
      'Generated: ' + new Date().toLocaleString(),
      '',
      'Summary (this session):',
      '· Posts / replies / reposts / likes ' + (dryRun ? 'simulated: ' : 'deleted: ') + done.toLocaleString(),
    ];
    if (failed) lines.push('· Failed: ' + failed.toLocaleString());
    if (skipped) lines.push('· Skipped (not yours): ' + skipped.toLocaleString());
    if (footprint.bookmarks) lines.push('· Bookmarks: ' + footprint.bookmarks);
    if (footprint.mutes) lines.push('· Unmuted accounts: ' + footprint.mutes.toLocaleString());
    if (footprint.blocks) lines.push('· Unblocked accounts: ' + footprint.blocks.toLocaleString());
    if (footprint.dms) lines.push('· DM conversations deleted: ' + footprint.dms.toLocaleString());
    lines.push('', 'All actions ran locally in your own browser session. No data left your device.');
    return lines.join('\n');
  }

  const api = { escapeHtml, itemUrl, csvCell, buildJsonBackup, buildCsvBackup, buildArchiveHTML, buildWipeReport };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__XCModules = root.__XCModules || {};
  root.__XCModules.exporter = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
