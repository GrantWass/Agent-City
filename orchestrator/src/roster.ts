import path from "node:path";
import { db } from "./db.js";
import { emitEvent } from "./events.js";
import type { BackendId } from "./backends/index.js";
import {
  resolveServer,
  CAPABLE_FS_TOOLS,
  CORE_FS_TOOLS,
  type McpServerConfig,
  type McpServerSpec,
} from "./mcp.js";
import { getModelConfig } from "./tokenizer.js";

export const SANDBOX_ROOT = path.resolve(import.meta.dirname, "../sandbox");
export const MCP_SERVERS_DIR = path.resolve(import.meta.dirname, "../mcp-servers");
export const INTEGRATIONS_DIR = path.resolve(import.meta.dirname, "../integrations");
export const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * Capability flags gate the built-in tools an agent is offered. They exist so the
 * behaviour that used to be hardcoded to specific agent ids is a checkbox instead.
 *
 * `unattended` is the one flag that grants rather than gates: a claude-code agent
 * that has it runs with permission prompts skipped, so it can work through a
 * schedule with nobody awake to answer. The isolation is not separable from that
 * grant — the same flag puts the run in a throwaway git worktree branched off
 * origin, so the blast radius of an unsupervised edit is a branch, never the
 * user's checkout. Do not split these into two flags; skipping permissions
 * without the worktree is the combination that loses work.
 */
