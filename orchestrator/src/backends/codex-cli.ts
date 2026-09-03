import { safeProgressText, type AgentProgressEvent } from "../agent-runtime/progress.js";
import { runCliProcess } from "./cli-process.js";

const CODEX_TIMEOUT_MS = 45 * 60 * 1000;

export interface CodexCliResult {
  result: string;
  sessionId: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
}

export interface CodexCliOptions {
  sessionId?: string;
  model?: string;
  mcpServers?: Record<string, { command: string; args: string[] }>;
  signal?: AbortSignal;
  /** Receives bounded operational events while the JSONL stream is still running. */
  onProgress?: (event: AgentProgressEvent) => void;
}

interface CodexEvent {
  type?: string;
  thread_id?: string;
  item?: {
    id?: string;
    type?: string;
    text?: string;
    command?: string;
    status?: string;
    exit_code?: number;
    tool?: string;
    name?: string;
  };
  message?: string;
  error?: { code?: string; message?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
}

/** Maps the public JSONL stream to operational metadata, excluding reasoning and output. */
export function codexProgressEvent(event: CodexEvent): AgentProgressEvent | null {
  if (event.type === "turn.failed" || event.type === "error") {
    return {
      phase: event.type === "error" ? "error" : "failed",
      itemType: "turn",
      error: safeProgressText(event.error?.message ?? event.message),
    };
  }
  const phase = event.type === "item.started"
    ? "started"
    : event.type === "item.completed"
      ? "completed"
      : null;
  const item = event.item;
  if (!phase || !item?.type || item.type === "reasoning" || item.type === "agent_message") {
    return null;
  }
  const base = {
    phase,
    itemId: safeProgressText(item.id),
    status: safeProgressText(item.status),
  } as const;
  if (item.type === "command_execution") {
    return {
      ...base,
      itemType: "command",
      command: safeProgressText(item.command),
      exitCode: Number.isInteger(item.exit_code) ? item.exit_code : undefined,
    };
  }
  if (item.type === "file_change") return { ...base, itemType: "file_change" };
  if (item.type === "mcp_tool_call") {
    return { ...base, itemType: "mcp_tool", tool: safeProgressText(item.tool ?? item.name) };
  }
  if (item.type === "web_search") return { ...base, itemType: "web_search" };
  if (item.type === "plan_update") return { ...base, itemType: "plan" };
  return null;
}

/** Parses the stable JSONL event stream emitted by `codex exec --json`. */
export function parseCodexEvents(stdout: string): CodexCliResult {
  let sessionId = "";
  let result = "";
  let usage: CodexCliResult["usage"];

  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      continue;
    }
    if (event.type === "thread.started") sessionId = event.thread_id ?? sessionId;
    if (event.type === "item.completed" && event.item?.type === "agent_message") {
      result = event.item.text ?? result;
    }
    if (event.type === "turn.completed" && event.usage) {
      usage = {
        inputTokens: (event.usage.input_tokens ?? 0) + (event.usage.cached_input_tokens ?? 0),
        outputTokens: event.usage.output_tokens ?? 0,
      };
    }
  }

  return { result, sessionId, usage };
}

/** Runs Codex as a self-contained coding agent with its built-in tools. */
export function runCodexCli(
  prompt: string,
  cwd: string,
  options: CodexCliOptions = {}
): Promise<CodexCliResult> {
  if (process.env.NODE_ENV === "test" && process.env.ALLOW_CLI_MODEL_TESTS !== "1") {
    return Promise.reject(new Error("Codex CLI execution is disabled in tests; use Ollama or set ALLOW_CLI_MODEL_TESTS=1"));
  }
  const args = ["exec"];
  args.push(
    "--json",
    "--color",
    "never",
    "--skip-git-repo-check",
    "--dangerously-bypass-approvals-and-sandbox"
  );
  // `codex` is the UI's sentinel for whatever model the installed CLI is
  // currently configured to use; concrete model ids are passed through.
  if (options.model && options.model !== "codex") args.push("--model", options.model);

  for (const [rawName, server] of Object.entries(options.mcpServers ?? {})) {
    const name = rawName.replace(/[^a-zA-Z0-9_-]/g, "_");
    args.push("--config", `mcp_servers.${name}.command=${JSON.stringify(server.command)}`);
    args.push("--config", `mcp_servers.${name}.args=${JSON.stringify(server.args)}`);
  }
  if (options.sessionId) args.push("resume", options.sessionId);
  args.push(prompt);

  return runCliProcess({
    command: "codex", args, cwd, signal: options.signal, label: "Codex CLI task",
    timeoutMs: CODEX_TIMEOUT_MS,
    onLine: (line) => {
      try {
        const progress = codexProgressEvent(JSON.parse(line) as CodexEvent);
        if (progress) options.onProgress?.(progress);
      } catch { /* final parser retains diagnostics */ }
    },
    finish: ({ stdout, stderr, code }) => {
      if (code !== 0) {
        const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") || "(no output)";
        throw new Error(`codex exited with code ${code}: ${detail}`);
      }
      const parsed = parseCodexEvents(stdout);
      if (!parsed.result) {
        throw new Error(`Codex CLI returned no final message: ${stdout.slice(0, 500)}`);
      }
      return parsed;
    },
  });
}
