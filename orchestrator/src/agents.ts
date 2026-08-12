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
  getSummaryState,
  maybeSetTitle,
  searchHistory,
  setClaudeSessionId,
  setSummaryState,
} from "./conversations.js";
import { runClaudeCode } from "./backends/claude-code.js";
import {
  describeResult,
  finishWorktree,
  openWorktree,
  removeWorktree,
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
  classifyMessageAge,
  compressToTier,
  estimateTokens,
  getModelConfig,
  trimToTokenBudget,
} from "./tokenizer.js";
import { recordUsage } from "./usage.js";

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

interface HistoryRow {
  id: number;
  role: "user" | "assistant";
  content: string;
}

function getHistory(conversationId: number): HistoryRow[] {
  return db
    .prepare(`SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC`)
    .all(conversationId) as HistoryRow[];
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

async function buildContext(
  conversationId: number,
  modelName: string,
  chat: (messages: ChatMessage[], system: string) => Promise<{ content: string | null }>
): Promise<{ history: ChatMessage[]; summary: string; used: number; budget: number }> {
  const rows = getHistory(conversationId);
  const budget = allocateBudget(modelName).conversationHistory;

  // Newest-first fill, graded by age: recent turns verbatim, older ones clipped
  // to their tier's cap before being measured. Without the grading a message one
  // turn past the budget line is dropped whole however much of it would have fit.
  const workingMemory: ChatMessage[] = [];
  let tokensUsed = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const msg = rows[i];
    const tier = classifyMessageAge(i, rows.length);
    const content = compressToTier(msg.content, tier, budget, modelName);
    // Archived turns are left to the rolling summary and recall_history.
    if (content === null) break;
    const tokens = estimateTokens(content, modelName);
    if (tokensUsed + tokens > budget && workingMemory.length > 0) break;
    workingMemory.unshift({ role: msg.role, content });
    tokensUsed += tokens;
  }

  const state = getSummaryState(conversationId);
  const startIndex = rows.length - workingMemory.length;
  const unsummarized =
    startIndex > 0 ? rows.slice(0, startIndex).filter((r) => r.id > state.summarizedThrough) : [];

  let summary = state.summary;
  if (unsummarized.length > 0) {
    const transcript = unsummarized
      .map((r) => `${r.role}: ${r.content.length > 500 ? r.content.slice(0, 500) + "…" : r.content}`)
      .join("\n");
    try {
      const result = await chat(
        [
          {
            role: "user",
            content:
              `Running summary of the conversation so far:\n${summary || "(none yet)"}\n\n` +
              `New messages to fold in:\n${transcript}\n\n` +
              "Rewrite the running summary to include the new messages. Keep every " +
              "concrete fact, name, decision, and open question; stay under 250 words. " +
              "Reply with only the summary text.",
          },
        ],
        "You maintain concise, factual conversation summaries."
      );
      if (result.content) {
        summary = result.content;
        setSummaryState(conversationId, summary, rows[startIndex - 1]?.id ?? 0);
      }
    } catch {
      // Summarization is best-effort; fall back to whatever summary we had.
    }
  }

  return { history: workingMemory, summary, used: tokensUsed, budget };
}

const MAX_TOOL_ROUNDS = 6;

/**
 * How many rounds of tool output stay verbatim. Everything a tool returns is
 * re-sent on every subsequent round, so six rounds of a directory listing or a
 * page fetch will bury the actual question — on a 16k local model it can fill
 * the window outright. Older results collapse to a stub the model can still see
 * it made the call, and re-run if it genuinely needs the detail again.
 */
const VERBATIM_TOOL_ROUNDS = 2;

/**
 * Says what was lost and how to get it back. A bare truncation mark leaves the
 * model believing it read the whole thing — which is how an agent comparing four
 * files confidently names the wrong one after the first was clipped.
 */
/**
 * A result too big for the window on arrival. Silent truncation is what makes a
 * model report line counts for a file it only half read, so name the cut and the
 * way out: the filesystem server's reads take `head`/`tail`, and searches narrow.
 */
function countLines(text: string): number {
  return text ? text.split("\n").length : 0;
}

/**
 * Concrete beats generic here: told only that output "was trimmed", a model
 * notices the part it wanted is missing and then guesses anyway. Told it saw
 * 120 of 880 lines and that `head` takes a number, it has something to do.
 */
function oversizeNote(original: string, kept: string): string {
  const total = countLines(original);
  const shown = countLines(kept);
  const suggestion = Math.min(total, Math.max(shown * 3, shown + 200));
  return (
    `\n…[showing the first ${shown} of ${total} lines; the rest did not fit. This is ` +
    `INCOMPLETE — do not describe this file's length, ending, or anything you have ` +
    `not seen. If what you need is not above, call the same tool again with a range: ` +
    `head: ${suggestion} reads further from the top, and tail: ${suggestion} reads ` +
    `from the bottom.]`
  );
}

