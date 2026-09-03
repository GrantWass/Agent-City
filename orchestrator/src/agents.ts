import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import {
  getBackend,
  type BackendId,
  type ChatMessage,
  type ChatResult,
} from "./backends/index.js";
import type { ToolSpec } from "./backends/types.js";
import { emitEvent } from "./events.js";
import { isDestructive, requestApproval } from "./approvals.js";
import {
  getA2AConversationId,
  getActiveConversationId,
  maybeSetTitle,
  searchHistory,
  searchAllHistory,
} from "./conversations.js";
import { callTool, disconnectServer, listTools, nodeServer } from "./mcp.js";
import {
  agentWorkspace,
  chatServers,
  getAgent,
  hasCapability,
  listAgents,
  setAgentStatus,
  updateAgent,
  MCP_SERVERS_DIR,
  type AgentDef,
  type Capability,
} from "./roster.js";
import { listModels, resolveModelChoice } from "./models.js";
import {
  addTodo,
  callTodoTool,
  completeDispatchedTodo,
  failDispatchedTodo,
  setTodoDispatcher,
  TODO_OWNER_TOOLS,
  TODO_WRITE_TOOLS,
  type DispatchOptions,
  type Todo,
} from "./todos.js";
import {
  allocateBudget,
  estimateTokens,
  getModelConfig,
} from "./tokenizer.js";
import { recordUsage } from "./usage.js";
import { queryActivity, type ActivityScope } from "./activity.js";
import { openPrSummary, livePrStatus } from "./github.js";
import {
  type ExecutionResult,
} from "./contracts.js";
import { traceTask } from "./traces.js";
import { buildContext, capToolResult, MAX_TOOL_ROUNDS, pruneToolResults } from "./agent-runtime/context.js";
import { canFallbackToLocal, isFallbackWorthy, isNetworkError } from "./agent-runtime/errors.js";
import { parseExecutionResultDetailed } from "./agent-runtime/results.js";
import { safeProgressText } from "./agent-runtime/progress.js";
import { FALLBACK_MODEL, isCliBackend, runCliTask } from "./agent-runtime/cli-task.js";
export { capToolResult, pruneToolResults } from "./agent-runtime/context.js";
export { canFallbackToLocal, isFallbackWorthy, isNetworkError, isRetryableTaskError } from "./agent-runtime/errors.js";
export { parseExecutionResult, parseExecutionResultDetailed } from "./agent-runtime/results.js";
import {
  setTaskExecutor,
  registerTaskEffect,
  submitTask,
  type ExecutionOptions,
} from "./jobs.js";
export { cancelTask, getTask, listTasks, retryTask, startTaskWorker, submitTask } from "./jobs.js";

fs.mkdirSync(MCP_SERVERS_DIR, { recursive: true });

const MCP_SERVER_TEMPLATE = `import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "REPLACE_ME", version: "0.1.0" });

server.tool(
  "REPLACE_TOOL_NAME",
  "REPLACE_TOOL_DESCRIPTION",
  { REPLACE_ARG_NAME: z.string().describe("REPLACE_ARG_DESCRIPTION") },
  async ({ REPLACE_ARG_NAME }) => {
    // REPLACE_LOGIC
    return { content: [{ type: "text", text: "REPLACE_RESULT" }] };
  }
);

await server.connect(new StdioServerTransport());
`;

function logMessage(
  agentId: string,
  conversationId: number,
  role: "user" | "assistant",
  content: string,
  taskId?: number
) {
  const result = db
    .prepare(
      `INSERT INTO messages (agent_id, conversation_id, role, content, importance) VALUES (?, ?, ?, ?, ?)`
    )
    .run(agentId, conversationId, role, content, messageImportance(content, role));
  db.prepare(
    `INSERT INTO messages_fts (content, agent_id, conversation_id, message_id) VALUES (?, ?, ?, ?)`
  ).run(content, agentId, conversationId, Number(result.lastInsertRowid));
  emitEvent({ type: "message", agentId, conversationId, role, content, taskId });
}

/** Ranks recall hits: failures, decisions, and reflections should resurface before small talk. */
function messageImportance(content: string, role: string): number {
  if (content.includes("Error:") || content.includes("failed")) return 4;
  if (content.startsWith("[Reflection]")) return 4;
  if (content.includes("decided") || content.includes("decision")) return 3;
  if (role === "assistant" && content.length > 200) return 2;
  return 1;
}

/**
 * Destructive tools pause for the user unless this agent has been told to trust
 * that specific tool, or has the `unattended` capability (which implies worktree
 * isolation). Exported so the rule is testable on its own.
 */
export function needsApproval(agent: Pick<AgentDef, "autoApprove" | "capabilities">, toolName: string): boolean {
  if (agent.capabilities.includes("unattended")) return false;
  return isDestructive(toolName) && !agent.autoApprove.includes(toolName);
}

function approvalReason(toolName: string, args: Record<string, unknown>): string {
  const target = args.path || args.filename || args.file || "";
  if (/write|create/.test(toolName)) return `Creating/modifying ${target}`;
  if (/delete|remove/.test(toolName)) return `Deleting ${target}`;
  if (/move/.test(toolName)) return `Moving ${target}`;
  if (/execute|run/.test(toolName)) return "Executing a command";
  return `Running ${toolName}`;
}

// Local fallback when a cloud backend (DeepSeek, Claude Code) is unreachable.