export const CAPABILITIES = [
  "toolsmith",
  "todos",
  "todos-owner",
  "actions",
  "unattended",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export type BackendChoice = BackendId | "claude-code" | "codex-cli";

export interface AgentDef {
  id: string;
  name: string;
  role: string;
  systemPrompt: string;
  modelBackend: BackendChoice;
  model: string;
  /** Working directory for coding CLI agents; defaults to a per-agent sandbox. */
  workspaceDir: string | null;
  projectId: string | null;
  mcpServerSpecs: McpServerSpec[];
  capabilities: Capability[];
  /** Tool names this agent may run without an approval prompt. */
  autoApprove: string[];
  /** Free-text grouping label for the sidebar; '' means ungrouped. */
  category: string;
  enabled: boolean;
  sortOrder: number;
  status: string;
}

interface AgentRow {
  id: string;
  name: string;
  role: string;
  system_prompt: string;
  model_backend: string;
  model: string;
  workspace_dir: string | null;
  project_id: string | null;
  mcp_servers: string;
  capabilities: string;
  auto_approve: string;
  category: string;
  enabled: number;
  sort_order: number;
  status: string;
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function toDef(row: AgentRow): AgentDef {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    systemPrompt: row.system_prompt,
    modelBackend: row.model_backend as BackendChoice,
    model: row.model,
    workspaceDir: row.workspace_dir,
    projectId: row.project_id ?? null,
    mcpServerSpecs: parseJsonArray<McpServerSpec>(row.mcp_servers),
    capabilities: parseJsonArray<string>(row.capabilities).filter((c): c is Capability =>
      (CAPABILITIES as readonly string[]).includes(c)
    ),
    autoApprove: parseJsonArray<string>(row.auto_approve).map(String),
    category: row.category ?? "",
    enabled: row.enabled === 1,
    sortOrder: row.sort_order,
    status: row.status,
  };
}

export function listAgents(includeDisabled = true): AgentDef[] {
  const rows = db
    .prepare(`SELECT * FROM agents ${includeDisabled ? "" : "WHERE enabled = 1"} ORDER BY sort_order, id`)
    .all() as AgentRow[];
  return rows.map(toDef);
}

export function getAgent(id: string): AgentDef | undefined {
  const row = db.prepare(`SELECT * FROM agents WHERE id = ?`).get(id) as AgentRow | undefined;
  return row ? toDef(row) : undefined;
}

/** The MCP servers an agent can actually call, with declarative specs resolved to commands. */
export function agentServers(agent: AgentDef): McpServerConfig[] {
  return agent.mcpServerSpecs.map(resolveServer);
}

/** The workspace a coding CLI agent runs in. */
export function agentWorkspace(agent: AgentDef): string {
  return agent.workspaceDir ?? path.join(SANDBOX_ROOT, agent.id);
}

/**
 * Servers for the chat-backend tool loop. The workspace directory used to be
 * read only by the claude-code path, so setting it on an Ollama or DeepSeek agent
 * silently did nothing — the agent had no file access at all. Here it grants
 * scoped filesystem tools, which is what "this agent works in this directory"
 * should mean on any backend. Writes still route through the approval tray.
 */
export function chatServers(agent: AgentDef): McpServerConfig[] {
  const servers = agentServers(agent);
  const dir = agent.workspaceDir?.trim();
  if (!dir) return servers;
  // Per-agent id: the MCP client cache is keyed by server id, so a shared one
  // would hand another agent's workspace to whoever connected second.
  const id = workspaceServerId(agent.id);
  if (!servers.some((s) => s.id === id)) {
    servers.unshift(resolveServer({ id, kind: "filesystem", dir, onlyTools: workspaceTools(agent) }));
  }
  // Content search rides along with every workspace. Without it the only way to
  // find something is to read whole files, which is precisely what a small model
  // cannot afford — one grep costs tens of tokens where a read costs thousands.
  const searchId = searchServerId(agent.id);
  if (!servers.some((s) => s.id === searchId)) {
    servers.unshift(
      resolveServer({
        id: searchId,
        kind: "node",
        script: path.join(INTEGRATIONS_DIR, "grep.js"),
        args: [dir],
      })
    );
  }
  return servers;
}

export function workspaceServerId(agentId: string): string {
  return `workspace-${agentId}`;
}

export function searchServerId(agentId: string): string {
  return `search-${agentId}`;
}

/**
 * How much filesystem tooling the agent's model can afford. The full set is
 * ~3.2k tokens of spec, which is 5% of DeepSeek's window but a fifth of
 * qwen3:8b's — so small models get the lean four and bigger ones get search.
 */
export function workspaceTools(agent: AgentDef): string[] {
  return getModelConfig(agent.model).contextWindow >= 32000 ? CAPABLE_FS_TOOLS : CORE_FS_TOOLS;
}

export function hasCapability(agent: AgentDef, capability: Capability): boolean {
  return agent.capabilities.includes(capability);
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export interface AgentInput {
  id?: string;
  name?: string;
  role?: string;
  systemPrompt?: string;
  modelBackend?: string;
  model?: string;
  workspaceDir?: string | null;
  projectId?: string | null;
  mcpServerSpecs?: McpServerSpec[];
  capabilities?: string[];
  autoApprove?: string[];
  category?: string;
  enabled?: boolean;
  sortOrder?: number;
}

export function createAgent(input: AgentInput): AgentDef {
  const id = (input.id ?? "").trim();
  if (!ID_PATTERN.test(id)) {
    throw new Error("Agent id must be lowercase letters, digits and dashes");
  }
  if (getAgent(id)) throw new Error(`Agent '${id}' already exists`);

  const maxOrder = (db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS n FROM agents`).get() as {
    n: number;
  }).n;

  db.prepare(
    `INSERT INTO agents
       (id, name, role, system_prompt, model_backend, model, workspace_dir, project_id,
        mcp_servers, capabilities, auto_approve, category, enabled, sort_order)
     VALUES (@id, @name, @role, @systemPrompt, @modelBackend, @model, @workspaceDir, @projectId,
             @mcpServers, @capabilities, @autoApprove, @category, @enabled, @sortOrder)`
  ).run({
    id,
    name: input.name?.trim() || id,
    role: input.role ?? "",
    systemPrompt: input.systemPrompt ?? "",
    modelBackend: input.modelBackend ?? "codex-cli",
    model: input.model ?? "codex",
    workspaceDir: input.workspaceDir ?? null,
    projectId: input.projectId ?? null,
    mcpServers: JSON.stringify(input.mcpServerSpecs ?? []),
    capabilities: JSON.stringify(input.capabilities ?? []),
    autoApprove: JSON.stringify(input.autoApprove ?? []),
    category: input.category?.trim() ?? "",
    enabled: input.enabled === false ? 0 : 1,
    sortOrder: input.sortOrder ?? maxOrder + 1,
  });

  const agent = getAgent(id)!;
  emitEvent({ type: "roster" });
  return agent;
}

const UPDATABLE: Record<string, (v: unknown) => unknown> = {
  name: (v) => String(v),
  role: (v) => String(v),
  systemPrompt: (v) => String(v),
  modelBackend: (v) => String(v),
  model: (v) => String(v),
  workspaceDir: (v) => (v === null || v === "" ? null : String(v)),
  projectId: (v) => (v === null || v === "" ? null : String(v)),
  mcpServerSpecs: (v) => JSON.stringify(v ?? []),
  capabilities: (v) => JSON.stringify(v ?? []),
  autoApprove: (v) => JSON.stringify(v ?? []),
  category: (v) => String(v ?? "").trim(),
  enabled: (v) => (v ? 1 : 0),
  sortOrder: (v) => Number(v),
};

const COLUMN: Record<string, string> = {
  name: "name",
  role: "role",
  systemPrompt: "system_prompt",
  modelBackend: "model_backend",
  model: "model",
  workspaceDir: "workspace_dir",
  projectId: "project_id",
  mcpServerSpecs: "mcp_servers",
  capabilities: "capabilities",
  autoApprove: "auto_approve",
  category: "category",
  enabled: "enabled",
  sortOrder: "sort_order",
};

export function updateAgent(id: string, patch: AgentInput): AgentDef | undefined {
  if (!getAgent(id)) return undefined;

  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, transform] of Object.entries(UPDATABLE)) {
    if (!(key in patch)) continue;
    sets.push(`${COLUMN[key]} = ?`);
    values.push(transform((patch as Record<string, unknown>)[key]));
  }
  if (sets.length) {
    db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  const agent = getAgent(id)!;
  emitEvent({ type: "roster" });
  if ("modelBackend" in patch || "model" in patch) {
    emitEvent({
      type: "backend",
      agentId: id,
      modelBackend: agent.modelBackend,
      model: agent.model,
    });
  }
  return agent;
}

export function deleteAgent(id: string): boolean {
  const result = db.prepare(`DELETE FROM agents WHERE id = ?`).run(id);
  if (result.changes === 0) return false;
  db.prepare(`DELETE FROM messages_fts WHERE agent_id = ?`).run(id);
  db.prepare(`DELETE FROM tasks WHERE agent_id = ?`).run(id);
  db.prepare(`UPDATE todos SET assigned_agent_id = NULL WHERE assigned_agent_id = ?`).run(id);
  emitEvent({ type: "roster" });
  return true;
}

/** Distinct categories currently in use, for autocomplete in the config form. */
export function listCategories(): string[] {
  const rows = db
    .prepare(`SELECT DISTINCT category FROM agents WHERE category != '' ORDER BY category`)
    .all() as { category: string }[];
  return rows.map((r) => r.category);
}

/** Adds a tool to an agent's auto-approve list. Idempotent. */
export function addAutoApprove(id: string, tool: string): AgentDef | undefined {
  const agent = getAgent(id);
  const name = tool?.trim();
  if (!agent || !name) return undefined;
  if (agent.autoApprove.includes(name)) return agent;
  return updateAgent(id, { autoApprove: [...agent.autoApprove, name] });
}

export function setAgentStatus(agentId: string, status: string) {
  db.prepare(`UPDATE agents SET status = ? WHERE id = ?`).run(status, agentId);
  emitEvent({ type: "status", agentId, status });
}

export function setAgentBackend(id: string, modelBackend: BackendChoice, model: string) {
  if (!getAgent(id)) throw new Error(`Unknown agent: ${id}`);
  updateAgent(id, { modelBackend, model });
}

// ---- First-run seed ----------------------------------------------------------

const DEFAULT_AGENTS: AgentInput[] = [
  {
    id: "orchestrator",
    name: "Orchestrator",
    role: "Routes work to the other agents and owns the shared todo list",
    modelBackend: "codex-cli",
    model: "codex",
    category: "Core",
    // Any agent can record a todo; only this one acts on the list.
    capabilities: ["todos", "todos-owner"],
    mcpServerSpecs: [{ id: "web", kind: "node", script: path.join(INTEGRATIONS_DIR, "web.js") }],
    systemPrompt:
      "You are the orchestrator. You answer the user directly when you can, and " +
      "delegate to a specialist with ask_agent when the work is theirs. The agent " +
      "list in your ask_agent tool is authoritative — read the roles there rather " +
      "than assuming who does what.\n\n" +
      "You own the shared todo list. Other agents can add items to it, but you are " +
      "the only one who acts on it: use list_todos to see what is outstanding, " +
      "add_todo to record new work, complete_todo when something is finished, and " +
      "assign_todo to hand an item to the right agent or change its priority. When " +
      "an agent reports something outstanding, put it on the list and drive it.\n\n" +
      "When you message an agent you are speaking directly TO them: address them as " +
      "'you', ask one concrete question, never refer to them in the third person.",
  },
  {
    id: "coder",
    name: "Coder",
    role: "Writes code and builds reusable MCP tools for other agents",
    modelBackend: "codex-cli",
    model: "codex",
    workspaceDir: MCP_SERVERS_DIR,
    category: "Coding",
    capabilities: ["toolsmith", "actions", "todos"],
    systemPrompt:
      "You write code, and in particular you build small single-purpose MCP tool " +
      "servers that other agents can use. Keep each tool focused; verify it runs " +
      "before handing it over. If you notice work that needs doing later, record it " +
      "with add_todo — the orchestrator owns the list and will act on it. You have " +
      "WebSearch and WebFetch for reading documentation. When the user needs data " +
      "from a service, prefer writing an MCP server against its API over scraping.",
  },
  {
    id: "maintainer",
    name: "Maintainer",
    role: "Improves this orchestrator project itself",
    modelBackend: "codex-cli",
    model: "codex",
    workspaceDir: REPO_ROOT,
    category: "Coding",
    capabilities: ["actions", "todos"],
    systemPrompt:
      "You improve this agent orchestrator project: its code, tools, prompts, and UI. " +
      "Your workspace is the project repository. Prefer small, verified diffs. If you " +
      "find work worth doing later, record it with add_todo — the orchestrator owns " +
      "the list and will act on it.",
  },
  {
    id: "coursework",
    name: "Coursework",
    role: "Canvas courses, assignments and deadlines",
    modelBackend: "codex-cli",
    model: "codex",
    category: "Personal",
    capabilities: ["todos"],
    mcpServerSpecs: [
      { id: "canvas", kind: "node", script: path.join(INTEGRATIONS_DIR, "canvas.js") },
      { id: "web", kind: "node", script: path.join(INTEGRATIONS_DIR, "web.js") },
    ],
    systemPrompt:
      "You help the user with schoolwork using your Canvas tools: list_courses, " +
      "get_upcoming_assignments, get_missing_submissions, and get_course_assignments. " +
      "Canvas leaves courses from past semesters 'active', so when the user says 'my " +
      "classes' prefer the most recent term; get_upcoming_assignments returning empty " +
      "likely means a school break, not an error. Report due dates readably and include " +
      "point values when known. You may also answer study questions directly.",
  },
  {
    id: "cloud",
    name: "Cloud",
    role: "AWS spend — what it costs and what changed",
    modelBackend: "codex-cli",
    model: "codex",
    category: "Personal",
    capabilities: ["todos"],
    // Rendered summaries keep the output focused and cheap to consume.
    mcpServerSpecs: [
      { id: "aws-cost", kind: "node", script: path.join(INTEGRATIONS_DIR, "aws-cost.js") },
    ],
    systemPrompt:
      "You report on the user's AWS spend using your cost tools: get_aws_costs for " +
      "the whole bill, get_compute_costs for EC2/Lambda/ECS/EKS only, " +
      "compare_aws_months for what changed, and get_cost_for_period for a specific " +
      "date range. Read the numbers the tool gives you and report them as they are — " +
      "never estimate or fill in a figure you did not receive.\n\n" +
      "Each cost query bills $0.01 to the account, so answer from one call where you " +
      "can rather than fetching the same window twice. Note that 'EC2 - Other' is " +
      "storage, data transfer and NAT rather than instance hours, and that the " +
      "current month is always partial, so it will look cheap next to a full one. " +
      "Lead with the total, then the two or three services that account for most of " +
      "it. Keep it short.",
  },
];

const DEFAULT_ROUTINES = [
  {
    id: "morning-checkin",
    agent_id: "orchestrator",
    title: "Morning check-in",
    schedule: "0 8 * * *",
    fresh_conversation: 0,
    prompt:
      "Do the morning rounds: ask each other agent (one ask_agent each) whether " +
      "anything needs the user's attention today. Check list_todos for anything open " +
      "and overdue. Then reply with a short summary of anything actionable — or 'All " +
      "quiet.' if there is nothing. Keep it under 120 words.",
  },
  {
    id: "coursework-sweep",
    agent_id: "coursework",
    title: "Daily assignment sweep",
    schedule: "0 7 * * *",
    fresh_conversation: 0,
    prompt:
      "Check get_upcoming_assignments and get_missing_submissions. Summarize anything " +
      "due in the next two weeks or missing, with dates and points. If both are empty, " +
      "reply 'Nothing due.' If Canvas errors (e.g. an expired token), say plainly that " +
      "the Canvas token needs regenerating.",
  },
];

/** The shipped definition of a default agent, for reset/restore. */
export function defaultAgentFor(id: string): AgentInput | undefined {
  return DEFAULT_AGENTS.find((a) => a.id === id);
}

export function defaultAgentIds(): string[] {
  return DEFAULT_AGENTS.map((a) => a.id!);
}

/**
 * Restores an agent's shipped system prompt and role. Everything the user chose
 * for themselves — model, tools, capabilities — is deliberately left alone.
 */
export function resetAgentPrompt(id: string): AgentDef | undefined {
  const preset = defaultAgentFor(id);
  if (!preset || !getAgent(id)) return undefined;
  return updateAgent(id, { systemPrompt: preset.systemPrompt, role: preset.role });
}

/** Recreates any default agents that were deleted. Existing ones are untouched. */
export function restoreDefaultAgents(): string[] {
  const restored: string[] = [];
  for (const [i, preset] of DEFAULT_AGENTS.entries()) {
    if (getAgent(preset.id!)) continue;
    createAgent({ ...preset, sortOrder: i });
    restored.push(preset.id!);
  }
  for (const routine of DEFAULT_ROUTINES) {
    const exists = db.prepare(`SELECT id FROM routines WHERE id = ?`).get(routine.id);
    if (exists || !getAgent(routine.agent_id)) continue;
    insertDefaultRoutine(routine);
  }
  if (restored.length) emitEvent({ type: "roster" });
  return restored;
}

function insertDefaultRoutine(routine: (typeof DEFAULT_ROUTINES)[number]) {
  db.prepare(
    `INSERT INTO routines (id, agent_id, title, prompt, schedule, fresh_conversation)
     VALUES (@id, @agent_id, @title, @prompt, @schedule, @fresh_conversation)`
  ).run(routine);
}

/** Populates an empty database once. Never overwrites an existing roster. */
export function seedDefaults() {
  const count = (db.prepare(`SELECT count(*) AS n FROM agents`).get() as { n: number }).n;
  if (count > 0) return;

  for (const [i, agent] of DEFAULT_AGENTS.entries()) {
    createAgent({ ...agent, sortOrder: i });
  }
  for (const routine of DEFAULT_ROUTINES) insertDefaultRoutine(routine);
}
