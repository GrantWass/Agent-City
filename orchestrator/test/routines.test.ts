import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { reconcileOrphanedRoutineRuns } from "../src/routines.js";
import { db } from "../src/db.js";
import {
  createRoutine,
  isDue,
  updateRoutine,
  type Routine,
} from "../src/routines.js";
import { createAgent } from "../src/roster.js";

beforeAll(() => {
  createAgent({ id: "runner", name: "Runner" });
});

beforeEach(() => {
  db.prepare(`DELETE FROM routines`).run();
});

/** Builds a routine row directly so tests can control last_run_at precisely. */
function routine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: "r",
    agent_id: "runner",
    title: "R",
    prompt: "do it",
    schedule: "0 8 * * *",
    fresh_conversation: 0,
    enabled: 1,
    last_run_at: null,
    last_status: null,
    last_result: null,
    created_at: "",
    ...overrides,
  };
}

/** last_run_at is stored as a UTC 'YYYY-MM-DD HH:MM:SS' string. */
function utcStamp(d: Date): string {
  return d.toISOString().replace("T", " ").slice(0, 19);
}

const at = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo - 1, d, h, mi, 0, 0);

describe("isDue", () => {
  it("is due when it has never run and a slot has passed", () => {
    expect(isDue(routine(), at(2026, 3, 10, 9, 0))).toBe(true);
  });

  it("is not due again within the same slot", () => {
    const justRan = utcStamp(at(2026, 3, 10, 8, 0));
    expect(isDue(routine({ last_run_at: justRan }), at(2026, 3, 10, 8, 30))).toBe(false);
  });

  it("becomes due again at the next day's slot", () => {
    const ranYesterday = utcStamp(at(2026, 3, 9, 8, 0));
    expect(isDue(routine({ last_run_at: ranYesterday }), at(2026, 3, 10, 8, 0))).toBe(true);
  });

  it("catches up a slot missed while the process was down", () => {
    // Last ran yesterday morning; today's 08:00 passed while asleep.
    const ranYesterday = utcStamp(at(2026, 3, 9, 8, 0));
    expect(isDue(routine({ last_run_at: ranYesterday }), at(2026, 3, 10, 11, 30))).toBe(true);
  });

  it("is not due before the first slot of the day when it already ran", () => {
    const ranToday = utcStamp(at(2026, 3, 10, 8, 0));
    expect(isDue(routine({ last_run_at: ranToday }), at(2026, 3, 10, 23, 59))).toBe(false);
  });

  it("handles hourly schedules", () => {
    const r = routine({ schedule: "0 * * * *", last_run_at: utcStamp(at(2026, 3, 10, 9, 0)) });
    expect(isDue(r, at(2026, 3, 10, 9, 30))).toBe(false);
    expect(isDue(r, at(2026, 3, 10, 10, 0))).toBe(true);
  });

  it("is never due for an unparseable schedule", () => {
    expect(isDue(routine({ schedule: "not a cron" }), at(2026, 3, 10, 9, 0))).toBe(false);
  });
});

describe("routine validation", () => {
  it("rejects an invalid cron on create and update", () => {
    expect(() =>
      createRoutine({ id: "bad", agentId: "runner", title: "Bad", prompt: "x", schedule: "99 * * * *" })
    ).toThrow(/Invalid cron/);

    createRoutine({ id: "good", agentId: "runner", title: "Good", prompt: "x", schedule: "0 6 * * *" });
    expect(() => updateRoutine("good", { schedule: "* * * *" })).toThrow(/Invalid cron/);
  });

  it("defaults to a daily schedule when none is given", () => {
    const r = createRoutine({ id: "d", agentId: "runner", title: "D", prompt: "x" });
    expect(r.schedule).toBe("0 8 * * *");
  });

  it("rejects routines for unknown agents", () => {
    expect(() => createRoutine({ id: "z", agentId: "ghost", title: "Z", prompt: "x" })).toThrow(
      /Unknown agent/
    );
  });

  it("starts from the next slot when a disabled routine is enabled", () => {
    createRoutine({ id: "paused", agentId: "runner", title: "Paused", prompt: "x", enabled: false });
    expect(getRoutineRow("paused").last_run_at).toBeNull();
    updateRoutine("paused", { enabled: true });
    expect(getRoutineRow("paused").last_run_at).toBeTruthy();
  });

  it("round-trips the notify flag", () => {
    createRoutine({ id: "quiet", agentId: "runner", title: "Q", prompt: "x" });
    expect(getRoutineRow("quiet").notify).toBe(0);
    createRoutine({ id: "loud", agentId: "runner", title: "L", prompt: "x", notify: true });
    expect(getRoutineRow("loud").notify).toBe(1);
    updateRoutine("loud", { notify: false });
    expect(getRoutineRow("loud").notify).toBe(0);
  });
});

function getRoutineRow(id: string): Routine {
  return db.prepare(`SELECT * FROM routines WHERE id = ?`).get(id) as Routine;
}

describe("orphaned routine runs", () => {
  function seed(taskStatus: string, opts: { result?: string; error?: string; effect?: string } = {}) {
    const task = db.prepare(
      `INSERT INTO tasks (agent_id,conversation_id,text,status,result,error)
       VALUES ('orchestrator',1,'nightly sweep',?,?,?)`
    ).run(taskStatus, opts.result ?? null, opts.error ?? null);
    const taskId = Number(task.lastInsertRowid);
    if (opts.effect) {
      db.prepare(`INSERT INTO task_effects (task_id,kind,payload,status) VALUES (?,'routine','{}',?)`)
        .run(taskId, opts.effect);
    }
    const run = db.prepare(
      `INSERT INTO routine_runs (agent_id,status,task_id) VALUES ('orchestrator','running',?)`
    ).run(taskId);
    return Number(run.lastInsertRowid);
  }

  function runRow(id: number) {
    return db.prepare(`SELECT status,result,error,finished_at FROM routine_runs WHERE id=?`).get(id) as
      { status: string; result: string | null; error: string | null; finished_at: string | null };
  }

  beforeEach(() => {
    db.prepare(`DELETE FROM routine_runs`).run();
    db.prepare(`DELETE FROM task_effects`).run();
    db.prepare(`DELETE FROM tasks`).run();
  });

  it("closes a run whose task finished with no effect left to close it", () => {
    const done = seed("done", { result: "swept 4 PRs" });
    const failed = seed("error", { error: "provider down" });

    expect(reconcileOrphanedRoutineRuns()).toBe(2);
    expect(runRow(done)).toMatchObject({ status: "done", result: "swept 4 PRs", error: null });
    expect(runRow(failed)).toMatchObject({ status: "error", error: "provider down", result: null });
    expect(runRow(done).finished_at).not.toBeNull();
  });

  it("leaves the live path to the effect handler", () => {
    // A pending effect is going to close this one, with notification and
    // incident reporting the sweep deliberately skips.
    const pending = seed("done", { result: "ok", effect: "pending" });
    const running = seed("error", { error: "boom", effect: "running" });

    expect(reconcileOrphanedRoutineRuns()).toBe(0);
    expect(runRow(pending).status).toBe("running");
    expect(runRow(running).status).toBe("running");
  });

  it("leaves a run whose task has not finished", () => {
    const live = seed("running");
    expect(reconcileOrphanedRoutineRuns()).toBe(0);
    expect(runRow(live).status).toBe("running");
  });
});
