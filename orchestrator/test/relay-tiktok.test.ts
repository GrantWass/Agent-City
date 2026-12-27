import { afterEach, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRelayApp } from '../src/relay/app.js';
import { isoWeek, parseInbox } from '../src/relay/tiktok.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function fixture(now = new Date(2026, 11, 9, 9)) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tiktok-queue-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const tiktok = path.join(dir, 'tiktok');
  const week = path.join(tiktok, 'loop', 'queue', '2026-W50');
  await mkdir(week, { recursive: true });
  await mkdir(path.join(tiktok, 'loop', 'state'), { recursive: true });
  const ringFile = path.join(week, '2026-W50-rings-00.mp4');
  const raceFile = path.join(week, '2026-W50-race-01.mp4');
  await writeFile(ringFile, '0123456789');
  await writeFile(raceFile, 'abcdef');
  await writeFile(path.join(week, '2026-W50-rings-00.json'), JSON.stringify({ needs_song: true, song_note: 'Add a trending song.', qa: 'outside 72%' }));
  const outside = path.join(dir, 'secret.mp4');
  await writeFile(outside, 'secret');
  await symlink(outside, path.join(week, 'escape.mp4'));
  await writeFile(path.join(week, 'INBOX.md'), [
    '# To post - 2026-W50', '',
    `## Wed 09 Dec 12:00 - 2026-W50-rings-00 (physics, rings) - file only`, '',
    `file: \`${ringFile}\``, '', 'caption:', '', '```', 'Ring escape #001 🎵 #physics', 'second line', '```', '',
    'pinned comment: Song requests 👇', '',
    `## Wed 09 Dec 18:00 - 2026-W50-race-01 (physics, race) - in drafts`, '',
    `file: \`${raceFile}\``, '', 'caption:', '', '```', 'Race #002', '```', '', 'pinned comment: Who wins?', '', 'QA: 3 laps', '',
    `## Thu 10 Dec 12:00 - 2026-W50-escape (physics, single) - file only`, '',
    `file: \`${path.join(week, 'escape.mp4')}\``, '',
    `## HOLD until the missing goal is posted - 2026-W50-socca-goal013 (socca, goal_stack) - file only`, '',
    `file: \`${outside}\``, '',
    `## Thu 10 Dec 18:00 - 2026-W50-single-09 (physics, single) - file only`, '',
    `file: \`${path.join(week, '2026-W50-single-09.mp4')}\``, '',
    '# Needs you', '', '- **2026-W50-socca-goal012**: no second clip found', '',
  ].join('\n'));
  await writeFile(path.join(tiktok, 'loop', 'ledger.csv'), 'id,account,format,params,file,caption,pinned_comment,needs_song,queued_at,draft_sent_at,tiktok_id\n2026-W50-single-09,physics,single,{},x,"a, b",c,0,,,7712\n');
  await writeFile(path.join(tiktok, 'loop', 'config.json'), JSON.stringify({ accounts: { physics: { handle: '' }, socca: { handle: 'daily.football.12' } } }));
  await writeFile(path.join(tiktok, 'loop', 'state', 'report.md'), '# Weekly report\n');
  await writeFile(path.join(tiktok, 'loop', 'state', 'weekly-20261207-2031.log'), 'ok');
  await utimes(path.join(tiktok, 'loop', 'state', 'weekly-20261207-2031.log'), new Date(2026, 11, 8), new Date(2026, 11, 8));
  await writeFile(path.join(tiktok, 'loop', 'state', 'launchd.err'), "zsh: can't open input file: weekly.sh\n");
  await mkdir(path.join(dir, 'socca', 'out'), { recursive: true });
  await writeFile(path.join(dir, 'socca', 'out', 'goal_013.mp4'), 'rendered');
  const data = path.join(dir, 'data');
  const app = await createRelayApp({ dataDir: data, tiktokDir: tiktok, soccaDir: path.join(dir, 'socca'), soccaSpawn: false, logger: false, now: () => now });
  cleanup.push(() => app.close());
  return { app, data, tiktok, week };
}

it('parses the loop inbox, including multi-line captions and the needs-you list', () => {
  const parsed = parseInbox('# To post\n\n## HOLD until the missing goal is posted - g13 (socca, goal_stack) - file only\n\nfile: `/x/g13.mp4`\n\ncaption:\n\n```\nDay #13\nComment 1 or 2\n```\n\n**watch first:** low confidence trim\n\n# Needs you\n\n- **g12**: missing clip\n');
  expect(parsed.items).toEqual([expect.objectContaining({ id: 'g13', slot: 'HOLD until the missing goal is posted', account: 'socca', caption: 'Day #13\nComment 1 or 2', watchFirst: 'low confidence trim', file: '/x/g13.mp4' })]);
  expect(parsed.needsYou).toEqual([{ name: 'g12', text: 'missing clip' }]);
});

