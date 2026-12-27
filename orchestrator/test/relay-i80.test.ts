import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRelayApp } from '../src/relay/app.js';
import { readSocialHealth } from '../src/relay/i80.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const post = (fields: string, body = 'The story.') => `---\n${fields}\n---\n\n${body}\n`;

async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-city-i80-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'i80things');
  await mkdir(path.join(repo, 'content', 'posts'), { recursive: true });
  await mkdir(path.join(repo, 'data'), { recursive: true });
  await mkdir(path.join(repo, '.cache', 'social-burst'), { recursive: true });
  await mkdir(path.join(repo, 'lib'), { recursive: true });
  await writeFile(path.join(repo, '.env.local'), 'NEXT_PUBLIC_SITE_URL=https://example.test\nIG_ACCESS_TOKEN=do-not-read\n');
  await writeFile(path.join(repo, 'lib', 'site.ts'), 'export const site = {\n  url: (process.env.NEXT_PUBLIC_SITE_URL || "https://i80things.com"),\n  instagram: "i80.things",\n  instagramUrl: "https://www.instagram.com/i80.things/",\n};\n');
  await writeFile(path.join(repo, 'content', 'posts', 'fog.mdx'), post([
    'title: Dense fog advisory covers western I-80',
    'dek: Visibility could drop to a quarter-mile.',
    "date: '2026-11-16T06:00:00-06:00'",
    'city: ogallala',
    'topics:',
    '  - weather',
    '  - road-conditions',
    'tags:',
    '  - fog',
  ].join('\n')));
  await writeFile(path.join(repo, 'content', 'posts', 'omaha.mdx'), post([
    'title: I-80 exit 445 appears twice in Omaha',
    'dek: The collector-distributor lanes explain it.',
    "date: '2026-11-13T12:56:07-06:00'",
    'city: omaha',
    'topics:',
    '  - travel',
    '  - explainers',
  ].join('\n')));
  await writeFile(path.join(repo, 'content', 'posts', 'draft.mdx'), post([
    'title: A draft that should not appear',
    "date: '2026-11-16T09:00:00-06:00'",
    'city: kearney',
    'draft: true',
  ].join('\n')));
  await writeFile(path.join(repo, 'data', 'groups.json'), JSON.stringify({
    groups: [
      { id: 'weather', name: 'Statewide Weather', url: 'https://facebook.com/groups/weather', access: 'public', members: 91500, area: 'statewide', fit: ['weather', 'road-conditions'], priority: 1, status: 'verified', strikes: 0 },
      { id: 'panhandle', name: 'Panhandle Roads', url: 'https://facebook.com/groups/panhandle', access: 'private', members: 3000, area: 'panhandle', fit: ['weather', 'road-conditions'], priority: 2, status: 'needs-check', strikes: 0 },
      { id: 'omaha', name: 'Omaha Group', url: 'https://facebook.com/groups/omaha', access: 'private', members: 12000, area: 'omaha', fit: ['local', 'closures'], priority: 2, status: 'needs-check', strikes: 0 },
      { id: 'skip', name: 'Do Not Post Here', url: 'https://facebook.com/groups/skip', access: 'public', members: 20000, area: 'omaha', fit: ['local'], priority: 0, status: 'skip', strikes: 0 },
    ],
  }));
  await writeFile(path.join(repo, '.cache', 'social-calls.jsonl'), [
    JSON.stringify({ platform: 'instagram', slug: 'fog', status: 'published', at: '2026-11-16T12:00:00.000Z' }),
    JSON.stringify({ platform: 'facebook', slug: 'omaha', status: 'published', id: '123_456', at: '2026-11-13T18:00:00.000Z' }),
    JSON.stringify({ platform: 'instagram', slug: 'omaha', status: 'published', permalink: 'https://www.instagram.com/p/EXAMPLE123/', at: '2026-11-13T18:05:00.000Z' }),
  ].join('\n'));
  await writeFile(path.join(repo, '.cache', 'social-burst', '2026-11-16.log'), [
    '=== INSTAGRAM fog',
    'Published media ID: 18093514466236605',
    '',
  ].join('\n'));

  const app = await createRelayApp({ dataDir: path.join(dir, 'relay'), logger: false, available: async () => true, i80Dir: repo });
  cleanup.push(() => app.close());
  return { app, repo, dir };
}

