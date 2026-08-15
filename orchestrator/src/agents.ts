import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import {
  getBackend,
  type BackendId,
  type ChatMessage,
  type ChatResult,
} from "./backends/index.js";
import { emitEvent } from "./events.js";
import { isDestructive, requestApproval } from "./approvals.js";
import {
  getA2AConversationId,
  getActiveConversationId,
  getClaudeSessionId,
  getCodexSessionId,
  maybeSetTitle,
  searchHistory,
  setClaudeSessionId,
  setCodexSessionId,
} from "./conversations.js";
import { runClaudeCode } from "./backends/claude-code.js";
import { runCodexCli } from "./backends/codex-cli.js";
import {
  describeResult,
  finishWorktree,
  openWorktree,
  removeWorktree,
  validateWorktree,
  type WorktreeHandle,
} from "./worktree.js";
import { callTool, disconnectServer, listTools, nodeServer } from "./mcp.js";
import {
  agentServers,
  agentWorkspace,
  chatServers,
  getAgent,
  hasCapability,
  listAgents,
  setAgentStatus,
  updateAgent,
  MCP_SERVERS_DIR,
  type AgentDef,
} from "./roster.js";
import {
  callTodoTool,
  completeDispatchedTodo,
  failDispatchedTodo,
  setTodoDispatcher,
  TODO_OWNER_TOOLS,
  TODO_TOOL_NAMES,
  TODO_WRITE_TOOLS,
  type Todo,
} from "./todos.js";
import {
  allocateBudget,
  estimateTokens,
  getModelConfig,
} from "./tokenizer.js";
import { notify } from "./notify.js";
import { recordUsage } from "./usage.js";
import { queryActivity, type ActivityScope } from "./activity.js";
import {
  executionResultSchema,
  type ExecutionResult,
} from "./contracts.js";
import { traceTask } from "./traces.js";
import { buildContext, capToolResult, MAX_TOOL_ROUNDS, pruneToolResults } from "./context.js";
export { capToolResult, pruneToolResults } from "./context.js";
import {
  setTaskExecutor,
  submitTask,
  type ExecutionOptions,
} from "./jobs.js";
export { cancelTask, getTask, listTasks, startTaskWorker, submitTask } from "./jobs.js";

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
  content: string
) {
  const result = db
    .prepare(
      `INSERT INTO messages (agent_id, conversation_id, role, content, importance) VALUES (?, ?, ?, ?, ?)`
    )
    .run(agentId, conversationId, role, content, messageImportance(content, role));
  db.prepare(
    `INSERT INTO messages_fts (content, agent_id, conversation_id, message_id) VALUES (?, ?, ?, ?)`
  ).run(content, agentId, conversationId, Number(result.lastInsertRowid));
  emitEvent({ type: "message", agentId, conversationId, role, content });
}

/** Ranks recall hits: failures and decisions should resurface before small talk. */
function messageImportance(content: string, role: string): number {
  if (content.includes("Error:") || content.includes("failed")) return 4;
  if (content.includes("decided") || content.includes("decision")) return 3;
  if (role === "assistant" && content.length > 200) return 2;
  return 1;
}

/**
 * Destructive tools pause for the user unless this agent has been told to trust
 * that specific tool. Exported so the rule is testable on its own.
 */
export function needsApproval(agent: Pick<AgentDef, "autoApprove">, toolName: string): boolean {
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
const FALLBACK_MODEL = "qwen3:8b";

export function isNetworkError(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err);
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|network|timed out|socket hang up/i.test(
    msg
  );
}

// A cloud backend that can't even authenticate (e.g. DEEPSEEK_API_KEY never set)
// should degrade to the local model the same way a network drop does, instead of
// hard-erroring the task.
export function isFallbackWorthy(err: unknown): boolean {
  const msg = String((err as Error)?.message ?? err);
  return isNetworkError(err) || /API_KEY is not set/i.test(msg);
}

export function isRetryableTaskError(err: unknown): boolean {
  const message = String((err as Error)?.message ?? err);
  return isNetworkError(err) || /rate.?limit|quota|temporar|provider.*busy|overloaded/i.test(message);
}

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
      },
      required: ["agentId", "message"],
    },
  };
}