/** Short human-readable snippet of a tool call's arguments, for the activity log. */
function summarizeArgs(args: Record<string, unknown>): string {
  const keys = ["path", "filename", "query", "agentId", "course_id", "message", "text"];
  const value =
    keys.map((k) => args[k]).find((v) => typeof v === "string" || typeof v === "number") ??
    Object.values(args).find((v) => typeof v === "string" || typeof v === "number");
  if (value === undefined) return "";
  const s = String(value);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function askAgentTool(selfId: string) {
  const others = listAgents(false).filter((a) => a.id !== selfId);
  if (!others.length) return null;
  const roster = others.map((a) => `${a.id} — ${a.name}: ${a.role}`).join("\n");
  return {
    name: "ask_agent",
    description:
      "Send a message to another agent and get their reply. They actually run " +
      "(including using their own tools) and answer you. Available agents:\n" +
      roster,
    parameters: {
      type: "object",
      properties: {
        agentId: { type: "string", enum: others.map((a) => a.id), description: "Target agent id" },
        message: { type: "string", description: "The message to send" },
        model: {
          type: "string",
          description:
            "Optional model id for this reply only, as a '<backend>::<model>' id from " +
            "list_models. Omit to use the target agent's configured model.",
        },
      },
      required: ["agentId", "message"],
    },
  };
}

const LIST_MODELS_TOOL = {
  name: "list_models",
  description:
    "List the models available for ask_agent's or assign_todo's optional model " +
    "override. Each id is '<backend>::<model>'; pass it verbatim.",
  parameters: { type: "object", properties: {} },
};

async function listModelsSummary(): Promise<string> {
  const choices = await listModels();
  return choices.map((c) => `${c.id} — ${c.label}${c.detail ? ` (${c.detail})` : ""}`).join("\n");
}

const RECALL_TOOL = {
  name: "recall_history",
  description:
    "Search your own past conversations for relevant information. Use this when asked " +
    "about something you don't see in the current conversation, before saying you don't know.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords to search for" },
      includeCurrent: {
        type: "boolean",
        description:
          "Also search the current conversation, not just older ones. Use true to " +
            "recover what you said earlier in this same thread once it has been summarized.",
      },
    },
    required: ["query"],
  },
};

function recallHistory(
  agentId: string,
  query: string,
  currentConversationId: number,
  includeCurrent = false
): string {
  const results = searchHistory(agentId, query, currentConversationId, includeCurrent);
  if (!results.length) return "No matches found in your past conversations.";
  return results
    .map((r) => `[${r.created_at} · "${r.title}"] ${r.role}: ${r.content}`)
    .join("\n---\n");
}

const RECALL_ALL_TOOL = {
  name: "recall_all",
  description:
    "Search every past conversation across all agents for relevant information. " +
    "Use this when asked whether anyone has dealt with a topic, before claiming " +
    "no one knows. Results are tagged with the agent who said them.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords to search for" },
    },
    required: ["query"],
  },
};

function recallAll(query: string): string {
  const results = searchAllHistory(query);
  if (!results.length) return "No matches found in any agent's conversations.";
  return results
    .map((r) => `[${r.created_at} · ${r.agent_id}: "${r.title}"] ${r.role}: ${r.content}`)
    .join("\n---\n");
}

const MAX_CALL_CHAIN = 3;
// Keep the caller waiting long enough to receive the real result, but don't
// lock the orchestrator for nearly an hour on a slow agent. The ask is a
// durable task, so a timeout leaves a task id the caller can follow up on.
const ASK_TIMEOUT_MS = 15 * 60 * 1000;

async function askAgent(
  fromId: string,
  toId: string,
  message: string,
  callChain: string[],
  model?: string
): Promise<string> {
  const fromAgent = getAgent(fromId);
  const toAgent = getAgent(toId);
  if (!toAgent) return `Error: unknown agent id '${toId}'`;
  if (!toAgent.enabled) return `Error: agent '${toId}' is disabled.`;
  if (callChain.includes(toId)) {
    return `Error: refusing — this would create a message loop (${[...callChain, toId].join(" -> ")}).`;
  }
  if (callChain.length >= MAX_CALL_CHAIN) {
    return `Error: message chain too deep (max ${MAX_CALL_CHAIN} hops). Answer with what you have.`;
  }

  emitEvent({ type: "interaction", fromId, toId });
  // The target answers in its side-channel, never in whatever conversation it
  // (or the user) currently has open.
  let taskId: number | null = null;
  const reply = new Promise<{ ok: true; value: string } | { ok: false; error: Error }>((resolve) => {
    try {
      taskId = submitTask(
        toId,
        `[Agent-to-agent] ${fromAgent?.name ?? fromId} says to you: ${message}`,
        {
          conversationId: getA2AConversationId(toId),
          model,
          callChain: [...callChain, fromId],
          onDone: (value) => resolve({ ok: true, value }),
          onError: (error) => resolve({ ok: false, error }),
        }
      );
    } catch (error) {
      resolve({ ok: false, error: error as Error });
    }
  });
  try {
    // The timeout also breaks the mutual-wait case (A asks B while B asks A)
    // that the chain check can't see across separate task chains. On timeout
    // the ask keeps running in the background — this is NOT a denial.
    const outcome = await Promise.race([
      reply,
      new Promise<{ ok: false; error: Error }>((_, reject) =>
        setTimeout(
          () => reject(new Error("timed out waiting for reply")),
          ASK_TIMEOUT_MS
        )
      ),
    ]);
    return outcome.ok ? `${toAgent.name} replied: ${outcome.value}` : `Error: ${toAgent.name} failed to respond: ${outcome.error.message}`;
  } catch (err) {
    return (
      `Error: ${toAgent.name} did not reply within ${ASK_TIMEOUT_MS / 60_000} minutes, but the ask ` +
      `continues in the background as ${taskId !== null ? `task #${taskId}` : "a queued task"} ` +
      `(${toAgent.modelBackend}::${toAgent.model}). Check list_task_results (agentId=${toId}) ` +
      `or activity_query (scope=tasks) for the outcome before retrying the same ask.`
    );
  }
}

// ---- Toolsmith capability ----------------------------------------------------

const TOOLSMITH_TOOLS = [
  {
    name: "test_mcp_tool",
    description:
      "Start the MCP server file you wrote (by filename, relative to the tools directory) " +
      "and list the tools it exposes, to verify it works before registering it to an agent.",
    parameters: {
      type: "object",
      properties: { filename: { type: "string", description: "e.g. word-count.js" } },
      required: ["filename"],
    },
  },
  {
    name: "register_mcp_tool",
    description:
      "Give another agent access to an MCP server file you wrote and already tested " +
      "successfully with test_mcp_tool.",
    parameters: {
      type: "object",
      properties: {
        filename: { type: "string" },
        agentId: { type: "string", description: "Target agent id" },
      },
      required: ["filename", "agentId"],
    },
  },
];

async function testMcpTool(filename: string): Promise<string> {
  const filePath = path.join(MCP_SERVERS_DIR, filename);
  if (!fs.existsSync(filePath)) return `Error: no such file '${filename}'`;

  const testId = `toolsmith-test-${filename}`;
  disconnectServer(testId);
  try {
    const tools = await listTools([nodeServer(testId, filePath)]);
    return `OK. Server starts and exposes ${tools.length} tool(s): ${tools
      .map((t) => t.name)
      .join(", ")}`;
  } catch (err) {
    return `Error starting server: ${(err as Error).message}`;
  } finally {
    disconnectServer(testId);
  }
}

