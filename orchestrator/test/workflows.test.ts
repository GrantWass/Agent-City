import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { setTaskExecutor } from "../src/jobs.js";
import {
  enqueueInvestigationWorkflow,
  recoverWorkflowLeases,
  tickWorkflows,
} from "../src/workflows.js";

let respond: () => Promise<string> = async () => "Nothing to report.";

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function stepRow(runId: number) {
  return db.prepare(`SELECT * FROM workflow_steps WHERE run_id=?`).get(runId) as {
    id: number;
    status: string;
    attempt: number;
    task_id: number | null;
    error: string | null;
    not_before: string | null;
    lease_owner: string | null;
  };
}

function runRow(runId: number) {
  return db.prepare(`SELECT status,result,error FROM workflow_runs WHERE id=?`).get(runId) as {
    status: string;
    result: string | null;
    error: string | null;
  };
}

beforeEach(() => {
  db.prepare(`DELETE FROM workflow_steps`).run();
  db.prepare(`DELETE FROM workflow_runs`).run();
  db.prepare(`DELETE FROM routine_runs`).run();
  db.prepare(`DELETE FROM tasks`).run();
  db.prepare(
    `INSERT INTO agents (id,name,model_backend,model,enabled) VALUES ('investigator','I','ollama','qwen3:8b',1)
     ON CONFLICT(id) DO UPDATE SET enabled=1`
  ).run();
  respond = async () => "Nothing to report.";
});

setTaskExecutor(async () => respond());

function enqueue() {
  const routineRun = db.prepare(
    `INSERT INTO routine_runs (agent_id,status) VALUES ('investigator','queued')`
  ).run();
  return enqueueInvestigationWorkflow({
    routineId: null,
    routineRunId: Number(routineRun.lastInsertRowid),
    projectId: null,
    investigatorAgentId: "investigator",
    implementerAgentId: null,
    prompt: "Look for flaky tests",
    autoDispatch: false,
  });
}

describe("workflow queue", () => {
  it("claims a pending step and completes the run when the task finishes", async () => {
    const runId = enqueue();
    tickWorkflows();
    let step = stepRow(runId);
    expect(step.status).toBe("running");
    expect(step.task_id).not.toBeNull();

    await flush();
    expect((db.prepare(`SELECT status FROM tasks WHERE id=?`).get(step.task_id) as { status: string }).status).toBe("done");

    // The next tick reconciles the finished task into the run outcome.
    tickWorkflows();
    step = stepRow(runId);
    expect(step.status).toBe("done");
    expect(runRow(runId).status).toBe("done");
    expect(runRow(runId).result).toMatch(/no evidence-backed finding/i);
  });

  it("does not double-claim a step that already has a live lease", () => {
    const runId = enqueue();
    tickWorkflows();
    const afterFirst = stepRow(runId);
    // A second tick before the task finishes must not re-submit the step.
    tickWorkflows();
    expect(db.prepare(`SELECT count(*) AS n FROM tasks WHERE agent_id='investigator'`).get())
      .toMatchObject({ n: 1 });
    expect(afterFirst.status).toBe("running");
  });

  it("returns a failed step to pending while attempts remain", async () => {
    const runId = enqueue();
    tickWorkflows();
    await flush();
    const step = stepRow(runId);
    // Simulate a transient task failure with retry budget left.
    db.prepare(
      `UPDATE tasks SET status='error',error='fetch failed' WHERE id=?`
    ).run(step.task_id!);

    tickWorkflows();
    const reset = stepRow(runId);
    expect(reset.status).toBe("pending");
    expect(reset.attempt).toBe(1);
    expect(reset.error).toContain("fetch failed");
    expect(reset.not_before).toBeTruthy();
    expect(reset.lease_owner).toBeNull();
  });

  it("fails the whole run when attempts are exhausted", async () => {
    const runId = enqueue();
    tickWorkflows();
    await flush();
    const step = stepRow(runId);
    db.prepare(`UPDATE workflow_steps SET max_attempts=1 WHERE id=?`).run(step.id);
    db.prepare(`UPDATE tasks SET status='error',error='provider down' WHERE id=?`).run(step.task_id!);

    tickWorkflows();
    expect(stepRow(runId).status).toBe("failed");
    expect(runRow(runId).status).toBe("failed");
    expect(runRow(runId).error).toContain("provider down");
  });

  it("recovers steps whose lease died without spawning a task", () => {
    const runId = enqueue();
    tickWorkflows();
    // Crash right after the claim: no task row was ever written.
    db.prepare(
      `UPDATE workflow_steps SET status='starting',task_id=NULL,lease_expires_at=datetime('now','-1 minute') WHERE run_id=?`
    ).run(runId);

    recoverWorkflowLeases();
    expect(stepRow(runId).status).toBe("pending");
    expect(stepRow(runId).lease_owner).toBeNull();

    // And a recovered step can be claimed again.
    tickWorkflows();
    expect(stepRow(runId).status).toBe("running");
  });

  it("leaves a step alone at boot when its task is still running", () => {
    const runId = enqueue();
    tickWorkflows();
    const step = stepRow(runId);
    expect(step.task_id).not.toBeNull();
    // Steps never renew their lease, so by two minutes in every lease is
    // expired while the task underneath is perfectly alive.
    db.prepare(`UPDATE workflow_steps SET lease_expires_at=datetime('now','-1 minute') WHERE id=?`).run(step.id);
    db.prepare(`UPDATE tasks SET status='running' WHERE id=?`).run(step.task_id!);

    recoverWorkflowLeases();

    // Resetting it to pending would run the work a second time on every restart.
    expect(stepRow(runId)).toMatchObject({ status: "running", task_id: step.task_id });
  });

  it("retries a running step whose durable task row disappeared", async () => {
    const runId = enqueue();
    tickWorkflows();
    await flush();
    const step = stepRow(runId);
    db.prepare(`DELETE FROM tasks WHERE id=?`).run(step.task_id!);

    tickWorkflows();

    expect(stepRow(runId)).toMatchObject({ status: "pending", task_id: null });
    expect(stepRow(runId).error).toContain("Task record missing");
  });
});
