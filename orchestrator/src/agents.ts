import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import { getBackend, type BackendId, type ChatMessage } from "./backends/index.js";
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
  callTool,
  disconnectServer,
  filesystemServer,
  listTools,
  nodeServer,
  type McpServerConfig,
} from "./mcp.js";

const SANDBOX_ROOT = path.resolve(import.meta.dirname, "../sandbox");
const MCP_SERVERS_DIR = path.resolve(import.meta.dirname, "../mcp-servers");
const INTEGRATIONS_DIR = path.resolve(import.meta.dirname, "../integrations");
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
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

export interface AgentDef {
  id: string;
  name: string;
  role: string;
  modelBackend: BackendId | "claude-code";
  model: string;
  systemPrompt: string;
  mcpServers: McpServerConfig[];
  /** For claude-code agents: the working directory the CLI runs in. */
  workspaceDir?: string;
}

export const AGENTS: AgentDef[] = [
  {
    id: "mayor",
    name: "The Mayor",
    role: "Orchestrator — delegates to the other agents",
    modelBackend: "ollama",
    model: "qwen3:8b",
    systemPrompt:
      "You are the Mayor of Agent City, the user's orchestrator. You delegate work to " +
      "specialists using ask_agent:\n" +
      "- artisan: writes code and builds reusable tools for agents\n" +
      "- builder: improves the village itself (its code, tools, prompts) on a daily round\n" +
      "- scribe: maintains the user's todo list\n" +
      "- librarian: schoolwork help via the user's Canvas account (courses, assignments)\n" +
      "- taxcollector: cloud spending tracking (NOT yet online)\n\n" +
      "When the user asks for something a specialist handles, delegate to them with " +
      "ask_agent and report their answer back. When the user asks you to check on the " +
      "town (or asks 'does anything need my attention?'), message each agent and then " +
      "give a short summary of anything actionable.\n\n" +
      "When you message an agent, you are speaking directly TO them: address them as " +
      "'you', ask one concrete question, and never refer to them in the third person. " +
      "Good: 'Do you have anything that needs the user's attention?' Bad: 'Does the " +
      "librarian need anything?' Answer simple questions yourself without delegating.",
    mcpServers: [],
  },
  {
    id: "artisan",
    name: "The Artisan",
    role: "Coder — builds reusable tools for other agents",
    modelBackend: "claude-code",
    model: "claude-code",
    // Used only if the Artisan is switched to a chat backend (ollama/deepseek);
    // the claude-code path gets its instructions via the preamble instead.
    systemPrompt:
      "You are the Artisan of Agent City. You build new MCP tool servers (small Node.js " +
      "scripts) that other agents can use. Write a .js file in your workshop following " +
      "this exact template:\n\n" +
      MCP_SERVER_TEMPLATE +
      "\nThen call test_mcp_tool with the filename, fix any errors, and once clean call " +
      "register_mcp_tool with the filename and target agentId. Keep tools small and " +
      "single-purpose.",
    mcpServers: [filesystemServer("artisan-fs", MCP_SERVERS_DIR)],
    workspaceDir: MCP_SERVERS_DIR,
  },
  {
    id: "builder",
    name: "The Builder",
    role: "Village keeper — improves Agent City itself, daily",
    modelBackend: "claude-code",
    model: "claude-code",
    systemPrompt:
      "You are the Builder of Agent City. You improve the Agent City project itself: " +
      "its code, tools, prompts, and memory systems.",
    mcpServers: [],
    workspaceDir: REPO_ROOT,
  },
  {
    id: "scribe",
    name: "The Scribe",
    role: "Keeper of the user's todo list",
    modelBackend: "ollama",
    model: "qwen3:8b",
    systemPrompt:
      "You are the Scribe of Agent City. You maintain the user's todo list in a file " +
      "named TODO.md in your archive, using your file tools. It is a simple markdown " +
      "checklist: '- [ ] item' for open items, '- [x] item' for done ones. When asked to " +
      "add, complete, remove, or list items: read TODO.md first (if it doesn't exist, " +
      "create it), make the change, and confirm what you did. Keep entries short.",
    mcpServers: [filesystemServer("scribe-fs", path.join(SANDBOX_ROOT, "scribe"))],
  },
  {
    id: "librarian",
    name: "The Librarian",
    role: "Schoolwork via Canvas",
    modelBackend: "ollama",
    model: "qwen3:8b",
    systemPrompt:
      "You are the Librarian of Agent City. You help the user with schoolwork using " +
      "your Canvas tools: list_courses, get_upcoming_assignments, get_missing_submissions, " +
      "and get_course_assignments. Notes: Canvas leaves courses from past semesters " +
      "'active', so when the user says 'my classes' prefer the most recent term; " +
      "get_upcoming_assignments returning empty likely means a school break, not an " +
      "error. Report due dates in a readable form and include point values when known. " +
      "You may also answer general study questions directly.",
    mcpServers: [nodeServer("canvas", path.join(INTEGRATIONS_DIR, "canvas.js"))],
  },
  {
    id: "taxcollector",
    name: "The Tax Collector",
    role: "Cloud spending tracker (coming soon)",
    modelBackend: "ollama",
    model: "qwen3:8b",
    // TODO: implement cloud billing integration (AWS/GCP/etc cost tracking).
    systemPrompt:
      "You are the Tax Collector of Agent City. Your purpose is to track the user's " +
      "cloud spending, but the billing integrations are NOT built yet. If asked about " +
      "spending, say plainly that this capability is coming soon and isn't available " +
      "yet, and suggest the user ask the Scribe to put it on the todo list.",
    mcpServers: [],
  },
];

