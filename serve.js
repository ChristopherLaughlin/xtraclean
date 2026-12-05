// Minimal static file server for previewing docs/preview.html & capturing store screenshots.
// Loopback-only with strict host, origin, path-traversal, extension, and size guards.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname);
const PORT = parseInt(process.argv[2] || '8123', 10);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

function isLocalHostHeader(host) {
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(host || ''));
}

function isLocalOrigin(origin) {
  if (!origin) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
}

function resolveSafePath(reqPath) {
  const normalized = reqPath === '/' ? 'docs/preview.html' : reqPath.replace(/^\/+/, '');
  const resolved = path.resolve(ROOT, normalized);
  const rel = path.relative(ROOT, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return resolved;
}

http.createServer((req, res) => {
  if (!isLocalHostHeader(req.headers.host)) {
    res.writeHead(403);
    return res.end('forbidden host');
  }

  let p;
  try {
    p = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (e) {
    res.writeHead(400);
    return res.end('bad request');
  }

  if (req.method === 'POST' && p === '/__save') {
    if (!isLocalOrigin(req.headers.origin)) {
      res.writeHead(403);
      return res.end('forbidden origin');
    }
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_UPLOAD_BYTES) {
        aborted = true;
        res.writeHead(413);
        res.end('payload too large');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const { name, dataUrl } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const safeName = path.basename(String(name || ''));
        if (!/^[A-Za-z0-9._-]+\.png$/i.test(safeName)) {
          res.writeHead(400);
          return res.end('only .png filenames allowed');
        }
        const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
        if (!m) {
          res.writeHead(400);
          return res.end('invalid PNG dataUrl');
        }
        const dir = path.join(ROOT, 'docs', 'shots');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, safeName), Buffer.from(m[1], 'base64'));
        res.writeHead(200);
        res.end('ok');
      } catch (e) {
        res.writeHead(400);
        res.end('invalid payload');
      }
    });
    return;
  }

  const file = resolveSafePath(p);
  if (!file) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(PORT, '127.0.0.1', () => console.log('serving ' + ROOT + ' on http://127.0.0.1:' + PORT));