function registerMcpTool(filename: string, targetAgentId: string): string {
  const filePath = path.join(MCP_SERVERS_DIR, filename);
  if (!fs.existsSync(filePath)) return `Error: no such file '${filename}'`;

  const target = getAgent(targetAgentId);
  if (!target) return `Error: unknown agent id '${targetAgentId}'`;

  const serverId = `tool-${filename}`;
  const specs = target.mcpServerSpecs.filter((s) => s.id !== serverId);
  specs.push({ id: serverId, kind: "node", script: filePath });
  updateAgent(targetAgentId, { mcpServerSpecs: specs });

  db.prepare(
    `INSERT INTO tool_registrations (agent_id, filename) VALUES (?, ?)
     ON CONFLICT(agent_id, filename) DO NOTHING`
  ).run(targetAgentId, filename);
  return `Registered '${filename}' to ${target.name}. It now has access to this tool.`;
}

function toolsmithPreamble(selfId: string): string {
  const targets = listAgents(false)
    .filter((a) => a.id !== selfId)
    .map((a) => `${a.id} (${a.role})`)
    .join(", ");
  return (
    "[Standing instructions — you build reusable MCP tools for the other agents. Your " +
    "working directory is the shared tools directory; MCP server files you create here " +
    "can be attached to other agents. When asked to build a tool, write a single .js " +
    "file following this template (the @modelcontextprotocol/sdk and zod imports resolve " +
    "from this directory):\n\n" +
    MCP_SERVER_TEMPLATE +
    "\nVerify it parses with `node --check <file>`. To attach a finished tool to an " +
    "agent, include a structured proposed action in an agent-result JSON block. " +
    "Use {type: \"register_tool\", filename, agentId}.\n" +
    `Valid agent ids: ${targets}. The tool will be tested and attached; if you have ` +
    "nothing to register, return an empty proposedActions array.]\n\n"
  );
}

const STRUCTURED_RESULT_PREAMBLE =
  "When you need the orchestrator to take follow-up actions, end with a fenced " +
  "```agent-result JSON object: {version:1, summary, status, artifacts, " +
  "proposedActions, evidence}. proposedActions may contain " +
  "{type:'todo',text,notes?} or {type:'register_tool',filename,agentId}. " +
  "Use an empty array when no action is needed.";

function recordTaskWarning(taskId: number | undefined, agentId: string, warning: string) {
  if (!taskId) return;
  const row = db.prepare(`SELECT warnings FROM tasks WHERE id=?`).get(taskId) as
    | { warnings: string }
    | undefined;
  let warnings: string[] = [];
  try { warnings = JSON.parse(row?.warnings ?? "[]") as string[]; } catch { warnings = []; }
  if (!warnings.includes(warning)) warnings.push(warning);
  db.prepare(`UPDATE tasks SET warnings=? WHERE id=?`).run(JSON.stringify(warnings), taskId);
  traceTask(taskId, agentId, "validation_warning", { warning });
  emitEvent({ type: "tasks", agentId });
}

async function applyStructuredActions(
  result: string,
  agentId: string,
  taskId?: number
): Promise<string> {
  const outcomes: string[] = [];
  const parsed = parseExecutionResultDetailed(result);
  if (parsed.warning) recordTaskWarning(taskId, agentId, parsed.warning);
  const structured = parsed.value;
  if (!structured) return result;
  if (taskId && structured.status !== "completed") {
    db.prepare(`UPDATE tasks SET status=? WHERE id=? AND status='running'`).run(structured.status, taskId);
    traceTask(taskId, agentId, structured.status, { summary: structured.summary.slice(0, 500) });
  }
  const registrations = structured.proposedActions
    .filter((action): action is Extract<ExecutionResult["proposedActions"][number], { type: "register_tool" }> => action.type === "register_tool")
    .map(({ filename, agentId: targetId }) => ({ filename, agentId: targetId }));
  const todos = structured.proposedActions.filter(
    (action): action is Extract<ExecutionResult["proposedActions"][number], { type: "todo" }> =>
      action.type === "todo"
  );

  for (const { filename, agentId: targetId } of registrations) {
    const test = await testMcpTool(filename);
    if (test.startsWith("Error")) {
      outcomes.push(`✗ ${filename} → ${targetId}: failed testing (${test})`);
      continue;
    }
    outcomes.push(`✓ ${registerMcpTool(filename, targetId)}`);
  }

  for (const action of todos) {
    try {
      const todo = addTodo({
        text: action.text,
        notes: "notes" in action && typeof action.notes === "string" ? action.notes : undefined,
        createdBy: agentId,
      });
      outcomes.push(`✓ Added todo #${todo.id}: ${todo.text}`);
    } catch (err) {
      outcomes.push(`✗ Failed to add todo: ${(err as Error).message}`);
    }
  }

  const cleaned = structured.summary.trimEnd();

  return outcomes.length ? `${cleaned}\n\n${outcomes.join("\n")}` : cleaned;
}

// ---- Task execution ----------------------------------------------------------

// One task at a time per agent: concurrent requests (from the user or from
// other agents via ask_agent) queue up instead of interleaving one history.
const taskQueues = new Map<string, Promise<unknown>>();

export function runTask(
  agentId: string,
  taskText: string,
  callChain: string[] = [],
  conversationId?: number,
  taskId?: number,
  execution: ExecutionOptions = {}
): Promise<string> {
  const previous = taskQueues.get(agentId) ?? Promise.resolve();
  const next = previous.then(() =>
    execTask(agentId, taskText, callChain, conversationId, taskId, execution)
  );
  taskQueues.set(agentId, next.catch(() => {}));
  return next;
}

setTaskExecutor(runTask);

/**
 * Assigning a backlog item runs it. Without this the todo list is a notepad:
 * assignment sets a label and the work only starts when a human retypes it.
 * Runs in the agent's side-channel so background work never lands mid-thread.
 */