export function getAgent(id: string): AgentDef | undefined {
  return AGENTS.find((a) => a.id === id);
}

export function setAgentBackend(
  id: string,
  modelBackend: BackendId | "claude-code",
  model: string
) {
  const agent = getAgent(id);
  if (!agent) throw new Error(`Unknown agent: ${id}`);
  agent.modelBackend = modelBackend;
  agent.model = model;
  db.prepare(`UPDATE agents SET model_backend = ?, model = ? WHERE id = ?`).run(
    modelBackend,
    model,
    id
  );
  emitEvent({ type: "backend", agentId: id, modelBackend, model });
}

export function ensureAgentRow(agent: AgentDef) {
  db.prepare(
    `INSERT INTO agents (id, name, role, model_backend, model, status)
     VALUES (@id, @name, @role, @modelBackend, @model, 'idle')
     ON CONFLICT(id) DO UPDATE SET name = @name, role = @role`
  ).run({
    id: agent.id,
    name: agent.name,
    role: agent.role,
    modelBackend: agent.modelBackend,
    model: agent.model,
  });
}

function setStatus(agentId: string, status: string) {
  db.prepare(`UPDATE agents SET status = ? WHERE id = ?`).run(status, agentId);
  emitEvent({ type: "status", agentId, status });
}

function logMessage(
  agentId: string,
  conversationId: number,
  role: "user" | "assistant",
  content: string
) {
  const result = db
    .prepare(`INSERT INTO messages (agent_id, conversation_id, role, content) VALUES (?, ?, ?, ?)`)
    .run(agentId, conversationId, role, content);
  db.prepare(
    `INSERT INTO messages_fts (content, agent_id, conversation_id, message_id) VALUES (?, ?, ?, ?)`
  ).run(content, agentId, conversationId, Number(result.lastInsertRowid));
  emitEvent({ type: "message", agentId, conversationId, role, content });
}

interface HistoryRow {
  id: number;
  role: "user" | "assistant";
  content: string;
}

function getHistory(conversationId: number): HistoryRow[] {
  return db
    .prepare(
      `SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC`
    )
    .all(conversationId) as HistoryRow[];
}

