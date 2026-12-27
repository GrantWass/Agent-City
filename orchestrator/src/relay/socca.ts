import type { FastifyInstance } from 'fastify';
import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { physicsRepo, soccaRepo } from './apps.js';

// The phone's Socca panel drives socca's own local server (`socca ui`, bound to
// 127.0.0.1) through the relay: search, download, trim and render all stay on
// the laptop. Only the routes below pass through. TikTok connect/post, imports
// and the match-reel tools are not exposed, and files are limited to footage,
// phone previews and renders. Moment comparisons ("first UCL hat-trick vs...")
// need game resolution, multi-clip capture and builds, so those routes are
// whitelisted too — still no posting.
const POSTS: Record<string, string> = {
  search: '/api/search', use: '/api/use', trim: '/api/trim', build: '/api/build',
  scrub: '/api/scrub', freeze: '/api/freeze', cancel: '/api/job/cancel',
  'compare-resolve': '/api/compare/resolve',
  'compare-create': '/api/compare/create',
  'compare-select': '/api/compare/select',
  'compare-update': '/api/compare/update',
  'compare-delete': '/api/compare/delete',
  'compare-find-video': '/api/compare/find-video',
  'compare-use-video': '/api/compare/use-video',
  'compare-clip': '/api/compare/clip',
  'compare-clip-delete': '/api/compare/clip-delete',
  'compare-clip-move': '/api/compare/clip-move',
  'compare-suggest': '/api/compare/suggest',
  'compare-build': '/api/compare/build',
};
const FILE_ROOTS = ['/media/', '/out/', '/.work/scrub/'];
const VIDEO = /\.(mp4|m4v|mov|webm)$/i;
const THUMB_HOSTS = /^(i\d?\.ytimg\.com|img\.youtube\.com|[a-z0-9-]+\.ytimg\.com)$/i;
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

// Rows of the tiktok loop's ledger.csv (quoted fields may hold commas and newlines).
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = []; let row: string[] = []; let field = ''; let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''; if (row.some(Boolean)) rows.push(row); row = []
    } else field += c
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  const [head = [], ...body] = rows
  return body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ''])))
}

/** Highest socca goal number already seen on TikTok, per the tiktok loop's ledger. */
export async function postedGoal(tiktokDir: string) {
  try {
    const rows = parseCsv(await readFile(path.join(tiktokDir, 'loop', 'ledger.csv'), 'utf8'))
    return Math.max(0, ...rows.filter(r => r.account === 'socca' && r.tiktok_id)
      .map(r => Number(/goal(\d+)/.exec(r.id)?.[1] ?? 0)))
  } catch { return 0 }
}

