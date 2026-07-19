export const ORCHESTRATOR_HTTP = "http://localhost:3001";
export const ORCHESTRATOR_WS = "ws://localhost:3001/ws";

export interface AgentRecord {
  id: string;
  name: string;
  role: string;
  model_backend: string;
  model: string;
  status: "idle" | "working" | "waiting" | "error";
}

export const BACKEND_MODELS: Record<string, string[]> = {
  ollama: ["qwen3:8b", "qwen2.5-coder:7b"],
  deepseek: ["deepseek-v4-flash", "deepseek-v4-pro"],
  "claude-code": ["claude-code"],
};

export async function setAgentBackend(agentId: string, modelBackend: string, model: string) {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/agents/${agentId}/backend`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelBackend, model }),
  });
  if (!res.ok) throw new Error(`Failed to switch backend: ${res.status}`);
}

export interface AgentMessage {
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export interface ConversationRecord {
  id: number;
  agent_id: string;
  title: string;
  created_at: string;
}

export async function fetchConversations(
  agentId: string
): Promise<{ active: number; conversations: ConversationRecord[] }> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/agents/${agentId}/conversations`);
  if (!res.ok) throw new Error(`Failed to fetch conversations: ${res.status}`);
  return res.json();
}

export async function createConversation(agentId: string): Promise<ConversationRecord> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/agents/${agentId}/conversations`, {
    method: "POST",
  });
  if (!res.ok) throw new Error(`Failed to create conversation: ${res.status}`);
  return res.json();
}

export async function activateConversation(agentId: string, conversationId: number) {
  const res = await fetch(
    `${ORCHESTRATOR_HTTP}/agents/${agentId}/conversations/${conversationId}/activate`,
    { method: "POST" }
  );
  if (!res.ok) throw new Error(`Failed to activate conversation: ${res.status}`);
}

export async function deleteConversation(agentId: string, conversationId: number) {
  const res = await fetch(
    `${ORCHESTRATOR_HTTP}/agents/${agentId}/conversations/${conversationId}`,
    { method: "DELETE" }
  );
  if (!res.ok) throw new Error(`Failed to delete conversation: ${res.status}`);
}

export async function fetchConversationMessages(
  agentId: string,
  conversationId: number
): Promise<AgentMessage[]> {
  const res = await fetch(
    `${ORCHESTRATOR_HTTP}/agents/${agentId}/conversations/${conversationId}/messages`
  );
  if (!res.ok) throw new Error(`Failed to fetch messages: ${res.status}`);
  return res.json();
}

export async function fetchAgents(): Promise<AgentRecord[]> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/agents`);
  if (!res.ok) throw new Error(`Failed to fetch agents: ${res.status}`);
  return res.json();
}

export async function fetchMessages(agentId: string): Promise<AgentMessage[]> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/agents/${agentId}/messages`);
  if (!res.ok) throw new Error(`Failed to fetch messages: ${res.status}`);
  return res.json();
}

export async function sendTask(agentId: string, task: string): Promise<number> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/agents/${agentId}/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ task }),
  });
  if (!res.ok) throw new Error(`Failed to send task: ${res.status}`);
  const data = await res.json();
  return data.taskId;
}

export type AgentEvent =
  | { type: "status"; agentId: string; status: AgentRecord["status"] }
  | {
      type: "message";
      agentId: string;
      conversationId: number;
      role: "user" | "assistant";
      content: string;
    }
  | { type: "backend"; agentId: string; modelBackend: string; model: string }
  | { type: "interaction"; fromId: string; toId: string }
  | { type: "tool_call"; agentId: string; tool: string; detail: string }
  | {
      type: "approval_requested";
      id: number;
      agentId: string;
      toolName: string;
      arguments: Record<string, unknown>;
    }
  | { type: "approval_decided"; id: number; agentId: string; approved: boolean };

export interface PendingApproval {
  id: number;
  agent_id: string;
  tool_name: string;
  arguments: string;
  status: string;
  created_at: string;
}

export async function fetchApprovals(): Promise<PendingApproval[]> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/approvals`);
  if (!res.ok) throw new Error(`Failed to fetch approvals: ${res.status}`);
  return res.json();
}

export async function decideApproval(id: number, approved: boolean) {
  const res = await fetch(`${ORCHESTRATOR_HTTP}/approvals/${id}/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ approved }),
  });
  if (!res.ok) throw new Error(`Failed to send decision: ${res.status}`);
}
