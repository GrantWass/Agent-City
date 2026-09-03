import { db } from "./db.js";
import { env } from "./env.js";
import { submitTask } from "./jobs.js";
import { getA2AConversationId } from "./conversations.js";
import {
  budgetAvailable,
  projectCapacityAvailable,
  providerAvailable,
  recordProviderFailure,
  reportIncident,
} from "./control.js";
import { emitEvent } from "./events.js";
import { claimLease, recoverLeases } from "./lease.js";
import { startPoller } from "./poller.js";
import {
  INVESTIGATION_OUTPUT_INSTRUCTIONS,
  createFinding,
  implementationPrompt,
  linkTheme,
  parseFindingResult,
  renderFinding,
  updateFinding,
} from "./findings.js";
import type { PrMetadata } from "./jobs.js";
import { getAgent, hasCapability } from "./roster.js";
import { activeProjectKnowledge } from "./projects.js";

interface WorkflowRun {
  id: number;
  project_id: string | null;
  routine_id: string | null;
  routine_run_id: number | null;
  status: string;
  input: string;
}

interface WorkflowStep {
  id: number;
  run_id: number;
  step_type: "investigate" | "implement" | "github_sync";
  agent_id: string;
  status: string;
  attempt: number;
  max_attempts: number;
  task_id: number | null;
  input: string;
}

interface InvestigationInput {
  prompt: string;
  implementerAgentId: string | null;
  autoDispatch: boolean;
}

const LEASE_SECONDS = 120;
const POLL_MS = 5_000;
const GLOBAL_CLOUD_CONCURRENCY = env.MAX_CLOUD_CONCURRENCY;

export function enqueueInvestigationWorkflow(input: {
  routineId: string;
  routineRunId: number;
  projectId: string | null;
  investigatorAgentId: string;
  implementerAgentId: string | null;
  prompt: string;
  autoDispatch: boolean;
}): number {
  const run = db.prepare(
    `INSERT INTO workflow_runs
      (workflow_type,project_id,routine_id,routine_run_id,status,current_step,input)
     VALUES ('investigate-implement',?,?,?,'queued','investigate',?)`
  ).run(input.projectId, input.routineId, input.routineRunId, JSON.stringify({
    prompt: input.prompt,
    implementerAgentId: input.implementerAgentId,
    autoDispatch: input.autoDispatch,
  } satisfies InvestigationInput));
  const runId = Number(run.lastInsertRowid);
  db.prepare(
    `INSERT INTO workflow_steps (run_id,step_type,agent_id,input)
     VALUES (?,'investigate',?,?)`
  ).run(runId, input.investigatorAgentId, JSON.stringify({ prompt: input.prompt }));
  db.prepare(`UPDATE routine_runs SET workflow_run_id=?, status='queued' WHERE id=?`).run(runId, input.routineRunId);
  emitEvent({ type: "control" });
  return runId;
}

function cloudRunning(): number {
  return (db.prepare(
    `SELECT count(*) AS n FROM workflow_steps s JOIN agents a ON a.id=s.agent_id
     WHERE s.status='running' AND a.model_backend IN ('claude-code','codex-cli','opencode','deepseek')`
  ).get() as { n: number }).n;
}

function runnableSteps(): WorkflowStep[] {
  return db.prepare(
    `SELECT * FROM workflow_steps WHERE status='pending' AND not_before <= datetime('now')
      AND (lease_expires_at IS NULL OR lease_expires_at < datetime('now')) ORDER BY id LIMIT 20`
  ).all() as WorkflowStep[];
}

function claim(step: WorkflowStep): boolean {
  return claimLease({
    table: "workflow_steps",
    id: step.id,
    fromStatus: "pending",
    toStatus: "starting",
    leaseSeconds: LEASE_SECONDS,
  });
}

function providerOf(agentId: string): string {
  return getAgent(agentId)?.modelBackend ?? "unknown";
}

function canStart(step: WorkflowStep, run: WorkflowRun): string | null {
  const agent = getAgent(step.agent_id);
  if (!agent?.enabled) return "agent_disabled";
  if (!providerAvailable(providerOf(step.agent_id))) return "provider_unavailable";
  if (!budgetAvailable(run.project_id) || !projectCapacityAvailable(run.project_id, run.id)) return "budget_or_capacity_exceeded";
  if (["claude-code", "codex-cli", "opencode", "deepseek"].includes(agent.modelBackend) && cloudRunning() >= GLOBAL_CLOUD_CONCURRENCY) return "cloud_concurrency_full";
  return null;
}

/** The commands the worktree is validated against, so the implementer is told
 * the same bar it will actually be held to. */
function projectValidationCommands(projectId: string | null): string[] {
  if (!projectId) return [];
  const row = db.prepare(`SELECT validation_commands FROM projects WHERE id=?`).get(projectId) as
    { validation_commands: string } | undefined;
  try {
    const parsed = JSON.parse(row?.validation_commands ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === "string") : [];
  } catch {
    return [];
  }
}

