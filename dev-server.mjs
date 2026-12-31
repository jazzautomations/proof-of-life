// Zero-dependency dev server: static files + Gemini proxy endpoints.
// Mirrors what the Vercel functions do in production.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { perceive, plan, report, transcribe, verifyDetection, scoreMission, classifyBlob } from './serverlib/gemini.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const PORT = process.env.PORT ?? 3787;

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};

const handlers = {
  '/api/perceive': perceive,
  '/api/plan': plan,
  '/api/report': report,
  '/api/transcribe': transcribe,
  '/api/verify-detection': verifyDetection,
  '/api/classify': classifyBlob,
  '/api/score-mission': scoreMission,
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname.startsWith('/api/') && req.method === 'POST') {
    const handler = handlers[url.pathname];
    if (!handler) { res.writeHead(404); res.end('{}'); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const input = JSON.parse(body || '{}');
      const out = await handler(input);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(e.status ?? 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e.message ?? e).slice(0, 200) }));
    }
    return;
  }

  let path = normalize(join(root, decodeURIComponent(url.pathname)));
  if (!path.startsWith(root)) { res.writeHead(403); res.end(); return; }
  if (url.pathname === '/' || url.pathname === '') path = join(root, 'index.html');
  try {
    const data = await readFile(path);
    res.writeHead(200, { 'Content-Type': MIME[extname(path)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404); res.end('not found');
  }
});

server.listen(PORT, () => console.log(`dev server on http://localhost:${PORT}`));