describe('I-80 Things uploads', () => {
  it('lists published stories with story, Instagram and group suggestions', async () => {
    const { app } = await setup();
    const response = await app.inject({ url: '/api/i80/uploads' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.configured).toBe(true);
    expect(body.site).toBe('https://example.test');
    expect(body.instagramUrl).toBe('https://www.instagram.com/i80.things/');
    expect(body.posts).toHaveLength(2);
    expect(body.posts.map((item: { slug: string }) => item.slug)).toEqual(['fog', 'omaha']);
    expect(body.posts.some((item: { slug: string }) => item.slug === 'draft')).toBe(false);

    const fog = body.posts[0];
    expect(fog.url).toBe('https://example.test/news/fog');
    expect(fog.instagram.url).toBe('https://www.instagram.com/i80.things/');
    expect(fog.instagram.direct).toBe(false);
    expect(fog.instagram.posted).toBe(true);
    expect(fog.instagram.mediaId).toBe('18093514466236605');
    expect(fog.instagram.captionUrl).toBe('https://example.test/api/social/fog/caption');
    expect(fog.groups[0].name).toBe('Statewide Weather');
    expect(fog.groups.every((group: { priority: number }) => group.priority > 0)).toBe(true);
    expect(fog.groups.some((group: { id: string }) => group.id === 'skip')).toBe(false);

    const omaha = body.posts[1];
    expect(omaha.groups[0].name).toBe('Omaha Group');
    expect(omaha.instagram.url).toBe('https://www.instagram.com/p/EXAMPLE123/');
    expect(omaha.instagram.direct).toBe(true);
    expect(omaha.facebook.posted).toBe(true);
  });

  it('honours the limit and reports a missing checkout without failing', async () => {
    const { app, dir } = await setup();
    expect((await app.inject({ url: '/api/i80/uploads?limit=1' })).json().posts).toHaveLength(1);
    const missing = await createRelayApp({ dataDir: path.join(dir, 'relay-missing'), logger: false, available: async () => true, i80Dir: path.join(dir, 'nope') });
    cleanup.push(() => missing.close());
    const body = (await missing.inject({ url: '/api/i80/uploads' })).json();
    expect(body.configured).toBe(false);
    expect(body.posts).toEqual([]);
  });
});

it('reports when the daily desk\'s automatic social posting keeps failing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-city-i80-social-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const desk = path.join(dir, '.cache', 'daily-desk');
  await mkdir(desk, { recursive: true });
  expect(await readSocialHealth(dir)).toBeNull();
  const failed = (reason: string) => `OpenCode exit status: 0\n\n--- social posts ---\n\n=== Story\n    instagram: could not check recent posts (${reason}); skipping to avoid a duplicate.\n    facebook: could not check recent posts (${reason}); skipping to avoid a duplicate.\n\n2 social action(s) failed.\nSOCIAL POST FAILED — the story is live but at least one social post did not publish.\n`;
  await writeFile(path.join(desk, '2026-11-12.log'), '--- social posts ---\n\n=== Story\n    instagram: published 1789\n    facebook: published 1431_1220\n');
  await writeFile(path.join(desk, '2026-11-14.log'), failed('API access blocked.'));
  await writeFile(path.join(desk, '2026-11-15.log'), 'OpenCode exit status: 1\n'); // no social step that day
  await writeFile(path.join(desk, '2026-12-15.log'), failed('Error validating application. Application has been deleted.'));
  const health = await readSocialHealth(dir);
  expect(health).toMatchObject({ lastRun: '2026-12-15', ok: false, failingSince: '2026-11-14', failedRuns: 2 });
  expect(health!.errors.map(error => error.platform)).toEqual(['instagram', 'facebook']);
  expect(health!.hint).toMatch(/Meta app .* was deleted/);
  // a quiet day with nothing to post neither breaks nor ends the failure streak
  await writeFile(path.join(desk, '2026-12-03.log'), '--- social posts ---\nNo new story dated 2026-12-03 (America/Chicago). Nothing to post.\n');
  await writeFile(path.join(desk, '2026-12-16.log'), '--- social posts ---\nNo new story dated 2026-12-16 (America/Chicago). Nothing to post.\n');
  expect(await readSocialHealth(dir)).toMatchObject({ lastRun: '2026-12-15', ok: false, failingSince: '2026-11-14', failedRuns: 2 });
  await writeFile(path.join(desk, '2026-12-17.log'), '--- social posts ---\n\n=== Story\n    instagram: published 1790\n    facebook: published 1431_1221\n');
  expect(await readSocialHealth(dir)).toMatchObject({ lastRun: '2026-12-17', ok: true, failingSince: null, failedRuns: 0, hint: '' });
});