function startStep(step: WorkflowStep, run: WorkflowRun) {
  const input = JSON.parse(step.input || "{}") as { prompt?: string; findingId?: number };
  const knowledge = run.project_id ? activeProjectKnowledge(run.project_id) : "";
  let prompt = input.prompt ?? "";
  let discardWorktree = false;
  let pr: PrMetadata | undefined;
  if (step.step_type === "investigate") {
    prompt += INVESTIGATION_OUTPUT_INSTRUCTIONS;
    discardWorktree = true;
  } else if (step.step_type === "implement") {
    const finding = input.findingId ? db.prepare(`SELECT * FROM findings WHERE id=?`).get(input.findingId) as Parameters<typeof implementationPrompt>[0] : null;
    if (!finding) throw new Error("Implementation finding no longer exists");
    prompt = implementationPrompt(finding, projectValidationCommands(run.project_id));
    // The finding's own title names the bug; the implementer's reply describes
    // the fix. Either beats the instruction text the PR used to be titled with.
    pr = { title: `[finding #${finding.id}] ${finding.title}`, details: renderFinding(finding) };
  }
  if (knowledge) prompt = `${knowledge}\n\n${prompt}`;
  const taskId = submitTask(step.agent_id, prompt, {
    conversationId: getA2AConversationId(step.agent_id),
    discardWorktree,
    pr,
    // The workflow step owns its retry schedule and provider backoff.
    maxAttempts: 1,
    idempotencyKey: `workflow-step:${step.id}:attempt:${step.attempt + 1}`,
  });
  db.prepare(
    `UPDATE workflow_steps SET status='running',task_id=?,attempt=attempt+1,started_at=datetime('now'),
      lease_expires_at=NULL WHERE id=?`
  ).run(taskId, step.id);
  db.prepare(`UPDATE workflow_runs SET status='running',current_step=?,updated_at=datetime('now') WHERE id=?`).run(step.step_type, run.id);
  db.prepare(`UPDATE routine_runs SET status='running',task_id=COALESCE(task_id,?),started_at=COALESCE(started_at,datetime('now')) WHERE id=?`).run(taskId, run.routine_run_id);
  emitEvent({ type: "control" });
}

function completeRun(run: WorkflowRun, result: string) {
  db.prepare(`UPDATE workflow_runs SET status='done',result=?,finished_at=datetime('now'),updated_at=datetime('now') WHERE id=?`).run(result.slice(0, 8000), run.id);
  if (run.routine_run_id) db.prepare(`UPDATE routine_runs SET status='done',result=?,finished_at=datetime('now') WHERE id=?`).run(result.slice(0, 4000), run.routine_run_id);
  if (run.routine_id) db.prepare(`UPDATE routines SET last_status='done',last_result=? WHERE id=?`).run(result.slice(0, 2000), run.routine_id);
  emitEvent({ type: "control" });
  emitEvent({ type: "routines" });
}

function failRun(run: WorkflowRun, error: string) {
  db.prepare(`UPDATE workflow_runs SET status='failed',error=?,finished_at=datetime('now'),updated_at=datetime('now') WHERE id=?`).run(error.slice(0, 8000), run.id);
  if (run.routine_run_id) db.prepare(`UPDATE routine_runs SET status='error',error=?,finished_at=datetime('now') WHERE id=?`).run(error.slice(0, 4000), run.routine_run_id);
  if (run.routine_id) db.prepare(`UPDATE routines SET last_status='error',last_result=? WHERE id=?`).run(error.slice(0, 2000), run.routine_id);
  void reportIncident(`workflow:${run.id}`, `Workflow ${run.id} failed`, error, "high");
  emitEvent({ type: "control" });
  emitEvent({ type: "routines" });
}

function handleInvestigate(step: WorkflowStep, run: WorkflowRun, result: string) {
  const config = JSON.parse(run.input) as InvestigationInput;
  const payload = parseFindingResult(result);
  if (!payload) return completeRun(run, "Investigation completed with no evidence-backed finding.");
  const finding = createFinding(payload, {
    routineId: run.routine_id,
    projectId: run.project_id,
    sourceTaskId: step.task_id!,
    investigatorAgentId: step.agent_id,
    implementerAgentId: config.implementerAgentId,
  });
  for (const theme of payload.themes ?? []) linkTheme(theme.title, theme.summary ?? "", finding.id);
  const implementer = config.implementerAgentId ? getAgent(config.implementerAgentId) : undefined;
  const eligible = config.autoDispatch && payload.autoEligible && payload.confidence >= 0.8 &&
    ["bug", "maintenance"].includes(payload.kind) && implementer?.enabled &&
    ["claude-code", "codex-cli", "opencode"].includes(implementer.modelBackend) &&
    hasCapability(implementer, "unattended");
  if (!eligible || !implementer) return completeRun(run, `Recorded finding #${finding.id}; awaiting review.`);
  db.prepare(
    `INSERT INTO workflow_steps (run_id,step_type,agent_id,input) VALUES (?,'implement',?,?)`
  ).run(run.id, implementer.id, JSON.stringify({ findingId: finding.id }));
  updateFinding(finding.id, { status: "implementing" });
  db.prepare(`UPDATE workflow_runs SET current_step='implement',updated_at=datetime('now') WHERE id=?`).run(run.id);
}

