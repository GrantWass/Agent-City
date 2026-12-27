import { afterEach, expect, it } from 'vitest';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import { createRelayApp } from '../src/relay/app.js';
import { parseCsv, postedGoal } from '../src/relay/socca.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

// A stand-in for `socca ui`: no real socca, no downloads, no project files.
async function fakeSocca() {
  const seen: { method: string; url: string; body: string }[] = [];
  const video = Buffer.from('0123456789');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      const json = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.url === '/api/state') return json(200, { ok: true, goals: [{ n: 14 }] });
      if (req.url === '/api/comparisons') return json(200, { ok: true, comparisons: [{ id: 'ronaldo-vs-messi-first-ucl-hat-trick' }], selected: 'ronaldo-vs-messi-first-ucl-hat-trick', moment_presets: ['first UCL hat-trick'] });
      if (req.url === '/api/job/abc') return json(200, { ok: true, status: 'running', message: 'downloading…' });
      if (req.method === 'POST' && req.url === '/api/trim') return json(200, { ok: true });
      if (req.method === 'POST' && req.url === '/api/compare/resolve') return json(200, { ok: true, job: 'abc' });
      if (req.method === 'POST' && req.url === '/api/compare/suggest') return json(200, { ok: true, job: 'abc' });
      if (req.method === 'POST' && req.url === '/api/compare/build') return json(200, { ok: true, job: 'abc' });
      if (req.method === 'POST' && req.url === '/api/build') return json(400, { ok: false, error: 'missing footage for yamal goal #14' });
      if (req.url === '/media/clip.mp4') {
        const range = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
        if (range) {
          const [start, end] = [Number(range[1]), Number(range[2])];
          res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${start}-${end}/10`, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
          return res.end(video.subarray(start, end + 1));
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 10 });
        return res.end(video);
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise(resolve => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function relay(soccaUrl: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'socca-proxy-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const app = await createRelayApp({ dataDir: dir, soccaDir: path.join(dir, 'socca'), soccaUrl, soccaSpawn: false, logger: false });
  cleanup.push(() => app.close());
  return app;
}

it('forwards the whitelisted socca routes and passes errors through', async () => {
  const socca = await fakeSocca();
  const app = await relay(socca.url);
  expect((await app.inject('/api/socca/state')).json().goals).toEqual([{ n: 14 }]);
  expect((await app.inject('/api/socca/comparisons')).json().comparisons[0].id).toBe('ronaldo-vs-messi-first-ucl-hat-trick');
  const resolve = await app.inject({ method: 'POST', url: '/api/socca/compare-resolve', payload: { players: ['ronaldo', 'messi'], query: 'first UCL hat-trick' } });
  expect(resolve.statusCode).toBe(200);
  expect(JSON.parse(socca.seen.find(r => r.url === '/api/compare/resolve')!.body)).toEqual({ players: ['ronaldo', 'messi'], query: 'first UCL hat-trick' });
  expect((await app.inject({ method: 'POST', url: '/api/socca/compare-suggest', payload: { id: 'x', player: 'messi' } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/api/socca/compare-build', payload: { id: 'x' } })).statusCode).toBe(200);
  expect((await app.inject('/api/socca/job/abc')).json().message).toBe('downloading…');
  const trim = await app.inject({ method: 'POST', url: '/api/socca/trim', payload: { n: 14, player: 'yamal', in: 3, out: 12 } });
  expect(trim.statusCode).toBe(200);
  expect(JSON.parse(socca.seen.find(r => r.url === '/api/trim')!.body)).toEqual({ n: 14, player: 'yamal', in: 3, out: 12 });
  const build = await app.inject({ method: 'POST', url: '/api/socca/build', payload: { n: 14 } });
  expect(build.statusCode).toBe(400);
  expect(build.json().error).toContain('missing footage');
  // not exposed: posting to TikTok, connecting accounts, imports, match reels,
  // or comparison routes that aren't on the phone whitelist
  for (const action of ['post', 'tiktok', 'import', 'match', 'compare-post', 'compare-analyse']) {
    expect((await app.inject({ method: 'POST', url: `/api/socca/${action}`, payload: {} })).statusCode).toBe(404);
  }
  expect(socca.seen.some(r => r.url.includes('tiktok') || r.url.includes('post'))).toBe(false);
  expect((await app.inject('/api/socca/job/..%2Fstate')).statusCode).toBe(400);
});

it('streams footage with byte ranges and only from footage, preview and render folders', async () => {
  const socca = await fakeSocca();
  const app = await relay(socca.url);
  const part = await app.inject({ url: '/api/socca/media?path=/media/clip.mp4', headers: { range: 'bytes=2-5' } });
  expect(part.statusCode).toBe(206);
  expect(part.body).toBe('2345');
  expect(part.headers['content-range']).toBe('bytes 2-5/10');
  expect(part.headers['accept-ranges']).toBe('bytes');
  expect((await app.inject('/api/socca/media?path=/media/clip.mp4')).body).toBe('0123456789');
  for (const bad of ['/data/goals.json', '/media/../data/goals.json', '/.cache/tiktok.json', 'media/clip.mp4', '/media/notes.txt', '/out/x.mp4']) {
    expect((await app.inject(`/api/socca/media?path=${encodeURIComponent(bad)}`)).statusCode).toBe(404);
  }
  expect(socca.seen.some(r => r.url.includes('goals.json') || r.url.includes('.cache'))).toBe(false);
});

it('only proxies thumbnails from YouTube image hosts', async () => {
  const socca = await fakeSocca();
  const app = await relay(socca.url);
  for (const url of ['http://i.ytimg.com/vi/x/hq.jpg', 'https://evil.example/x.jpg', 'https://i.ytimg.com.evil.example/x.jpg', 'file:///etc/passwd']) {
    expect((await app.inject(`/api/socca/thumb?url=${encodeURIComponent(url)}`)).statusCode).toBe(400);
  }
});

it('says so plainly when socca is not running and may not be started', async () => {
  const app = await relay('http://127.0.0.1:9');
  const response = await app.inject('/api/socca/state');
  expect(response.statusCode).toBe(503);
  expect(response.json().error).toContain('not running');
});

it('reads the last posted socca goal from the tiktok ledger', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'socca-ledger-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  expect(await postedGoal(dir)).toBe(0);
  await mkdir(path.join(dir, 'loop'));
  await writeFile(path.join(dir, 'loop/ledger.csv'), [
    'id,account,format,caption,tiktok_id',
    'pre-loop-socca-goal011,socca,goal_sequence,"Whose goal, was better?\nline two",742',
    '2026-W50-socca-goal012,socca,goal_turns,"not posted yet",',
    '2026-W50-rings-00,physics,rings,"x",999',
  ].join('\n'));
  expect(await postedGoal(dir)).toBe(11);
  expect(parseCsv('a,b\n"x, ""y""",2\n')).toEqual([{ a: 'x, "y"', b: '2' }]);
});