function dispatchTodo(todo: Todo, opts?: DispatchOptions): number | null {
  const agent = getAgent(todo.assigned_agent_id ?? "");
  if (!agent) {
    // Unknown agent — clear the zombie assignment so the item doesn't stay
    // permanently stuck open with an assignment that will never dispatch.
    db.prepare(`UPDATE todos SET assigned_agent_id = NULL WHERE id = ?`).run(todo.id);
    return null;
  }
  if (!agent.enabled) return null;
  // An item an agent assigned to itself is a note, not a work order. Dispatching
  // those would let a running task queue its own successor without end.
  if (todo.created_by === agent.id) return null;

  const text = `[todo #${todo.id}] ${todo.text}${todo.notes ? `\n\n${todo.notes}` : ""}`;
  try {
    return submitTask(agent.id, text, {
      conversationId: getA2AConversationId(agent.id),
      model: opts?.model,
      effects: [{ kind: "todo", payload: { todoId: todo.id } }],
    });
  } catch {
    return null;
  }
}

setTodoDispatcher(dispatchTodo);
registerTaskEffect("todo", (payload, task) => {
  const id = Number(payload.todoId);
  if (task.task_status === "done") completeDispatchedTodo(id, String(task.result ?? "Completed"));
  else failDispatchedTodo(id, String(task.task_error ?? `Task ${task.task_status}`));
});

/**
 * A one-call model override. A "<backend>::<model>" id also moves the backend,
 * so asking a CLI agent to run on deepseek-4-flash actually runs deepseek; a bare
 * model id keeps the configured backend and only swaps the model.
 */
function overrideModel(agent: AgentDef, modelId: string): AgentDef {
  const choice = resolveModelChoice(modelId);
  return choice
    ? { ...agent, modelBackend: choice.backend, model: choice.model }
    : { ...agent, model: modelId };
}

const ACTIVITY_LOG_TOOL = {
  name: "activity_log",
  description: "Read recent records of what agents, routines, and durable workflows did. Use this before answering operational status or history questions.",
  parameters: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["tasks", "workflows", "workflow_steps", "routines", "findings", "incidents", "usage", "github"], description: "Type of activity to inspect" },
      agentId: { type: "string", description: "Optional exact agent id" },
      projectId: { type: "string", description: "Optional exact project id" },
      start: { type: "string", description: "Optional ISO start date/time" },
      end: { type: "string", description: "Optional ISO end date/time" },
      failuresOnly: { type: "boolean", description: "Return only failed/error records" },
      workflowRunId: { type: "number", description: "For workflows, steps, or routines, restrict to one workflow run" },
      limit: { type: "number", description: "Maximum records, from 1 to 100" },
    },
    required: ["scope"],
  },
};

function activityLog(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(queryActivity({
      scope: String(args.scope) as ActivityScope,
      agentId: typeof args.agentId === "string" ? args.agentId : undefined,
      projectId: typeof args.projectId === "string" ? args.projectId : undefined,
      start: typeof args.start === "string" ? args.start : undefined,
      end: typeof args.end === "string" ? args.end : undefined,
      failuresOnly: args.failuresOnly === true,
      workflowRunId: args.workflowRunId === undefined ? undefined : Number(args.workflowRunId),
      limit: Number(args.limit) || undefined,
    }));
  } catch (error) {
    return `Error: ${(error as Error).message}`;
  }
}

const TODO_WRITE_TOOL_NAMES = TODO_WRITE_TOOLS.map((t) => t.name);
const TODO_OWNER_TOOL_NAMES = TODO_OWNER_TOOLS.map((t) => t.name);

const LIST_OPEN_PRS_TOOL = {
  name: "list_open_prs",
  description:
    "List open pull requests across the configured GitHub repositories with draft flag, review " +
    "status, branch, and URL in one call. Reflects the last sync (refreshed every few minutes); " +
    "pass repo as owner/name to narrow to one repository.",
  parameters: {
    type: "object",
    properties: {
      repo: { type: "string", description: 'Optional GitHub repository as "owner/name"' },
      limit: { type: "number", description: "Maximum PRs to return, 1-100 (default 25)" },
    },
  },
};

const PR_STATUS_TOOL = {
  name: "pr_status",
  description:
    "Live pull-request state fetched from GitHub right now — state, mergeability, mergedAt, " +
    "review decision, and per-check results — for one PR. Use this to VERIFY whether a PR is " +
    "actually merged, closed, or checks-passing instead of trusting the last polled sync that " +
    "list_open_prs reflects.",
  parameters: {
    type: "object",
    properties: {
      repo: { type: "string", description: 'GitHub repository as "owner/name"' },
      number: { type: "number", description: "Pull request number" },
    },
    required: ["repo", "number"],
  },
};

// ---- Audit tools for social-engineer (todo #29) --------------------------------
// Five names the audit workflow expects, gated by the 'audit' capability.
const LIST_AGENT_PROMPTS_TOOL = {
  name: "list_agent_prompts",
  description: "List all agents with their id, name, role and system prompt. Use this to audit prompts.",
  parameters: { type: "object", properties: {}, required: [] as string[] },
};

const ACTIVITY_QUERY_TOOL = {
  name: "activity_query",
  description: "Query recent operational activity (tasks, workflows, routines, findings, incidents, usage, github). Alias of activity_log with the name the audit workflow expects.",
  parameters: {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["tasks", "workflows", "workflow_steps", "routines", "findings", "incidents", "usage", "github"], description: "Type of activity to inspect" },
      agentId: { type: "string", description: "Optional exact agent id" },
      projectId: { type: "string", description: "Optional exact project id" },
      start: { type: "string", description: "Optional ISO start date/time" },
      end: { type: "string", description: "Optional ISO end date/time" },
      failuresOnly: { type: "boolean", description: "Return only failed/error records" },
      workflowRunId: { type: "number", description: "For workflows, steps, or routines, restrict to one workflow run" },
      limit: { type: "number", description: "Maximum records, from 1 to 100" },
    },
    required: ["scope"],
  },
};

const LIST_TASK_RESULTS_TOOL = {
  name: "list_task_results",
  description: "List recent task execution results across agents, with status, result and error. Filter by agentId, status, or failuresOnly.",
  parameters: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Optional filter by agent id" },
      status: { type: "string", enum: ["queued", "running", "done", "error", "cancelled"], description: "Optional status filter" },
      failuresOnly: { type: "boolean", description: "If true, only error/cancelled tasks" },
      limit: { type: "number", description: "Maximum results, 1-50 (default 20)" },
    },
    required: [] as string[],
  },
};

const LIST_CONVERSATION_MESSAGES_TOOL = {
  name: "list_conversation_messages",
  description: "Read messages from an agent's conversation. Provide either conversationId, or agentId to read its active conversation.",
  parameters: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Agent id whose conversation to read" },
      conversationId: { type: "number", description: "Specific conversation id (overrides agentId)" },
      limit: { type: "number", description: "Maximum messages to return, 1-100 (default 30)" },
    },
    required: [] as string[],
  },
};

