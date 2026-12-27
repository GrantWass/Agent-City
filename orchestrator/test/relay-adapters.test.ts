import { beforeEach, describe, expect, it, vi } from 'vitest';
const wire = vi.hoisted(() => ({ instances: [] as any[], failInitialize: false }));
vi.mock('../src/relay/process.js', async importOriginal => {
  const original = await importOriginal<typeof import('../src/relay/process.js')>();
  return { ...original, JsonProcess: class {
    writes: any[] = []; calls: any[] = [];
    constructor(public command: string, public args: string[], public cwd: string, public receive: (message: any) => void, public exit: (error: Error) => void) { wire.instances.push(this); }
    write(message: any) { this.writes.push(message); }
    async request(method: string, params: any, claude = false) {
      this.calls.push({ method, params, claude });
      if (method === 'initialize' && wire.failInitialize) { wire.failInitialize = false; throw new Error('Initialization failed'); }
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'native-session' } };
      if (method === 'turn/start') { this.receive({ method: 'turn/started', params: { turn: { id: 'turn-1' } } }); return { turn: { id: 'turn-1' } }; }
      return {};
    }
    async close() {}
  } };
});
import { createCodex } from '../src/relay/codex.js';
import { createClaude } from '../src/relay/claude.js';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function context() { return { cwd: '/tmp/project with spaces', emit: vi.fn(), onSession: vi.fn() }; }
beforeEach(() => { wire.instances.length = 0; wire.failInitialize = false; });
describe('native relay adapters', () => {
  it('Codex streams, relays approval and completes its native thread', async () => {
    const ctx = context(); const adapter = createCodex(ctx); const done = adapter.send('fix it'); await tick(); const process = wire.instances[0];
    expect(process.args).toEqual(['app-server', '--listen', 'stdio://']);
    expect(process.calls.find((call: any) => call.method === 'turn/start').params.effort).toBe('medium');
    expect(process.calls[1].params).toMatchObject({ cwd: ctx.cwd, sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    process.receive({ method: 'item/agentMessage/delta', params: { itemId: 'text-1', delta: 'Working' } });
    process.receive({ id: 83, method: 'item/commandExecution/requestApproval', params: { command: 'npm test' } });
    await adapter.approve('83', 'allow'); expect(process.writes).toContainEqual({ id: 83, result: { decision: 'accept' } });
    expect(ctx.emit).toHaveBeenCalledWith({ type: 'text', text: 'Working' });
    process.receive({ method: 'turn/completed', params: { turn: { status: 'completed' } } }); await done;
    expect(ctx.onSession).toHaveBeenCalledWith('native-session');
    await expect(adapter.approve('83', 'allow')).rejects.toThrow('no longer pending');
  });
  it('Codex interrupts the right turn and surfaces failures', async () => {
    const adapter = createCodex(context()); const done = adapter.send('work'); await tick(); const process = wire.instances[0];
    await adapter.stop(); expect(process.calls.at(-1)).toMatchObject({ method: 'turn/interrupt', params: { threadId: 'native-session', turnId: 'turn-1' } });
    process.receive({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'Rate limit' } } } });
    await expect(done).rejects.toThrow('Rate limit');
  });
  it('Claude deduplicates streamed text and answers native permissions', async () => {
    const ctx = context(); const adapter = createClaude({ ...ctx, sessionId: 'saved-id' }); const done = adapter.send('hello'); await tick(); const process = wire.instances[0];
    expect(process.args.slice(0, 3)).toEqual(['-p', '--effort', 'medium']);
    expect(process.args).toContain('--resume=saved-id'); expect(process.args).not.toContain('--bare');
    process.receive({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hello' } } });
    process.receive({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } });
    process.receive({ type: 'control_request', request_id: 'approve-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' } } });
    await adapter.approve('approve-1', 'deny');
    expect(process.writes.at(-1)).toMatchObject({ type: 'control_response', response: { request_id: 'approve-1', response: { behavior: 'deny' } } });
    process.receive({ type: 'result', is_error: false, result: 'Hello' }); await done;
    expect(ctx.emit.mock.calls.filter(([event]) => event.type === 'text' && event.text === 'Hello')).toHaveLength(1);
  });
  it('Claude reports authentication failures', async () => {
    const adapter = createClaude(context()); const done = adapter.send('hello'); await tick();
    wire.instances[0].receive({ type: 'result', is_error: true, result: 'Please sign in' }); await expect(done).rejects.toThrow('Please sign in');
  });
  it('Claude reconnects with its native resume ID', async () => {
    const adapter = createClaude(context()); const first = adapter.send('first'); await tick();
    wire.instances[0].receive({ type: 'system', subtype: 'init', session_id: 'native-id' });
    wire.instances[0].receive({ type: 'result', is_error: false, result: 'done' }); await first;
    wire.instances[0].exit(new Error('connection lost'));
    const second = adapter.send('second'); await tick(); expect(wire.instances[1].args).toContain('--resume=native-id');
    wire.instances[1].receive({ type: 'result', is_error: false, result: 'done again' }); await second;
  });
  it('retries initialization after a protocol rejection', async () => {
    wire.failInitialize = true; const adapter = createClaude(context());
    await expect(adapter.send('first')).rejects.toThrow('Initialization failed');
    const done = adapter.send('retry'); await tick(); expect(wire.instances).toHaveLength(2);
    wire.instances[1].receive({ type: 'result', is_error: false, result: 'ok' }); await done;
  });
  it('retires a cancelled native permission request', async () => {
    const ctx = context(); const adapter = createClaude(ctx); const done = adapter.send('hello'); await tick(); const process = wire.instances[0];
    process.receive({ type: 'control_request', request_id: 'cancel-me', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' } } });
    process.receive({ type: 'control_cancel_request', request_id: 'cancel-me' });
    expect(ctx.emit).toHaveBeenCalledWith({ type: 'status', status: 'running', approvalId: 'cancel-me' });
    await expect(adapter.approve('cancel-me', 'allow')).rejects.toThrow('no longer pending');
    process.receive({ type: 'result', is_error: false }); await done;
  });
  it('Codex steers the active turn and declines once it is over', async () => {
    const adapter = createCodex(context()); const done = adapter.send('work'); expect(await adapter.steer!('also this')).toBe(true); const process = wire.instances[0];
    expect(process.calls.at(-1)).toMatchObject({ method: 'turn/steer', params: { threadId: 'native-session', expectedTurnId: 'turn-1', input: [{ text: 'also this' }] } });
    process.receive({ method: 'turn/completed', params: { turn: { status: 'completed' } } }); await done;
    expect(await adapter.steer!('late')).toBe(false);
  });
  it('Claude stays busy until a mid-turn message has been picked up and answered', async () => {
    const ctx = context(); const adapter = createClaude(ctx); let finished = false;
    const done = adapter.send('first').then(() => { finished = true; }); await tick(); const process = wire.instances[0];
    expect(await adapter.steer!('too early')).toBe(false);
    process.receive({ type: 'command_lifecycle', command_uuid: process.writes[0].uuid, state: 'started' });
    expect(await adapter.steer!('second')).toBe(true); const { uuid } = process.writes.at(-1);
    process.receive({ type: 'command_lifecycle', command_uuid: uuid, state: 'queued' });
    process.receive({ type: 'result', is_error: false, result: 'one' }); await tick(); expect(finished).toBe(false);
    process.receive({ type: 'command_lifecycle', command_uuid: uuid, state: 'started' });
    process.receive({ type: 'result', is_error: false, result: 'two' }); await done;
    expect(ctx.emit.mock.calls.filter(([event]) => event.type === 'text').map(([event]) => event.text)).toEqual(['one', 'two']);
    expect(await adapter.steer!('late')).toBe(false);
  });
});