/** Tokens held back from a result's allowance so the note itself always fits. */
const OVERSIZE_NOTE_TOKENS = 100;

/** Caps one tool result on arrival, telling the model what it is missing. */
export function capToolResult(output: string, cap: number, modelName: string): string {
  const kept = trimToTokenBudget(output, Math.max(100, cap - OVERSIZE_NOTE_TOKENS), modelName, "");
  return kept === output ? output : kept + oversizeNote(output, kept);
}

const STALE_TOOL_MARKER =
  "\n…[this earlier tool result was shortened to make room. If your answer depends " +
  "on its full contents, call the tool again rather than relying on what is left here.]";

export interface PruneOptions {
  /** Total tokens the request may occupy before anything is given up. */
  ceiling: number;
  /** What a clipped result is reduced to. */
  cap: number;
  modelName: string;
}

/**
 * Clips stale tool results, oldest first, and only while the request is over its
 * ceiling — pruning by age alone loses information that was still needed. An
 * agent asked to compare four files answered wrong because the first file had
 * been clipped by the time it reached the fourth, even though everything would
 * have fit. Pressure is the trigger; age only decides what goes first.
 */
export function pruneToolResults(
  conversation: ChatMessage[],
  roundOf: Map<number, number>,
  currentRound: number,
  { ceiling, cap, modelName }: PruneOptions
): ChatMessage[] {
  let total = conversation.reduce((sum, m) => sum + estimateTokens(m.content, modelName), 0);
  if (total <= ceiling) return conversation;

  const stale = [...roundOf.entries()]
    .filter(([, round]) => currentRound - round >= VERBATIM_TOOL_ROUNDS)
    .sort((a, b) => a[1] - b[1]);
  if (!stale.length) return conversation;

  const pruned = [...conversation];
  let changed = false;
  for (const [index] of stale) {
    if (total <= ceiling) break;
    const message = pruned[index];
    if (!message) continue;
    const content = trimToTokenBudget(message.content, cap, modelName, STALE_TOOL_MARKER);
    if (content === message.content) continue;
    total -= estimateTokens(message.content, modelName) - estimateTokens(content, modelName);
    pruned[index] = { ...message, content };
    changed = true;
  }
  return changed ? pruned : conversation;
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
    "agent, end your reply with a line exactly of the form:\n" +
    "REGISTER_TOOL: <filename> <agentId>\n" +
    `Valid agent ids: ${targets}. The tool will be tested and attached; if you have ` +
    "nothing to register, don't emit that line.]\n\n"
  );
}

// Exported for tests: pull REGISTER_TOOL directives out of a reply.
export function parseRegisterDirectives(result: string): { filename: string; agentId: string }[] {
  return [...result.matchAll(/^REGISTER_TOOL:\s*(\S+)\s+(\S+)\s*$/gm)].map(
    ([, filename, agentId]) => ({ filename, agentId })
  );
}

// Exported for tests: "TODO: text" lines let a claude-code agent file work it found.
export function parseTodoDirectives(result: string): string[] {
  return [...result.matchAll(/^TODO:\s*(.+)$/gm)].map(([, text]) => text.trim());
}

/**
 * claude-code agents can't call orchestrator tools mid-run, so they request
 * registrations and todo entries in their reply text and we honor them after.
 */
async function applyDirectives(result: string, agentId: string): Promise<string> {
  const { addTodo } = await import("./todos.js");
  const outcomes: string[] = [];

  for (const { filename, agentId: targetId } of parseRegisterDirectives(result)) {
    const test = await testMcpTool(filename);
    if (test.startsWith("Error")) {
      outcomes.push(`✗ ${filename} → ${targetId}: failed testing (${test})`);
      continue;
    }
    outcomes.push(`✓ ${registerMcpTool(filename, targetId)}`);
  }

  for (const text of parseTodoDirectives(result)) {
    try {
      const todo = addTodo({ text, createdBy: agentId });
      outcomes.push(`✓ Added todo #${todo.id}: ${todo.text}`);
    } catch (err) {
      outcomes.push(`✗ Failed to add todo: ${(err as Error).message}`);
    }
  }

  const cleaned = result
    .replace(/^REGISTER_TOOL:.*$/gm, "")
    .replace(/^TODO:.*$/gm, "")
    .trimEnd();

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
  taskId?: number
): Promise<string> {
  const previous = taskQueues.get(agentId) ?? Promise.resolve();
  const next = previous.then(() => execTask(agentId, taskText, callChain, conversationId, taskId));
  taskQueues.set(agentId, next.catch(() => {}));
  return next;
}

export interface SubmitOptions {
  /** Run in a specific conversation (routines use side-channels, not the active thread). */
  conversationId?: number;
  onDone?: (result: string) => void;
  onError?: (err: Error) => void;
}

/**
 * Fire-and-forget entry point for the HTTP API: records the task, kicks it off,
 * and returns the task id immediately. Progress and the reply reach the client
 * over the WebSocket; the row tracks final status for polling/reconnects.
 */