const UPDATE_AGENT_PROMPT_TOOL = {
  name: "update_agent_prompt",
  description: "Update an agent's system prompt and/or role. Only edits prompt/role — use for targeted prompt improvements.",
  parameters: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Agent id to update" },
      systemPrompt: { type: "string", description: "New system prompt (omit to leave unchanged)" },
      role: { type: "string", description: "New role (omit to leave unchanged)" },
    },
    required: ["agentId"],
  },
};

function listAgentPrompts(): string {
  const agents = listAgents(true);
  return JSON.stringify(agents.map((a) => ({ id: a.id, name: a.name, role: a.role, systemPrompt: a.systemPrompt, modelBackend: a.modelBackend, model: a.model, capabilities: a.capabilities })), null, 2);
}

function listTaskResults(args: Record<string, unknown>): string {
  const limit = Math.max(1, Math.min(50, Math.round(Number(args.limit) || 20)));
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (typeof args.agentId === "string" && args.agentId.trim()) { clauses.push("agent_id = ?"); values.push(args.agentId.trim()); }
  if (typeof args.status === "string" && args.status.trim()) { clauses.push("status = ?"); values.push(args.status.trim()); }
  if (args.failuresOnly === true) clauses.push("status IN ('error','cancelled')");
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT id, agent_id, status, substr(text,1,400) AS text, substr(COALESCE(result,''),1,800) AS result, substr(COALESCE(error,''),1,800) AS error, created_at, finished_at FROM tasks ${where} ORDER BY id DESC LIMIT ?`).all(...values, limit) as Record<string, unknown>[];
  return JSON.stringify({ count: rows.length, records: rows }, null, 2);
}

function listConversationMessages(args: Record<string, unknown>): string {
  let conversationId: number | undefined;
  if (typeof args.conversationId === "number" && Number.isFinite(args.conversationId)) conversationId = Number(args.conversationId);
  else if (typeof args.agentId === "string" && args.agentId.trim()) {
    const row = db.prepare(`SELECT active_conversation_id FROM agents WHERE id = ?`).get(args.agentId.trim()) as { active_conversation_id: number | null } | undefined;
    conversationId = row?.active_conversation_id ?? undefined;
    if (!conversationId) {
      const conv = db.prepare(`SELECT id FROM conversations WHERE agent_id = ? ORDER BY id DESC LIMIT 1`).get(args.agentId.trim()) as { id: number } | undefined;
      conversationId = conv?.id;
    }
  }
  if (!conversationId) return "Error: provide agentId or conversationId and ensure the agent has a conversation.";
  const limit = Math.max(1, Math.min(100, Math.round(Number(args.limit) || 30)));
  const rows = db.prepare(`SELECT role, substr(content,1,2000) AS content, created_at FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?`).all(conversationId, limit) as Record<string, unknown>[];
  rows.reverse();
  return JSON.stringify({ conversationId, count: rows.length, messages: rows }, null, 2);
}

function updateAgentPrompt(args: Record<string, unknown>): string {
  const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
  if (!agentId) return "Error: agentId is required.";
  const patch: Record<string, unknown> = {};
  if (typeof args.systemPrompt === "string") patch.systemPrompt = args.systemPrompt;
  if (typeof args.role === "string") patch.role = args.role;
  if (!Object.keys(patch).length) return "Error: provide systemPrompt or role to update.";
  const updated = updateAgent(agentId, patch);
  if (!updated) return `Error: no such agent '${agentId}'.`;
  return `Updated ${agentId}: role="${updated.role.slice(0, 120)}" prompt ${updated.systemPrompt.length} chars.`;
}

const AGENT_HEALTH_TOOL = {
  name: "agent_health",
  description:
    "Health of the agent fleet from the durable task and usage records: each agent's backend " +
    "and model, recent task outcomes, quota/limit error messages, and 24h spend. Check this " +
    "before dispatching so you don't burn time on an agent that is out of usage, erroring, or " +
    "disabled. Pass agentId to zoom into one agent.",
  parameters: {
    type: "object",
    properties: {
      agentId: { type: "string", description: "Optional agent id; omit to list the whole fleet" },
      limit: { type: "number", description: "Maximum agents to return, 1-25 (default 10)" },
    },
  },
};

export function agentHealthView(args: Record<string, unknown>): string {
  const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
  const limit = Math.max(1, Math.min(25, Math.round(Number(args.limit) || 10)));
  const agents = listAgents(true).filter((a) => !agentId || a.id === agentId).slice(0, limit);
  if (!agents.length) return "No agents matched.";
  const lines: string[] = [];
  for (const agent of agents) {
    const flags = agent.enabled ? [] : ["DISABLED"];
    const last = db
      .prepare(
        `SELECT id, status, substr(COALESCE(error,''),1,260) AS error, created_at, finished_at
         FROM tasks WHERE agent_id = ? ORDER BY id DESC LIMIT 1`
      )
      .get(agent.id) as
      | { id: number; status: string; error: string; created_at: string; finished_at: string | null }
      | undefined;
    const byStatus = db
      .prepare(
        `SELECT status, count(*) AS n FROM tasks
         WHERE agent_id = ? AND created_at >= datetime('now','-24 hours') GROUP BY status`
      )
      .all(agent.id) as { status: string; n: number }[];
    const usage = db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd),0) AS cost, count(*) AS calls FROM usage_events
         WHERE agent_id = ? AND created_at >= datetime('now','-24 hours')`
      )
      .get(agent.id) as { cost: number; calls: number };
    // The last error often carries the real reason an agent went quiet; surface
    // it when it names a limit/quota so dispatch decisions are data-driven.
    const lastError = last && last.status !== "done" && last.error ? last.error : "";
    const flag =
      lastError &&
      /limit|quota|not supported|insufficient|usage|budget|rate/i.test(lastError)
        ? ` ⚠ ${lastError}`
        : last && last.status !== "done"
          ? ` (${last.status}: ${lastError || "no detail"})`
          : "";
    lines.push(
      [
        `${agent.id} (${agent.name}) [${agent.modelBackend}::${agent.model}]`,
        flags.length ? flags.join(",") : "",
      ]
        .filter(Boolean)
        .join(" ")
    );
    lines.push(
      `  ${usage.calls} calls, $${usage.cost.toFixed(2)} in 24h · ` +
        (byStatus.map((s) => `${s.status} ${s.n}`).join(", ") || "no tasks in 24h") +
        (last
          ? ` · last task #${last.id} ${last.status}${last.finished_at ? ` at ${last.finished_at.slice(0, 16)}` : ""}`
          : " · never ran")
    );
    if (flag) lines.push(`  ${flag}`);
  }
  return lines.join("\n");
}


