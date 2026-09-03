export const ORCHESTRATOR_HTTP =
  import.meta.env.VITE_ORCHESTRATOR_HTTP ?? "http://localhost:3001";
export const ORCHESTRATOR_WS =
  import.meta.env.VITE_ORCHESTRATOR_WS ?? "ws://localhost:3001/ws";

function apiToken(): string {
  return import.meta.env.VITE_ORCHESTRATOR_TOKEN ?? localStorage.getItem("agent-city-api-token") ?? "";
}

export function authenticatedWebSocketUrl(): string {
  const token = apiToken();
  if (!token) return ORCHESTRATOR_WS;
  const url = new URL(ORCHESTRATOR_WS);
  url.searchParams.set("token", token);
  return url.toString();
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${ORCHESTRATOR_HTTP}${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(apiToken() ? { Authorization: `Bearer ${apiToken()}` } : {}),
      ...init?.headers,
    },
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
  | { id: string; kind: "command"; command: string; args?: string[]; onlyTools?: string[] }
  | { id: string; kind: "browser"; cdpEndpoint?: string; onlyTools?: string[] };

export interface Agent {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  modelBackend: string;
  model: string;
  workspaceDir: string | null;
  projectId: string | null;
  mcpServerSpecs: McpServerSpec[];
  capabilities: string[];
  autoApprove: string[];
  category: string;
  enabled: boolean;
  sortOrder: number;
  status: AgentStatus;
  /** Set on create/update when the prompt names tools the agent doesn't have. */
  promptWarnings?: string[];
}

export type AgentInput = Partial<Omit<Agent, "status" | "sortOrder">> & { id?: string };

export const fetchAgents = () => request<Agent[]>("/agents");
export const fetchBackends = () => request<string[]>("/backends");
export const fetchCapabilities = () => request<string[]>("/capabilities");
export const fetchCategories = () => request<string[]>("/agents/categories");

export const createAgent = (input: AgentInput) =>
  request<Agent>("/agents", { method: "POST", body: body(input) });

export const updateAgent = (id: string, patch: AgentInput) =>
  request<Agent>(`/agents/${id}`, { method: "PATCH", body: body(patch) });

export const deleteAgent = (id: string) =>
  request<{ ok: true }>(`/agents/${id}`, { method: "DELETE" });

export const fetchDefaultAgentIds = () => request<string[]>("/agents/defaults");

export const resetAgentPrompt = (id: string) =>
  request<Agent>(`/agents/${id}/reset-prompt`, { method: "POST" });

export const addAutoApprove = (id: string, tool: string, approvalId?: number) =>
  request<Agent>(`/agents/${id}/auto-approve`, {
    method: "POST",
    body: body({ tool, approvalId }),
  });

// ---- Config validation -------------------------------------------------------

export interface ServerCheck {
  ok: boolean;
  tools: string[];
  message: string;
}

export interface PathCheck {
  ok: boolean;
  exists: boolean;
  isDirectory: boolean;
  writable: boolean;
  message: string;
}

export const testMcpServer = (spec: McpServerSpec) =>
  request<ServerCheck>("/validate/mcp-server", { method: "POST", body: body({ spec }) });

export const testPath = (path: string, expect: "dir" | "file" = "dir") =>
  request<PathCheck>("/validate/path", { method: "POST", body: body({ path, expect }) });

// ---- Usage -------------------------------------------------------------------

export interface UsageSummary {
  days: number;
  totals: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  byAgent: {
    agent_id: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cost_usd: number;
  }[];
  byModel: { model: string; backend: string; calls: number; cost_usd: number; tokens: number }[];
  daily: { day: string; cost_usd: number; tokens: number }[];
}

export const fetchUsage = (days = 30) => request<UsageSummary>(`/usage?days=${days}`);

// ---- Digest ------------------------------------------------------------------

export interface Digest {
  since: string;
  hours: number;
  routines: {
    id: number;
    routine_id: string | null;
    title: string;
    agent_id: string;
    last_run_at: string | null;
    last_status: string | null;
    last_result: string | null;
  }[];
  tasks: { done: number; failed: number; running: number };
  failures: { id: number; agent_id: string; text: string; error: string | null; created_at: string }[];
  todos: {
    added: { id: number; text: string; status: string; assigned_agent_id: string | null }[];
    completed: { id: number; text: string; assigned_agent_id: string | null }[];
    openCount: number;
  };
  blocked: {
    id: number;
    agent_id: string;
    tool_name: string;
    reason: string;
    status: string;
    created_at: string;
  }[];
  prs: {
    repo: string;
    number: number;
    title: string;
    url: string;
    is_draft: number;
    review_decision: string;
  }[];
  cost: { costUsd: number; tokens: number; calls: number };
  quiet: boolean;
}

export const fetchDigest = (hours = 24) => request<Digest>(`/digest?hours=${hours}`);

export interface ModelChoice {
  /** "<backend>::<model>" — the value the picker round-trips. */
  id: string;
  backend: string;
  model: string;
  label: string;
  group: string;
  detail?: string;
}

export const fetchModels = () => request<ModelChoice[]>("/models");

export interface ToolServerOption {
  id: string;
  label: string;
  description: string;
  group: string;
  spec: McpServerSpec;
  ready: boolean;
  note?: string;
}

export const fetchToolServers = () => request<ToolServerOption[]>("/tool-servers");

// ---- Control plane -----------------------------------------------------------

export interface Project {
  id: string;
  name: string;
  workspace_dir: string;
  github_repo: string | null;
  category: string;
  risk_level: string;
  validation_commands: string;
  protected_paths: string;
  auto_pr: number;
  max_concurrent_workflows: number;
  daily_budget_usd: number;
  enabled: number;
}

export interface WorkflowRun {
  id: number;
  workflow_type: string;
  project_id: string | null;
  routine_id: string | null;
  status: string;
  current_step: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface ProviderHealth {
  provider: string;
  status: string;
  unavailable_until: string | null;
  failure_reason: string | null;
  consecutive_failures: number;
}

export interface Incident {
  incident_key: string;
  title: string;
  message: string;
  severity: string;
  status: string;
  occurrence_count: number;
  last_seen_at: string;
}

export interface WorkflowMetrics {
  workflows: { status: string; count: number }[];
  findings: { status: string; count: number; avg_confidence: number }[];
  agents: { agent_id: string; findings: number; rejected: number; implemented: number }[];
}

export const fetchProjects = () => request<Project[]>("/projects");
export const updateProjectRecord = (id: string, patch: Record<string, unknown>) =>
  request<Project>(`/projects/${id}`, { method: "PATCH", body: body(patch) });
export const fetchWorkflowRuns = () => request<WorkflowRun[]>("/workflows");
export const fetchProviderHealth = () => request<ProviderHealth[]>("/provider-health");
export const fetchIncidents = () => request<Incident[]>("/incidents");
export const fetchWorkflowMetrics = (days = 30) => request<WorkflowMetrics>(`/workflow-metrics?days=${days}`);
export const syncGithub = () => request<{ ok: true }>("/github/sync", { method: "POST" });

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

export interface TaskEnvelopeInput {
  version: 1;
  objective: string;
  context: string[];
  constraints: string[];
  acceptanceCriteria: string[];
  allowedActions: string[];
  expectedArtifacts: string[];
  projectId?: string | null;
}

export const sendTask = (agentId: string, task: string, envelope?: TaskEnvelopeInput) =>
  request<{ taskId: number }>(`/agents/${agentId}/tasks`, {
    method: "POST",
    body: body({ task, envelope }),
  }).then((r) => r.taskId);

export interface DurableTask {
  id: number;
  agent_id: string;
  conversation_id: number;
  text: string;
  status: "queued" | "starting" | "running" | "waiting_for_approval" | "done" | "error" | "cancelled" | "blocked" | "needs_input";
  result: string | null;
  error: string | null;
  attempt: number;
  max_attempts: number;
  warnings: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface TaskTrace {
  id: number;
  task_id: number;
  agent_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export const fetchTasks = (agentId?: string) =>
  request<DurableTask[]>(`/tasks${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ""}`);

export const fetchTaskTraces = (taskId: number) =>
  request<TaskTrace[]>(`/tasks/${taskId}/traces`);

export const cancelTask = (taskId: number) =>
  request<{ ok: true }>(`/tasks/${taskId}/cancel`, { method: "POST" });

export const retryTask = (taskId: number) =>
  request<{ ok: true }>(`/tasks/${taskId}/retry`, { method: "POST" });

export const fetchTask = (taskId: number) => request<DurableTask>(`/tasks/${taskId}`);

// ---- Todos -------------------------------------------------------------------

export interface Todo {
  id: number;
  text: string;
  notes: string;
  status: "open" | "in_progress" | "done";
  priority: number;
  assigned_agent_id: string | null;
  created_by: string;
  /** Set once assignment started a task; the item is running, not just labelled. */
  task_id: number | null;
  dispatched_at: string | null;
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

// ---- Knowledge ---------------------------------------------------------------

export interface Finding {
  id: number;
  investigator_agent_id: string;
  implementer_agent_id: string | null;
  kind: string;
  title: string;
  summary: string;
  evidence: string;
  acceptance_criteria: string;
  confidence: number;
  auto_eligible: number;
  status: string;
  implementation_result: string | null;
  pr_url: string | null;
  created_at: string;
}

export interface Decision {
  id: number;
  title: string;
  context: string;
  decision: string;
  rationale: string;
  status: string;
  created_at: string;
}

export interface Theme {
  id: number;
  title: string;
  summary: string;
  status: string;
  occurrence_count: number;
  last_seen_at: string;
}

export const fetchFindings = () => request<Finding[]>("/findings");
export const fetchDecisions = () => request<Decision[]>("/decisions");
export const fetchThemes = () => request<Theme[]>("/themes");
export const updateFindingRecord = (
  id: number,
  patch: { status?: string; implementerAgentId?: string | null }
) => request<Finding>(`/findings/${id}`, { method: "PATCH", body: body(patch) });

// ---- Routines ----------------------------------------------------------------

export interface Routine {
  id: string;
  agent_id: string;
  title: string;
  prompt: string;
  schedule: string;
  scheduleText: string;
  fresh_conversation: number;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
  workflow: "standard" | "investigate";
  implementer_agent_id: string | null;
  auto_dispatch: number;
  notify: number;
  project_id: string | null;
}

export interface RoutineInput {
  id?: string;
  agentId?: string;
  title?: string;
  prompt?: string;
  schedule?: string;
  freshConversation?: boolean;
  enabled?: boolean;
  workflow?: "standard" | "investigate";
  implementerAgentId?: string | null;
  autoDispatch?: boolean;
  notify?: boolean;
  projectId?: string | null;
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

export interface CronPreset {
  label: string;
  value: string;
}

export const fetchCronPresets = () => request<CronPreset[]>("/cron/presets");

export const describeCron = (expr: string) =>
  request<{ valid: boolean; description: string }>(
    `/cron/describe?expr=${encodeURIComponent(expr)}`
  );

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
  | { type: "knowledge" }
  | { type: "control" }
  | { type: "usage"; agentId: string }
  | { type: "tasks"; agentId?: string }
  | { type: "trace"; taskId: number; agentId: string; eventType: string }
  | {
      type: "approval_requested";
      id: number;
      agentId: string;
      toolName: string;
      arguments: Record<string, unknown>;
      reason?: string;
    }
  | { type: "approval_decided"; id: number; agentId: string; approved: boolean };
