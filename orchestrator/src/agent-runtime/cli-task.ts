import fs from "node:fs";
import { db } from "../db.js";
import { runClaudeCode } from "../backends/claude-code.js";
import { runCodexCli } from "../backends/codex-cli.js";
import { runOpenCode } from "../backends/opencode.js";
import { emitEvent } from "../events.js";
import type { ExecutionOptions } from "../jobs.js";
import {
  getClaudeSessionId,
  getCodexSessionId,
  getOpenCodeSessionId,
  setClaudeSessionId,
  setCodexSessionId,
  setOpenCodeSessionId,
} from "../conversations.js";
import { agentServers, agentWorkspace, hasCapability, setAgentStatus, type AgentDef } from "../roster.js";
import { recordUsage } from "../usage.js";
import { notify } from "../notify.js";
import { traceTask } from "../traces.js";
import {
  describeResult,
  finishWorktree,
  openWorktree,
  removeWorktree,
  validateWorktree,
  type WorktreeHandle,
} from "../worktree.js";
import { canFallbackToLocal } from "./errors.js";
import { recordProviderFailure } from "../control.js";

/** The local model everything degrades to when a cloud or CLI backend is
 * unreachable mid-task. */
export const FALLBACK_MODEL = "qwen3:8b";

export const CLI_BACKENDS = ["claude-code", "codex-cli", "opencode"];

export function isCliBackend(backend: string): boolean {
  return CLI_BACKENDS.includes(backend);
}

export interface CliTaskDeps {
  logMessage: (
    agentId: string,
    conversationId: number,
    role: "user" | "assistant",
    content: string,
    taskId?: number
  ) => void;
  applyStructuredActions: (result: string, agentId: string, taskId?: number) => Promise<string>;
  /** Injected because both belong to the toolsmith/actions capabilities owned by agents.ts. */
  toolsmithPreamble: (selfId: string) => string;
  structuredResultPreamble: string;
}

export type CliTaskOutcome = { kind: "done"; result: string } | { kind: "fallback" };

/**
 * The coding-CLI execution path: worktree isolation, session resume, PR
 * finishing. Runs the agent's own agentic loop, so there is no tool loop or
 * approval gate here — those backends bypass the tray by design.
 *
 * Returns `fallback` only when the failure looks like an offline/off-machine
 * condition the caller can retry against the local chat path; rethrows
 * anything else.
 */
export async function runCliTask(params: {
  agent: AgentDef;
  agentId: string;
  taskText: string;
  conversationId: number;
  taskId?: number;
  execution: ExecutionOptions;
  deps: CliTaskDeps;
}): Promise<CliTaskOutcome> {
  const { agent, agentId, taskText, conversationId, taskId, execution, deps } = params;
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
    const previousSession = worktree || execution.model
      ? null
      : agent.modelBackend === "codex-cli"
        ? getCodexSessionId(conversationId)
        : agent.modelBackend === "opencode"
          ? getOpenCodeSessionId(conversationId)
          : getClaudeSessionId(conversationId);
    // Standing instructions only need to open a session; resumed sessions
    // already have them, so don't burn tokens repeating the template.
    const standingPrompt = [
      agent.systemPrompt,
      hasCapability(agent, "toolsmith") ? deps.toolsmithPreamble(agentId) : "",
      hasCapability(agent, "actions") ? deps.structuredResultPreamble : "",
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
            onProgress: (progress) => {
              traceTask(taskId, agentId, "progress", { source: "codex", ...progress });
            },
          })
        : agent.modelBackend === "opencode"
          ? await runOpenCode(prompt, workspace, {
              sessionId: previousSession ?? undefined,
              model: agent.model,
              mcpServers,
              autoApprove: true,
              signal: execution.signal,
              onProgress: (progress) => {
                traceTask(taskId, agentId, "progress", { source: "opencode", ...progress });
              },
            })
          : await runClaudeCode(prompt, workspace, {
            sessionId: previousSession ?? undefined,
            model: agent.model,
            mcpServers,
            // Safe only because `workspace` is a throwaway worktree when this is set.
            skipPermissions: Boolean(worktree),
            signal: execution.signal,
            onProgress: (progress) => {
              traceTask(taskId, agentId, "progress", { source: "claude-code", ...progress });
            },
          });
    traceTask(taskId, agentId, "model_call", {
      backend: agent.modelBackend,
      model: agent.model,
      sessionResumed: Boolean(previousSession),
    });
    const { result, sessionId, usage } = cliResult;
    // An override is deliberately ephemeral: don't replace the target's normal
    // A2A session with a thread that was opened using another model.
    if (sessionId && !execution.model) {
      if (agent.modelBackend === "codex-cli") setCodexSessionId(conversationId, sessionId);
      else if (agent.modelBackend === "opencode") setOpenCodeSessionId(conversationId, sessionId);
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
      ? await deps.applyStructuredActions(result, agentId, taskId)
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
    deps.logMessage(agentId, conversationId, "assistant", finalResult, taskId);
    setAgentStatus(agentId, "idle");
    return { kind: "done", result: finalResult };
  } catch (err) {
    // A failed run leaves nothing behind; the branch only exists if it worked.
    if (worktree) await removeWorktree(worktree);
    if (!canFallbackToLocal(agent.modelBackend, err)) {
      recordProviderFailure(agent.modelBackend, err);
      deps.logMessage(agentId, conversationId, "assistant", `⚠️ Task failed: ${(err as Error).message}`, taskId);
      setAgentStatus(agentId, "error");
      throw err;
    }
    // Offline non-agentic backends may fall through to the local chat path.
    emitEvent({ type: "tool_call", agentId, tool: "offline-fallback", detail: FALLBACK_MODEL });
    traceTask(taskId, agentId, "fallback", { from: agent.modelBackend, to: FALLBACK_MODEL });
    return { kind: "fallback" };
  }
}