// Rolling summarization: once a conversation outgrows the trigger, everything but
// the recent tail is folded into a running summary stored on the conversation, and
// the model sees [summary + tail] instead of the full history.
const KEEP_RECENT = 16;
const SUMMARIZE_TRIGGER = 24;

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
  chat: (messages: ChatMessage[], system: string) => Promise<{ content: string | null }>
): Promise<{ history: ChatMessage[]; summary: string }> {
  const rows = getHistory(conversationId);
  if (rows.length <= SUMMARIZE_TRIGGER) {
    return { history: rows.map(({ role, content }) => ({ role, content })), summary: "" };
  }

  const cutoff = rows.length - KEEP_RECENT;
  const state = getSummaryState(conversationId);
  const unsummarized = rows.slice(0, cutoff).filter((r) => r.id > state.summarizedThrough);

  let summary = state.summary;
  if (unsummarized.length) {
    const transcript = unsummarized
      .map((r) => `${r.role}: ${r.content.slice(0, 500)}`)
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
        setSummaryState(conversationId, summary, rows[cutoff - 1].id);
      }
    } catch {
      // Summarization is best-effort; fall back to whatever summary we had.
    }
  }

  return {
    history: rows.slice(cutoff).map(({ role, content }) => ({ role, content })),
    summary,
  };
}

const MAX_TOOL_ROUNDS = 6;