export function registerSocca(app: FastifyInstance, options: { soccaDir?: string; soccaUrl?: string; spawn?: boolean; tiktokDir?: string }) {
  const tiktokDir = physicsRepo(options.tiktokDir);
  const dir = soccaRepo(options.soccaDir);
  const base = new URL(options.soccaUrl ?? process.env.SOCCA_URL ?? 'http://127.0.0.1:8722');
  let starting: Promise<void> | undefined;

  function call(method: 'GET' | 'POST', route: string, body?: unknown, timeout = 30_000) {
    return new Promise<{ status: number; json: unknown }>((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request({ host: base.hostname, port: base.port, path: route, method, timeout,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode ?? 502, json: JSON.parse(text) }); }
          catch { resolve({ status: res.statusCode ?? 502, json: { ok: false, error: text.slice(0, 300) || 'Socca returned an empty reply.' } }); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('Socca did not answer in time.')));
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }
  async function alive() {
    try { return (await call('GET', '/api/state', undefined, 4_000)).status === 200; } catch { return false; }
  }
  // Start `socca ui` only when nothing answers: the desktop page may already
  // be running it, and both can share one server.
  async function ensure() {
    if (await alive()) return;
    if (options.spawn === false) throw fail('Socca is not running on the laptop.', 503);
    starting ??= (async () => {
      const python = path.join(dir, '.venv/bin/python');
      try { await access(python, constants.X_OK); }
      catch { throw fail(`Socca's Python environment is missing (${python}). Set it up on the laptop first.`, 503); }
      const child = spawn(python, ['-m', 'socca', 'ui', '--no-open', '--root', '.', '--port', base.port || '8722'],
        { cwd: dir, detached: true, stdio: 'ignore' });
      child.unref();
      for (let i = 0; i < 40; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        if (await alive()) return;
      }
      throw fail('Socca did not start on the laptop. Run `socca ui` there to see why.', 503);
    })().finally(() => { starting = undefined; });
    await starting;
  }
  async function forward(method: 'GET' | 'POST', route: string, body?: unknown) {
    await ensure();
    const { status, json } = await call(method, route, body, method === 'GET' ? 15_000 : 60_000);
    const payload = json as { ok?: boolean; error?: string };
    if (status >= 400 || payload.ok === false) throw fail(payload.error || `Socca answered ${status}.`, status >= 400 && status < 500 ? status : 502);
    return json;
  }

  // + `posted`: the last goal on TikTok, so the phone opens on the next one
  app.get('/api/socca/state', async () => ({ ...(await forward('GET', '/api/state') as object), posted: await postedGoal(tiktokDir) }));
  app.get('/api/socca/comparisons', async () => forward('GET', '/api/comparisons'));
  app.get<{ Params: { id: string } }>('/api/socca/job/:id', async request => {
    const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).parse(request.params.id);
    return forward('GET', `/api/job/${id}`);
  });
  app.post<{ Params: { action: string } }>('/api/socca/:action', async request => {
    const route = POSTS[request.params.action];
    if (!route) throw fail('Unknown Socca action.', 404);
    return forward('POST', route, request.body ?? {});
  });

  // Footage, phone previews and renders, streamed with byte ranges (iOS
  // Safari will not play an MP4 without 206 responses).
  app.get<{ Querystring: { path?: string } }>('/api/socca/media', async (request, reply) => {
    const requested = typeof request.query.path === 'string' ? request.query.path : '';
    const clean = path.posix.normalize(requested);
    if (clean !== requested || !FILE_ROOTS.some(root => clean.startsWith(root)) || !VIDEO.test(clean) || clean.includes('\0')) throw fail('File not found.', 404);
    await ensure();
    const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (typeof request.headers.range === 'string') headers.Range = request.headers.range;
      const req = http.request({ host: base.hostname, port: base.port, path: clean.split('/').map(encodeURIComponent).join('/'), method: 'GET', headers }, resolve);
      req.on('error', reject);
      req.end();
    });
    if ((upstream.statusCode ?? 500) >= 400) { upstream.resume(); throw fail('File not found.', upstream.statusCode === 416 ? 416 : 404); }
    reply.code(upstream.statusCode ?? 200);
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const value = upstream.headers[name];
      if (value) reply.header(name, value);
    }
    reply.header('Cache-Control', 'private, no-cache');
    request.raw.on('close', () => upstream.destroy());
    return reply.send(upstream);
  });

  // Search-result thumbnails, so the page's CSP can stay `img-src 'self'`.
  app.get<{ Querystring: { url?: string } }>('/api/socca/thumb', async (request, reply) => {
    let url: URL;
    try { url = new URL(String(request.query.url ?? '')); } catch { throw fail('Not an allowed thumbnail.', 400); }
    if (url.protocol !== 'https:' || !THUMB_HOSTS.test(url.hostname)) throw fail('Not an allowed thumbnail.', 400);
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    const type = response?.headers.get('content-type') ?? '';
    if (!response?.ok || !type.startsWith('image/')) throw fail('Thumbnail unavailable.', 502);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > 2_000_000) throw fail('Thumbnail too large.', 502);
    return reply.type(type).header('Cache-Control', 'private, max-age=86400').send(body);
  });
}
