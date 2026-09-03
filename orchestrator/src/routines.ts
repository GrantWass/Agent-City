import { db } from "./db.js";
import { registerTaskEffect, submitTask } from "./jobs.js";
import { createConversation, getA2AConversationId } from "./conversations.js";
import { emitEvent } from "./events.js";
import { getAgent } from "./roster.js";
import { hasCapability } from "./roster.js";
import { describeCron, isValidCron, parseCron, previousMatch } from "./cron.js";
import { enqueueInvestigationWorkflow } from "./workflows.js";
import { recordProviderFailure, reportIncident } from "./control.js";
import { notify } from "./notify.js";
import { sendTelegramToOwner } from "./telegram.js";
import { listTodos } from "./todos.js";
import { startPoller } from "./poller.js";

export interface Routine {
  id: string;
  agent_id: string;
  title: string;
  prompt: string;
  /** 5-field cron, evaluated in local time. */
  schedule: string;
  fresh_conversation: number;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
  workflow: "standard" | "investigate";
  implementer_agent_id: string | null;
  auto_dispatch: number;
  /** Push a successful run's result to the user (Telegram, else ntfy). */
  notify: number;
  project_id: string | null;
  created_at: string;
}

export function listRoutines(): Routine[] {
  return db
    .prepare(`SELECT * FROM routines ORDER BY id`)
    .all() as Routine[];
}

export function getRoutine(id: string): Routine | undefined {
  return db.prepare(`SELECT * FROM routines WHERE id = ?`).get(id) as Routine | undefined;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export interface RoutineInput {
  id?: string;
  agentId?: string;
  title?: string;
  prompt?: string;
  schedule?: string;
  freshConversation?: boolean;
  enabled?: boolean;
  workflow?: "standard" | "investigate";
  implementerAgentId?: string | null;
  autoDispatch?: boolean;
  notify?: boolean;
  projectId?: string | null;
}

function validSchedule(value: unknown, fallback = "0 8 * * *"): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) return fallback;
  if (!isValidCron(raw)) throw new Error(`Invalid cron expression: '${raw}'`);
  return raw;
}

export function createRoutine(input: RoutineInput): Routine {
  const id = (input.id ?? "").trim();
  if (!ID_PATTERN.test(id)) {
    throw new Error("Routine id must be lowercase letters, digits and dashes");
  }
  if (getRoutine(id)) throw new Error(`Routine '${id}' already exists`);
  if (!input.agentId || !getAgent(input.agentId)) {
    throw new Error(`Unknown agent: ${input.agentId}`);
  }
  if (!input.prompt?.trim()) throw new Error("Routine prompt is required");

  db.prepare(
    `INSERT INTO routines
       (id, agent_id, title, prompt, schedule, fresh_conversation, enabled,
        workflow, implementer_agent_id, auto_dispatch, notify, project_id)
     VALUES (@id, @agentId, @title, @prompt, @schedule, @freshConversation, @enabled,
             @workflow, @implementerAgentId, @autoDispatch, @notify, @projectId)`
  ).run({
    id,
    agentId: input.agentId,
    title: input.title?.trim() || id,
    prompt: input.prompt.trim(),
    schedule: validSchedule(input.schedule),
    freshConversation: input.freshConversation ? 1 : 0,
    enabled: input.enabled === false ? 0 : 1,
    workflow: input.workflow === "investigate" ? "investigate" : "standard",
    implementerAgentId: input.implementerAgentId || null,
    autoDispatch: input.autoDispatch ? 1 : 0,
    notify: input.notify ? 1 : 0,
    projectId: input.projectId ?? (getAgent(input.agentId)?.projectId || null),
  });

  emitEvent({ type: "routines" });
  return getRoutine(id)!;
}

