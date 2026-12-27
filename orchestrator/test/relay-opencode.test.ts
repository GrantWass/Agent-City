import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOpenCode, parseOpenCodeModel } from '../src/relay/opencode.js';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));

describe('OpenCode V2 adapter', () => {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let fetchMock: ReturnType<typeof vi.fn>;
  let child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn>; exitCode: number | null };
  const encode = new TextEncoder();
  const event = (type: string, data: Record<string, unknown>) => stream.enqueue(encode.encode(`data: ${JSON.stringify({ type, data: { sessionID: 'ses_test', ...data } })}\n\n`));
  beforeEach(() => {
    child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: vi.fn(() => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); }) });
    mocks.spawn.mockImplementation(() => {
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, kill: vi.fn(() => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); }) });
      queueMicrotask(() => child.stdout.write('server listening on http://127.0.0.1:4567\n')); return child; });
    fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/api/info')) return Response.json({ version: '2.0.32' });
      if (url.endsWith('/api/session')) return Response.json({ data: { id: 'ses_test' } });
      if (url.endsWith('/api/event')) return new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(encode.encode('data: {"type":"server.connected","data":{}}\n\n')); } }));
      if (url.includes('/interrupt')) { event('session.execution.interrupted', {}); return new Response(null, { status: 204 }); }
      if (url.includes('/reply') || url.includes('/form/')) return new Response(null, { status: 204 });
      return Response.json({ data: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('subscribes before prompting, relays text and approval, and waits for execution completion', async () => {
    const emit = vi.fn();
    const onSession = vi.fn();
    const adapter = createOpenCode({ cwd: '/tmp/project', model: 'provider/model#fast', agent: 'build', emit, onSession });
    let done = false;
    const turn = adapter.send('hello').then(() => { done = true; });
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    expect(done).toBe(false);
    expect(onSession).toHaveBeenCalledWith('ses_test');
    const create = fetchMock.mock.calls.find(([url]) => url.endsWith('/api/session'))!;
    expect(JSON.parse(create[1].body)).toEqual({ location: { directory: '/tmp/project' }, model: { providerID: 'provider', id: 'model', variant: 'fast' }, agent: 'build' });
    event('session.text.delta', { assistantMessageID: 'msg_1', ordinal: 0, delta: 'Hello' });
    event('session.text.ended', { assistantMessageID: 'msg_1', ordinal: 0, text: 'Hello' });
    event('permission.asked', { id: 'per_1', action: 'shell', resources: ['npm test'] });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'approval', approvalId: 'per_1' })));
    expect(emit.mock.calls.filter(([e]) => e.type === 'text')).toHaveLength(1);
    await adapter.approve('per_1', 'allow');
    expect(JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/reply'))![1].body)).toEqual({ decision: 'once' });
    event('session.execution.succeeded', {});
    await turn;
    expect(done).toBe(true);
    await adapter.close();
    expect(child.kill).toHaveBeenCalled();
  });

  it('resumes the exact session and rejects execution failures', async () => {
    const adapter = createOpenCode({ cwd: '/tmp/project', sessionId: 'ses_test', emit: vi.fn(), onSession: vi.fn() });
    const turn = adapter.send('continue');
    const rejection = expect(turn).rejects.toThrow('provider unavailable');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/api/session'))).toBe(false);
    event('session.execution.failed', { error: { message: 'provider unavailable' } });
    await rejection;
    await adapter.close();
  });

  it('does not silently wait forever after the event stream disconnects', async () => {
    const adapter = createOpenCode({ cwd: '/tmp/project', emit: vi.fn(), onSession: vi.fn() });
    const turn = adapter.send('hello');
    const rejection = expect(turn).rejects.toThrow('event stream disconnected');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    stream.close();
    await rejection;
    await adapter.close();
  });

  it('cancels unsupported forms with an explanation so the agent cannot hang', async () => {
    const emit = vi.fn();
    const adapter = createOpenCode({ cwd: '/tmp/project', emit, onSession: vi.fn() });
    const turn = adapter.send('hello');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    stream.enqueue(encode.encode(`data: ${JSON.stringify({ type: 'form.created', data: { form: { id: 'form_1', sessionID: 'ses_test', title: 'Choose a color', fields: {} } } })}\n\n`));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url.includes('/form/form_1') && init.method === 'DELETE')).toBe(true));
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool', text: expect.stringContaining('Choose a color') }));
    event('session.execution.succeeded', {});
    await turn;
    await adapter.close();
  });

  it('waits for interruption before allowing another turn', async () => {
    const adapter = createOpenCode({ cwd: '/tmp/project', emit: vi.fn(), onSession: vi.fn() });
    const turn = adapter.send('hello');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    await adapter.stop();
    await turn;
    await adapter.close();
  });

  it('restarts after a stream failure and keeps the native session', async () => {
    const adapter = createOpenCode({ cwd: '/tmp/project', emit: vi.fn(), onSession: vi.fn() });
    const first = adapter.send('first');
    const rejection = expect(first).rejects.toThrow('event stream disconnected');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    stream.close();
    await rejection;
    const second = adapter.send('retry');
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/prompt'))).toHaveLength(2));
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/api/session'))).toHaveLength(1);
    event('session.execution.succeeded', {});
    await second;
    await adapter.close();
  });

  it('clears approvals resolved through another native client', async () => {
    const emit = vi.fn();
    const adapter = createOpenCode({ cwd: '/tmp/project', emit, onSession: vi.fn() });
    const turn = adapter.send('hello');
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.endsWith('/prompt'))).toBe(true));
    event('permission.asked', { id: 'per_external', action: 'shell', resources: ['npm test'] });
    event('permission.replied', { requestID: 'per_external', reply: 'once' });
    await vi.waitFor(() => expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'status', approvalId: 'per_external' })));
    await expect(adapter.approve('per_external', 'allow')).rejects.toThrow('no longer pending');
    event('session.execution.succeeded', {});
    await turn;
    await adapter.close();
  });

  it('validates model references instead of silently selecting another model', () => {
    expect(parseOpenCodeModel('openai/gpt-model')).toEqual({ providerID: 'openai', id: 'gpt-model' });
    expect(() => parseOpenCodeModel('gpt-model')).toThrow('provider/model');
  });
});
