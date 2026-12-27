import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Stats } from 'node:fs';
import { readdir, realpath, stat, unlink } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';
import { videoThumbnail } from './video-assets.js';
import { videoLabels } from './video-labels.js';
import type { Project } from './types.js';

const mime: Record<string, string> = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.m4v': 'video/mp4' };
const missing = () => Object.assign(new Error('Video not found.'), { statusCode: 404 });

// Reference clips a TikTok render is trying to match, kept in the tiktok repo's research/clips
// (measurement copies, never re-uploaded). Only these names can be served, and only from there.
const REFERENCE_DIR = 'research/clips';
const REFERENCES: Record<string, string> = {
  'mc_1.mp4': '@mindconnect21 · ring escape (song)', 'mc_4.mp4': '@mindconnect21 · ring escape', 'mc_5.mp4': '@mindconnect21 · ring escape',
  'mc_2.mp4': '@mindconnect21 · power doubles each hit', 'mc_0.mp4': '@mindconnect21 · power doubles',
  'hackshop8_top2.mp4': '@hackshop8 · 3D softness sweep', 'hackshop8_top4.mp4': '@hackshop8 · 3D soft-body compilation', 'hackshop8_top1.mp4': '@hackshop8 · soft-body compilation',
  'bm_0.mp4': '@bouncemarbles · beat course', 'bm_1.mp4': '@bouncemarbles · beat course', 'bm_2.mp4': '@bouncemarbles · beat course',
  'neon.bounce_top1.mp4': '@neon.bounce · top post', 'neon.bounce_top2.mp4': '@neon.bounce · 2nd post', 'neon.bounce_top3.mp4': '@neon.bounce · 3rd post',
};
export function referencesFor(relative: string) {
  const name = relative.toLowerCase();
  if (/ring/.test(name)) return ['mc_1.mp4', 'mc_4.mp4', 'mc_5.mp4'];
  if (/power/.test(name)) return ['mc_2.mp4', 'mc_0.mp4'];
  if (/course|bouncemarbles/.test(name)) return ['bm_0.mp4', 'bm_1.mp4', 'bm_2.mp4'];
  if (/sweep|soft|squeeze/.test(name)) return ['hackshop8_top2.mp4', 'hackshop8_top4.mp4', 'hackshop8_top1.mp4'];
  return ['neon.bounce_top1.mp4', 'neon.bounce_top2.mp4', 'neon.bounce_top3.mp4'];
}
export function registerVideos(app: FastifyInstance, options: { projects: () => Project[]; soccaDir?: string; tiktokDir?: string }) {
  function sources() {
    const socca = options.soccaDir ?? process.env.SOCCA_DIR ?? path.join(os.homedir(), 'Documents/GitHub/socca');
    const tiktok = options.tiktokDir ?? process.env.TIKTOK_DIR ?? path.join(os.homedir(), 'Documents/GitHub/tiktok');
    return [{ id: 'socca', name: 'Socca', path: socca }, { id: 'tiktok', name: 'TikTok', path: tiktok }, ...options.projects().filter(p => ![socca, tiktok].some(root => path.resolve(p.path) === path.resolve(root)))];
  }
  async function resolve(source: string, relative: string) {
    const project = sources().find(p => p.id === source);
    if (!project || !mime[path.extname(relative).toLowerCase()]) throw missing();
    try {
      const root = await realpath(path.join(project.path, 'out'));
      const file = await realpath(path.resolve(root, relative));
      if (!file.startsWith(root + path.sep) || file !== path.resolve(root, relative)) throw missing();
      const info = await stat(file);
      if (!info.isFile() || !info.size) throw missing();
      return { file, info };
    } catch { throw missing(); }
  }
  async function resolveReference(name: string) {
    const tiktok = sources().find(p => p.id === 'tiktok');
    if (!tiktok || !Object.hasOwn(REFERENCES, name)) throw missing();
    try {
      const root = await realpath(path.join(tiktok.path, REFERENCE_DIR));
      const file = await realpath(path.join(root, name));
      if (file !== path.join(root, name)) throw missing();
      const info = await stat(file);
      if (!info.isFile() || !info.size) throw missing();
      return { file, info };
    } catch { throw missing(); }
  }
  async function availableReferences(relative: string) {
    const found: { name: string; label: string; url: string }[] = [];
    for (const name of referencesFor(relative)) {
      try { await resolveReference(name); found.push({ name, label: REFERENCES[name], url: `/api/videos/tiktok/reference?file=${encodeURIComponent(name)}` }); } catch { /* not downloaded */ }
    }
    return found;
  }
  app.get('/api/videos', async () => {
    const videos: { source: string; project: string; name: string; file: string; bytes: number; updatedAt: string; url: string; version: string; title: string; purpose: string; detail: string; labelSource: string; caption: string; references: { name: string; label: string; url: string }[] }[] = [];
    for (const project of sources()) {
      const root = path.join(project.path, 'out');
      async function walk(dir: string, depth: number): Promise<void> {
        const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        });
        for (const entry of entries) {
          if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
          const file = path.join(dir, entry.name);
          if (entry.isDirectory() && depth < 5) await walk(file, depth + 1);
          if (!entry.isFile() || !mime[path.extname(file).toLowerCase()]) continue;
          const relative = path.relative(root, file);
          try {
            const { info } = await resolve(project.id, relative);
            videos.push({ ...await videoLabels(project, relative), version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`, source: project.id, project: project.name, name: entry.name, file: relative, bytes: info.size, updatedAt: info.mtime.toISOString(), url: `/api/videos/${encodeURIComponent(project.id)}/file?file=${encodeURIComponent(relative)}`, references: project.id === 'tiktok' ? await availableReferences(relative) : [] });
          } catch { /* A render may have been moved while listing. */ }
        }
      }
      await walk(root, 0);
    }
    return { videos: videos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
  });
  app.get<{ Params: { source: string }; Querystring: { file?: string } }>('/api/videos/:source/thumbnail', async (request, reply) => {
    if (typeof request.query.file !== 'string') throw missing();
    const { file, info } = await resolve(request.params.source, request.query.file);
    try {
      const asset = await videoThumbnail(file, `${info.size}:${info.mtimeMs}`);
      return reply.type('image/jpeg').header('Cache-Control', 'private, max-age=3600').send(createReadStream(asset));
    } catch {
      return reply.code(503).send({ error: 'Thumbnail unavailable.' });
    }
  });
  app.delete<{ Params: { source: string }; Querystring: { file?: string } }>('/api/videos/:source/file', async (request, reply) => {
    const { version } = z.object({ version: z.string().min(1) }).parse(request.body);
    if (typeof request.query.file !== 'string') throw missing();
    const { file, info } = await resolve(request.params.source, request.query.file);
    if (version !== `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`) return reply.code(409).send({ error: 'This video changed. Refresh and review it before deleting.' });
    await unlink(file);
    return reply.code(204).send();
  });
  app.get<{ Querystring: { file?: string } }>('/api/videos/tiktok/reference', async (request, reply) => {
    if (typeof request.query.file !== 'string') throw missing();
    const { file, info } = await resolveReference(request.query.file);
    return streamFile(request, reply, file, info, request.query.file, false);
  });
  app.get<{ Params: { source: string }; Querystring: { file?: string; download?: string } }>('/api/videos/:source/file', async (request, reply) => {
    if (typeof request.query.file !== 'string') throw missing();
    const { file, info } = await resolve(request.params.source, request.query.file);
    return streamFile(request, reply, file, info, request.query.file, request.query.download === '1');
  });
}
export function streamFile(request: FastifyRequest, reply: FastifyReply, file: string, info: Stats, requested: string, download: boolean) {
  reply.header('Cache-Control', 'private, no-cache');
  reply.type(mime[path.extname(file).toLowerCase()]).header('Accept-Ranges', 'bytes');
  reply.header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(path.basename(requested, path.extname(requested)) + path.extname(file)).replace(/'/g, '%27')}`);
  let start = 0; let end = info.size - 1;
  if (request.headers.range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
    if (match && (match[1] || match[2])) {
      start = match[1] ? Number(match[1]) : Math.max(0, info.size - Number(match[2]));
      end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
    } else start = info.size;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= info.size) return reply.code(416).header('Content-Range', `bytes */${info.size}`).send();
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${info.size}`);
  }
  reply.header('Content-Length', end - start + 1);
  return reply.send(createReadStream(file, { start, end }));
}
