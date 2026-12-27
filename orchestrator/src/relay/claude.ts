import { randomUUID } from 'node:crypto';
import type { Adapter, AdapterContext } from './types.js';
import { completion, JsonProcess, type WireMessage } from './process.js';

// Wire format follows Anthropic's open-source Agent SDK control protocol.
// Run the user's installed CLI so its login, project instructions and MCP config apply.
export function createClaude(context: AdapterContext): Adapter {
  let process: JsonProcess | undefined;
  let ready: Promise<void> | undefined;
  let sessionId = context.sessionId;
  let active: ReturnType<typeof completion> | undefined;
  let streamed = false;
  let messageStreamed = false;
  // Messages handed to a running turn that Claude has not picked up yet. It reads them at the next tool
  // step, or runs them as another turn straight after this one's result.
  const unread = new Map<string, string>();
  let reportsPickup = false;
  const approvals = new Map<string, WireMessage>();
  function respond(id: string, response: WireMessage) {
    process!.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  }
  function receive(message: WireMessage) {
    if (message.session_id && message.session_id !== sessionId) { sessionId = message.session_id; context.onSession(sessionId!); }
    if (message.type === 'control_request') {
      const request = message.request;
      if (request.subtype !== 'can_use_tool') {
        process!.write({ type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'Unsupported host request' } }); return;
      }
      if (request.tool_name === 'AskUserQuestion') {
        respond(message.request_id, { behavior: 'deny', message: 'Ask these questions directly in your chat response so the user can reply in the next turn.' }); return;
      }
      approvals.set(message.request_id, request);
      context.emit({ type: 'approval', approvalId: message.request_id, text: `${request.tool_name}: ${request.input?.command || request.input?.file_path || JSON.stringify(request.input)}` });
      context.emit({ type: 'status', status: 'awaiting_approval' });
    } else if (message.type === 'control_cancel_request') { approvals.delete(message.request_id); context.emit({ type: 'status', status: approvals.size ? 'awaiting_approval' : 'running', approvalId: message.request_id }); }
    else if (message.type === 'stream_event' && !message.parent_tool_use_id) {
      if (message.event?.type === 'message_start') messageStreamed = false;
      if (message.event?.delta?.type === 'text_delta') {
        streamed = true; messageStreamed = true; context.emit({ type: 'text', text: message.event.delta.text });
      }
    } else if (message.type === 'assistant' && !message.parent_tool_use_id) {
      for (const block of message.message?.content || []) {
        if (block.type === 'text' && !messageStreamed) { streamed = true; context.emit({ type: 'text', text: block.text }); }
        if (block.type === 'tool_use') context.emit({ type: 'tool', text: `${block.name}: ${block.input?.command || block.input?.file_path || ''}` });
      }
      if ((message.message?.content || []).some((block: WireMessage) => block.type === 'text')) context.emit({ type: 'text', text: '\n\n' });
    } else if (message.type === 'command_lifecycle') {
      reportsPickup = true;
      if (message.state !== 'queued') unread.delete(message.command_uuid);
    } else if (message.type === 'result') {
      approvals.clear();
      if (unread.size) {
        if (message.is_error) context.emit({ type: 'error', text: message.errors?.join('\n') || message.result || 'Claude turn failed' });
        else if (!streamed && message.result) context.emit({ type: 'text', text: message.result });
        streamed = false;
        return;
      }
      if (message.is_error) active?.reject(new Error(message.errors?.join('\n') || message.result || 'Claude turn failed'));
      else { if (!streamed && message.result) context.emit({ type: 'text', text: message.result }); active?.resolve(); }
    } else if (message.type === 'system' && message.subtype === 'permission_denied') context.emit({ type: 'tool', text: `Permission denied: ${message.tool_name || message.message || ''}` });
  }
  function write(text: string, uuid = randomUUID() as string) {
    process!.write({ type: 'user', uuid, session_id: sessionId || '', message: { role: 'user', content: text }, parent_tool_use_id: null });
  }
  async function halt() {
    if (active) { active.cancelled = true; active.resolve(); }
    if (unread.size) context.emit({ type: 'error', text: `Stopped before Claude read: ${[...unread.values()].join('\n\n')}` });
    unread.clear();
    await process?.close();
  }
  async function initialize() {
    const args = ['-p', '--effort', 'medium', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio'];
    if (context.model) args.push('--model', context.model);
    if (sessionId) args.push(`--resume=${sessionId}`);
    process = new JsonProcess('claude', args, context.cwd, receive, error => { active?.reject(error); process = undefined; ready = undefined; });
    await process.request('initialize', { hooks: null }, true);
  }
  return {
    async send(text) {
      if (active) throw new Error('A Claude turn is already running');
      active = completion(); const turn = active; streamed = false; messageStreamed = false; unread.clear();
      try {
        await (ready ??= initialize().catch(async error => { const failed = process; ready = undefined; await failed?.close(); throw error; }));
        if (turn.cancelled) return;
        write(text);
        await turn.promise;
      } catch (error) { if (!turn.cancelled) throw error; } finally { if (active === turn) active = undefined; }
    },
    async steer(text) {
      const turn = active;
      // Without pickup reports there is no telling when the extra message is finished, so let it wait.
      if (!turn || turn.cancelled || !reportsPickup) return false;
      const uuid = randomUUID();
      unread.set(uuid, text);
      try { write(text, uuid); return true; } catch { unread.delete(uuid); return false; }
    },
    stop: halt,
    async approve(id, decision) {
      const request = approvals.get(id); if (!request) throw new Error('Approval is no longer pending');
      respond(id, decision === 'allow' ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message: 'The user declined this action.' });
      approvals.delete(id); context.emit({ type: 'status', status: approvals.size ? 'awaiting_approval' : 'running' });
    },
    close: halt,
  };
}
