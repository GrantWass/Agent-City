import { runCliProcess } from "./cli-process.js";
import { safeProgressText, type AgentProgressEvent } from "../agent-runtime/progress.js";

const CLAUDE_TIMEOUT_MS = 45 * 60 * 1000;

export interface ClaudeCodeResult {
  result: string;
  sessionId: string;
  /** The CLI reports real spend for the whole run; no local estimate needed. */
  usage?: { inputTokens: number; outputTokens: number; costUsd: number };
}

/**
 * Runs a task through the Claude Code CLI in headless mode. Unlike the chat
 * backends, Claude Code brings its own agentic loop and tools (file edits,
 * bash, search), scoped to `cwd`. Passing a previous sessionId resumes that
 * session so the conversation keeps its memory.
 */
export interface ClaudeCodeOptions {
  sessionId?: string;
  model?: string;
  /** MCP servers to expose to the CLI, keyed by server name. */
  mcpServers?: Record<string, { command: string; args: string[] }>;
  /**
   * Skip permission prompts entirely, so a scheduled run is not waiting on a
   * human who is asleep. Only ever set when `cwd` is a throwaway worktree — see
   * the `unattended` capability in roster.ts for why the two travel together.
   */
  skipPermissions?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: AgentProgressEvent) => void;
}

interface ClaudeStreamEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  usage?: Record<string, number>;
  message?: {
    content?: Array<{
      type?: string;
      id?: string;
      name?: string;
      tool_use_id?: string;
      is_error?: boolean;
      input?: Record<string, unknown>;
    }>;
  };
}

export function claudeProgressEvents(
  event: ClaudeStreamEvent,
  tools = new Map<string, { itemType: AgentProgressEvent["itemType"]; tool?: string; command?: string }>()
): AgentProgressEvent[] {
  const progress: AgentProgressEvent[] = [];
  if (event.type === "assistant") {
    for (const block of event.message?.content ?? []) {
      if (block.type !== "tool_use" || !block.id || !block.name) continue;
      const name = safeProgressText(block.name);
      const itemType = block.name === "Bash"
        ? "command"
        : ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(block.name)
          ? "file_change"
          : ["WebFetch", "WebSearch"].includes(block.name)
            ? "web_search"
            : "mcp_tool";
      const command = itemType === "command" ? safeProgressText(block.input?.command) : undefined;
      tools.set(block.id, { itemType, tool: name, command });
      progress.push({ phase: "started", itemType, itemId: block.id, tool: name, command });
    }
  }
  if (event.type === "user") {
    for (const block of event.message?.content ?? []) {
      if (block.type !== "tool_result" || !block.tool_use_id) continue;
      const prior = tools.get(block.tool_use_id);
      progress.push({
        phase: block.is_error ? "failed" : "completed",
        itemType: prior?.itemType ?? "mcp_tool",
        itemId: block.tool_use_id,
        tool: prior?.tool,
        command: prior?.command,
        status: block.is_error ? "error" : "completed",
      });
      tools.delete(block.tool_use_id);
    }
  }
  if (event.type === "result" && (event.is_error || event.subtype === "error")) {
    progress.push({ phase: "failed", itemType: "turn", status: safeProgressText(event.subtype) });
  }
  return progress;
}

export function parseClaudeStream(stdout: string): ClaudeCodeResult {
  let final: ClaudeStreamEvent | undefined;
  let sessionId = "";
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as ClaudeStreamEvent;
      if (event.session_id) sessionId = event.session_id;
      if (event.type === "result") final = event;
    } catch { /* final error below is more useful */ }
  }
  if (!final) throw new Error(`Could not parse claude stream: ${stdout.slice(0, 500)}`);
  const u = final.usage;
  return {
    result: final.result ?? "",
    sessionId: final.session_id ?? sessionId,
    usage: {
      inputTokens: (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) +
        (u?.cache_creation_input_tokens ?? 0),
      outputTokens: u?.output_tokens ?? 0,
      costUsd: final.total_cost_usd ?? 0,
    },
  };
}

export function runClaudeCode(
  prompt: string,
  cwd: string,
  options: ClaudeCodeOptions = {}
): Promise<ClaudeCodeResult> {
  if (process.env.NODE_ENV === "test" && process.env.ALLOW_CLI_MODEL_TESTS !== "1") {
    return Promise.reject(new Error("Claude Code execution is disabled in tests; use Ollama or set ALLOW_CLI_MODEL_TESTS=1"));
  }
  // --allowedTools is an allowlist, not an addition: listing only Bash silently
  // stripped the CLI's built-in WebFetch/WebSearch. acceptEdits auto-approves file
  // edits; Bash is not hard-sandboxed, so keep task scope in mind.
  const allowed = ["Bash", "WebFetch", "WebSearch"];

  const { sessionId, mcpServers, skipPermissions } = options;
  const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
  if (options.model && options.model !== "claude-code") args.push("--model", options.model);
  // Pass one or the other: --dangerously-skip-permissions is the same grant as
  // --permission-mode bypassPermissions, and sending both says nothing extra.
  if (skipPermissions) args.push("--dangerously-skip-permissions");
  else args.push("--permission-mode", "acceptEdits");

  if (mcpServers && Object.keys(mcpServers).length) {
    args.push("--mcp-config", JSON.stringify({ mcpServers }));
    // MCP tools need explicit allowlisting under their namespaced names.
    for (const name of Object.keys(mcpServers)) allowed.push(`mcp__${name}`);
  }

  args.push("--allowedTools", ...allowed);
  if (sessionId) args.push("--resume", sessionId);

  const toolState = new Map<string, { itemType: AgentProgressEvent["itemType"]; tool?: string; command?: string }>();
  return runCliProcess({
    command: "claude", args, cwd, signal: options.signal, label: "Claude Code task",
    timeoutMs: CLAUDE_TIMEOUT_MS,
    onLine: (line) => {
      try {
        for (const progress of claudeProgressEvents(JSON.parse(line), toolState)) {
          options.onProgress?.(progress);
        }
      } catch { /* final parser retains diagnostics */ }
    },
    finish: ({ stdout, stderr, code }) => {
      if (code !== 0) {
        const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") || "(no output)";
        throw new Error(`claude exited with code ${code}: ${detail}`);
      }
      return parseClaudeStream(stdout);
    },
  });
}