const RECALL_TOOL = {
  name: "recall_history",
  description:
    "Search your own past conversations for relevant information. Use this when asked " +
    "about something you don't see in the current conversation, before saying you don't know.",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "Keywords to search for" } },
    required: ["query"],
  },
};

function recallHistory(agentId: string, query: string, currentConversationId: number): string {
  const results = searchHistory(agentId, query, currentConversationId);
  if (!results.length) return "No matches found in your past conversations.";
  return results
    .map((r) => `[${r.created_at} · "${r.title}"] ${r.role}: ${r.content}`)
    .join("\n---\n");
}

const MAX_CALL_CHAIN = 3;
const ASK_TIMEOUT_MS = 3 * 60 * 1000;

async function askAgent(
  fromId: string,
  toId: string,
  message: string,
  callChain: string[]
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
  try {
    // The timeout also breaks the mutual-wait case (A asks B while B asks A)
    // that the chain check can't see across separate task chains.
    const reply = await Promise.race([
      // The target answers in its side-channel, never in whatever conversation
      // it (or the user) currently has open.
      runTask(
        toId,
        `[Agent-to-agent] ${fromAgent?.name ?? fromId} says to you: ${message}`,
        [...callChain, fromId],
        getA2AConversationId(toId)
      ),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timed out waiting for reply")), ASK_TIMEOUT_MS)
      ),
    ]);
    return `${toAgent.name} replied: ${reply}`;
  } catch (err) {
    return `Error: ${toAgent.name} failed to respond: ${(err as Error).message}`;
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

export function parseExecutionResult(result: string): ExecutionResult | null {
  return parseExecutionResultDetailed(result).value;
}

export function parseExecutionResultDetailed(result: string): {
  value: ExecutionResult | null;
  warning: string | null;
} {
  const marked = result.match(/```agent-result\s*([\s\S]*?)```/i)?.[1];
  if (!marked) {
    return {
      value: null,
      warning: /```agent-result/i.test(result)
        ? "The agent-result block is incomplete or missing its closing fence."
        : null,
    };
  }
  try {
    const parsed = executionResultSchema.safeParse(JSON.parse(marked));
    if (parsed.success) return { value: parsed.data, warning: null };
    return { value: null, warning: `Invalid agent-result: ${parsed.error.issues[0]?.message}` };
  } catch (error) {
    return { value: null, warning: `Invalid agent-result JSON: ${(error as Error).message}` };
  }
}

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
  const { addTodo } = await import("./todos.js");
  const outcomes: string[] = [];
  const parsed = parseExecutionResultDetailed(result);
  if (parsed.warning) recordTaskWarning(taskId, agentId, parsed.warning);
  const structured = parsed.value;
  if (!structured) return result;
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
function dispatchTodo(todo: Todo): number | null {
  const agent = getAgent(todo.assigned_agent_id ?? "");
  if (!agent?.enabled) return null;
  // An item an agent assigned to itself is a note, not a work order. Dispatching
  // those would let a running task queue its own successor without end.
  if (todo.created_by === agent.id) return null;

  const text = `[todo #${todo.id}] ${todo.text}${todo.notes ? `\n\n${todo.notes}` : ""}`;
  try {
    return submitTask(agent.id, text, {
      conversationId: getA2AConversationId(agent.id),
      onDone: (result) => completeDispatchedTodo(todo.id, result),
      onError: (err) => failDispatchedTodo(todo.id, err.message),
    });
  } catch {
    return null;
  }
}

setTodoDispatcher(dispatchTodo);

/** The built-in tools an agent gets on top of its MCP servers, per its capabilities. */
function builtinTools(agent: AgentDef) {
  const tools = [askAgentTool(agent.id), RECALL_TOOL].filter(Boolean) as {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }[];
  // Recording work is open to any agent; acting on the list is the owner's job.
  if (hasCapability(agent, "todos")) tools.push(...TODO_WRITE_TOOLS);
  if (hasCapability(agent, "todos-owner")) tools.push(...TODO_OWNER_TOOLS);
  if (hasCapability(agent, "todos-owner")) tools.push(ACTIVITY_LOG_TOOL);
  if (hasCapability(agent, "toolsmith")) tools.push(...TOOLSMITH_TOOLS);
  return tools;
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
      : configuredAgent;

  const conversationId = conversationOverride ?? getActiveConversationId(agentId);
  traceTask(taskId, agentId, "started", { conversationId, backend: agent.modelBackend, model: agent.model });
  setAgentStatus(agentId, "working");
  const attempt = taskId
    ? (db.prepare(`SELECT attempt FROM tasks WHERE id=?`).get(taskId) as { attempt: number } | undefined)?.attempt ?? 1
    : 1;
  if (attempt <= 1) {
    logMessage(agentId, conversationId, "user", taskText);
    maybeSetTitle(conversationId, taskText);
  }

  if (agent.modelBackend === "claude-code" || agent.modelBackend === "codex-cli") {
    const unattended = hasCapability(agent, "unattended");
    let worktree: WorktreeHandle | null = null;
    try {
      const repo = agentWorkspace(agent);
      fs.mkdirSync(repo, { recursive: true });
      if (unattended) worktree = await openWorktree(repo, agentId, taskText);
      if (unattended && !worktree) {
        throw new Error(
          `Unattended execution requires a Git repository with worktree isolation: ${repo}`
        );
      }
      const workspace = worktree?.dir ?? repo;
      // An unattended run gets a fresh worktree every time, so a resumed session
      // would carry a cwd that no longer exists. Start clean instead.
      const previousSession = worktree
        ? null
        : agent.modelBackend === "codex-cli"
          ? getCodexSessionId(conversationId)
          : getClaudeSessionId(conversationId);
      // Standing instructions only need to open a session; resumed sessions
      // already have them, so don't burn tokens repeating the template.
      const standingPrompt = [
        agent.systemPrompt,
        hasCapability(agent, "toolsmith") ? toolsmithPreamble(agentId) : "",
        hasCapability(agent, "actions") ? STRUCTURED_RESULT_PREAMBLE : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const prompt = !previousSession && standingPrompt ? `${standingPrompt}\n\n${taskText}` : taskText;
      // Attached MCP servers used to be silently dropped on this path: the CLI
      // brings its own tools, so agentServers() was never consulted.
      const mcpServers = Object.fromEntries(
        agentServers(agent).map((s) => [s.id, { command: s.command, args: s.args }])
      );
      const cliResult =
        agent.modelBackend === "codex-cli"
          ? await runCodexCli(prompt, workspace, {
              sessionId: previousSession ?? undefined,
              model: agent.model,
              mcpServers,
              signal: execution.signal,
            })
          : await runClaudeCode(prompt, workspace, {
              sessionId: previousSession ?? undefined,
              mcpServers,
              // Safe only because `workspace` is a throwaway worktree when this is set.
              skipPermissions: Boolean(worktree),
              signal: execution.signal,
            });
      traceTask(taskId, agentId, "model_call", {
        backend: agent.modelBackend,
        model: agent.model,
        sessionResumed: Boolean(previousSession),
      });
      const { result, sessionId, usage } = cliResult;
      if (sessionId) {
        if (agent.modelBackend === "codex-cli") setCodexSessionId(conversationId, sessionId);
        else setClaudeSessionId(conversationId, sessionId);
      }
      if (usage) {
        recordUsage({
          agentId,
          taskId,
          backend: agent.modelBackend,
          model: agent.model || agent.modelBackend,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
        });
      }
      const applied = hasCapability(agent, "actions")
        ? await applyStructuredActions(result, agentId, taskId)
        : result;
      // Investigators may mutate freely to test hypotheses, but their worktree is
      // evidence, never implementation. Builders retain the existing commit/push path.
      let finalResult = applied;
      if (worktree && execution.discardWorktree) {
        await removeWorktree(worktree);
        worktree = null;
      } else if (worktree) {
        const project = agent.projectId
          ? (db.prepare(`SELECT protected_paths,validation_commands,auto_pr FROM projects WHERE id=?`).get(agent.projectId) as
              { protected_paths: string; validation_commands: string; auto_pr: number } | undefined)
          : undefined;
        let protectedPaths: string[] = [];
        try { protectedPaths = JSON.parse(project?.protected_paths ?? "[]") as string[]; } catch { /* defaults still apply */ }
        let validationCommands: string[] = [];
        try { validationCommands = JSON.parse(project?.validation_commands ?? "[]") as string[]; } catch { /* no project checks */ }
        await validateWorktree(worktree.dir, validationCommands);
        traceTask(taskId, agentId, "validation", { commands: validationCommands, ok: true });
        // The agent's own reply is the report; the task text is the instruction
        // it was given, and titling a PR with that says nothing about the change.
        const result = await finishWorktree(
          worktree,
          {
            title: execution.pr?.title || applied,
            outcome: applied,
            details: execution.pr?.details,
          },
          protectedPaths,
          project?.auto_pr !== 0
        );
        finalResult += describeResult(result);
        if (result.prUrl) {
          await notify(
            `PR open: ${agentId}`,
            `${execution.pr?.title || applied.split("\n")[0]}\n${result.filesChanged} file(s) changed`,
            { tags: "twisted_rightwards_arrows", click: result.prUrl }
          );
        }
      }
      logMessage(agentId, conversationId, "assistant", finalResult);
      setAgentStatus(agentId, "idle");
      return finalResult;
    } catch (err) {
      // A failed run leaves nothing behind; the branch only exists if it worked.
      if (worktree) await removeWorktree(worktree);
      if (!isNetworkError(err)) {
        logMessage(agentId, conversationId, "assistant", `⚠️ Task failed: ${(err as Error).message}`);
        setAgentStatus(agentId, "error");
        throw err;
      }
      // Offline: fall through to the local chat path below.
      emitEvent({ type: "tool_call", agentId, tool: "offline-fallback", detail: FALLBACK_MODEL });
      traceTask(taskId, agentId, "fallback", { from: agent.modelBackend, to: FALLBACK_MODEL });
    }
  }

  try {
    // Cloud backends degrade to the local Ollama model mid-task if the network
    // drops; claude-code agents that reached this point are already offline.
    let activeBackend: BackendId =
      agent.modelBackend === "claude-code" || agent.modelBackend === "codex-cli"
        ? "ollama"
        : (agent.modelBackend as BackendId);
    let activeModel =
      agent.modelBackend === "claude-code" || agent.modelBackend === "codex-cli"
        ? FALLBACK_MODEL
        : agent.model;

    const chat = async (
      messages: ChatMessage[],
      systemPrompt: string,
      toolSpecsArg?: { name: string; description: string; parameters: Record<string, unknown> }[]
    ) => {
      const track = (result: ChatResult) => {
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
        if (activeBackend === "ollama" || !isFallbackWorthy(err)) throw err;
        activeBackend = "ollama";
        activeModel = FALLBACK_MODEL;
        emitEvent({ type: "tool_call", agentId, tool: "offline-fallback", detail: FALLBACK_MODEL });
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
      "or requeue it; only an orphaned running lease is requeued with bounded retries.";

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

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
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
        });
        const toolSpan = traceTask(taskId, agentId, "tool_call", {
          tool: call.name,
          detail: summarizeArgs(call.arguments),
          argumentKeys: Object.keys(call.arguments),
          round,
        });
        let output: string;
        if (call.name === "ask_agent") {
          setAgentStatus(agentId, "waiting");
          output = await askAgent(
            agentId,
            String(call.arguments.agentId),
            String(call.arguments.message),
            callChain
          );
          setAgentStatus(agentId, "working");
        } else if (call.name === "recall_history") {
          output = recallHistory(agentId, String(call.arguments.query), conversationId);
        } else if (TODO_TOOL_NAMES.includes(call.name)) {
          output = callTodoTool(call.name, call.arguments, agentId);
        } else if (call.name === "activity_log") {
          output = activityLog(call.arguments);
        } else if (call.name === "test_mcp_tool") {
          output = await testMcpTool(String(call.arguments.filename));
        } else if (call.name === "register_mcp_tool") {
          output = registerMcpTool(String(call.arguments.filename), String(call.arguments.agentId));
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

    logMessage(agentId, conversationId, "assistant", finalText);
    setAgentStatus(agentId, "idle");
    return finalText;
  } catch (err) {
    logMessage(agentId, conversationId, "assistant", `⚠️ Task failed: ${(err as Error).message}`);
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
