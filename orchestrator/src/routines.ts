import { db } from "./db.js";
import { submitTask } from "./agents.js";
import { createConversation, getA2AConversationId } from "./conversations.js";
import { emitEvent } from "./events.js";
import { notify } from "./notify.js";
import { getAgent } from "./roster.js";
import { describeCron, isValidCron, parseCron, previousMatch } from "./cron.js";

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
    `INSERT INTO routines (id, agent_id, title, prompt, schedule, fresh_conversation, enabled)
     VALUES (@id, @agentId, @title, @prompt, @schedule, @freshConversation, @enabled)`
  ).run({
    id,
    agentId: input.agentId,
    title: input.title?.trim() || id,
    prompt: input.prompt.trim(),
    schedule: validSchedule(input.schedule),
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

  // Stamp last_run_at up front: the scheduler ticks every minute, and a routine
  // that takes longer than that would otherwise be started again while running.
  db.prepare(
    `UPDATE routines SET last_run_at = datetime('now'), last_status = 'running', last_result = NULL
     WHERE id = ?`
  ).run(routine.id);
  emitEvent({ type: "routines" });

  const recordRun = (status: string, result: string) => {
    db.prepare(`UPDATE routines SET last_status = ?, last_result = ? WHERE id = ?`).run(
      status,
      result.slice(0, 2000),
      routine.id
    );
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

/** Ticks every minute and runs whatever cron slot has come due since the last run. */
export function startRoutines(log: (msg: string) => void) {
  const tick = () => {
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
  setTimeout(tick, 15 * 1000);
  setInterval(tick, 60 * 1000);
}