/** The built-in tools an agent gets on top of its MCP servers, per its capabilities.
 * Each entry owns its spec contribution AND its execution, so adding a builtin
 * never means touching the dispatch chain in the tool loop. */
interface BuiltinEntry {
  names: string[];
  capability?: Capability;
  specs: ToolSpec[];
  run: (
    name: string,
    args: Record<string, unknown>,
    ctx: { agentId: string; conversationId: number; callChain: string[] }
  ) => string | Promise<string>;
}

const BUILTIN_ENTRIES: BuiltinEntry[] = [
  {
    names: ["ask_agent"],
    // askAgentTool is per-agent (the description lists who is calling), so its
    // spec is attached at builtinTools() time rather than here.
    specs: [],
    run: async (_name, args, ctx) => {
      setAgentStatus(ctx.agentId, "waiting");
      const reply = await askAgent(
        ctx.agentId,
        String(args.agentId),
        String(args.message),
        ctx.callChain,
        typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined
      );
      setAgentStatus(ctx.agentId, "working");
      return reply;
    },
  },
  {
    names: ["recall_history"],
    specs: [RECALL_TOOL],
    run: (_name, args, ctx) =>
      recallHistory(
        ctx.agentId,
        String(args.query),
        ctx.conversationId,
        args.includeCurrent === true
      ),
  },
  {
    names: ["recall_all"],
    specs: [RECALL_ALL_TOOL],
    run: (_name, args, ctx) => recallAll(String(args.query)),
  },
  {
    // Model ids are cheap to list and any agent delegating may want a different
    // quality/cost tradeoff than its own configured model.
    names: ["list_models"],
    specs: [LIST_MODELS_TOOL],
    run: async () => listModelsSummary(),
  },
  {
    // Recording work is open to any agent; acting on the list is the owner's job.
    names: TODO_WRITE_TOOL_NAMES,
    capability: "todos",
    specs: TODO_WRITE_TOOLS,
    run: (name, args, ctx) => callTodoTool(name, args, ctx.agentId),
  },
  {
    names: TODO_OWNER_TOOL_NAMES,
    capability: "todos-owner",
    specs: TODO_OWNER_TOOLS,
    run: (name, args, ctx) => callTodoTool(name, args, ctx.agentId),
  },
  {
    names: ["activity_log"],
    capability: "todos-owner",
    specs: [ACTIVITY_LOG_TOOL],
    run: (_name, args) => activityLog(args),
  },
  {
    names: ["list_open_prs"],
    capability: "github",
    specs: [LIST_OPEN_PRS_TOOL],
    run: (_name, args) => openPrSummary(args),
  },
  {
    names: ["pr_status"],
    capability: "github",
    specs: [PR_STATUS_TOOL],
    run: (_name, args) =>
      livePrStatus(String(args.repo ?? ""), Number(args.number ?? 0)),
  },
  {
    names: ["agent_health"],
    capability: "todos-owner",
    specs: [AGENT_HEALTH_TOOL],
    run: (_name, args) => agentHealthView(args),
  },
  {
    names: ["test_mcp_tool", "register_mcp_tool"],
    capability: "toolsmith",
    specs: TOOLSMITH_TOOLS,
    run: async (name, args) =>
      name === "test_mcp_tool"
        ? await testMcpTool(String(args.filename))
        : registerMcpTool(String(args.filename), String(args.agentId)),
  },
  {
    names: ["list_agent_prompts"],
    capability: "audit",
    specs: [LIST_AGENT_PROMPTS_TOOL],
    run: () => listAgentPrompts(),
  },
  {
    names: ["activity_query"],
    capability: "audit",
    specs: [ACTIVITY_QUERY_TOOL],
    run: (_name, args) => activityLog(args),
  },
  {
    names: ["list_task_results"],
    capability: "audit",
    specs: [LIST_TASK_RESULTS_TOOL],
    run: (_name, args) => listTaskResults(args),
  },
  {
    names: ["list_conversation_messages"],
    capability: "audit",
    specs: [LIST_CONVERSATION_MESSAGES_TOOL],
    run: (_name, args) => listConversationMessages(args),
  },
  {
    names: ["update_agent_prompt"],
    capability: "audit",
    specs: [UPDATE_AGENT_PROMPT_TOOL],
    run: (_name, args) => updateAgentPrompt(args),
  },
];

/** Per-agent view of the registry: ask_agent is always offered and its spec
 * depends on who is calling, so it's attached here rather than in the table. */
function builtinTools(agent: AgentDef): ToolSpec[] {
  const enabled = BUILTIN_ENTRIES.filter(
    (entry) => !entry.capability || hasCapability(agent, entry.capability)
  );
  // With no other agents on the roster there is nobody to ask.
  const askSpec = askAgentTool(agent.id);
  return [...(askSpec ? [askSpec] : []), ...enabled.flatMap((entry) => entry.specs)];
}

/** Every tool name this agent can actually call: builtins plus whatever its
 * attached MCP servers serve. Used by config-time prompt validation. */
export async function resolvedToolNames(agent: AgentDef): Promise<string[]> {
  const servers = chatServers(agent);
  const mcpTools = servers.length ? await listTools(servers).catch(() => []) : [];
  return [
    ...mcpTools.map((t) => t.name),
    ...builtinTools(agent).map((t) => t.name),
  ];
}

function findBuiltin(name: string): BuiltinEntry | undefined {
  return BUILTIN_ENTRIES.find((entry) => entry.names.includes(name));
}


