import fs from "node:fs";
import path from "node:path";
import {
  disconnectServer,
  listTools,
  resolveServer,
  DEFAULT_CDP_ENDPOINT,
  type McpServerSpec,
} from "./mcp.js";
import { resolvedToolNames } from "./agents.js";
import type { AgentDef } from "./roster.js";

export interface PathCheck {
  ok: boolean;
  exists: boolean;
  isDirectory: boolean;
  writable: boolean;
  message: string;
}

/** Answers the question a config form actually needs: can this agent work here? */
export function checkPath(target: string, expect: "dir" | "file" = "dir"): PathCheck {
  const raw = target?.trim();
  const base: PathCheck = {
    ok: false,
    exists: false,
    isDirectory: false,
    writable: false,
    message: "",
  };

  if (!raw) return { ...base, message: "No path given" };
  if (!path.isAbsolute(raw)) {
    return { ...base, message: "Path must be absolute" };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(raw);
  } catch {
    return { ...base, message: "Does not exist" };
  }

  const isDirectory = stat.isDirectory();
  let writable = false;
  try {
    fs.accessSync(raw, fs.constants.W_OK);
    writable = true;
  } catch {
    writable = false;
  }

  if (expect === "dir" && !isDirectory) {
    return { ...base, exists: true, isDirectory, writable, message: "Not a directory" };
  }
  if (expect === "file" && isDirectory) {
    return { ...base, exists: true, isDirectory, writable, message: "Expected a file" };
  }

  return {
    ok: true,
    exists: true,
    isDirectory,
    writable,
    message: writable ? "OK" : "Exists but is not writable",
  };
}

export interface ServerCheck {
  ok: boolean;
  tools: string[];
  message: string;
}

/**
 * Starts an MCP server exactly as an agent would and reports the tools it
 * exposes, so a typo in a path fails at config time instead of mid-task.
 */
export async function checkMcpServer(spec: McpServerSpec): Promise<ServerCheck> {
  if (!spec || typeof spec !== "object" || !spec.kind) {
    return { ok: false, tools: [], message: "Invalid server spec" };
  }

  // Fail fast with a clear message rather than waiting on a doomed spawn.
  if (spec.kind === "node") {
    const check = checkPath(spec.script, "file");
    if (!check.ok) return { ok: false, tools: [], message: `Script: ${check.message}` };
  }
  if (spec.kind === "command" && !spec.command?.trim()) {
    return { ok: false, tools: [], message: "No command given" };
  }
  // The browser server connects to Chrome lazily, so it starts and lists tools
  // happily even when nothing is listening — a green check here would be a lie.
  if (spec.kind === "browser") {
    const endpoint = spec.cdpEndpoint || DEFAULT_CDP_ENDPOINT;
    try {
      const res = await fetch(`${endpoint.replace(/\/$/, "")}/json/version`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      return {
        ok: false,
        tools: [],
        message: `No Chrome listening at ${endpoint}. Start it with 'npm run chrome --workspace orchestrator'.`,
      };
    }
  }

  // Probe under a scratch id so a healthy live connection isn't recycled.
  const probeId = `probe-${spec.id}-${Date.now()}`;
  disconnectServer(probeId);
  try {
    const tools = await withTimeout(
      listTools([{ ...resolveServer(spec), id: probeId }]),
      15_000,
      "Timed out after 15s"
    );
    const names = tools.map((t) => t.name);
    return {
      ok: true,
      tools: names,
      message: names.length
        ? `Started. ${names.length} tool(s) available.`
        : "Started, but exposes no tools.",
    };
  } catch (err) {
    return { ok: false, tools: [], message: (err as Error).message };
  } finally {
    disconnectServer(probeId);
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ]);
}

export interface PromptToolCheck {
  /** snake_case names the prompt mentions that resolve to no tool the agent has. */
  unknown: string[];
  /** Everything the prompt mentioned, for context. */
  referenced: string[];
}

const TOOL_LIKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;

/**
 * A system prompt that names tools the agent doesn't have is a silent failure:
 * the model either hallucinates the call or drifts off-task, and nothing
 * complains at config time. This catches the convention our tools all share —
 * snake_case names — and reports any that don't resolve. Warning-only: CLI
 * backends bring native tools we can't enumerate, and prompts may mention
 * ordinary snake_case words.
 */
export async function checkPromptTools(agent: AgentDef): Promise<PromptToolCheck> {
  // URLs carry query params like ?per_page=25 that match the tool-name shape;
  // strip them so example API calls in prompts don't read as tool references.
  const prose = agent.systemPrompt.replace(/https?:\/\/\S+/g, " ");
  const referenced = [...new Set(prose.match(TOOL_LIKE) ?? [])];
  let known: Set<string>;
  try {
    known = new Set(await resolvedToolNames(agent));
  } catch {
    // Tool resolution itself failed (e.g. an MCP server won't start); that is
    // checkMcpServer's job to report. Don't double-report it here.
    return { referenced, unknown: [] };
  }
  return { referenced, unknown: referenced.filter((name) => !known.has(name)) };
}
