import type { FastifyInstance } from 'fastify';
import { readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { parseCsv } from './socca.js';
import { streamFile } from './videos.js';

// Read-only view of the tiktok repo's weekly loop: this week's INBOX.md (the
// loop's own posting schedule), each clip's sidecar, and the weekly report.
// Nothing here uploads, posts or rewrites the loop's files. "Posted" marks the
// user sets on the phone live in the relay's own data folder; the loop learns
// about real posts from its own `measure` step.

export type QueueItem = {
  id: string; slot: string; account: string; format: string; status: string; held: boolean;
  caption: string; pinnedComment: string; song: string; watchFirst: string; qa: string;
  bytes: number; version: string; url: string; done: boolean;
  /** socca items only: the goal is rendered in socca/out but not in the queue */
  soccaRendered?: boolean;
};

/** ISO week of the local calendar date, as Python's `date.today().isocalendar()` names loop/queue folders. */
export function isoWeek(now: Date) {
  const t = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t.getTime() - Date.UTC(year, 0, 1)) / 864e5 + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

const VIDEO = /\.(mp4|m4v|mov)$/i;
const WEEK = /^\d{4}-W\d{2}$/;
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });

type Section = { slot: string; id: string; account: string; format: string; status: string; file: string; caption: string; pinnedComment: string; song: string; watchFirst: string; qa: string };

/** Parse the `loop.py post` INBOX.md: one `## <slot> - <id> (<account>, <format>) - <status>` section per clip. */
export function parseInbox(text: string) {
  const items: Section[] = [];
  const needsYou: { name: string; text: string }[] = [];
  let current: Section | null = null;
  let inNeeds = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('# ')) { current = null; inNeeds = /needs you/i.test(line); continue; }
    const head = /^## (.+?) - (\S+) \(([^,()]+), ([^()]+)\) - (.*)$/.exec(line);
    if (head) {
      current = { slot: head[1], id: head[2], account: head[3].trim(), format: head[4].trim(), status: head[5].trim(), file: '', caption: '', pinnedComment: '', song: '', watchFirst: '', qa: '' };
      items.push(current); inNeeds = false; continue;
    }
    if (inNeeds) {
      const need = /^- \*\*(.+?)\*\*:\s*(.*)$/.exec(line);
      if (need) needsYou.push({ name: need[1], text: need[2] });
      continue;
    }
    if (!current) continue;
    let m: RegExpExecArray | null;
    if ((m = /^file: `(.+)`$/.exec(line))) current.file = m[1];
    else if (line === 'caption:') {
      while (i + 1 < lines.length && lines[i + 1].trim() === '') i++;
      if (lines[i + 1]?.startsWith('```')) {
        i += 2; const body: string[] = [];
        while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
        current.caption = body.join('\n').trim();
      }
    }
    else if ((m = /^pinned comment:\s*(.*)$/.exec(line))) current.pinnedComment = m[1].trim();
    else if ((m = /^\*\*song:\*\*\s*(.*)$/.exec(line))) current.song = m[1].trim();
    else if ((m = /^\*\*watch first:\*\*\s*(.*)$/.exec(line))) current.watchFirst = m[1].trim();
    else if ((m = /^QA:\s*(.*)$/.exec(line))) current.qa = m[1].trim();
  }
  return { items, needsYou };
}