async function execTask(
  agentId: string,
  taskText: string,
  callChain: string[],
  conversationOverride?: number,
  taskId?: number,
  execution: ExecutionOptions = {}
): Promise<string> {
  const configuredAgent = getAgent(agentId);
  if (!configuredAgent) throw new Error(`Unknown agent: ${agentId}`);
  const agent: AgentDef =
    process.env.NODE_ENV === "test" && process.env.AGENT_TEST_BACKEND === "ollama"
      ? {
          ...configuredAgent,
          modelBackend: "ollama",
          model: process.env.OLLAMA_TEST_MODEL ?? "qwen3:8b",
        }
      : execution.model
        ? overrideModel(configuredAgent, execution.model)
        : configuredAgent;

  const conversationId = conversationOverride ?? getActiveConversationId(agentId);
  traceTask(taskId, agentId, "started", { conversationId, backend: agent.modelBackend, model: agent.model });
  setAgentStatus(agentId, "working");
  const attempt = taskId
    ? (db.prepare(`SELECT attempt FROM tasks WHERE id=?`).get(taskId) as { attempt: number } | undefined)?.attempt ?? 1
    : 1;
  if (attempt <= 1) {
    logMessage(agentId, conversationId, "user", taskText, taskId);
    maybeSetTitle(conversationId, taskText);
  }

  if (isCliBackend(agent.modelBackend)) {
    const outcome = await runCliTask({
      agent,
      agentId,
      taskText,
      conversationId,
      taskId,
      execution,
      deps: {
        logMessage,
        applyStructuredActions,
        toolsmithPreamble,
        structuredResultPreamble: STRUCTURED_RESULT_PREAMBLE,
      },
    });
    if (outcome.kind === "done") return outcome.result;
  }

  try {
    // Cloud backends degrade to the local Ollama model mid-task if the network
    // drops; claude-code agents that reached this point are already offline.
    let activeBackend: BackendId =
      ["claude-code", "codex-cli", "opencode"].includes(agent.modelBackend)
        ? "ollama"
        : (agent.modelBackend as BackendId);
    let activeModel =
      ["claude-code", "codex-cli", "opencode"].includes(agent.modelBackend)
        ? FALLBACK_MODEL
        : agent.model;

    const chat = async (
      messages: ChatMessage[],
      systemPrompt: string,
      toolSpecsArg?: { name: string; description: string; parameters: Record<string, unknown> }[]
    ) => {
      const progressId = traceTask(taskId, agentId, "progress", {
        source: "harness",
        phase: "started",
        itemType: "model",
        backend: activeBackend,
        model: activeModel,
      });
      const track = (result: ChatResult) => {
        traceTask(taskId, agentId, "progress", {
          source: "harness",
          phase: "completed",
          itemType: "model",
          itemId: progressId,
          backend: activeBackend,
          model: activeModel,
          toolCalls: result.toolCalls.length,
        });
        if (result.usage) {
          recordUsage({
            agentId,
            taskId,
            backend: activeBackend,
            model: activeModel,
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            costUsd: result.usage.costUsd,
          });
        }
        return result;
      };

      try {
        traceTask(taskId, agentId, "model_call", {
          backend: activeBackend,
          model: activeModel,
          messageCount: messages.length,
          toolCount: toolSpecsArg?.length ?? 0,
        });
        return track(
          await getBackend(activeBackend).chat(messages, systemPrompt, activeModel, toolSpecsArg, {
            signal: execution.signal,
          })
        );
      } catch (err) {
        traceTask(taskId, agentId, "progress", {
          source: "harness",
          phase: "failed",
          itemType: "model",
          itemId: progressId,
          backend: activeBackend,
          model: activeModel,
          error: safeProgressText((err as Error).message),
        });
        if (activeBackend === "ollama" || !isFallbackWorthy(err)) throw err;
        activeBackend = "ollama";
        activeModel = FALLBACK_MODEL;
        emitEvent({ type: "tool_call", agentId, tool: "offline-fallback", detail: FALLBACK_MODEL, taskId });
        traceTask(taskId, agentId, "fallback", { to: FALLBACK_MODEL, error: String((err as Error).message) });
        return track(
          await getBackend(activeBackend).chat(messages, systemPrompt, activeModel, toolSpecsArg, {
            signal: execution.signal,
          })
        );
      }
    };

    // Includes the workspace directory as scoped filesystem tools, if one is set.
    const servers = chatServers(agent);
    const mcpTools = servers.length ? await listTools(servers) : [];
    const toolSpecs = [
      ...mcpTools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      })),
      ...builtinTools(agent),
    ];

    const system =
      agent.systemPrompt +
      (hasCapability(agent, "todos-owner")
        ? "\n\nYou are the user's Agent City concierge. Use activity_log before answering questions about what other agents, routines, or workflows did; delegate to the relevant agent when the stored result is not enough."
        : "") +
      "\n\nBefore claiming you don't know something from earlier, search past " +
      "conversations with recall_history. Messages prefixed [Agent-to-agent] are from " +
      "a fellow agent, not the user: answer their question directly from your role " +
      "('No, nothing needed' is fine) — no greetings or offers of help. Everything " +
      "else is from the user. When delegating, send one bounded task that preserves " +
      "the user's requested action: never turn a read or lookup into a write. If the " +
      "answer is already in context, answer directly without delegating. Operationally, " +
      "a queued task with no lease survives restart unchanged—never call it orphaned " +
      "or requeue it; only an orphaned running lease is requeued with bounded retries." +
      "\n\nOnly claim actions you actually performed with a tool call in this reply: " +
      "if you did not create, assign, or dispatch something, do not say you did — " +
      "report the todo/task ids the tools returned and say plainly what is still " +
      "pending. Answer the user's question in your first sentence; skip process " +
      "narration ('Now I have accurate state', 'Let me evaluate'). Replies render " +
      "in chat, so light markdown works — **bold**, `code`, code blocks, short " +
      "bullet lists; avoid tables and deeply nested structure.";

    const context = await buildContext(conversationId, activeModel, chat);
    emitEvent({
      type: "context",
      agentId,
      conversationId,
      used: context.used,
      budget: context.budget,
    });

    const systemWithSummary = context.summary
      ? `${system}\n\nSummary of the earlier part of this conversation:\n${context.summary}`
      : system;

    const conversation: ChatMessage[] = [...context.history];
    let finalText = "";

    // Tool output is budgeted separately from history. A single result may use
    // the whole retrieval allowance — reading one ordinary source file should not
    // come back half-truncated — and accumulation is handled by ageing stale
    // results out instead, which is the cheaper thing to lose.
    const budgets = allocateBudget(activeModel);
    const retrieval = budgets.retrievalResults;
    const singleResultCap = Math.max(400, retrieval);
    // Measure the fixed costs rather than assuming them: the system prompt and
    // the tool specs are right here, and their real sizes vary hugely between a
    // bare agent and one with a filesystem server attached. Budgeting them by
    // percentage left a 16k model pruning at 7k, discarding tool output it had
    // ample room for.
    const fixedCost =
      estimateTokens(systemWithSummary, activeModel) +
      estimateTokens(JSON.stringify(toolSpecs), activeModel);
    const pruneOptions = {
      ceiling: Math.max(
        1000,
        Math.floor(getModelConfig(activeModel).contextWindow * 0.85) -
          fixedCost -
          budgets.workingSpace
      ),
      cap: Math.max(60, Math.floor(retrieval * 0.05)),
      modelName: activeModel,
    };
    /** Conversation index of each tool result → the round that produced it. */
    const toolResultRound = new Map<number, number>();
    let roundsUsed = 0;

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      roundsUsed++;
      if (execution.signal?.aborted) throw new Error("Task cancelled");
      const result = await chat(
        pruneToolResults(conversation, toolResultRound, round, pruneOptions),
        systemWithSummary,
        toolSpecs
      );

      if (!result.toolCalls.length) {
        finalText = result.content ?? "";
        break;
      }

      // Capture the model's reasoning between tool calls as a structured trace.
      // This is what the agent was "thinking" before deciding which tools to call.
      if (result.content?.trim()) {
        traceTask(taskId, agentId, "reasoning", {
          content: result.content.slice(0, 2000),
          round,
        });
      }

      conversation.push({
        role: "assistant",
        content: result.content ?? "",
        toolCalls: result.toolCalls,
      });

      for (const call of result.toolCalls) {
        emitEvent({
          type: "tool_call",
          agentId,
          tool: call.name,
          detail: summarizeArgs(call.arguments),
          taskId,
        });
        const toolSpan = traceTask(taskId, agentId, "tool_call", {
          tool: call.name,
          detail: summarizeArgs(call.arguments),
          argumentKeys: Object.keys(call.arguments),
          round,
        });
        traceTask(taskId, agentId, "progress", {
          source: "harness",
          phase: "started",
          itemType: "mcp_tool",
          itemId: call.id,
          tool: call.name,
          round,
        });
        let output: string;
        const builtin = findBuiltin(call.name);
        if (builtin) {
          output = await builtin.run(call.name, call.arguments, {
            agentId,
            conversationId,
            callChain,
          });
        } else if (needsApproval(agent, call.name)) {
          setAgentStatus(agentId, "waiting");
          const outcome = await requestApproval(
            agentId,
            call.name,
            call.arguments,
            approvalReason(call.name, call.arguments)
          );
          traceTask(taskId, agentId, "approval", { tool: call.name, outcome }, undefined, toolSpan);
          setAgentStatus(agentId, "working");
          if (outcome === "approved") {
            output = await callTool(servers, call.name, call.arguments).catch(
              (err) => `Error: ${(err as Error).message}`
            );
          } else if (outcome === "denied") {
            output = "Denied by user. Do not retry this exact call without checking with them.";
          } else {
            // Scheduled work runs while the user is away; say so plainly rather
            // than letting the agent conclude it was refused.
            output =
              "No one was available to approve this. Carry on without it and end by " +
              "listing what still needs approval.";
          }
        } else {
          output = await callTool(servers, call.name, call.arguments).catch(
            (err) => `Error: ${(err as Error).message}`
          );
        }
        // A single tool result must not be allowed to eat the whole window; a
        // directory tree or a fetched page routinely would.
        toolResultRound.set(conversation.length, round);
        traceTask(taskId, agentId, "tool_result", {
          tool: call.name,
          outputLength: output.length,
          error: output.startsWith("Error:"),
        }, undefined, toolSpan);
        traceTask(taskId, agentId, "progress", {
          source: "harness",
          phase: output.startsWith("Error:") ? "failed" : "completed",
          itemType: "mcp_tool",
          itemId: call.id,
          tool: call.name,
          status: output.startsWith("Error:") ? "error" : "completed",
          round,
        });
        conversation.push({
          role: "tool",
          content: capToolResult(output, singleResultCap, activeModel),
          toolCallId: call.id,
        });
      }
    }

    if (!finalText) {
      // Tool rounds exhausted mid-loop: force a final answer with no tools offered.
      const wrapUp = await chat(
        [
          ...pruneToolResults(conversation, toolResultRound, MAX_TOOL_ROUNDS, pruneOptions),
          {
            role: "user",
            content: "Answer now with your best conclusion from the tool results above.",
          },
        ],
        systemWithSummary
      );
      finalText = wrapUp.content ?? "";
    }

    logMessage(agentId, conversationId, "assistant", finalText, taskId);
    setAgentStatus(agentId, "idle");

    // Post-task reflection: only for substantial tasks (3+ tool rounds) to avoid
    // doubling API cost on quick lookups.
    if (taskId && roundsUsed >= 3) {
      try {
        const reflection = await chat(
          [
            ...conversation.slice(-4),
            {
              role: "user" as const,
              content:
                "Based on what you just did, what would you do differently next time? " +
                "Answer in 1-2 sentences. If nothing comes to mind, say 'No change needed.'",
            },
          ],
          "You are a reflective agent that learns from past work. Keep answers to one sentence."
        );
        if (reflection.content && !/no change needed/i.test(reflection.content)) {
          logMessage(agentId, conversationId, "assistant", `[Reflection] ${reflection.content}`, taskId);
        }
      } catch {
        // Reflection is best-effort; never block task completion.
      }
    }

    return finalText;
  } catch (err) {
    logMessage(agentId, conversationId, "assistant", `⚠️ Task failed: ${(err as Error).message}`, taskId);
    setAgentStatus(agentId, "error");
    throw err;
  }
}

/** Re-attach tool registrations recorded in the DB whose files still exist. */
export function restoreToolRegistrations() {
  const rows = db.prepare(`SELECT agent_id, filename FROM tool_registrations`).all() as {
    agent_id: string;
    filename: string;
  }[];
  for (const row of rows) {
    if (!fs.existsSync(path.join(MCP_SERVERS_DIR, row.filename))) continue;
    const target = getAgent(row.agent_id);
    if (!target) continue;
    const serverId = `tool-${row.filename}`;
    if (target.mcpServerSpecs.some((s) => s.id === serverId)) continue;
    updateAgent(row.agent_id, {
      mcpServerSpecs: [
        ...target.mcpServerSpecs,
        { id: serverId, kind: "node", script: path.join(MCP_SERVERS_DIR, row.filename) },
      ],
    });
  }
}
