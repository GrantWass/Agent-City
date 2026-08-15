import { spawn } from "node:child_process";

const CODEX_TIMEOUT_MS = 10 * 60 * 1000;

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
}

interface CodexEvent {
  type?: string;
  thread_id?: string;
  item?: { type?: string; text?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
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

  return new Promise((resolve, reject) => {
    const child = spawn("codex", args, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const abort = () => child.kill("SIGTERM");
    options.signal?.addEventListener("abort", abort, { once: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Codex CLI task timed out after 10 minutes"));
    }, CODEX_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (options.signal?.aborted) {
        reject(new Error("Task cancelled"));
        return;
      }
      if (code !== 0) {
        const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") || "(no output)";
        reject(new Error(`codex exited with code ${code}: ${detail}`));
        return;
      }
      const parsed = parseCodexEvents(stdout);
      if (!parsed.result) {
        reject(new Error(`Codex CLI returned no final message: ${stdout.slice(0, 500)}`));
        return;
      }
      resolve(parsed);
    });
  });
}