async function readJson(file: string, maxBytes = 512_000): Promise<Record<string, unknown>> {
  try {
    if ((await stat(file)).size > maxBytes) return {};
    const value = JSON.parse(await readFile(file, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

export function registerTikTok(app: FastifyInstance, options: { tiktokDir?: string; soccaDir?: string; dataDir: string; now?: () => Date }) {
  const repo = () => options.tiktokDir ?? process.env.TIKTOK_DIR ?? path.join(os.homedir(), 'Documents/GitHub/tiktok');
  const soccaDir = () => options.soccaDir ?? process.env.SOCCA_DIR ?? path.join(os.homedir(), 'Documents/GitHub/socca');
  const doneFile = path.join(options.dataDir, 'tiktok-posted.json');
  let doneWrites: Promise<unknown> = Promise.resolve();
  async function doneIds(): Promise<Record<string, string>> {
    const value = await readJson(doneFile);
    return Object.fromEntries(Object.entries(value).filter(([, at]) => typeof at === 'string')) as Record<string, string>;
  }

  async function load() {
    const root = repo();
    const queueRoot = path.join(root, 'loop', 'queue');
    const weeks = (await readdir(queueRoot).catch(() => [] as string[])).filter(name => WEEK.test(name)).sort().reverse();
    let week = ''; let inbox = '';
    for (const name of weeks) {
      inbox = await readFile(path.join(queueRoot, name, 'INBOX.md'), 'utf8').catch(() => '');
      if (inbox) { week = name; break; }
    }
    const config = await readJson(path.join(root, 'loop', 'config.json'));
    const accounts = (config.accounts && typeof config.accounts === 'object' ? config.accounts : {}) as Record<string, { handle?: unknown }>;
    const handles = Object.fromEntries(Object.entries(accounts).map(([name, value]) => [name, typeof value?.handle === 'string' ? value.handle : '']));
    const posted = new Set<string>();
    try {
      for (const row of parseCsv(await readFile(path.join(root, 'loop', 'ledger.csv'), 'utf8'))) if (row.tiktok_id) posted.add(row.id);
    } catch { /* no ledger yet */ }
    const stateDir = path.join(root, 'loop', 'state');
    const report = await readFile(path.join(stateDir, 'report.md'), 'utf8').then(text => text.slice(0, 40_000)).catch(() => '');
    // When the weekly job last ran, and what the scheduler said if it failed after that.
    let lastRun: { name: string; at: string } | null = null;
    for (const name of (await readdir(stateDir).catch(() => [] as string[])).filter(item => /^weekly-.*\.log$/.test(item))) {
      const at = (await stat(path.join(stateDir, name)).catch(() => null))?.mtime;
      if (at && (!lastRun || at.toISOString() > lastRun.at)) lastRun = { name, at: at.toISOString() };
    }
    let schedulerError = '';
    const errInfo = await stat(path.join(stateDir, 'launchd.err')).catch(() => null);
    if (errInfo?.size && (!lastRun || errInfo.mtime.toISOString() > lastRun.at)) {
      schedulerError = (await readFile(path.join(stateDir, 'launchd.err'), 'utf8').catch(() => '')).trim().slice(-600);
    }
    const { items, needsYou } = parseInbox(inbox);
    return { root, queueRoot, week, items: items.filter(item => !posted.has(item.id)), needsYou, handles, report, lastRun, schedulerError, configured: Boolean(weeks.length || Object.keys(config).length) };
  }

  async function resolveClip(queueRoot: string, file: string) {
    if (!VIDEO.test(file)) throw fail('Clip not found.', 404);
    try {
      const rootReal = await realpath(queueRoot);
      const real = await realpath(file);
      if (!real.startsWith(rootReal + path.sep)) throw new Error('outside');
      const info = await stat(real);
      if (!info.isFile() || !info.size) throw new Error('empty');
      return { file: real, info };
    } catch { throw fail('Clip not found.', 404); }
  }

  app.get('/api/tiktok/queue', async () => {
    const state = await load();
    const done = await doneIds();
    const items: QueueItem[] = [];
    for (const item of state.items) {
      let bytes = 0; let version = '';
      try { const { info } = await resolveClip(state.queueRoot, item.file); bytes = info.size; version = `${info.size}:${info.mtimeMs}`; }
      catch { /* listed but missing: still show it so the user knows */ }
      const side = item.file ? await readJson(item.file.replace(/\.[^.]+$/, '.json')) : {};
      const song = item.song || (side.needs_song && typeof side.song_note === 'string' ? side.song_note : '');
      items.push({
        id: item.id, slot: item.slot, account: item.account, format: item.format, status: item.status, held: /^HOLD/i.test(item.slot),
        caption: item.caption || (typeof side.caption === 'string' ? side.caption : ''),
        pinnedComment: item.pinnedComment || (typeof side.pinned_comment === 'string' ? side.pinned_comment : ''),
        song, watchFirst: item.watchFirst, qa: item.qa || (typeof side.qa === 'string' ? side.qa : ''),
        bytes, version, url: bytes ? `/api/tiktok/queue/file?id=${encodeURIComponent(item.id)}` : '', done: Boolean(done[item.id]),
      });
      const goal = /socca-goal(\d+)$/.exec(item.id)?.[1];
      if (!bytes && goal) items[items.length - 1].soccaRendered = Boolean((await stat(path.join(soccaDir(), 'out', `goal_${goal.padStart(3, '0')}.mp4`)).catch(() => null))?.size);
    }
    const missingHandles = Object.entries(state.handles).filter(([, handle]) => !handle).map(([name]) => name);
    const currentWeek = isoWeek((options.now ?? (() => new Date()))());
    return {
      configured: state.configured, repo: state.root, week: state.week, currentWeek, stale: Boolean(state.week) && state.week !== currentWeek,
      lastRun: state.lastRun, schedulerError: state.schedulerError,
      items, needsYou: state.needsYou, handles: state.handles, missingHandles, report: state.report,
    };
  });

  app.get<{ Querystring: { id?: string; download?: string } }>('/api/tiktok/queue/file', async (request, reply) => {
    const id = typeof request.query.id === 'string' ? request.query.id : '';
    const state = await load();
    const item = state.items.find(entry => entry.id === id);
    if (!item?.file) throw fail('Clip not found.', 404);
    const { file, info } = await resolveClip(state.queueRoot, item.file);
    return streamFile(request, reply, file, info, `${item.id}${path.extname(file)}`, request.query.download === '1');
  });

  // A phone-side checklist only: it never touches the tiktok repo.
  app.post<{ Params: { id: string } }>('/api/tiktok/queue/:id/done', async request => {
    const id = z.string().regex(/^[A-Za-z0-9_.-]{1,120}$/).parse(request.params.id);
    const { done } = z.object({ done: z.boolean() }).parse(request.body);
    const write = doneWrites.then(async () => {
      const current = await doneIds();
      if (done) current[id] = new Date().toISOString(); else delete current[id];
      // keep the file small: the newest 500 marks are plenty for a weekly queue
      const next = Object.fromEntries(Object.entries(current).sort((a, b) => b[1].localeCompare(a[1])).slice(0, 500));
      await writeFile(`${doneFile}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(`${doneFile}.tmp`, doneFile);
    });
    doneWrites = write.catch(() => {});
    await write;
    return { id, done };
  });
}
