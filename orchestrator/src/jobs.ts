import { db } from "./db.js";
import { getActiveConversationId } from "./conversations.js";
import { envelopeFromText, renderTaskEnvelope, taskEnvelopeSchema, type TaskEnvelope } from "./contracts.js";
import { emitEvent } from "./events.js";
import { getAgent } from "./roster.js";
import { reconcileDispatchedTodos } from "./todos.js";
import { traceTask } from "./traces.js";

/** Title and background for the pull request, when the caller knows them —
 * a workflow step does, an ad-hoc chat task does not. */
export interface PrMetadata {
  title?: string;
  details?: string;
}

export interface ExecutionOptions {
  discardWorktree?: boolean;
  pr?: PrMetadata;
  signal?: AbortSignal;
}

export interface SubmitOptions {
  conversationId?: number;
  onDone?: (result: string) => void;
  onError?: (error: Error) => void;
  discardWorktree?: boolean;
  pr?: PrMetadata;
  envelope?: TaskEnvelope;
  maxAttempts?: number;
  idempotencyKey?: string;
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
const WORKER_ID = `agent-city-${process.pid}`;
const activeAgents = new Set<string>();
const activeAbort = new Map<number, AbortController>();
const callbacks = new Map<number, Pick<SubmitOptions, "onDone" | "onError">>();
let executor: Executor | null = null;
let workerStarted = false;

export function setTaskExecutor(value: Executor) {
  executor = value;
}

export function isRetryableJobError(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|network|timed out|socket hang up|rate.?limit|quota|temporar|provider.*busy|overloaded/i.test(message);
}

function claimTask(): TaskRow | undefined {
  const candidates = db.prepare(
    `SELECT * FROM tasks WHERE status='queued' AND not_before<=datetime('now')
     ORDER BY created_at,id LIMIT 50`
  ).all() as TaskRow[];
  for (const task of candidates) {
    if (activeAgents.has(task.agent_id)) continue;
    const claim = db.prepare(
      `UPDATE tasks SET status='starting',lease_owner=?,lease_expires_at=datetime('now',?),
       heartbeat_at=datetime('now') WHERE id=? AND status='queued'`
    ).run(WORKER_ID, `+${LEASE_SECONDS} seconds`, task.id);
    if (claim.changes === 1) return task;
  }
  return undefined;
}

function parseOptions(raw: string): ExecutionOptions {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const pr = (value.pr ?? {}) as PrMetadata;
    return {
      discardWorktree: value.discardWorktree === true,
      pr: typeof pr.title === "string" || typeof pr.details === "string" ? pr : undefined,
    };
  } catch {
    return {};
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
    db.prepare(
      `UPDATE tasks SET heartbeat_at=datetime('now'),lease_expires_at=datetime('now',?)
       WHERE id=? AND status='running' AND lease_owner=?`
    ).run(`+${LEASE_SECONDS} seconds`, task.id, WORKER_ID);
  }, 30_000);

  executor(task.agent_id, task.text, [], task.conversation_id, task.id, {
    ...parseOptions(task.execution_options),
    signal: controller.signal,
  }).then((result) => {
    const state = db.prepare(`SELECT cancel_requested_at FROM tasks WHERE id=?`).get(task.id) as {
      cancel_requested_at: string | null;
    };
    const status = state.cancel_requested_at ? "cancelled" : "done";
    db.prepare(
      `UPDATE tasks SET status=?,result=?,finished_at=datetime('now'),lease_owner=NULL,
       lease_expires_at=NULL,heartbeat_at=NULL WHERE id=?`
    ).run(status, result, task.id);
    traceTask(task.id, task.agent_id, status === "done" ? "completed" : "cancelled", {
      resultLength: result.length,
    });
    if (status === "done") callbacks.get(task.id)?.onDone?.(result);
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
    } else if (state.attempt < state.max_attempts && isRetryableJobError(error)) {
      db.prepare(
        `UPDATE tasks SET status='queued',error=?,not_before=datetime('now','+10 seconds'),
         lease_owner=NULL,lease_expires_at=NULL,heartbeat_at=NULL WHERE id=?`
      ).run(message, task.id);
      traceTask(task.id, task.agent_id, "failed", { error: message, retrying: true });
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
    emitEvent({ type: "tasks", agentId: task.agent_id });
    queueMicrotask(pumpTasks);
  });
}

function pumpTasks() {
  reconcileDispatchedTodos();
  let task: TaskRow | undefined;
  while ((task = claimTask())) executeTask(task);
}

export function startTaskWorker() {
  if (workerStarted) return;
  workerStarted = true;
  db.prepare(
    `UPDATE tasks SET status='queued',lease_owner=NULL,lease_expires_at=NULL,
     heartbeat_at=NULL WHERE status IN ('starting','running')`
  ).run();
  setTimeout(pumpTasks, 50);
  setInterval(pumpTasks, POLL_MS);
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
      (agent_id,conversation_id,text,status,max_attempts,idempotency_key,task_envelope,execution_options)
     VALUES (?,?,?,'queued',?,?,?,?)`
  ).run(
    agentId,
    conversationId,
    rendered,
    Math.max(1, Math.min(5, options.maxAttempts ?? 2)),
    options.idempotencyKey ?? null,
    JSON.stringify(envelope),
    JSON.stringify({ discardWorktree: options.discardWorktree === true, pr: options.pr })
  );
  const taskId = Number(row.lastInsertRowid);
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