function handleImplement(step: WorkflowStep, run: WorkflowRun, result: string) {
  const findingId = (JSON.parse(step.input) as { findingId: number }).findingId;
  const prUrl = result.match(/https:\/\/github\.com\/[^\s)]+\/pull\/\d+/)?.[0] ??
    result.match(/https:\/\/github\.com\/[^\s)]+\/compare\/[^\s)]+/)?.[0] ?? null;
  updateFinding(findingId, { status: "review", verification_status: "verified",
    implementation_task_id: step.task_id, implementation_result: result.slice(0, 4000), pr_url: prUrl });
  completeRun(run, result);
}

function reconcileRunning() {
  const steps = db.prepare(`SELECT * FROM workflow_steps WHERE status='running' AND task_id IS NOT NULL`).all() as WorkflowStep[];
  for (const step of steps) {
    const task = db.prepare(`SELECT status,result,error FROM tasks WHERE id=?`).get(step.task_id) as { status: string; result: string | null; error: string | null } | undefined;
    if (task && ["queued", "starting", "running", "waiting_for_approval"].includes(task.status)) continue;
    const run = db.prepare(`SELECT * FROM workflow_runs WHERE id=?`).get(step.run_id) as WorkflowRun;
    if (task?.status === "done") {
      db.prepare(`UPDATE workflow_steps SET status='done',result=?,finished_at=datetime('now') WHERE id=?`).run(task.result, step.id);
      if (step.step_type === "investigate") handleInvestigate(step, run, task.result ?? "");
      else if (step.step_type === "implement") handleImplement(step, run, task.result ?? "");
      continue;
    }
    const error = task?.error ?? (task ? `Task ${task.status}` : "Task record missing");
    const reset = task ? recordProviderFailure(providerOf(step.agent_id), error) : null;
    if (step.attempt < step.max_attempts && !reset) {
      db.prepare(`UPDATE workflow_steps SET status='pending',task_id=NULL,error=?,not_before=datetime('now','+10 minutes'),lease_owner=NULL WHERE id=?`).run(error.slice(0, 4000), step.id);
    } else if (reset) {
      db.prepare(`UPDATE workflow_steps SET status='pending',task_id=NULL,error=?,not_before=?,lease_owner=NULL WHERE id=?`).run(error.slice(0, 4000), reset.toISOString().replace("T", " ").slice(0, 19), step.id);
    } else {
      db.prepare(`UPDATE workflow_steps SET status='failed',error=?,finished_at=datetime('now') WHERE id=?`).run(error.slice(0, 4000), step.id);
      failRun(run, error);
    }
  }
}

export function recoverWorkflowLeases() {
  // A step whose task row never materialized has no one to reconcile it. A step
  // that has one does not need a lease at all: `reconcileRunning` follows the
  // task, and the task queue recovers itself. Recovering on lease expiry
  // instead re-ran live work on every restart, because steps never renew and
  // so every lease is expired two minutes in.
  recoverLeases("workflow_steps", {
    fromStatuses: ["starting", "running"],
    toStatus: "pending",
    where: "task_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=workflow_steps.task_id)",
  });
}

export function tickWorkflows() {
  reconcileRunning();
  for (const step of runnableSteps()) {
    const run = db.prepare(`SELECT * FROM workflow_runs WHERE id=?`).get(step.run_id) as WorkflowRun;
    if (!run) continue;
    const blocked = canStart(step, run);
    if (blocked !== null) {
      db.prepare(`UPDATE workflow_steps SET error=? WHERE id=? AND status='pending'`).run(blocked, step.id);
      continue;
    }
    if (!claim(step)) continue;
    try { startStep(step, run); }
    catch (error) {
      db.prepare(`UPDATE workflow_steps SET status='failed',error=?,finished_at=datetime('now') WHERE id=?`).run(String((error as Error).message), step.id);
      failRun(run, String((error as Error).message));
    }
  }
}

export function startWorkflowWorker() {
  recoverWorkflowLeases();
  return startPoller(tickWorkflows, POLL_MS, 2_000);
}

export function listWorkflowRuns(limit = 100) {
  return db.prepare(`SELECT * FROM workflow_runs ORDER BY id DESC LIMIT ?`).all(Math.max(1, Math.min(500, limit)));
}

export function workflowMetrics(days = 30) {
  const modifier = `-${Math.max(1, Math.min(365, days))} days`;
  return {
    workflows: db.prepare(`SELECT status,count(*) AS count FROM workflow_runs WHERE created_at>=datetime('now',?) GROUP BY status`).all(modifier),
    findings: db.prepare(`SELECT status,count(*) AS count,round(avg(confidence),3) AS avg_confidence FROM findings WHERE created_at>=datetime('now',?) GROUP BY status`).all(modifier),
    agents: db.prepare(
      `SELECT investigator_agent_id AS agent_id,count(*) AS findings,
       sum(status='rejected') AS rejected,sum(status IN ('review','done')) AS implemented
       FROM findings WHERE created_at>=datetime('now',?) GROUP BY investigator_agent_id`
    ).all(modifier),
  };
}
