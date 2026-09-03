import { EventEmitter } from "node:events";

export type AgentEvent =
  | { type: "status"; agentId: string; status: string }
  | {
      type: "message";
      agentId: string;
      conversationId: number;
      role: "user" | "assistant";
      content: string;
      /** Present when the message belongs to a durable task; lets clients tie a
       * live event back to /tasks/:id/traces. */
      taskId?: number;
    }
  | { type: "backend"; agentId: string; modelBackend: string; model: string }
  | { type: "tool_call"; agentId: string; tool: string; detail: string; taskId?: number }
  // How much of the history budget this turn actually used, so the UI can show
  // context pressure instead of the user guessing when to start a new thread.
  | {
      type: "context";
      agentId: string;
      conversationId: number;
      used: number;
      budget: number;
    }
  | { type: "interaction"; fromId: string; toId: string }
  | {
      type: "approval_requested";
      id: number;
      agentId: string;
      toolName: string;
      arguments: Record<string, unknown>;
      reason?: string;
    }
  | { type: "approval_decided"; id: number; agentId: string; approved: boolean }
  // The roster or the shared todo list changed; clients refetch rather than
  // trying to reconcile a partial diff.
  | { type: "roster" }
  | { type: "todos" }
  | { type: "routines" }
  | { type: "knowledge" }
  | { type: "control" }
  | { type: "usage"; agentId: string }
  | { type: "trace"; taskId: number; agentId: string; eventType: string }
  | { type: "tasks"; agentId?: string };

export const bus = new EventEmitter();

export function emitEvent(event: AgentEvent) {
  bus.emit("event", event);
}
