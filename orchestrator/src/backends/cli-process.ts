import { spawn } from "node:child_process";
import { WallClockTimeoutError } from "../agent-runtime/errors.js";

export interface CliOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}

export function runCliProcess<T>(options: {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  label: string;
  timeoutMs?: number;
  onLine?: (line: string) => void;
  finish: (output: CliOutput) => T;
}): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const abort = () => child.kill("SIGTERM");
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      fail(new WallClockTimeoutError(`${options.label} timed out after ${Math.round((options.timeoutMs ?? 45 * 60 * 1000) / 60_000)} minutes`));
    }, options.timeoutMs ?? 45 * 60 * 1000);
    child.stdout.on("data", (chunk) => {
      const text = String(chunk);
      stdout += text;
      const lines = (pending + text).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) options.onLine?.(line);
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (settled) return;
      if (pending.trim()) options.onLine?.(pending);
      if (options.signal?.aborted) return fail(new Error("Task cancelled"));
      try {
        const result = options.finish({ stdout, stderr, code });
        settled = true;
        resolve(result);
      } catch (error) {
        fail(error as Error);
      }
    });
  });
}
