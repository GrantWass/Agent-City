import type { Adapter, AdapterContext } from './types.js';
import { completion, JsonProcess, type WireMessage } from './process.js';

export function createCodex(context: AdapterContext): Adapter {
  let process: JsonProcess | undefined;
  let ready: Promise<void> | undefined;
  let threadId = context.sessionId;
  let turnId: string | undefined;
  let active: ReturnType<typeof completion> | undefined;
  let started = completion();
  let stopping = false;
  const approvals = new Map<string, WireMessage>();
  const streamed = new Set<string>();
  function receive(message: WireMessage) {
    const p = message.params || {};
    if (message.id !== undefined && message.method) {
      const id = String(message.id);
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(message.method)) {
        approvals.set(id, message);
        context.emit({ type: 'approval', approvalId: id, text: p.permissions ? `${p.reason || 'Allow requested permissions?'}\n${JSON.stringify(p.permissions, null, 2)}` : p.command || p.reason || `Allow ${message.method.includes('fileChange') ? 'file changes' : 'requested permissions'}?` });
        context.emit({ type: 'status', status: 'awaiting_approval' });
      } else if (message.method === 'item/tool/requestUserInput') {
        context.emit({ type: 'tool', text: 'The agent requested structured input. Ask it to present the question in chat.' });
        process?.write({ id: message.id, result: { answers: {} } });
      } else process?.write({ id: message.id, error: { code: -32601, message: 'This client does not support this request. Ask the user in chat.' } });
      return;
    }
    if (message.method === 'item/agentMessage/delta') {
      streamed.add(p.itemId); context.emit({ type: 'text', text: p.delta });
    } else if (message.method === 'item/started' && ['commandExecution', 'fileChange', 'mcpToolCall'].includes(p.item?.type)) {
      context.emit({ type: 'tool', text: p.item.command || (p.item.changes ? p.item.changes.map((change: WireMessage) => change.path).join(', ') : `${p.item.server || ''} ${p.item.tool || p.item.type}`) });
    } else if (message.method === 'item/completed' && p.item?.type === 'agentMessage') {
      if (!streamed.has(p.item.id)) context.emit({ type: 'text', text: p.item.text });
      context.emit({ type: 'text', text: '\n\n' });
    } else if (message.method === 'turn/started') { turnId = p.turn.id; started.resolve(); }
    else if (message.method === 'serverRequest/resolved') { approvals.delete(String(p.requestId)); context.emit({ type: 'status', status: approvals.size ? 'awaiting_approval' : 'running', approvalId: String(p.requestId) }); }
    else if (message.method === 'turn/completed') {
      approvals.clear(); turnId = undefined;
      if (p.turn.status === 'failed') active?.reject(new Error(p.turn.error?.message || 'Codex turn failed'));
      else active?.resolve();
    }
  }
  async function initialize() {
    process = new JsonProcess('codex', ['app-server', '--listen', 'stdio://'], context.cwd, receive, error => { active?.reject(error); ready = undefined; process = undefined; });
    await process.request('initialize', { clientInfo: { name: 'agent_city', title: 'Agent City', version: '0.2.0' } });
    process.write({ method: 'initialized', params: {} });
    const options = { cwd: context.cwd, model: context.model, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write' };
    const result = await process.request(threadId ? 'thread/resume' : 'thread/start', { ...options, ...(threadId ? { threadId } : {}) });
    threadId = result.thread.id; context.onSession(threadId!);
  }
  return {
    async send(text) {
      if (active) throw new Error('A Codex turn is already running');
      active = completion(); const turn = active; streamed.clear(); started = completion(); stopping = false;
      try {
        await (ready ??= initialize().catch(async error => { const failed = process; ready = undefined; await failed?.close(); throw error; }));
        if (turn.cancelled) return;
        await process!.request('turn/start', { threadId, effort: 'medium', input: [{ type: 'text', text, text_elements: [] }] });
        await turn.promise;
      } catch (error) { if (!turn.cancelled) throw error; } finally { if (active === turn) active = undefined; started.resolve(); }
    },
    async steer(text) {
      const turn = active;
      await started.promise;
      if (!turn || active !== turn || !turnId || stopping) return false;
      // Codex rejects this if the turn ended in the meantime.
      try { await process!.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] }); return true; }
      catch { return false; }
    },
    async stop() { stopping = true; if (process && threadId && turnId) await process.request('turn/interrupt', { threadId, turnId }); else if (active) { active.cancelled = true; active.resolve(); await process?.close(); } },
    async approve(id, decision) {
      const request = approvals.get(id); if (!request) throw new Error('Approval is no longer pending');
      const result = request.method === 'item/permissions/requestApproval' ? { permissions: decision === 'allow' ? request.params.permissions : {}, scope: 'turn' } : { decision: decision === 'allow' ? 'accept' : 'decline' };
      process!.write({ id: request.id, result }); approvals.delete(id);
      context.emit({ type: 'status', status: approvals.size ? 'awaiting_approval' : 'running' });
    },
    async close() { if (active) { active.cancelled = true; active.resolve(); } await process?.close(); },
  };
}
