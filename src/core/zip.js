/* ============================================================================
 * XtraClean — Streaming ZIP/ZIP64 reader & X data-archive parser
 *
 * Uses Blob.prototype.slice() so multi-gigabyte X data archives with media
 * never load the full .zip into memory. Supports standard ZIP, ZIP64, official
 * X tweets*.js / like*.js exports, and XtraClean .json backups.
 * ========================================================================== */
((root) => {
  'use strict';

  function readU64(dv, off) {
    const lo = dv.getUint32(off, true);
    const hi = dv.getUint32(off + 4, true);
    return hi * 4294967296 + lo;
  }

  async function readSliceBytes(file, start, end) {
    const ab = await file.slice(start, end).arrayBuffer();
    return new Uint8Array(ab);
  }

  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([u8]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function extractArchiveZip(file, onProgress) {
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

    // 2. Handle ZIP64 EOCD Locator (0x07064b50) sitting 20 bytes before EOCD.
    if (
      (cdOffset === 0xffffffff || cdSize === 0xffffffff) &&
      eocdRel >= 20 &&
      tdv.getUint32(eocdRel - 20, true) === 0x07064b50
    ) {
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
        if (method !== 0 && method !== 8) {
          pos += 46 + fnLen + extraLen + cmtLen;
          continue;
        }
        onProgress?.(`Extracting ${name}…`);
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

  function parseArchiveFile(filename, text, defaultAuthor = null) {
    // Strip JS assignment prefix (`window.YTD.tweets.part0 = [...]`) and trailing `;`
    const trimmed = (text || '').trim();
    const isRawJson = trimmed.startsWith('{') || trimmed.startsWith('[');
    const eq = isRawJson ? -1 : trimmed.indexOf('=');
    const json = (eq >= 0 ? trimmed.slice(eq + 1) : trimmed).trim().replace(/;+\s*$/, '');
    let data;
    try {
      data = JSON.parse(json);
    } catch (e) {
      throw new Error(`Couldn't parse ${filename}: ${e.message}`);
    }

    // Support re-importing XtraClean's own JSON backup files!
    if (data && !Array.isArray(data) && data.app === 'XtraClean' && Array.isArray(data.items)) {
      return data.items
        .filter((it) => it && it.id)
        .map((it) => ({
          id: String(it.id),
          kind: it.kind === 'like' ? 'like' : 'tweet',
          type: it.type || 'post',
          text: it.text || '',
          time: it.date || it.time || null,
          likes: parseInt(it.likes || 0, 10) || 0,
          retweets: parseInt(it.retweets || 0, 10) || 0,
          replies: parseInt(it.replies || 0, 10) || 0,
          media: !!it.media,
          pinned: !!it.pinned,
          author: it.author || data.handle || defaultAuthor || null,
          action: it.action || (it.type === 'repost' ? 'unretweet' : 'delete'),
        }));
    }

    if (!Array.isArray(data)) {
      throw new Error(`Unexpected format in ${filename}: expected a JSON array.`);
    }

    const out = [];
    const nameIsLike = /like/i.test(filename);
    for (const row of data) {
      if (!row || typeof row !== 'object') continue;
      const isLike = nameIsLike || (row.like && !row.tweet);
      if (isLike) {
        const l = row.like || row;
        const id = l.tweetId || l.tweet_id;
        if (id) {
          out.push({
            id: String(id),
            kind: 'like',
            type: 'post',
            text: l.fullText || '',
            time: null,
            likes: 0,
            retweets: 0,
            replies: 0,
            media: false,
            pinned: false,
            author: null,
            action: 'delete',
          });
        }
      } else {
        const t = row.tweet || row;
        const id = t.id_str || t.id || t.tweet_id;
        if (!id) continue;
        const body = t.full_text || t.text || '';
        let time = null;
        if (t.created_at) {
          const dt = new Date(t.created_at);
          if (!Number.isNaN(dt.getTime())) time = dt.toISOString();
        }
        const isReply = !!(t.in_reply_to_status_id_str || t.in_reply_to_user_id_str);
        const isRepost = /^RT @/.test(body);
        const isQuote = !!t.is_quote_status;
        const media = !!(t.entities?.media || t.extended_entities?.media);
        out.push({
          id: String(id),
          kind: 'tweet',
          type: isRepost ? 'repost' : isQuote ? 'quote' : isReply ? 'reply' : 'post',
          text: body,
          time,
          likes: parseInt(t.favorite_count || 0, 10) || 0,
          retweets: parseInt(t.retweet_count || 0, 10) || 0,
          replies: 0,
          media,
          pinned: false,
          author: defaultAuthor || null,
          action: 'delete',
        });
      }
    }
    return out;
  }

  const api = { readU64, readSliceBytes, inflateRaw, extractArchiveZip, parseArchiveFile };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__XCModules = root.__XCModules || {};
  root.__XCModules.zip = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
