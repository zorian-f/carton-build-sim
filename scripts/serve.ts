/* ============================================================
   Minimal static server for the browser build. No dependencies.

   Run:  node scripts/serve.ts [port]     then open http://localhost:5599/
   ============================================================ */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const port = Number(process.argv[2] ?? 5599);

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

createServer(async (req, res) => {
  const url = (req.url ?? '/').split('?')[0] ?? '/';
  const requested = url === '/' ? '/v2.html' : decodeURIComponent(url);

  // Resolve against root and confirm the result stays inside it, so a
  // ../.. in the URL cannot read outside the repo.
  const target = resolve(root, '.' + requested);
  if (target !== root && !target.startsWith(root + sep)) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden');
    return;
  }

  try {
    const body = await readFile(target);
    res.writeHead(200, {
      'content-type': TYPES[extname(target)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found: ' + requested);
  }
}).listen(port, () => {
  process.stdout.write(`serving ${root}\n  http://localhost:${port}/  (v2.html)\n  http://localhost:${port}/index.html  (legacy app.js)\n`);
});

void join;
