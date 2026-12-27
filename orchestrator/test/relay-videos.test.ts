import { afterEach, expect, it } from 'vitest';
import { access, mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRelayApp } from '../src/relay/app.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
it('lists physics renders, streams byte ranges, downloads, deletes, and confines access to output folders', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'videos-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const physics = path.join(dir, 'physics');
  const socca = path.join(dir, 'socca');
  await mkdir(path.join(physics, 'out/week01'), { recursive: true });
  await mkdir(path.join(socca, 'out'), { recursive: true });
  await writeFile(path.join(physics, 'out/week01/slammer.mp4'), '0123456789');
  await writeFile(path.join(physics, 'out/week01/slammer.json'), JSON.stringify({ title: 'Every Hit Makes Another Ball', scene: 'slammer', variant: '35s_full' }));
  await writeFile(path.join(physics, 'out/week01/slammer.txt'), 'How many balls?\n\n#physics\n');
  await writeFile(path.join(physics, 'private.mp4'), 'secret');
  await writeFile(path.join(physics, 'out/unfinished.mp4'), '');
  await symlink(path.join(physics, 'private.mp4'), path.join(physics, 'out/escape.mp4'));
  await writeFile(path.join(socca, 'out/goal_001.mp4'), 'goal');
  const app = await createRelayApp({ dataDir: path.join(dir, 'state'), soccaDir: socca, tiktokDir: physics, logger: false });
  cleanup.push(() => app.close());
  const list = (await app.inject('/api/videos')).json().videos;
  expect(list).toEqual([expect.objectContaining({ name: 'slammer.mp4', title: 'Every Hit Makes Another Ball', purpose: 'Physics simulation', detail: 'Slammer · 35s Full', caption: 'How many balls?\n\n#physics' })]);
  const [{ url, version }] = list;
  const partial = await app.inject({ url, headers: { range: 'bytes=2-5' } });
  expect(partial.statusCode).toBe(206);
  expect(partial.body).toBe('2345');
  expect(partial.headers['content-range']).toBe('bytes 2-5/10');
  expect((await app.inject({ url, headers: { range: 'bytes=-3' } })).body).toBe('789');
  expect((await app.inject({ url, headers: { range: 'bytes=100-' } })).statusCode).toBe(416);
  expect((await app.inject({ url, headers: { range: 'bytes=-0' } })).statusCode).toBe(416);
  const download = await app.inject(`${url}&download=1`);
  expect(download.body).toBe('0123456789');
  expect(download.headers['content-disposition']).toContain('attachment');
  for (const file of ['../private.mp4', 'escape.mp4', '/etc/passwd', 'missing.mp4']) {
    const target = `/api/videos/physics/file?file=${encodeURIComponent(file)}`;
    expect((await app.inject(target)).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: target, payload: { version } })).statusCode).toBe(404);
  }
  expect((await app.inject('/api/videos/unknown/file?file=goal_001.mp4')).statusCode).toBe(404);
  // The Socca panel plays its own renders here, but they can't be deleted.
  const goal = '/api/videos/socca/file?file=goal_001.mp4';
  expect((await app.inject({ method: 'DELETE', url: goal, payload: { version } })).statusCode).toBe(404);
  expect((await app.inject(goal)).body).toBe('goal');
  expect((await app.inject({ method: 'DELETE', url, payload: { version: 'stale' } })).statusCode).toBe(409);
  expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(400);
  expect((await app.inject({ method: 'DELETE', url, payload: { version } })).statusCode).toBe(204);
  expect((await app.inject(url)).statusCode).toBe(404);
  await access(path.join(physics, 'out/week01/slammer.json'));
});
it('does not allow thumbnail or video requests outside video output folders', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'video-boundaries-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const app = await createRelayApp({ dataDir: dir, soccaDir: dir, tiktokDir: dir, logger: false });
  cleanup.push(() => app.close());
  expect((await app.inject('/api/videos/socca/thumbnail?file=../private.mp4')).statusCode).toBe(404);
  expect((await app.inject('/api/videos/socca/file?file=../private.mp4')).statusCode).toBe(404);
});
it('pairs TikTok renders with reference clips and serves only listed references', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'video-references-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const tiktok = path.join(dir, 'tiktok');
  await mkdir(path.join(tiktok, 'out/review'), { recursive: true });
  await mkdir(path.join(tiktok, 'research/clips'), { recursive: true });
  await writeFile(path.join(tiktok, 'out/review/rings_v3.mp4'), 'ours');
  await writeFile(path.join(tiktok, 'out/review/power_v3.mp4'), 'ours too');
  await writeFile(path.join(tiktok, 'research/clips/mc_1.mp4'), 'reference ring');
  await writeFile(path.join(tiktok, 'research/clips/mc_4.mp4'), 'another ring');
  await writeFile(path.join(tiktok, 'research/clips/notes.mp4'), 'not listed');
  await writeFile(path.join(tiktok, 'secret.mp4'), 'secret');
  await symlink(path.join(tiktok, 'secret.mp4'), path.join(tiktok, 'research/clips/mc_5.mp4'));
  const app = await createRelayApp({ dataDir: path.join(dir, 'state'), soccaDir: path.join(dir, 'socca'), tiktokDir: tiktok, logger: false });
  cleanup.push(() => app.close());
  const videos = (await app.inject('/api/videos')).json().videos;
  const rings = videos.find((v: { name: string }) => v.name === 'rings_v3.mp4');
  expect(rings.references.map((r: { name: string }) => r.name)).toEqual(['mc_1.mp4', 'mc_4.mp4']);
  expect(videos.find((v: { name: string }) => v.name === 'power_v3.mp4').references).toEqual([]);
  const ref = await app.inject({ url: rings.references[0].url, headers: { range: 'bytes=0-8' } });
  expect(ref.statusCode).toBe(206);
  expect(ref.body).toBe('reference');
  for (const file of ['notes.mp4', 'mc_5.mp4', '../../secret.mp4', 'missing.mp4']) {
    expect((await app.inject(`/api/videos/physics/reference?file=${encodeURIComponent(file)}`)).statusCode).toBe(404);
  }
});
