export const ORCHESTRATOR_HTTP =
  import.meta.env.VITE_ORCHESTRATOR_HTTP ?? "http://localhost:3001";
export const ORCHESTRATOR_WS =
  import.meta.env.VITE_ORCHESTRATOR_WS ?? "ws://localhost:3001/ws";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}${path}`, {
    ...init,
    headers: init?.body ? { "Content-Type": "application/json", ...init?.headers } : init?.headers,
  });
  if (!res.ok) {
    // The API reports failures as {error}; surface that instead of a bare status.
    const detail = await res.json().catch(() => null);
    throw new Error(detail?.error ?? `${init?.method ?? "GET"} ${path} failed (${res.status})`);
  }
  return res.status === 204 ? (undefined as T) : res.json();
}

const body = (data: unknown) => JSON.stringify(data);

// ---- Agents ------------------------------------------------------------------

export type AgentStatus = "idle" | "working" | "waiting" | "error";

export type McpServerSpec =
  | { id: string; kind: "filesystem"; dir: string; onlyTools?: string[] }
  | { id: string; kind: "node"; script: string }
  | { id: string; kind: "command"; command: string; args?: string[]; onlyTools?: string[] };

export interface Agent {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  modelBackend: string;
  model: string;
  workspaceDir: string | null;
  mcpServerSpecs: McpServerSpec[];
  capabilities: string[];
  enabled: boolean;
  sortOrder: number;
  status: AgentStatus;
}

export type AgentInput = Partial<Omit<Agent, "status" | "sortOrder">> & { id?: string };

export const fetchAgents = () => request<Agent[]>("/agents");
export const fetchBackends = () => request<string[]>("/backends");
export const fetchCapabilities = () => request<string[]>("/capabilities");

export const createAgent = (input: AgentInput) =>
  request<Agent>("/agents", { method: "POST", body: body(input) });

export const updateAgent = (id: string, patch: AgentInput) =>
  request<Agent>(`/agents/${id}`, { method: "PATCH", body: body(patch) });

export const deleteAgent = (id: string) =>
  request<{ ok: true }>(`/agents/${id}`, { method: "DELETE" });

/** Model suggestions per backend; free text is still allowed in the config form. */
export const BACKEND_MODELS: Record<string, string[]> = {
  ollama: ["qwen3:8b", "qwen2.5-coder:7b"],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  "claude-code": ["claude-code"],
};

// ---- Conversations -----------------------------------------------------------

export interface AgentMessage {
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export interface Conversation {
  id: number;
  agent_id: string;
  title: string;
  kind: "user" | "a2a";
  created_at: string;
}

export const fetchConversations = (agentId: string) =>
  request<{ active: number; conversations: Conversation[] }>(`/agents/${agentId}/conversations`);

export const createConversation = (agentId: string) =>
  request<Conversation>(`/agents/${agentId}/conversations`, { method: "POST" });

export const activateConversation = (agentId: string, conversationId: number) =>
  request<{ ok: true }>(`/agents/${agentId}/conversations/${conversationId}/activate`, {
    method: "POST",
  });

export const deleteConversation = (agentId: string, conversationId: number) =>
  request<{ ok: true }>(`/agents/${agentId}/conversations/${conversationId}`, { method: "DELETE" });

export const fetchConversationMessages = (agentId: string, conversationId: number) =>
  request<AgentMessage[]>(`/agents/${agentId}/conversations/${conversationId}/messages`);

export const sendTask = (agentId: string, task: string) =>
  request<{ taskId: number }>(`/agents/${agentId}/tasks`, {
    method: "POST",
    body: body({ task }),
  }).then((r) => r.taskId);

// ---- Todos -------------------------------------------------------------------

export interface Todo {
  id: number;
  text: string;
  notes: string;
  status: "open" | "in_progress" | "done";
  priority: number;
  assigned_agent_id: string | null;
  created_by: string;
  created_at: string;
  done_at: string | null;
}

export interface TodoInput {
  text?: string;
  notes?: string;
  status?: string;
  priority?: number;
  assignedAgentId?: string | null;
}

export const fetchTodos = (status?: string) =>
  request<Todo[]>(`/todos${status ? `?status=${status}` : ""}`);

export const createTodo = (input: TodoInput) =>
  request<Todo>("/todos", { method: "POST", body: body(input) });

export const updateTodo = (id: number, patch: TodoInput) =>
  request<Todo>(`/todos/${id}`, { method: "PATCH", body: body(patch) });

export const deleteTodo = (id: number) =>
  request<{ ok: true }>(`/todos/${id}`, { method: "DELETE" });

export const clearCompletedTodos = () =>
  request<{ removed: number }>("/todos/clear-completed", { method: "POST" });

// ---- Routines ----------------------------------------------------------------

export interface Routine {
  id: string;
  agent_id: string;
  title: string;
  prompt: string;
  earliest_hour: number;
  fresh_conversation: number;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
}

export interface RoutineInput {
  id?: string;
  agentId?: string;
  title?: string;
  prompt?: string;
  earliestHour?: number;
  freshConversation?: boolean;
  enabled?: boolean;
}

export const fetchRoutines = () => request<Routine[]>("/routines");

export const createRoutine = (input: RoutineInput) =>
  request<Routine>("/routines", { method: "POST", body: body(input) });

export const updateRoutine = (id: string, patch: RoutineInput) =>
  request<Routine>(`/routines/${id}`, { method: "PATCH", body: body(patch) });

export const deleteRoutine = (id: string) =>
  request<{ ok: true }>(`/routines/${id}`, { method: "DELETE" });

export const runRoutine = (id: string) =>
  request<{ taskId: number }>(`/routines/${id}/run`, { method: "POST" });

// ---- Approvals ---------------------------------------------------------------

export interface PendingApproval {
  id: number;
  agent_id: string;
  tool_name: string;
  arguments: string;
  reason: string;
  status: string;
  created_at: string;
}

export const fetchApprovals = () => request<PendingApproval[]>("/approvals");

export const decideApproval = (id: number, approved: boolean) =>
  request<{ ok: true }>(`/approvals/${id}/decision`, {
    method: "POST",
    body: body({ approved }),
  });

// ---- Events ------------------------------------------------------------------

export type AgentEvent =
  | { type: "status"; agentId: string; status: AgentStatus }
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
  | { type: "context"; agentId: string; conversationId: number; used: number; budget: number }
  | { type: "roster" }
  | { type: "todos" }
  | { type: "routines" }
  | {
      type: "approval_requested";
      id: number;
      agentId: string;
      toolName: string;
      arguments: Record<string, unknown>;
      reason?: string;
    }
  | { type: "approval_decided"; id: number; agentId: string; approved: boolean };
