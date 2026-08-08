import { db } from "./db.js";
import { submitTask } from "./agents.js";
import { createConversation, getA2AConversationId } from "./conversations.js";
import { emitEvent } from "./events.js";
import { notify } from "./notify.js";
import { getAgent } from "./roster.js";

export interface Routine {
  id: string;
  agent_id: string;
  title: string;
  prompt: string;
  /** Earliest local hour to run; each routine fires at most once per local day. */
  earliest_hour: number;
  fresh_conversation: number;
  enabled: number;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
  created_at: string;
}

export function listRoutines(): Routine[] {
  return db
    .prepare(`SELECT * FROM routines ORDER BY earliest_hour, id`)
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
  earliestHour?: number;
  freshConversation?: boolean;
  enabled?: boolean;
}

function clampHour(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(23, Math.max(0, Math.round(n))) : 8;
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
    `INSERT INTO routines (id, agent_id, title, prompt, earliest_hour, fresh_conversation, enabled)
     VALUES (@id, @agentId, @title, @prompt, @earliestHour, @freshConversation, @enabled)`
  ).run({
    id,
    agentId: input.agentId,
    title: input.title?.trim() || id,
    prompt: input.prompt.trim(),
    earliestHour: clampHour(input.earliestHour),
    freshConversation: input.freshConversation ? 1 : 0,
    enabled: input.enabled === false ? 0 : 1,
  });

  emitEvent({ type: "routines" });
  return getRoutine(id)!;
}

export function updateRoutine(id: string, patch: RoutineInput): Routine | undefined {
  if (!getRoutine(id)) return undefined;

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
  if (patch.earliestHour !== undefined) {
    sets.push("earliest_hour = ?");
    values.push(clampHour(patch.earliestHour));
  }
  if (patch.freshConversation !== undefined) {
    sets.push("fresh_conversation = ?");
    values.push(patch.freshConversation ? 1 : 0);
  }
  if (patch.enabled !== undefined) {
    sets.push("enabled = ?");
    values.push(patch.enabled ? 1 : 0);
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

/** A routine's marker prefixes its task text so "did it already run today?" is a query. */
function marker(routine: Routine): string {
  return `[${routine.title}]`;
}

function ranToday(routine: Routine): boolean {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM tasks
       WHERE agent_id = ? AND text LIKE ? AND date(created_at, 'localtime') = date('now', 'localtime')`
    )
    .get(routine.agent_id, `${marker(routine)}%`) as { n: number };
  return row.n > 0;
}

const RETRY_DELAY_MS = 10 * 60 * 1000;
const retriedToday = new Set<string>();

export function runRoutine(routine: Routine, retryContext?: string): number {
  const agent = getAgent(routine.agent_id);
  if (!agent) throw new Error(`Unknown agent: ${routine.agent_id}`);

  const conversationId = routine.fresh_conversation
    ? createConversation(routine.agent_id).id
    : getA2AConversationId(routine.agent_id);

  const body = `${marker(routine)}\n${routine.prompt}`;
  const text = retryContext
    ? `${body}\n\n[Note: today's earlier attempt failed with: ${retryContext}. Diagnose if relevant.]`
    : body;

  const recordRun = (status: string, result: string) => {
    db.prepare(
      `UPDATE routines SET last_run_at = datetime('now'), last_status = ?, last_result = ? WHERE id = ?`
    ).run(status, result.slice(0, 2000), routine.id);
    emitEvent({ type: "routines" });
  };

  return submitTask(routine.agent_id, text, {
    conversationId,
    onDone: (result) => {
      recordRun("done", result);
      notify(agent.name, result);
    },
    onError: (err) => {
      recordRun("error", err.message);
      notify(agent.name, `Routine failed: ${err.message}`, {
        priority: "high",
        tags: "warning",
      });
      // One-shot retry per routine per day.
      const key = `${routine.id}:${new Date().toDateString()}`;
      if (!retriedToday.has(key)) {
        retriedToday.add(key);
        setTimeout(() => {
          const fresh = getRoutine(routine.id);
          if (fresh?.enabled) runRoutine(fresh, err.message);
        }, RETRY_DELAY_MS);
      }
    },
  });
}

/** Checks every 30 minutes; each routine runs once per local day, at or after its hour. */
export function startRoutines(log: (msg: string) => void) {
  const tick = () => {
    const hour = new Date().getHours();
    for (const routine of listRoutines()) {
      if (!routine.enabled) continue;
      const agent = getAgent(routine.agent_id);
      if (!agent?.enabled) continue;
      if (hour < routine.earliest_hour || ranToday(routine)) continue;
      log(`starting routine ${routine.id}`);
      try {
        runRoutine(routine);
      } catch (err) {
        log(`routine ${routine.id} failed to start: ${(err as Error).message}`);
      }
    }
  };
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 30 * 60 * 1000);
}
