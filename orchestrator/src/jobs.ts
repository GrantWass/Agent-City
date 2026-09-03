import { db } from "./db.js";
import { getActiveConversationId } from "./conversations.js";
import { envelopeFromText, executionOptionsSchema, renderTaskEnvelope, taskEnvelopeSchema, type TaskEnvelope } from "./contracts.js";
import { emitEvent } from "./events.js";
import { isWallClockTimeout } from "./agent-runtime/errors.js";
import { WORKER_ID, claimLease, renewLease } from "./lease.js";
import { getAgent } from "./roster.js";
import { traceTask } from "./traces.js";
import { reportIncident, resolveIncident } from "./control.js";
import { startPoller } from "./poller.js";

/** Title and background for the pull request, when the caller knows them —
 * a workflow step does, an ad-hoc chat task does not. */
export interface PrMetadata {
  title?: string;
  details?: string;
}

export interface ExecutionOptions {
  discardWorktree?: boolean;
  pr?: PrMetadata;
  /** One-call model override; used by agent-to-agent delegation without mutating the roster. */
  model?: string;
  signal?: AbortSignal;
}

export interface SubmitOptions {
  conversationId?: number;
  onDone?: (result: string) => void;
  onError?: (error: Error) => void;
  discardWorktree?: boolean;
  pr?: PrMetadata;
  model?: string;
  envelope?: TaskEnvelope;
  maxAttempts?: number;
  idempotencyKey?: string;
  parentTaskId?: number;
  effects?: { kind: string; payload?: Record<string, unknown> }[];
  /** Delegation history that produced this task, oldest first. Used to break
   * agent-to-agent message loops; carried through the durable task row so the
   * ask survives whatever process it runs in. */
  callChain?: string[];
}

type Executor = (
  agentId: string,
  taskText: string,
  callChain: string[],
  conversationId: number,
  taskId: number,
  execution: ExecutionOptions
) => Promise<string>;

interface TaskRow {
  id: number;
  agent_id: string;
  conversation_id: number;
  text: string;
  attempt: number;
  max_attempts: number;
  execution_options: string;
}

const LEASE_SECONDS = 180;
const POLL_MS = 1_000;
const MAX_GLOBAL_TASKS = 8;
const activeAgents = new Set<string>();
const activeAbort = new Map<number, AbortController>();
const callbacks = new Map<number, Pick<SubmitOptions, "onDone" | "onError">>();
const activeExecutions = new Set<Promise<unknown>>();
let executor: Executor | null = null;
let workerStarted = false;
let shuttingDown = false;
let stopPolling: (() => void) | undefined;
const effectHandlers = new Map<string, (payload: Record<string, unknown>, task: Record<string, unknown>) => void | Promise<void>>();
let effectsPumping = false;

export function registerTaskEffect(
  kind: string,
  handler: (payload: Record<string, unknown>, task: Record<string, unknown>) => void | Promise<void>
) {
  effectHandlers.set(kind, handler);
}

async function pumpEffects() {
  if (effectsPumping) return;
  effectsPumping = true;
  try {
    const effects = db.prepare(
      `SELECT e.*,t.status AS task_status,t.result,t.error AS task_error
       FROM task_effects e JOIN tasks t ON t.id=e.task_id
       WHERE e.status='pending' AND e.attempts < 10
         AND t.status IN ('done','error','cancelled','blocked','needs_input')
       ORDER BY e.id LIMIT 20`
    ).all() as Record<string, unknown>[];
    for (const effect of effects) {
      const claimed = db.prepare(
        `UPDATE task_effects SET status='running',attempts=attempts+1 WHERE id=? AND status='pending'`
      ).run(effect.id).changes;
      if (!claimed) continue;
      try {
        const handler = effectHandlers.get(String(effect.kind));
        if (!handler) throw new Error(`No task effect handler registered for '${effect.kind}'`);
        await handler(JSON.parse(String(effect.payload)), effect);
        db.prepare(`UPDATE task_effects SET status='done',finished_at=datetime('now'),error=NULL WHERE id=?`).run(effect.id);
      } catch (error) {
        db.prepare(`UPDATE task_effects SET status=?,error=? WHERE id=?`).run(
          Number(effect.attempts) + 1 >= 10 ? "error" : "pending",
          String((error as Error).message).slice(0, 2000), effect.id);
      }
    }
  } finally {
    effectsPumping = false;
  }
}

export function setTaskExecutor(value: Executor) {
  executor = value;
}