export function submitTask(agentId: string, taskText: string, opts: SubmitOptions = {}): number {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  if (!agent.enabled) throw new Error(`Agent '${agentId}' is disabled`);

  const conversationId = opts.conversationId ?? getActiveConversationId(agentId);
  const row = db
    .prepare(`INSERT INTO tasks (agent_id, conversation_id, text) VALUES (?, ?, ?)`)
    .run(agentId, conversationId, taskText);
  const taskId = Number(row.lastInsertRowid);

  runTask(agentId, taskText, [], opts.conversationId, taskId)
    .then((result) => {
      db.prepare(
        `UPDATE tasks SET status = 'done', result = ?, finished_at = datetime('now') WHERE id = ?`
      ).run(result, taskId);
      opts.onDone?.(result);
    })
    .catch((err) => {
      db.prepare(
        `UPDATE tasks SET status = 'error', error = ?, finished_at = datetime('now') WHERE id = ?`
      ).run(String((err as Error).message), taskId);
      opts.onError?.(err as Error);
    });

  return taskId;
}

export function getTask(taskId: number) {
  return db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(taskId);
}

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
  if (hasCapability(agent, "toolsmith")) tools.push(...TOOLSMITH_TOOLS);
  return tools;
}

async function execTask(
  agentId: string,
  taskText: string,
  callChain: string[],
  conversationOverride?: number,
  taskId?: number
): Promise<string> {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);

  const conversationId = conversationOverride ?? getActiveConversationId(agentId);
  setAgentStatus(agentId, "working");
  logMessage(agentId, conversationId, "user", taskText);
  maybeSetTitle(conversationId, taskText);

  if (agent.modelBackend === "claude-code") {
    const unattended = hasCapability(agent, "unattended");
    let worktree: WorktreeHandle | null = null;
    try {
      const repo = agentWorkspace(agent);
      fs.mkdirSync(repo, { recursive: true });
      if (unattended) worktree = await openWorktree(repo, agentId, taskText);
      const workspace = worktree?.dir ?? repo;
      // An unattended run gets a fresh worktree every time, so a resumed session
      // would carry a cwd that no longer exists. Start clean instead.
      const previousSession = worktree ? null : getClaudeSessionId(conversationId);
      // Standing instructions only need to open a session; resumed sessions
      // already have them, so don't burn tokens repeating the template.
      const prompt =
        hasCapability(agent, "toolsmith") && !previousSession
          ? toolsmithPreamble(agentId) + taskText
          : taskText;
      // Attached MCP servers used to be silently dropped on this path: the CLI
      // brings its own tools, so agentServers() was never consulted.
      const mcpServers = Object.fromEntries(
        agentServers(agent).map((s) => [s.id, { command: s.command, args: s.args }])
      );
      const { result, sessionId, usage } = await runClaudeCode(prompt, workspace, {
        sessionId: previousSession ?? undefined,
        mcpServers,
        // Safe only because `workspace` is a throwaway worktree when this is set.
        skipPermissions: Boolean(worktree),
      });
      if (sessionId) setClaudeSessionId(conversationId, sessionId);
      if (usage) {
        recordUsage({
          agentId,
          taskId,
          backend: "claude-code",
          model: agent.model || "claude-code",
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
        });
      }
      const applied = hasCapability(agent, "directives")
        ? await applyDirectives(result, agentId)
        : result;
      // Commit and push before reporting, so the result carries the PR link.
      const finalResult = worktree
        ? applied + describeResult(await finishWorktree(worktree, `${taskText}\n\n${applied}`))
        : applied;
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
    }
  }

  try {
    // Cloud backends degrade to the local Ollama model mid-task if the network
    // drops; claude-code agents that reached this point are already offline.
    let activeBackend: BackendId =
      agent.modelBackend === "claude-code" ? "ollama" : (agent.modelBackend as BackendId);
    let activeModel = agent.modelBackend === "claude-code" ? FALLBACK_MODEL : agent.model;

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
        return track(
          await getBackend(activeBackend).chat(messages, systemPrompt, activeModel, toolSpecsArg)
        );
      } catch (err) {
        if (activeBackend === "ollama" || !isFallbackWorthy(err)) throw err;
        activeBackend = "ollama";
        activeModel = FALLBACK_MODEL;
        emitEvent({ type: "tool_call", agentId, tool: "offline-fallback", detail: FALLBACK_MODEL });
        return track(
          await getBackend(activeBackend).chat(messages, systemPrompt, activeModel, toolSpecsArg)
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
      "\n\nBefore claiming you don't know something from earlier, search past " +
      "conversations with recall_history. Messages prefixed [Agent-to-agent] are from " +
      "a fellow agent, not the user: answer their question directly from your role " +
      "('No, nothing needed' is fine) — no greetings or offers of help. Everything " +
      "else is from the user.";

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
