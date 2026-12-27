import Fastify from 'fastify';
import { registerVideos } from './videos.js';
import { registerVoice } from './voice.js';
import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, realpath, stat, writeFile, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createCodex } from './codex.js';
import { createClaude } from './claude.js';
import { createOpenCode } from './opencode.js';
import { registerI80 } from './i80.js';
import { registerSites } from './sites.js';
import { registerSocca } from './socca.js';
import { registerTikTok } from './tiktok.js';
import { createModels, installedCatalogs, type Catalogs } from './models.js';
import type { Adapter, AdapterContext, AgentEvent, Note, Project, Provider, Session } from './types.js';

const factories = { codex: createCodex, claude: createClaude, opencode: createOpenCode };
type Entry = { session: Session; events: AgentEvent[]; adapter: Adapter; listeners: Set<(event: AgentEvent) => void>; pending: Set<string>; streams: Set<ServerResponse>; active?: Promise<void>; queue: string[]; steering: Promise<void> };
const providerSchema = z.enum(['codex', 'claude', 'opencode']);
async function executableAvailable(command: string) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    try { await access(path.join(dir, command), constants.X_OK); return true; } catch { /* next directory */ }
  }
  return false;
}
export async function createRelayApp(options: {
  dataDir?: string; logger?: boolean; i80Dir?: string; soccaDir?: string; tiktokDir?: string; readSites?: () => Promise<unknown>; soccaUrl?: string; soccaSpawn?: boolean;
  factory?: (provider: Provider, context: AdapterContext) => Adapter;
  available?: (command: string) => Promise<boolean>;
  catalogs?: Catalogs;
  now?: () => Date;
}) {
  const app = Fastify({ logger: options.logger ?? true, bodyLimit: 128 * 1024 });
  const dataDir = options.dataDir ?? path.join(os.homedir(), '.agent-city');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  registerVoice(app, dataDir);
  const projectsFile = path.join(dataDir, 'projects.json');
  let projects: Project[] = [];
  try { projects = z.array(z.object({ id: z.string(), name: z.string(), path: z.string() })).parse(JSON.parse(await readFile(projectsFile, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const notesFile = path.join(dataDir, 'notes.json');
  let notes: Note[] = [];
  try { notes = z.array(z.object({ id: z.string(), text: z.string(), createdAt: z.string(), updatedAt: z.string() })).parse(JSON.parse(await readFile(notesFile, 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const entries = new Map<string, Entry>();
  const streams = new Set<ServerResponse>();
  const available = options.available ?? executableAvailable;
  const models = createModels(options.catalogs ?? installedCatalogs());
  const uiDir = fileURLToPath(new URL('../../../frontend/dist/', import.meta.url));
  const problem = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof z.ZodError ? 400 : (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) app.log.error(error);
    void reply.code(status).send({ error: error instanceof Error ? error.message : 'Unexpected error' });
  });
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
  });
  function entry(id: string) {
    const value = entries.get(id);
    if (!value) throw problem('Chat not found. The relay may have restarted; start a new chat.', 404);
    return value;
  }
  // Serialize project and note writes so overlapping requests cannot lose data.
  let projectWrites = Promise.resolve();
  let noteWrites: Promise<unknown> = Promise.resolve();
  app.get('/api/status', async () => ({ hostname: os.hostname(), providers: await Promise.all(
    ([['codex', 'Codex'], ['claude', 'Claude Code'], ['opencode', 'OpenCode']] as const).map(async ([id, name]) => ({ id, name, available: await available(id) }))
  ) }));
  app.get('/api/models', async () => models.list());
  app.get('/api/projects', async () => ({ projects }));
  registerVideos(app, { soccaDir: options.soccaDir, tiktokDir: options.tiktokDir });
  registerI80(app, { i80Dir: options.i80Dir, projectPaths: () => projects.map(project => project.path) });
  registerSocca(app, { soccaDir: options.soccaDir, soccaUrl: options.soccaUrl, spawn: options.soccaSpawn, tiktokDir: options.tiktokDir });
  registerSites(app, options.readSites);
  registerTikTok(app, { tiktokDir: options.tiktokDir, soccaDir: options.soccaDir, dataDir, now: options.now });
  app.post('/api/projects', async (request, reply) => {
    const body = z.object({ path: z.string().trim().min(1), name: z.string().trim().min(1).max(100).optional() }).parse(request.body);
    const folder = await realpath(body.path.startsWith('~/') ? path.join(os.homedir(), body.path.slice(2)) : body.path);
    if (!(await stat(folder)).isDirectory()) throw problem('Choose a directory.');
    let project: Project | undefined;
    const write = projectWrites.then(async () => {
      project = projects.find(p => p.path === folder);
      if (project) return;
      project = { id: randomUUID(), path: folder, name: body.name ?? path.basename(folder) };
      const next = [...projects, project];
      await writeFile(`${projectsFile}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(`${projectsFile}.tmp`, projectsFile);
      projects = next;
    });
    projectWrites = write.catch(() => {});
    await write;
    return reply.code(201).send(project);
  });
  app.get('/api/notes', async () => ({ notes }));
  app.post('/api/notes', async (request, reply) => {
    const { text } = z.object({ text: z.string().trim().min(1).max(20_000) }).parse(request.body);
    const now = new Date().toISOString();
    const note: Note = { id: randomUUID(), text, createdAt: now, updatedAt: now };
    const write = noteWrites.then(async () => {
      if (notes.length >= 500) throw problem('Note limit reached. Delete a note to add another.', 409);
      const next = [note, ...notes];
      await writeFile(`${notesFile}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(`${notesFile}.tmp`, notesFile);
      notes = next;
    });
    noteWrites = write.catch(() => {});
    await write;
    return reply.code(201).send({ note });
  });
  app.patch<{ Params: { id: string } }>('/api/notes/:id', async request => {
    const { text } = z.object({ text: z.string().trim().min(1).max(20_000) }).parse(request.body);
    const write = noteWrites.then(async () => {
      const existing = notes.find(note => note.id === request.params.id);
      if (!existing) throw problem('Note not found.', 404);
      const updated: Note = { ...existing, text, updatedAt: new Date().toISOString() };
      const next = notes.map(note => note.id === updated.id ? updated : note);
      await writeFile(`${notesFile}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(`${notesFile}.tmp`, notesFile);
      notes = next;
      return updated;
    });
    noteWrites = write.catch(() => {});
    return { note: await write };
  });
  app.delete<{ Params: { id: string } }>('/api/notes/:id', async (request, reply) => {
    const write = noteWrites.then(async () => {
      if (!notes.some(note => note.id === request.params.id)) throw problem('Note not found.', 404);
      const next = notes.filter(note => note.id !== request.params.id);
      await writeFile(`${notesFile}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
      await rename(`${notesFile}.tmp`, notesFile);
      notes = next;
    });
    noteWrites = write.catch(() => {});
    await write;
    return reply.code(204).send();
  });
  app.get('/api/folders', async request => {
    const query = z.object({ path: z.string().optional() }).parse(request.query);
    const folder = await realpath(query.path ?? os.homedir());
    const children = await readdir(folder, { withFileTypes: true });
    return { path: folder, parent: path.dirname(folder), folders: children.filter(f => f.isDirectory() && !f.name.startsWith('.'))
      .map(f => ({ name: f.name, path: path.join(folder, f.name) })).sort((a, b) => a.name.localeCompare(b.name)) };
  });
  app.get('/api/sessions', async () => ({ sessions: [...entries.values()].map(e => e.session).reverse() }));
  app.post('/api/sessions', async (request, reply) => {
    const body = z.object({ projectId: z.string(), provider: providerSchema, model: z.string().trim().max(200).optional(), agent: z.string().trim().max(100).optional() }).parse(request.body);
    const project = projects.find(p => p.id === body.projectId);
    if (!project) throw problem('Choose a registered project.');
    if (!await available(body.provider)) throw problem(`Install and sign in to ${body.provider} on your laptop first.`);
    // Resolved once per chat, so a new release never switches models mid-conversation.
    const model = await models.resolve(body.provider, body.model);
    if (entries.size >= 100) throw problem('Chat limit reached. Restart the relay to clear in-memory chats.', 409);
    const session: Session = { ...body, model, id: randomUUID(), title: 'New chat', status: 'idle', createdAt: new Date().toISOString() };
    const events: AgentEvent[] = [];
    const listeners = new Set<(event: AgentEvent) => void>();
    const pending = new Set<string>();
    const context: AdapterContext = { cwd: project.path, model, agent: body.agent || undefined,
      onSession: id => { context.sessionId = id; },
      emit: event => {
        if (event.type === 'approval' && event.approvalId) pending.add(event.approvalId);
        if (event.type === 'status' && event.approvalId) pending.delete(event.approvalId);
        if (event.type === 'status' && event.status === 'running' && pending.size) event = { ...event, status: 'awaiting_approval' };
        if (event.type === 'status' && event.status) session.status = event.status;
        const full = { ...event, id: events.length + 1, createdAt: new Date().toISOString() };
        events.push(full);
        for (const listener of listeners) listener(full);
        if (event.type === 'approval') context.emit({ type: 'status', status: 'awaiting_approval' });
      },
    };
    const adapter = options.factory ? options.factory(body.provider, context) : factories[body.provider](context);
    entries.set(session.id, { session, events, listeners, adapter, pending, streams: new Set(), queue: [], steering: Promise.resolve() });
    return reply.code(201).send({ session });
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id', async request => {
    const e = entry(request.params.id); return { session: e.session, events: e.events };
  });
  function emit(e: Entry, event: Omit<AgentEvent, 'id' | 'createdAt'>) {
    if (event.status) e.session.status = event.status;
    const full = { ...event, id: e.events.length + 1, createdAt: new Date().toISOString() };
    e.events.push(full); for (const listener of e.listeners) listener(full);
  }
  async function work(e: Entry, first: string) {
    for (let text: string | undefined = first; text !== undefined;) {
      emit(e, { type: 'status', status: 'running' });
      let status = 'idle';
      try { await e.adapter.send(text); }
      catch (error) { status = 'error'; emit(e, { type: 'error', text: error instanceof Error ? error.message : String(error) }); }
      e.pending.clear();
      let steering;
      do { steering = e.steering; await steering; } while (steering !== e.steering);
      // No awaits from here on, so a new message either joins this queue or starts its own turn.
      text = e.queue.length ? e.queue.splice(0).join('\n\n') : undefined;
      if (text === undefined) { e.active = undefined; emit(e, { type: 'status', status }); }
    }
  }
  app.post<{ Params: { id: string } }>('/api/sessions/:id/messages', async (request, reply) => {
    const { text } = z.object({ text: z.string().trim().min(1).max(100_000) }).parse(request.body);
    const e = entry(request.params.id);
    if (!e.events.length) e.session.title = text.slice(0, 70);
    emit(e, { type: 'user', text });
    if (e.active) {
      // Codex and Claude Code read this mid-turn. Otherwise it is sent when the turn ends, in order.
      e.steering = e.steering.then(async () => {
        if (e.queue.length || !await (e.adapter.steer?.(text) ?? false)) e.queue.push(text);
      }).catch(() => { e.queue.push(text); });
    } else e.active = work(e, text);
    return reply.code(202).send({ ok: true });
  });
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const e = entry(request.params.id);
    await e.adapter.close();
    for (const stream of e.streams) stream.end();
    entries.delete(request.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/sessions/:id/stop', async request => {
    const e = entry(request.params.id);
    const unsent = e.queue.splice(0);
    if (unsent.length) emit(e, { type: 'error', text: `Stopped before sending: ${unsent.join('\n\n')}` });
    await e.adapter.stop(); return { ok: true };
  });
  app.post<{ Params: { id: string; approvalId: string } }>('/api/sessions/:id/approvals/:approvalId', async request => {
    const { decision } = z.object({ decision: z.enum(['allow', 'deny']) }).parse(request.body);
    const e = entry(request.params.id);
    if (!e.pending.has(request.params.approvalId)) throw problem('This permission request has expired.', 409);
    await e.adapter.approve(request.params.approvalId, decision);
    e.pending.delete(request.params.approvalId);
    emit(e, { type: 'status', status: e.pending.size ? 'awaiting_approval' : 'running', approvalId: request.params.approvalId });
    return { ok: true };
  });
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/sessions/:id/events', async (request, reply) => {
    const e = entry(request.params.id);
    const after = z.coerce.number().int().nonnegative().parse(request.query.after ?? 0);
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (event: AgentEvent) => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded && !reply.raw.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)) {
        // A slow or suspended phone reconnects using its last received event ID.
        reply.raw.end();
      }
    };
    streams.add(reply.raw); e.streams.add(reply.raw);
    const heartbeat = setInterval(() => { if (!reply.raw.writableEnded) reply.raw.write(': keepalive\n\n'); }, 15_000);
    e.listeners.add(send);
    reply.raw.on('close', () => { clearInterval(heartbeat); e.listeners.delete(send); streams.delete(reply.raw); e.streams.delete(reply.raw); });
    for (const event of e.events) if (event.id > after) send(event);
    if (!reply.raw.writableEnded) reply.raw.write(': connected\n\n');
  });
  app.get('/*', async (request, reply) => {
    if (request.url.startsWith('/api/')) return reply.code(404).send({ error: 'Unknown endpoint' });
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const filename = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.resolve(uiDir, filename);
    if (!file.startsWith(`${path.resolve(uiDir)}${path.sep}`)) return reply.code(404).send();
    try {
      const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
      return reply.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'").type(types[path.extname(file)] ?? 'application/octet-stream').send(await readFile(file));
    } catch { return reply.code(404).send({ error: 'Build the frontend with npm run build, or open the Vite development URL.' }); }
  });
  app.addHook('preClose', async () => { for (const stream of streams) stream.end(); });
  app.addHook('onClose', async () => {
    await Promise.allSettled([...entries.values()].map(e => e.adapter.close()));
  });
  return app;
}
