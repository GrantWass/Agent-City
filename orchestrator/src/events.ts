import { EventEmitter } from "node:events";

export type AgentEvent =
  | { type: "status"; agentId: string; status: string }
  | {
      type: "message";
      agentId: string;
      conversationId: number;
      role: "user" | "assistant";
      content: string;
    }
  | { type: "backend"; agentId: string; modelBackend: string; model: string }
  | { type: "tool_call"; agentId: string; tool: string; detail: string }
  | { type: "interaction"; fromId: string; toId: string }
  | {
      type: "approval_requested";
      id: number;
      agentId: string;
      toolName: string;
      arguments: Record<string, unknown>;
    }
  | { type: "approval_decided"; id: number; agentId: string; approved: boolean };

export const bus = new EventEmitter();

export function emitEvent(event: AgentEvent) {
  bus.emit("event", event);
}