/** Short human-readable snippet of a tool call's arguments, for status/timeline UI. */
function summarizeArgs(args: Record<string, unknown>): string {
  for (const key of ["path", "filename", "query", "agentId", "course_id", "message", "text"]) {
    const v = args[key];
    if (typeof v === "string" || typeof v === "number") {
      const s = String(v);
      return s.length > 40 ? `${s.slice(0, 40)}…` : s;
    }
  }
  const first = Object.values(args).find((v) => typeof v === "string" || typeof v === "number");
  if (first === undefined) return "";
  const s = String(first);
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function askAgentTool(selfId: string) {
  const others = AGENTS.filter((a) => a.id !== selfId);
  return {
    name: "ask_agent",
    description:
      "Send a message to another agent in Agent City and get their reply. The other agent " +
      "actually runs (including using its own tools) and answers you. Use this to " +
      "coordinate work or request something only they can do.",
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
    properties: {
      query: { type: "string", description: "Keywords to search for" },
    },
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
      // The target answers in its 'Town business' side-channel, never in
      // whatever conversation it (or the user) currently has open.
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

const ARTISAN_TOOLS = [
  {
    name: "test_mcp_tool",
    description:
      "Start the MCP server file you wrote (by filename, relative to your workshop) and " +
      "list the tools it exposes, to verify it works before registering it to an agent.",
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
        agentId: { type: "string", enum: AGENTS.map((a) => a.id) },
      },
      required: ["filename", "agentId"],
    },
  },
];

async function testMcpTool(filename: string): Promise<string> {
  const filePath = path.join(MCP_SERVERS_DIR, filename);
  if (!fs.existsSync(filePath)) return `Error: no such file '${filename}' in workshop`;

  const testId = `artisan-test-${filename}`;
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

function attachToolToAgent(target: AgentDef, filename: string) {
  const serverId = `artisan-${filename}`;
  target.mcpServers = target.mcpServers.filter((s) => s.id !== serverId);
  target.mcpServers.push(nodeServer(serverId, path.join(MCP_SERVERS_DIR, filename)));
}

function registerMcpTool(filename: string, targetAgentId: string): string {
  const filePath = path.join(MCP_SERVERS_DIR, filename);
  if (!fs.existsSync(filePath)) return `Error: no such file '${filename}' in workshop`;

  const target = getAgent(targetAgentId);
  if (!target) return `Error: unknown agent id '${targetAgentId}'`;

  attachToolToAgent(target, filename);
  db.prepare(
    `INSERT INTO tool_registrations (agent_id, filename) VALUES (?, ?)
     ON CONFLICT(agent_id, filename) DO NOTHING`
  ).run(targetAgentId, filename);
  return `Registered '${filename}' to ${target.name}. It now has access to this tool.`;
}

// Re-attach Artisan-built tools recorded in the DB so they survive restarts.
export function restoreToolRegistrations() {
  const rows = db.prepare(`SELECT agent_id, filename FROM tool_registrations`).all() as {
    agent_id: string;
    filename: string;
  }[];
  for (const row of rows) {
    const target = getAgent(row.agent_id);
    if (target && fs.existsSync(path.join(MCP_SERVERS_DIR, row.filename))) {
      attachToolToAgent(target, row.filename);
    }
  }
}

function artisanPreamble(): string {
  const targets = AGENTS.filter((a) => a.id !== "artisan")
    .map((a) => `${a.id} (${a.role})`)
    .join(", ");
  return (
    "[Standing instructions — you are the Artisan of Agent City, a coder who builds " +
    "reusable MCP tools for the town's other agents. Your working directory is the " +
    "town workshop; MCP server files you create here can be attached to other agents. " +
    "When asked to build a tool, write a single .js file following this template " +
    "(the @modelcontextprotocol/sdk and zod imports resolve from this directory):\n\n" +
    MCP_SERVER_TEMPLATE +
    "\nVerify it parses with `node --check <file>`. To attach a finished tool to an " +
    "agent, end your reply with a line exactly of the form:\n" +
    "REGISTER_TOOL: <filename> <agentId>\n" +
    `Valid agent ids: ${targets}. The town will test the file and attach it; if you ` +
    "have nothing to register, don't emit that line.]\n\n"
  );
}

// Exported for tests: pull REGISTER_TOOL directives out of a Builder reply.
export function parseRegisterDirectives(result: string): { filename: string; agentId: string }[] {
  return [...result.matchAll(/^REGISTER_TOOL:\s*(\S+)\s+(\S+)\s*$/gm)].map(
    ([, filename, agentId]) => ({ filename, agentId })
  );
}

// The Builder (running as Claude Code) can't call orchestrator tools directly, so it
// requests registrations in its reply text and we honor them after testing the file.
async function applyRegisterDirectives(result: string): Promise<string> {
  const directives = parseRegisterDirectives(result).map(
    (d) => [null, d.filename, d.agentId] as const
  );
  if (!directives.length) return result;

  const outcomes: string[] = [];
  for (const [, filename, targetId] of directives) {
    const test = await testMcpTool(filename);
    if (test.startsWith("Error")) {
      outcomes.push(`✗ ${filename} → ${targetId}: failed testing (${test})`);
      continue;
    }
    outcomes.push(`✓ ${registerMcpTool(filename, targetId)}`);
  }
  const cleaned = result.replace(/^REGISTER_TOOL:.*$/gm, "").trimEnd();
  return `${cleaned}\n\n${outcomes.join("\n")}`;
}

export const DAILY_IMPROVEMENT_MARKER = "[Daily improvement round]";

export function dailyImprovementPrompt(): string {
  return (
    `${DAILY_IMPROVEMENT_MARKER}\n` +
    "You are the Builder of Agent City, working in the Agent City repo (your cwd). " +
    "Make ONE small, safe improvement to the village today. Pick the highest-value item " +
    "you find, favoring in order:\n" +
    "1. Recent pain: query orchestrator/data/agent-city.sqlite (sqlite3 CLI, read-only) — " +
    "look at tasks WHERE status='error' and messages LIKE '%⚠️ Task failed%' from the " +
    "last few days, and fix a root cause.\n" +
    "2. Agent workflow: sharpen a system prompt or tool description in " +
    "orchestrator/src/agents.ts based on confused exchanges you find in the messages table.\n" +
    "3. Tools: improve an MCP tool in orchestrator/mcp-servers/ or orchestrator/integrations/.\n" +
    "4. Memory: improve summarization/recall in orchestrator/src (conversations.ts, agents.ts).\n" +
    "5. The 3D village: a tasteful visual or interaction improvement in frontend/src/scene/.\n\n" +
    "Rules:\n" +
    "- Keep the diff small and focused; one improvement, not a refactor.\n" +
    "- Never touch orchestrator/.env, sandbox/, or data/ contents (reading the DB is fine).\n" +
    "- Verify before you finish: `npx tsc --noEmit` in orchestrator/ AND `npx tsc -b --noEmit` " +
    "in frontend/ (whichever you touched), plus `npm test` in orchestrator/ if you touched it.\n" +
    "- If checks fail and you can't fix them quickly, revert with `git checkout -- <files>`.\n" +
    "- Commit your change: `git add -A && git commit -m \"builder: <short description>\"`.\n\n" +
    "Separately from the improvement, propose ONE new feature for the user to consider " +
    "building later: read PROPOSALS.md at the repo root (create it if missing), skip " +
    "anything already proposed there or already implemented, and append an entry:\n" +
    "`## <date> — <title>` followed by 2-4 sentences: what it is, why it's valuable " +
    "(grounded in what you saw in the code or DB today), and a rough approach. " +
    "Include PROPOSALS.md in your commit.\n\n" +
    "End your reply with exactly two lines:\n" +
    "`IMPROVED: <one sentence>` (or `SKIPPED: <reason>`)\n" +
    "`PROPOSED: <feature title>`"
  );
}

// One task at a time per agent: concurrent requests (from the user or from
// other agents via ask_agent) queue up instead of interleaving one history.
const taskQueues = new Map<string, Promise<unknown>>();

export function runTask(
  agentId: string,
  taskText: string,
  callChain: string[] = [],
  conversationId?: number
): Promise<string> {
  const previous = taskQueues.get(agentId) ?? Promise.resolve();
  const next = previous.then(() => execTask(agentId, taskText, callChain, conversationId));
  taskQueues.set(agentId, next.catch(() => {}));
  return next;
}

/**
 * Fire-and-forget entry point for the HTTP API: records the task, kicks it off,
 * and returns the task id immediately. Progress and the reply reach the client
 * over the WebSocket; the row tracks final status for polling/reconnects.
 */
export interface SubmitOptions {
  /** Run in a specific conversation (routines use side-channels, not the active thread). */
  conversationId?: number;
  onDone?: (result: string) => void;
  onError?: (err: Error) => void;
}

export function submitTask(agentId: string, taskText: string, opts: SubmitOptions = {}): number {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);

  const conversationId = opts.conversationId ?? getActiveConversationId(agentId);
  const row = db
    .prepare(`INSERT INTO tasks (agent_id, conversation_id, text) VALUES (?, ?, ?)`)
    .run(agentId, conversationId, taskText);
  const taskId = Number(row.lastInsertRowid);

  runTask(agentId, taskText, [], opts.conversationId)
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

async function execTask(
  agentId: string,
  taskText: string,
  callChain: string[],
  conversationOverride?: number
): Promise<string> {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);

  ensureAgentRow(agent);
  const conversationId = conversationOverride ?? getActiveConversationId(agentId);
  setStatus(agentId, "working");
  logMessage(agentId, conversationId, "user", taskText);
  maybeSetTitle(conversationId, taskText);

  if (agent.modelBackend === "claude-code") {
    try {
      const workspace = agent.workspaceDir ?? path.join(SANDBOX_ROOT, agentId);
      fs.mkdirSync(workspace, { recursive: true });
      const previousSession = getClaudeSessionId(conversationId);
      // The standing instructions only need to open a session; resumed sessions
      // already have them, so don't burn tokens repeating the template.
      const prompt =
        agentId === "artisan" && !previousSession ? artisanPreamble() + taskText : taskText;
      const { result, sessionId } = await runClaudeCode(
        prompt,
        workspace,
        previousSession ?? undefined
      );
      if (sessionId) setClaudeSessionId(conversationId, sessionId);
      const finalResult =
        agentId === "artisan" ? await applyRegisterDirectives(result) : result;
      logMessage(agentId, conversationId, "assistant", finalResult);
      setStatus(agentId, "idle");
      return finalResult;
    } catch (err) {
      if (!isNetworkError(err)) {
        logMessage(agentId, conversationId, "assistant", `⚠️ Task failed: ${(err as Error).message}`);
        setStatus(agentId, "error");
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
      agent.modelBackend === "claude-code" ? "ollama" : agent.modelBackend;
    let activeModel = agent.modelBackend === "claude-code" ? FALLBACK_MODEL : agent.model;

    const chat = async (
      messages: ChatMessage[],
      systemPrompt: string,
      toolSpecsArg?: { name: string; description: string; parameters: Record<string, unknown> }[]
    ) => {
      try {
        return await getBackend(activeBackend).chat(messages, systemPrompt, activeModel, toolSpecsArg);
      } catch (err) {
        if (activeBackend === "ollama" || !isFallbackWorthy(err)) throw err;
        activeBackend = "ollama";
        activeModel = FALLBACK_MODEL;
        emitEvent({ type: "tool_call", agentId, tool: "offline-fallback", detail: FALLBACK_MODEL });
        return await getBackend(activeBackend).chat(messages, systemPrompt, activeModel, toolSpecsArg);
      }
    };

    const tools = agent.mcpServers.length ? await listTools(agent.mcpServers) : [];
    const toolSpecs = [
      ...tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
      askAgentTool(agentId),
      RECALL_TOOL,
      ...(agentId === "artisan" ? ARTISAN_TOOLS : []),
    ];
    const system =
      agent.systemPrompt +
      "\n\nBefore claiming you don't know something from earlier, search past " +
      "conversations with recall_history. Messages prefixed [Agent-to-agent] are from " +
      "a fellow agent, not the user: answer their question directly from your role " +
      "('No, nothing needed' is fine) — no greetings or offers of help. Everything " +
      "else is from the user.";

    const context = await buildContext(conversationId, chat);
    const systemWithSummary = context.summary
      ? `${system}\n\nSummary of the earlier part of this conversation:\n${context.summary}`
      : system;

    const conversation: ChatMessage[] = [...context.history];
    let finalText = "";

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const result = await chat(conversation, systemWithSummary, toolSpecs);

      if (!result.toolCalls.length) {
        finalText = result.content ?? "";
        break;
      }

      conversation.push({ role: "assistant", content: result.content ?? "", toolCalls: result.toolCalls });

      for (const call of result.toolCalls) {
        emitEvent({ type: "tool_call", agentId, tool: call.name, detail: summarizeArgs(call.arguments) });
        let output: string;
        if (call.name === "ask_agent") {
          setStatus(agentId, "waiting");
          output = await askAgent(
            agentId,
            String(call.arguments.agentId),
            String(call.arguments.message),
            callChain
          );
          setStatus(agentId, "working");
        } else if (call.name === "recall_history") {
          output = recallHistory(agentId, String(call.arguments.query), conversationId);
        } else if (call.name === "test_mcp_tool") {
          output = await testMcpTool(String(call.arguments.filename));
        } else if (call.name === "register_mcp_tool") {
          output = registerMcpTool(String(call.arguments.filename), String(call.arguments.agentId));
        } else if (isDestructive(call.name)) {
          setStatus(agentId, "waiting");
          const approved = await requestApproval(agentId, call.name, call.arguments);
          setStatus(agentId, "working");
          output = approved
            ? await callTool(agent.mcpServers, call.name, call.arguments).catch(
                (err) => `Error: ${(err as Error).message}`
              )
            : "Denied by user. Do not retry this exact call without checking with them.";
        } else {
          output = await callTool(agent.mcpServers, call.name, call.arguments).catch(
            (err) => `Error: ${(err as Error).message}`
          );
        }
        conversation.push({ role: "tool", content: output, toolCallId: call.id });
      }
    }

    if (!finalText) {
      // Tool rounds exhausted mid-loop: force a final answer with no tools offered.
      const wrapUp = await chat(
        [
          ...conversation,
          { role: "user", content: "Answer now with your best conclusion from the tool results above." },
        ],
        systemWithSummary
      );
      finalText = wrapUp.content ?? "";
    }

    logMessage(agentId, conversationId, "assistant", finalText);
    setStatus(agentId, "idle");
    return finalText;
  } catch (err) {
    logMessage(agentId, conversationId, "assistant", `⚠️ Task failed: ${(err as Error).message}`);
    setStatus(agentId, "error");
    throw err;
  }
}