export function updateRoutine(id: string, patch: RoutineInput): Routine | undefined {
  const before = getRoutine(id);
  if (!before) return undefined;

  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.agentId !== undefined) {
    if (!getAgent(patch.agentId)) throw new Error(`Unknown agent: ${patch.agentId}`);
    sets.push("agent_id = ?");
    values.push(patch.agentId);
  }
  if (patch.title !== undefined) {
    sets.push("title = ?");
    values.push(String(patch.title));
  }
  if (patch.prompt !== undefined) {
    sets.push("prompt = ?");
    values.push(String(patch.prompt));
  }
  if (patch.schedule !== undefined) {
    sets.push("schedule = ?");
    values.push(validSchedule(patch.schedule));
  }
  if (patch.freshConversation !== undefined) {
    sets.push("fresh_conversation = ?");
    values.push(patch.freshConversation ? 1 : 0);
  }
  if (patch.enabled !== undefined) {
    sets.push("enabled = ?");
    values.push(patch.enabled ? 1 : 0);
    // Enabling means "begin with the next slot", not "replay a slot missed
    // while disabled". Establish now as the scheduling baseline only on the
    // disabled -> enabled transition; ordinary edits retain catch-up semantics.
    if (patch.enabled && before.enabled === 0) {
      sets.push("last_run_at = datetime('now')");
    }
  }
  if (patch.workflow !== undefined) {
    sets.push("workflow = ?");
    values.push(patch.workflow === "investigate" ? "investigate" : "standard");
  }
  if (patch.implementerAgentId !== undefined) {
    if (patch.implementerAgentId && !getAgent(patch.implementerAgentId)) {
      throw new Error(`Unknown agent: ${patch.implementerAgentId}`);
    }
    sets.push("implementer_agent_id = ?");
    values.push(patch.implementerAgentId || null);
  }
  if (patch.autoDispatch !== undefined) {
    sets.push("auto_dispatch = ?");
    values.push(patch.autoDispatch ? 1 : 0);
  }
  if (patch.notify !== undefined) {
    sets.push("notify = ?");
    values.push(patch.notify ? 1 : 0);
  }
  if (patch.projectId !== undefined) {
    sets.push("project_id = ?");
    values.push(patch.projectId || null);
  }

  if (sets.length) {
    db.prepare(`UPDATE routines SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    emitEvent({ type: "routines" });
  }
  return getRoutine(id);
}

export function deleteRoutine(id: string): boolean {
  const result = db.prepare(`DELETE FROM routines WHERE id = ?`).run(id);
  if (result.changes === 0) return false;
  emitEvent({ type: "routines" });
  return true;
}

/** A routine's marker prefixes its task text, so runs are identifiable in history. */
function marker(routine: Routine): string {
  return `[${routine.title}]`;
}

/** Human-readable schedule for the API and UI. */
export function scheduleDescription(routine: Routine): string {
  return describeCron(routine.schedule);
}

/**
 * True when a scheduled slot has passed that the routine hasn't run since. This
 * is what makes runs survive downtime: an 08:00 routine on a machine that was
 * asleep until 09:00 still fires, because 08:00 is after its last run.
 */
export function isDue(routine: Routine, now = new Date()): boolean {
  let fields;
  try {
    fields = parseCron(routine.schedule);
  } catch {
    return false;
  }

  const slot = previousMatch(fields, now);
  if (!slot) return false;

  if (!routine.last_run_at) return true;
  // Timestamps are stored as UTC via datetime('now'); normalize before comparing.
  const lastRun = new Date(
    routine.last_run_at.includes("T") ? routine.last_run_at : `${routine.last_run_at}Z`
  );
  return slot.getTime() > lastRun.getTime();
}

/** Telegram is the rich channel the briefing already uses; ntfy is the
 * best-effort phone push that no-ops when unconfigured. Delivery failure must
 * never flip a run that actually succeeded. */
async function deliverRoutineResult(routine: Routine, result: string): Promise<void> {
  const body = `${routine.title}\n\n${result.slice(0, 3500)}`;
  if (await sendTelegramToOwner(body)) return;
  await notify(routine.title, result.slice(0, 1800), { strict: true });
}

const CONTINUOUS_WORK_MAX_DEPTH = 5;

function scheduleContinuation(agentId: string, conversationId: number, depth: number) {
  if (depth >= CONTINUOUS_WORK_MAX_DEPTH) return;
  const unassigned = listTodos("open").filter((todo) => !todo.assigned_agent_id);
  if (!unassigned.length) return;
  submitTask(agentId,
    `Follow-up cycle (${depth + 1}/${CONTINUOUS_WORK_MAX_DEPTH}): inspect the ${unassigned.length} ` +
    "open unassigned todo(s), dispatch each to the appropriate agent, and report what remains blocked.",
    {
      conversationId,
      effects: [{ kind: "continuation", payload: { agentId, conversationId, depth: depth + 1 } }],
    }
  );
}

registerTaskEffect("continuation", (payload, task) => {
  if (task.task_status === "done") {
    scheduleContinuation(String(payload.agentId), Number(payload.conversationId), Number(payload.depth));
  }
});

registerTaskEffect("routine", async (payload, task) => {
  const routine = getRoutine(String(payload.routineId));
  const ok = task.task_status === "done";
  const outcome = ok ? String(task.result ?? "Completed") : String(task.task_error ?? `Task ${task.task_status}`);
  db.prepare(
    `UPDATE routine_runs SET status=?,result=?,error=?,finished_at=datetime('now') WHERE id=?`
  ).run(ok ? "done" : "error", ok ? outcome.slice(0, 4000) : null,
    ok ? null : outcome.slice(0, 4000), Number(payload.routineRunId));
  if (!routine) return;
  db.prepare(`UPDATE routines SET last_status=?,last_result=? WHERE id=?`).run(
    ok ? "done" : "error", outcome.slice(0, 2000), routine.id);
  emitEvent({ type: "routines" });
  if (ok) {
    if (routine.notify === 1) await deliverRoutineResult(routine, outcome);
    if (routine.agent_id === "orchestrator") {
      scheduleContinuation(routine.agent_id, Number(payload.conversationId), 0);
    }
  } else {
    const agent = getAgent(routine.agent_id);
    const reset = recordProviderFailure(agent?.modelBackend ?? "unknown", outcome);
    await reportIncident(`routine:${routine.id}:${reset ? "provider" : "failure"}`,
      `${agent?.name ?? routine.agent_id} routine failed`, outcome, "high");
  }
});

export function runRoutine(routine: Routine, retryContext?: string): number {
  const agent = getAgent(routine.agent_id);
  if (!agent) throw new Error(`Unknown agent: ${routine.agent_id}`);

  const conversationId = routine.fresh_conversation
    ? createConversation(routine.agent_id).id
    : getA2AConversationId(routine.agent_id);

  if (routine.workflow === "investigate" && !["claude-code", "codex-cli", "opencode"].includes(agent.modelBackend)) {
    throw new Error("Investigation routines require a coding CLI agent (claude-code, codex-cli, or opencode)");
  }
  if (routine.workflow === "investigate" && !hasCapability(agent, "unattended")) {
    throw new Error("Investigation routines require unattended worktree isolation");
  }

  const body = `${marker(routine)}\n${routine.prompt}`;
  const text = retryContext
    ? `${body}\n\n[Note: today's earlier attempt failed with: ${retryContext}. Diagnose if relevant.]`
    : body;

  // Stamp last_run_at up front: the scheduler ticks every minute, and a routine
  // that takes longer than that would otherwise be started again while running.
  db.prepare(
    `UPDATE routines SET last_run_at = datetime('now'), last_status = 'running', last_result = NULL
     WHERE id = ?`
  ).run(routine.id);
  emitEvent({ type: "routines" });

  const runRow = db.prepare(
    `INSERT INTO routine_runs (routine_id,agent_id,project_id,status,started_at)
     VALUES (?,?,?,'running',datetime('now'))`
  ).run(routine.id, routine.agent_id, routine.project_id);
  const routineRunId = Number(runRow.lastInsertRowid);

  if (routine.workflow === "investigate") {
    return enqueueInvestigationWorkflow({
      routineId: routine.id,
      routineRunId,
      projectId: routine.project_id,
      investigatorAgentId: routine.agent_id,
      implementerAgentId: routine.implementer_agent_id,
      prompt: text,
      autoDispatch: routine.auto_dispatch === 1,
    });
  }

let taskId = 0;
  taskId = submitTask(routine.agent_id, text, {
    conversationId,
    effects: [{ kind: "routine", payload: { routineId: routine.id, routineRunId, conversationId } }],
  });
  db.prepare(`UPDATE routine_runs SET task_id=? WHERE id=?`).run(taskId, routineRunId);
  return taskId;
}

/**
 * Close routine runs whose task finished but whose `routine` effect will never
 * fire. Runs dispatched before task effects existed were closed by an
 * in-memory callback, so a restart lost the only thing that would have ended
 * them: three sat `running` for nine days after their tasks finished, holding
 * `/health` degraded the whole time. The effect handler owns the live path —
 * this only touches rows no pending effect is going to reach, and it records
 * the outcome without re-notifying or re-raising an incident days late.
 */
export function reconcileOrphanedRoutineRuns(): number {
  const orphans = db.prepare(
    `SELECT r.id, t.status AS task_status, t.result, t.error
     FROM routine_runs r JOIN tasks t ON t.id = r.task_id
     WHERE r.status IN ('queued','running')
       AND t.status IN ('done','error','cancelled','blocked','needs_input')
       AND NOT EXISTS (
         SELECT 1 FROM task_effects e
         WHERE e.task_id = r.task_id AND e.kind = 'routine' AND e.status IN ('pending','running'))`
  ).all() as { id: number; task_status: string; result: string | null; error: string | null }[];
  for (const orphan of orphans) {
    const ok = orphan.task_status === "done";
    const outcome = (ok ? orphan.result : orphan.error) ?? `Task ${orphan.task_status}`;
    db.prepare(
      `UPDATE routine_runs SET status=?,result=?,error=?,finished_at=COALESCE(finished_at,datetime('now'))
       WHERE id=?`
    ).run(ok ? "done" : "error", ok ? outcome.slice(0, 4000) : null,
      ok ? null : outcome.slice(0, 4000), orphan.id);
  }
  if (orphans.length) emitEvent({ type: "routines" });
  return orphans.length;
}

/** Ticks every minute and runs whatever cron slot has come due since the last run. */
export function startRoutines(log: (msg: string) => void) {
  const tick = () => {
    const orphaned = reconcileOrphanedRoutineRuns();
    if (orphaned) log(`closed ${orphaned} routine run(s) whose task had already finished`);
    const now = new Date();
    for (const routine of listRoutines()) {
      if (!routine.enabled) continue;
      const agent = getAgent(routine.agent_id);
      if (!agent?.enabled) continue;
      if (!isDue(routine, now)) continue;
      log(`starting routine ${routine.id} (${routine.schedule})`);
      try {
        runRoutine(routine);
      } catch (err) {
        log(`routine ${routine.id} failed to start: ${(err as Error).message}`);
      }
    }
  };
  // A short delay lets the process finish booting before the first sweep.
  return startPoller(tick, 60 * 1000, 15 * 1000);
}
