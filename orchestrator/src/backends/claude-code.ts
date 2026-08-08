import { spawn } from "node:child_process";

const CLAUDE_TIMEOUT_MS = 10 * 60 * 1000;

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
export function runClaudeCode(
  prompt: string,
  cwd: string,
  sessionId?: string
): Promise<ClaudeCodeResult> {
  // acceptEdits auto-approves file edits; Bash is additionally allowlisted so the
  // agent can run/test what it writes. Its reach is the workspace cwd by convention,
  // but Bash is not hard-sandboxed — keep Builder tasks scoped accordingly.
  const args = [
    "-p",
    prompt,
    "--output-format",
    "json",
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    "Bash",
  ];
  if (sessionId) args.push("--resume", sessionId);

  return new Promise((resolve, reject) => {
    // stdin must be closed explicitly: claude waits ~3s for piped stdin and can
    // fail in headless runs if the pipe is left open.
    const child = spawn("claude", args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("Claude Code task timed out after 10 minutes"));
    }, CLAUDE_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        // Include both streams: stderr often holds only harmless warnings
        // (e.g. the stdin-wait notice) while the real error is in stdout.
        const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n") || "(no output)";
        return reject(new Error(`claude exited with code ${code}: ${detail}`));
      }
      try {
        const data = JSON.parse(stdout) as {
          result?: string;
          session_id?: string;
          total_cost_usd?: number;
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        };
        const u = data.usage;
        resolve({
          result: data.result ?? "",
          sessionId: data.session_id ?? "",
          usage: {
            // Cached reads still occupy the context window, so count them as input.
            inputTokens:
              (u?.input_tokens ?? 0) +
              (u?.cache_read_input_tokens ?? 0) +
              (u?.cache_creation_input_tokens ?? 0),
            outputTokens: u?.output_tokens ?? 0,
            costUsd: data.total_cost_usd ?? 0,
          },
        });
      } catch {
        reject(new Error(`Could not parse claude output: ${stdout.slice(0, 500)}`));
      }
    });
  });
}