export function isRetryableJobError(error: unknown): boolean {
  // A run that exhausted its own time limit will exhaust it again; retrying a
  // 45-minute CLI timeout three times burns two hours to reach the same place.
  if (isWallClockTimeout(error)) return false;
  const message = String((error as Error)?.message ?? error);
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|network|timed out|socket hang up|rate.?limit|quota|temporar|provider.*busy|overloaded/i.test(message);
}

function retryDelaySeconds(attempt: number): number {
  const base = Math.min(15 * 60, 10 * 2 ** Math.max(0, attempt - 1));
  return Math.max(1, Math.round(base * (0.8 + Math.random() * 0.4)));
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A lease held by a process that no longer exists is abandoned even though it
 * has not lapsed yet. Expiring it explicitly means a restart inside the lease
 * window recovers immediately instead of stranding the row for LEASE_SECONDS —
 * or, once boot recovery has already run, forever. */
function expireDeadWorkerLeases(): void {
  const owners = db.prepare(
    `SELECT DISTINCT lease_owner AS owner FROM tasks
     WHERE status IN ('starting','running') AND lease_owner IS NOT NULL`
  ).all() as { owner: string }[];
  for (const { owner } of owners) {
    if (owner === WORKER_ID || pidIsAlive(Number(owner.split(":")[0]))) continue;
    db.prepare(
      `UPDATE tasks SET lease_expires_at=datetime('now','-1 second')
       WHERE lease_owner=? AND status IN ('starting','running')`
    ).run(owner);
  }
}

/** Hand tasks whose worker died back to the queue. An expired lease means the
 * row was abandoned, not that the task failed, so it returns to `queued` with
 * its attempt budget intact and is never recorded as an error. Runs on every
 * poll rather than only at boot, so a crash after startup still recovers. */
function recoverAbandonedTasks(): void {
  const abandoned = db.prepare(
    `SELECT id,agent_id FROM tasks
     WHERE status IN ('starting','running') AND lease_owner IS NOT ?
       AND (lease_expires_at IS NULL OR lease_expires_at < datetime('now'))`
  ).all(WORKER_ID) as { id: number; agent_id: string }[];
  for (const row of abandoned) {
    const moved = db.prepare(
      `UPDATE tasks SET status='queued',not_before=datetime('now'),
       lease_owner=NULL,lease_expires_at=NULL,heartbeat_at=NULL
       WHERE id=? AND status IN ('starting','running')`
    ).run(row.id).changes;
    if (moved) traceTask(row.id, row.agent_id, "queued", { recovered: true });
  }
  if (abandoned.length) emitEvent({ type: "tasks" });
}

function claimTask(): TaskRow | undefined {
  if (activeAgents.size >= MAX_GLOBAL_TASKS) return undefined;
  const candidates = db.prepare(
    `SELECT * FROM tasks WHERE status='queued' AND not_before<=datetime('now')
     ORDER BY created_at,id LIMIT 50`
  ).all() as TaskRow[];
  for (const task of candidates) {
    if (activeAgents.has(task.agent_id)) continue;
    const claimed = claimLease({
      table: "tasks",
      id: task.id,
      fromStatus: "queued",
      toStatus: "starting",
      leaseSeconds: LEASE_SECONDS,
      heartbeat: true,
      where: `NOT EXISTS (
        SELECT 1 FROM tasks active
        WHERE active.agent_id=tasks.agent_id AND active.id!=?
          AND active.status IN ('starting','running','waiting_for_approval')
          AND active.lease_expires_at >= datetime('now'))`,
      params: [task.id],
    });
    if (claimed) return task;
  }
  return undefined;
}

function parseOptions(raw: string) {
  try {
    return executionOptionsSchema.parse(JSON.parse(raw));
  } catch {
    return executionOptionsSchema.parse({});
  }
}

function executeTask(task: TaskRow) {
  if (!executor) throw new Error("Task executor is not registered");
  activeAgents.add(task.agent_id);
  db.prepare(
    `UPDATE tasks SET status='running',attempt=attempt+1,
     started_at=COALESCE(started_at,datetime('now')) WHERE id=?`
  ).run(task.id);
  traceTask(task.id, task.agent_id, "claimed", { attempt: task.attempt + 1 });
  emitEvent({ type: "tasks", agentId: task.agent_id });

  const controller = new AbortController();
  activeAbort.set(task.id, controller);
  const heartbeat = setInterval(() => {
    // Owning the lease is the guard; pinning a status would silently stop
    // renewing the moment a task sits in any other state (an approval wait
    // outlasts the lease four times over).
    renewLease({ table: "tasks", id: task.id, leaseSeconds: LEASE_SECONDS, heartbeat: true });
  }, 30_000);

  const parsedOptions = parseOptions(task.execution_options);
  const execution = executor(task.agent_id, task.text, parsedOptions.callChain ?? [], task.conversation_id, task.id, {
    ...parsedOptions,
    signal: controller.signal,
  }).then((result) => {
    const state = db.prepare(`SELECT status,cancel_requested_at FROM tasks WHERE id=?`).get(task.id) as {
      status: string;
      cancel_requested_at: string | null;
    };
    const status = state.cancel_requested_at
      ? "cancelled"
      : ["blocked", "needs_input"].includes(state.status) ? state.status : "done";
    db.prepare(
      `UPDATE tasks SET status=?,result=?,finished_at=datetime('now'),lease_owner=NULL,
       lease_expires_at=NULL,heartbeat_at=NULL WHERE id=?`
    ).run(status, result, task.id);
    traceTask(task.id, task.agent_id, status === "done" ? "completed" : status as "blocked" | "needs_input" | "cancelled", {
      resultLength: result.length,
    });
    if (status === "done") callbacks.get(task.id)?.onDone?.(result);
    if (status === "blocked" || status === "needs_input") {
      void reportIncident(
        `task:${task.id}:${status}`,
        status === "needs_input" ? `${task.agent_id} needs input` : `${task.agent_id} is blocked`,
        result.slice(0, 1800),
        "high"
      );
    }
  }).catch((error) => {
    const message = String((error as Error).message);
    const state = db.prepare(
      `SELECT attempt,max_attempts,cancel_requested_at FROM tasks WHERE id=?`
    ).get(task.id) as { attempt: number; max_attempts: number; cancel_requested_at: string | null };
    if (state.cancel_requested_at) {
      db.prepare(
        `UPDATE tasks SET status='cancelled',error=?,finished_at=datetime('now'),
         lease_owner=NULL,lease_expires_at=NULL WHERE id=?`
      ).run(message, task.id);
      traceTask(task.id, task.agent_id, "cancelled", { error: message });
    } else if (controller.signal.aborted) {
      // Aborted without anyone asking to cancel means the worker shut down
      // under it — a deploy or a restart, not a failing task. Requeue it and
      // refund the attempt: the run never got its chance, so spending retry
      // budget on it (and reporting an error the agent never made) would
      // suffocate exactly the long tasks a restart interrupts.
      db.prepare(
        `UPDATE tasks SET status='queued',error=NULL,attempt=MAX(0,attempt-1),
         not_before=datetime('now'),lease_owner=NULL,lease_expires_at=NULL,
         heartbeat_at=NULL WHERE id=?`
      ).run(task.id);
      traceTask(task.id, task.agent_id, "queued", { interrupted: true });
    } else if (state.attempt < state.max_attempts && isRetryableJobError(error)) {
      const delay = retryDelaySeconds(state.attempt);
      db.prepare(
        `UPDATE tasks SET status='queued',error=?,not_before=datetime('now',?),
         lease_owner=NULL,lease_expires_at=NULL,heartbeat_at=NULL WHERE id=?`
      ).run(message, `+${delay} seconds`, task.id);
      traceTask(task.id, task.agent_id, "failed", { error: message, retrying: true, delaySeconds: delay });
    } else {
      db.prepare(
        `UPDATE tasks SET status='error',error=?,finished_at=datetime('now'),lease_owner=NULL,
         lease_expires_at=NULL,heartbeat_at=NULL WHERE id=?`
      ).run(message, task.id);
      traceTask(task.id, task.agent_id, "failed", { error: message, retrying: false });
      callbacks.get(task.id)?.onError?.(error as Error);
    }
  }).finally(() => {
    clearInterval(heartbeat);
    activeAgents.delete(task.agent_id);
    activeAbort.delete(task.id);
    callbacks.delete(task.id);
    activeExecutions.delete(execution);
    emitEvent({ type: "tasks", agentId: task.agent_id });
    queueMicrotask(pumpTasks);
  });
  activeExecutions.add(execution);
}

function pumpTasks() {
  if (shuttingDown) return;
  void pumpEffects();
  recoverAbandonedTasks();
  let task: TaskRow | undefined;
  while ((task = claimTask())) executeTask(task);
}

export function startTaskWorker() {
  if (workerStarted) return;
  workerStarted = true;
  shuttingDown = false;
  expireDeadWorkerLeases();
  recoverAbandonedTasks();
  db.prepare(`UPDATE task_effects SET status='pending' WHERE status='running'`).run();
  stopPolling = startPoller(pumpTasks, POLL_MS, 50);
}

export async function stopTaskWorker() {
  workerStarted = false;
  shuttingDown = true;
  stopPolling?.();
  for (const controller of activeAbort.values()) controller.abort();
  await Promise.allSettled(activeExecutions);
}

export function submitTask(agentId: string, taskText: string, options: SubmitOptions = {}): number {
  const agent = getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  if (!agent.enabled) throw new Error(`Agent '${agentId}' is disabled`);
  const conversationId = options.conversationId ?? getActiveConversationId(agentId);
  const envelope = taskEnvelopeSchema.parse(
    options.envelope ?? envelopeFromText(taskText, { projectId: agent.projectId })
  );
  const rendered = options.envelope ? renderTaskEnvelope(envelope) : taskText;
  if (options.idempotencyKey) {
    const existing = db.prepare(`SELECT id FROM tasks WHERE idempotency_key=?`).get(
      options.idempotencyKey
    ) as { id: number } | undefined;
    if (existing) return existing.id;
  }
  const row = db.prepare(
    `INSERT INTO tasks
      (agent_id,conversation_id,text,status,max_attempts,idempotency_key,task_envelope,execution_options,parent_task_id)
     VALUES (?,?,?,'queued',?,?,?,?,?)`
  ).run(
    agentId,
    conversationId,
    rendered,
    Math.max(1, Math.min(10, options.maxAttempts ?? 3)),
    options.idempotencyKey ?? null,
    JSON.stringify(envelope),
    JSON.stringify({
      discardWorktree: options.discardWorktree === true,
      pr: options.pr,
      model: options.model?.trim() || undefined,
      callChain: options.callChain ?? [],
    }),
    options.parentTaskId ?? null
  );
  const taskId = Number(row.lastInsertRowid);
  for (const effect of options.effects ?? []) {
    db.prepare(
      `INSERT OR IGNORE INTO task_effects (task_id,kind,payload) VALUES (?,?,?)`
    ).run(taskId, effect.kind, JSON.stringify(effect.payload ?? {}));
  }
  callbacks.set(taskId, { onDone: options.onDone, onError: options.onError });
  traceTask(taskId, agentId, "queued", { conversationId, envelope });
  emitEvent({ type: "tasks", agentId });
  queueMicrotask(pumpTasks);
  return taskId;
}

export function getTask(taskId: number) {
  return db.prepare(`SELECT * FROM tasks WHERE id=?`).get(taskId);
}

export function listTasks(limit = 100, agentId?: string) {
  const bounded = Math.max(1, Math.min(500, limit));
  return agentId
    ? db.prepare(`SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC LIMIT ?`).all(agentId, bounded)
    : db.prepare(`SELECT * FROM tasks ORDER BY id DESC LIMIT ?`).all(bounded);
}

export function cancelTask(taskId: number): boolean {
  const update = db.prepare(
    `UPDATE tasks SET cancel_requested_at=datetime('now'),
     status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,
     finished_at=CASE WHEN status='queued' THEN datetime('now') ELSE finished_at END
     WHERE id=? AND status IN ('queued','starting','running','waiting_for_approval')`
  ).run(taskId);
  if (update.changes) {
    activeAbort.get(taskId)?.abort();
    emitEvent({ type: "tasks" });
  }
  return update.changes === 1;
}

export function retryTask(taskId: number, text?: string): boolean {
  const result = db.prepare(
    `UPDATE tasks SET status='queued',text=COALESCE(?,text),attempt=0,not_before=datetime('now'),
     result=NULL,error=NULL,cancel_requested_at=NULL,started_at=NULL,finished_at=NULL,
     lease_owner=NULL,lease_expires_at=NULL,heartbeat_at=NULL
     WHERE id=? AND status IN ('done','error','cancelled','blocked','needs_input')`
  ).run(text?.trim() || null, taskId);
  if (!result.changes) return false;
  db.prepare(`UPDATE task_effects SET status='pending',attempts=0,error=NULL,finished_at=NULL WHERE task_id=?`).run(taskId);
  resolveIncident(`task:${taskId}:blocked`);
  resolveIncident(`task:${taskId}:needs_input`);
  traceTask(taskId, (getTask(taskId) as { agent_id: string }).agent_id, "queued", { retried: true });
  emitEvent({ type: "tasks" });
  queueMicrotask(pumpTasks);
  return true;
}


/** Get all child tasks of a parent, ordered by ID. */
export function getChildTasks(parentId: number) {
  return db.prepare(
    `SELECT id,agent_id,text,status,result,error,created_at,finished_at
     FROM tasks WHERE parent_task_id = ? ORDER BY id`
  ).all(parentId);
}
