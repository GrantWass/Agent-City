import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Adapter, AdapterContext } from './types.js';

type NativeEvent = { type: string; data?: Record<string, any> };

/** OpenCode V2's stream is live-only. The relay owns it, independent of phone connections. */
export function createOpenCode(context: AdapterContext): Adapter {
  let child: ChildProcessWithoutNullStreams | undefined;
  let sessionId = context.sessionId;
  let baseUrl = '';
  let ready: Promise<void> | undefined;
  let closed = false;
  let failure: Error | undefined;
  let pending: { resolve(): void; reject(error: Error): void } | undefined;
  let activeTurn: Promise<void> | undefined;
  let streamConnected: (() => void) | undefined;
  const password = randomBytes(32).toString('base64url');
  const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
  let controller = new AbortController();
  let generation = 0;
  const exited = new WeakSet<ChildProcessWithoutNullStreams>();
  const approvals = new Set<string>();
  const textParts = new Map<string, string>();

  function fail(error: Error) {
    failure = error;
    pending?.reject(error);
    pending = undefined;
  }
  async function request(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    const response = await fetch(`${baseUrl}${path}`, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) throw new Error(`OpenCode ${response.status}: ${(await response.text()).slice(0,1000)}`);
    return response.status === 204 ? undefined : response.json();
  }
  function receive(event: NativeEvent) {
    if (event.type === 'server.connected') { streamConnected?.(); return; }
    const data = event.type === 'form.created' ? event.data?.form ?? {} : event.data ?? {};
    if (data.sessionID !== sessionId) return;
    const key = `${data.assistantMessageID}:${data.ordinal}`;
    switch (event.type) {
      case 'session.text.delta':
        if (typeof data.delta === 'string') {
          textParts.set(key, (textParts.get(key) ?? '') + data.delta);
          context.emit({ type: 'text', text: data.delta });
        }
        break;
      case 'session.text.ended': {
        const seen = textParts.get(key) ?? '';
        if (typeof data.text === 'string' && data.text.startsWith(seen) && data.text.length > seen.length)
          context.emit({ type: 'text', text: data.text.slice(seen.length) });
        textParts.delete(key);
        break;
      }
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed':
      case 'session.tool.progress':
        context.emit({ type: 'tool', status: event.type.split('.').at(-1), text: JSON.stringify(data).slice(0,16000) });
        break;
      case 'permission.asked':
        approvals.add(data.id);
        context.emit({ type: 'approval', approvalId: data.id, text: `${data.action}: ${(data.resources ?? []).join(', ')}${data.message ? `\n${data.message}` : ''}` });
        break;
      case 'permission.replied':
        approvals.delete(data.requestID);
        context.emit({ type: 'status', status: 'running', approvalId: data.requestID, text: 'OpenCode permission request resolved.' });
        break;
      case 'session.execution.failed':
        pending?.reject(new Error(typeof data.error?.message === 'string' ? data.error.message : JSON.stringify(data.error)));
        pending = undefined;
        break;
      case 'session.execution.succeeded':
      case 'session.execution.interrupted':
        pending?.resolve();
        pending = undefined;
        break;
      case 'form.created':
        context.emit({ type: 'tool', text: `OpenCode asked: ${data.title ?? 'Additional input'}\n${JSON.stringify(data.fields ?? {})}\nPlease answer in your next chat message.`, status: 'needs-input' });
        void request(`/api/session/${encodeURIComponent(sessionId!)}/form/${encodeURIComponent(data.id)}?message=${encodeURIComponent('This client accepts plain chat replies, not structured forms. Ask the question in your response and wait for the user to answer in their next message.')}`, undefined, 'DELETE').catch(error => {
          fail(error);
          void request(`/api/session/${encodeURIComponent(sessionId!)}/interrupt?resume=false`, {}).catch(() => {});
        });
        break;
    }
  }
  async function stream(response: Response, epoch: number) {
    if (!response.body) throw new Error('OpenCode did not provide an event stream.');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('OpenCode event stream disconnected; stop and retry this turn.');
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buffer.slice(0,boundary);
          buffer = buffer.slice(boundary + (buffer[boundary] === '\r' ? 4 : 2));
          const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          let event = JSON.parse(data);
          if (typeof event === 'string') event = JSON.parse(event);
          if (epoch === generation) receive(event);
        }
      }
    } finally { reader.releaseLock(); }
  }
  async function start() {
    if (closed) throw new Error('OpenCode adapter is closed.');
    const epoch = generation;
    child = spawn(process.env.OPENCODE_BIN || 'opencode', ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd: context.cwd, env: { ...process.env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password }, stdio: 'pipe', detached: process.platform !== 'win32',
    });
    const server = child;
    server.once('close', () => exited.add(server));
    await new Promise<void>((resolve,reject) => {
      let output = '';
      const timer = setTimeout(() => { child?.kill(); reject(new Error('OpenCode server startup timed out. Install OpenCode V2 and authenticate on the laptop.')); }, 20_000);
      const finish = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve(); };
      server.once('error', error => { if (epoch === generation) fail(error); finish(error); });
      child!.once('exit', code => { const error = new Error(`OpenCode server exited (${code ?? 'signal'}).`); if (!closed && epoch === generation) fail(error); finish(error); });
      const read = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-8192);
        const match = output.match(/(?:server listening on|opencode server listening on) (http:\/\/127\.0\.0\.1:\d+)/i);
        if (match) { baseUrl = match[1]; finish(); }
      };
      child!.stdout.on('data', read);
      child!.stderr.on('data', read);
    });
    const info = await request('/api/info');
    if (!String(info.version ?? '').startsWith('2.')) throw new Error('This adapter requires OpenCode V2.');
    if (!sessionId) {
      const model = context.model ? parseOpenCodeModel(context.model) : undefined;
      const result = await request('/api/session', { location: { directory: context.cwd }, ...(context.agent ? { agent: context.agent } : {}), ...(model ? { model } : {}) });
      sessionId = result.data.id;
      context.onSession(sessionId!);
    }
    const response = await fetch(`${baseUrl}/api/event`, { headers, signal: controller.signal });
    if (!response.ok) throw new Error(`OpenCode event stream failed (${response.status}).`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OpenCode event stream did not become ready.')), 10_000);
      streamConnected = () => { clearTimeout(timer); resolve(); };
      void stream(response, epoch).catch(error => {
        clearTimeout(timer);
        reject(error);
        if (!closed && epoch === generation) { fail(error); void request(`/api/session/${encodeURIComponent(sessionId!)}/interrupt?resume=false`, {}).catch(() => {}); }
      });
    });
  }
  function kill(server: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
    try {
      if (process.platform !== 'win32' && server.pid) process.kill(-server.pid, signal);
      else server.kill(signal);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
  async function dispose() {
    generation++;
    controller.abort();
    streamConnected = undefined;
    const server = child;
    child = undefined;
    if (!server) return;
    if (exited.has(server)) { kill(server, 'SIGKILL'); return; }
    const terminated = new Promise<void>(resolve => server.once('close', () => resolve()));
    kill(server, 'SIGTERM');
    const timer = setTimeout(() => kill(server, 'SIGKILL'), 1500);
    try { await terminated; } finally { clearTimeout(timer); kill(server, 'SIGKILL'); }
  }
  async function ensureReady() {
    if (closed) throw new Error('OpenCode adapter is closed.');
    if (!ready || failure) {
      failure = undefined;
      ready = (async () => {
        await dispose();
        controller = new AbortController();
        await start();
      })().catch(async error => {
        await dispose();
        fail(error);
        throw error;
      });
    }
    await ready;
    if (failure) throw failure;
  }
  return {
    async send(text) {
      await ensureReady();
      if (pending) throw new Error('OpenCode is already running a turn.');
      const completed = new Promise<void>((resolve,reject) => { pending = { resolve, reject }; });
      activeTurn = completed;
      // Attach a handler before the prompt HTTP request: failures can arrive on SSE immediately.
      void completed.catch(() => {});
      try {
        await request(`/api/session/${encodeURIComponent(sessionId!)}/prompt`, { text });
        await completed;
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); throw error; }
      finally { activeTurn = undefined; approvals.clear(); textParts.clear(); }
    },
    async stop() {
      if (!ready) return;
      await ready;
      if (sessionId) await request(`/api/session/${encodeURIComponent(sessionId)}/interrupt?resume=false`, {});
      if (activeTurn) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([activeTurn, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('OpenCode did not acknowledge interruption.')), 10_000); })]);
        } finally { if (timer) clearTimeout(timer); }
      }
      approvals.clear();
    },
    async approve(id, decision) {
      if (!approvals.has(id)) throw new Error('This OpenCode approval is no longer pending.');
      await request(`/api/session/${encodeURIComponent(sessionId!)}/permission/${encodeURIComponent(id)}/reply`, { decision: decision === 'allow' ? 'once' : 'reject' });
      approvals.delete(id);
    },
    async close() {
      if (closed) return;
      try { await this.stop(); } catch { /* A failed server still needs process cleanup. */ }
      closed = true;
      pending?.reject(new Error('OpenCode session closed.')); pending = undefined;
      await dispose();
    },
  };
}

export function parseOpenCodeModel(value: string) {
  const slash = value.indexOf('/');
  if (slash < 1 || slash === value.length - 1) throw new Error('OpenCode models use provider/model (optionally #variant).');
  const [id, variant] = value.slice(slash + 1).split('#');
  return { providerID: value.slice(0, slash), id, ...(variant ? { variant } : {}) };
}