it('lists this week\'s unposted clips with copy, song notes and missing handles, read-only', async () => {
  const { app, tiktok } = await fixture();
  const before = await readFile(path.join(tiktok, 'loop', 'ledger.csv'), 'utf8');
  const result = (await app.inject('/api/tiktok/queue')).json();
  expect(result.week).toBe('2026-W50');
  expect(result).toMatchObject({ currentWeek: '2026-W50', stale: false, lastRun: { name: 'weekly-20261207-2031.log' } });
  expect(result.schedulerError).toContain("can't open input file");
  expect(result.missingHandles).toEqual(['physics']);
  expect(result.report).toContain('Weekly report');
  expect(result.needsYou).toEqual([{ name: '2026-W50-socca-goal012', text: 'no second clip found' }]);
  const ids = result.items.map((item: { id: string }) => item.id);
  expect(ids).not.toContain('2026-W50-single-09'); // already on TikTok per the ledger
  const ring = result.items.find((item: { id: string }) => item.id === '2026-W50-rings-00');
  expect(ring).toMatchObject({ caption: 'Ring escape #001 🎵 #physics\nsecond line', pinnedComment: 'Song requests 👇', song: 'Add a trending song.', qa: 'outside 72%', bytes: 10, held: false, done: false });
  expect(result.items.find((item: { id: string }) => item.id === '2026-W50-socca-goal013')).toMatchObject({ held: true, url: '', soccaRendered: true });
  expect(result.items.find((item: { id: string }) => item.id === '2026-W50-escape').url).toBe('');
  expect(await readFile(path.join(tiktok, 'loop', 'ledger.csv'), 'utf8')).toBe(before);
});

it('streams queued clips with byte ranges and refuses anything outside the queue', async () => {
  const { app } = await fixture();
  const ranged = await app.inject({ url: '/api/tiktok/queue/file?id=2026-W50-rings-00', headers: { range: 'bytes=2-5' } });
  expect(ranged.statusCode).toBe(206);
  expect(ranged.body).toBe('2345');
  expect(ranged.headers['content-range']).toBe('bytes 2-5/10');
  expect((await app.inject('/api/tiktok/queue/file?id=2026-W50-escape')).statusCode).toBe(404);
  expect((await app.inject('/api/tiktok/queue/file?id=2026-W50-socca-goal013')).statusCode).toBe(404);
  expect((await app.inject('/api/tiktok/queue/file?id=../../secret')).statusCode).toBe(404);
});

it('keeps posted marks in the relay data folder, not the tiktok repo', async () => {
  const { app, data, tiktok } = await fixture();
  const before = await readFile(path.join(tiktok, 'loop', 'ledger.csv'), 'utf8');
  expect((await app.inject({ method: 'POST', url: '/api/tiktok/queue/2026-W50-race-01/done', payload: { done: true } })).statusCode).toBe(200);
  expect((await app.inject('/api/tiktok/queue')).json().items.find((item: { id: string }) => item.id === '2026-W50-race-01').done).toBe(true);
  expect(Object.keys(JSON.parse(await readFile(path.join(data, 'tiktok-posted.json'), 'utf8')))).toEqual(['2026-W50-race-01']);
  await app.inject({ method: 'POST', url: '/api/tiktok/queue/2026-W50-race-01/done', payload: { done: false } });
  expect((await app.inject('/api/tiktok/queue')).json().items.find((item: { id: string }) => item.id === '2026-W50-race-01').done).toBe(false);
  expect((await app.inject({ method: 'POST', url: '/api/tiktok/queue/..%2Fx/done', payload: { done: true } })).statusCode).toBe(400);
  expect(await readFile(path.join(tiktok, 'loop', 'ledger.csv'), 'utf8')).toBe(before);
});

it('names ISO weeks like Python and flags a queue the weekly job never replaced', async () => {
  expect(isoWeek(new Date(2026, 11, 15))).toBe('2026-W51');
  expect(isoWeek(new Date(2027, 0, 1))).toBe('2026-W53');
  expect(isoWeek(new Date(2024, 11, 30))).toBe('2025-W01');
  const { app } = await fixture(new Date(2026, 11, 15, 9));
  expect((await app.inject('/api/tiktok/queue')).json()).toMatchObject({ week: '2026-W50', currentWeek: '2026-W51', stale: true });
});
