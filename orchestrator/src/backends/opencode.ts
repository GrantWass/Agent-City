import { runCliProcess } from "./cli-process.js";
import { safeProgressText, type AgentProgressEvent } from "../agent-runtime/progress.js";

const OPENCODE_TIMEOUT_MS = 45 * 60 * 1000;

export interface OpenCodeResult {
  result: string;
  sessionId: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
}

export interface OpenCodeOptions {
  sessionId?: string;
  model?: string;
  mcpServers?: Record<string, { command: string; args: string[] }>;
  autoApprove?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: AgentProgressEvent) => void;
}

interface OpenCodeEvent {
  type?: string;
  sessionID?: string;
  error?: { name?: string; data?: { message?: string } };
  part?: {
    id?: string;
    type?: string;
    text?: string;
    tool?: string;
    cost?: number;
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    };
    state?: {
      status?: string;
      input?: Record<string, unknown>;
      error?: string;
    };
  };
}

export function openCodeProgressEvent(event: OpenCodeEvent): AgentProgressEvent | null {
  if (event.type !== "tool_use" || !event.part?.id) return null;
  const state = event.part.state;
  const status = state?.status;
  const phase = status === "running" || status === "pending"
    ? "started"
    : status === "error"
      ? "failed"
      : "completed";
  const tool = safeProgressText(event.part.tool);
  const isCommand = event.part.tool === "bash";
  const isFileChange = ["edit", "write", "patch", "multiedit"].includes(event.part.tool ?? "");
  return {
    phase,
    itemType: isCommand ? "command" : isFileChange ? "file_change" : "mcp_tool",
    itemId: safeProgressText(event.part.id),
    tool,
    command: isCommand ? safeProgressText(state?.input?.command) : undefined,
    status: safeProgressText(status),
    error: phase === "failed" ? safeProgressText(state?.error) : undefined,
  };
}

/** Parses the JSONL stream emitted by `opencode run --format json`. */
export function parseOpenCodeEvents(stdout: string): OpenCodeResult {
  let sessionId = "";
  let result = "";
  let usage: OpenCodeResult["usage"];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as OpenCodeEvent;
      sessionId = event.sessionID ?? sessionId;
      if (event.type === "text" && event.part?.text) result += event.part.text;
      if (event.type === "step_finish" && event.part?.tokens) {
        usage = {
          inputTokens: (event.part.tokens.input ?? 0) + (event.part.tokens.cache?.read ?? 0),
          outputTokens: (event.part.tokens.output ?? 0) + (event.part.tokens.reasoning ?? 0),
          costUsd: event.part.cost,
        };
      }
    } catch {
      // OpenCode may print diagnostics alongside JSON events.
    }
  }
  return { result, sessionId, usage };
}

/** The last structured error event, if any — far smaller than the raw stream. */
export function openCodeErrorMessage(stdout: string): string | null {
  let message: string | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as OpenCodeEvent;
      if (event.type === "error" && event.error) {
        message = event.error.data?.message ?? event.error.name ?? message;
      }
    } catch {
      // Diagnostics between JSON events carry no error field.
    }
  }
  return message ? message.slice(0, 1500) : null;
}

/** Runs OpenCode as a self-contained coding agent with its built-in tools. */
export function runOpenCode(
  prompt: string,
  cwd: string,
  options: OpenCodeOptions = {}
): Promise<OpenCodeResult> {
  if (process.env.NODE_ENV === "test" && process.env.ALLOW_CLI_MODEL_TESTS !== "1") {
    return Promise.reject(new Error("OpenCode CLI execution is disabled in tests; set ALLOW_CLI_MODEL_TESTS=1"));
  }
  const args = ["run", "--format", "json"];
  if (options.model && options.model !== "opencode") args.push("--model", options.model);
  if (options.sessionId) args.push("--session", options.sessionId);
  if (options.autoApprove) args.push("--auto");
  args.push(prompt);

  const mcp = Object.fromEntries(
    Object.entries(options.mcpServers ?? {}).map(([name, server]) => [
      name.replace(/[^a-zA-Z0-9_-]/g, "_"),
      { type: "local", command: [server.command, ...server.args], enabled: true },
    ])
  );
  const inlineConfig = Object.keys(mcp).length ? JSON.stringify({ mcp }) : undefined;

  return runCliProcess({
    command: "opencode", args, cwd, signal: options.signal, label: "OpenCode CLI task",
    timeoutMs: OPENCODE_TIMEOUT_MS,
    env: inlineConfig ? { ...process.env, OPENCODE_CONFIG_CONTENT: inlineConfig } : process.env,
    onLine: (line) => {
      try {
        const progress = openCodeProgressEvent(JSON.parse(line) as OpenCodeEvent);
        if (progress) options.onProgress?.(progress);
      } catch { /* final parser retains diagnostics */ }
    },
    finish: ({ stdout, stderr, code }) => {
      // Parse before judging the exit code: a nonzero exit after the final
      // message (teardown flake) should not discard completed work, and a
      // mid-run failure should surface its cause, not megabytes of JSONL.
      const parsed = parseOpenCodeEvents(stdout);
      if (parsed.result) return parsed;
      if (code !== 0) {
        const jsonError = openCodeErrorMessage(stdout);
        // When the JSONL error is generic ("Unexpected server error"), the real
        // cause often lives in stderr or diagnostic lines. Keep enough to debug.
        const diagnosticDetail = [stderr.trim(), stdout.trim()]
          .filter(Boolean)
          .join("\n")
          .slice(-1500);
        const detail = jsonError
          ? (diagnosticDetail && !diagnosticDetail.includes(jsonError)
              ? `${jsonError}\n\n--- stderr/stdout tail ---\n${diagnosticDetail}`
              : jsonError)
          : diagnosticDetail;
        throw new Error(`opencode exited with code ${code}: ${detail || "(no output)"}`);
      }
      throw new Error(`OpenCode returned no final message: ${stdout.slice(0, 500)}`);
    },
  });
}
