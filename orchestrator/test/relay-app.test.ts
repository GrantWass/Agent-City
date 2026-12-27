import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRelayApp } from '../src/relay/app.js';
import type { AdapterContext } from '../src/relay/types.js';

const headers = {};
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-city-test-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  let context: AdapterContext;
  let finish: () => void = () => {};
  let sends = 0;
  let closes = 0;
  const app = await createRelayApp({ dataDir: dir, logger: false, available: async () => true,
    catalogs: { codex: async () => [{ id: 'gpt-6-astra', label: 'GPT-6-Astra' }, { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' }], claude: async () => [], opencode: async () => [] },
    factory: (_provider, ctx) => {
      context = ctx;
      return {
        async send() { sends++; ctx.emit({ type: 'text', text: 'Working' }); await new Promise<void>(resolve => { finish = resolve; }); },
        async stop() { finish(); }, async close() { closes++; finish(); }, async approve() {},
      };
    },
  });
  cleanup.push(() => app.close());
  const project = (await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { path: dir } })).json();
  const session = (await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { projectId: project.id, provider: 'codex' } })).json().session;
  return { app, dir, project, session, getContext: () => context!, sends: () => sends, closes: () => closes };
}
describe('network-access laptop relay', () => {
  it('allows network clients without a pairing token', async () => {
    const { app } = await setup();
    for (const url of ['/api/status', '/api/projects', '/api/folders', '/api/sessions', '/api/models']) {
      expect((await app.inject({ url })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: '/api/status', headers })).json().providers).toHaveLength(3);
    expect((await app.inject({ url: '/api/models', headers })).json().codex).toEqual([{ id: 'astra', label: 'Astra', effort: 'medium', resolved: 'gpt-6.3-astra', current: 'GPT-6.3-Astra' }]);
  });
  it('starts chats on the newest model in a family and honours exact IDs', async () => {
    const { app, project, getContext } = await setup();
    const start = (model: string) => app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { projectId: project.id, provider: 'codex', model } });
    expect((await start('astra')).json().session.model).toBe('gpt-6.3-astra');
    expect(getContext().model).toBe('gpt-6.3-astra');
    expect((await start('gpt-6-astra')).json().session.model).toBe('gpt-6-astra');
    expect((await start('sol')).statusCode).toBe(503);
  });
  it('validates folders and deduplicates concurrent registrations', async () => {
    const { app, dir } = await setup();
    const responses = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: '/api/projects', headers, payload: { path: dir } })));
    expect(responses[0].json().id).toBe(responses[1].json().id);
    expect((await app.inject({ url: '/api/projects', headers })).json().projects).toHaveLength(1);
    expect((await app.inject({ method: 'POST', url: '/api/sessions', headers, payload: { projectId: 'missing', provider: 'codex' } })).statusCode).toBe(400);
  });
  it('stores notes on the laptop and keeps them across relay restarts', async () => {
    const { app, dir } = await setup();
    const created = await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { text: '  Ask about the release checklist.  ' } });
    expect(created.statusCode).toBe(201);
    const note = created.json().note;
    expect(note.text).toBe('Ask about the release checklist.');
    expect((await app.inject({ url: '/api/notes', headers })).json().notes).toHaveLength(1);
    const updated = await app.inject({ method: 'PATCH', url: `/api/notes/${note.id}`, headers, payload: { text: 'Ask about the rollback plan.' } });
    expect(updated.json().note.text).toBe('Ask about the rollback plan.');
    expect((await app.inject({ method: 'POST', url: '/api/notes', headers, payload: { text: ' ' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/notes/missing', headers, payload: { text: 'x' } })).statusCode).toBe(404);
    await app.close();
    const reopened = await createRelayApp({ dataDir: dir, logger: false, available: async () => true });
    cleanup.push(() => reopened.close());
    expect((await reopened.inject({ url: '/api/notes', headers })).json().notes[0].text).toBe('Ask about the rollback plan.');
    expect((await reopened.inject({ method: 'DELETE', url: `/api/notes/${note.id}`, headers })).statusCode).toBe(204);
    expect((await reopened.inject({ url: '/api/notes', headers })).json().notes).toHaveLength(0);
  });
  it('serializes concurrent note writes', async () => {
    const { app } = await setup();
    await Promise.all(Array.from({ length: 5 }, (_, index) => app.inject({ method: 'POST', url: '/api/notes', headers, payload: { text: `Note ${index}` } })));
    expect((await app.inject({ url: '/api/notes', headers })).json().notes).toHaveLength(5);
  });
  it('steers a running turn when the tool takes it, and otherwise sends in order afterwards', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-city-test-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const sent: string[] = [], steered: string[] = [];
    let finish = () => {}, accept = true;
    const app = await createRelayApp({ dataDir: dir, logger: false, available: async () => true, factory: () => ({
      async send(text) { sent.push(text); await new Promise<void>(resolve => { finish = resolve; }); },
      async steer(text) { if (accept) steered.push(text); return accept; },
      async stop() { finish(); }, async close() { finish(); }, async approve() {},
    }) });
    cleanup.push(() => app.close());
    const settle = () => new Promise(resolve => setTimeout(resolve, 5));
    const project = (await app.inject({ method: 'POST', url: '/api/projects', payload: { path: dir } })).json();
    const { id } = (await app.inject({ method: 'POST', url: '/api/sessions', payload: { projectId: project.id, provider: 'claude' } })).json().session;
    const say = async (text: string) => { expect((await app.inject({ method: 'POST', url: `/api/sessions/${id}/messages`, payload: { text } })).statusCode).toBe(202); await settle(); };
    const status = async () => (await app.inject({ url: `/api/sessions/${id}` })).json().session.status;
    await say('one'); await say('two');
    accept = false; await say('three');
    accept = true; await say('four'); // must not overtake three
    expect(steered).toEqual(['two']); expect(sent).toEqual(['one']);
    finish(); await settle();
    expect(sent).toEqual(['one', 'three\n\nfour']); expect(await status()).toBe('running');
    accept = false; await say('five');
    await app.inject({ method: 'POST', url: `/api/sessions/${id}/stop` }); await settle();
    expect(sent).toHaveLength(2); expect(await status()).toBe('idle');
    const events = (await app.inject({ url: `/api/sessions/${id}` })).json().events;
    expect(events.some((e: { type: string; text?: string }) => e.type === 'error' && e.text === 'Stopped before sending: five')).toBe(true);
    await say('six'); expect(sent.at(-1)).toBe('six');
  });
  it('keeps a turn alive independently of requests, queues overlap and supports stop', async () => {
    const { app, session, sends } = await setup();
    const url = `/api/sessions/${session.id}`;
    expect((await app.inject({ method: 'POST', url: `${url}/messages`, headers, payload: { text: 'Fix it' } })).statusCode).toBe(202);
    expect((await app.inject({ method: 'POST', url: `${url}/messages`, headers, payload: { text: 'Again' } })).statusCode).toBe(202);
    expect(sends()).toBe(1);
    const snapshot = (await app.inject({ url, headers })).json();
    expect(snapshot.session.title).toBe('Fix it');
    expect(snapshot.events.map((e: { type: string }) => e.type)).toEqual(['user', 'status', 'text', 'user']);
    await app.inject({ method: 'POST', url: `${url}/stop`, headers });
    await new Promise(resolve => setImmediate(resolve));
    expect((await app.inject({ url, headers })).json().session.status).toBe('idle');
  });
  it('validates permissions and rejects stale approval responses', async () => {
    const { app, session, getContext } = await setup();
    const url = `/api/sessions/${session.id}/approvals/approval-1`;
    getContext().emit({ type: 'approval', approvalId: 'approval-1', text: 'Run tests?' });
    expect((await app.inject({ method: 'POST', url, headers, payload: { decision: 'always' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url, headers, payload: { decision: 'allow' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers, payload: { decision: 'allow' } })).statusCode).toBe(409);
  });
  it('returns clear errors for expired sessions and malformed requests', async () => {
    const { app, session } = await setup();
    expect((await app.inject({ url: '/api/sessions/missing', headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/messages`, headers, payload: { text: ' ' } })).statusCode).toBe(400);
  });
  it('deletes a chat, stopping its running agent and removing it from the list', async () => {
    const { app, session, closes } = await setup();
    const url = `/api/sessions/${session.id}`;
    expect((await app.inject({ method: 'POST', url: `${url}/messages`, headers, payload: { text: 'Keep going' } })).statusCode).toBe(202);
    expect((await app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(204);
    expect(closes()).toBe(1);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/sessions', headers })).json().sessions).toHaveLength(0);
  });
  it('replays only missed SSE events after a phone reconnect and closes open streams on shutdown', async () => {
    const { app, session, getContext } = await setup();
    getContext().emit({ type: 'text', text: 'first' });
    getContext().emit({ type: 'text', text: 'second' });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`${address}/api/sessions/${session.id}/events?after=1`, { headers });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const chunk = new TextDecoder().decode((await reader.read()).value);
    expect(chunk).toContain('second');
    expect(chunk).not.toContain('first');
    getContext().emit({ type: 'text', text: 'live' });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('live');
    await app.close();
    expect((await reader.read()).done).toBe(true);
  });

  it('makes native approval events actionable and keeps remaining requests pending', async () => {
    const { app, session, getContext } = await setup();
    const context = getContext();
    context.emit({ type: 'approval', approvalId: 'first', text: 'Write file?' });
    context.emit({ type: 'approval', approvalId: 'second', text: 'Run command?' });
    const url = `/api/sessions/${session.id}`;
    expect((await app.inject({ url, headers })).json().session.status).toBe('awaiting_approval');
    context.emit({ type: 'status', status: 'running', approvalId: 'first' });
    expect((await app.inject({ url, headers })).json().session.status).toBe('awaiting_approval');
    context.emit({ type: 'status', status: 'running', approvalId: 'second' });
    expect((await app.inject({ url, headers })).json().session.status).toBe('running');
  });

});
