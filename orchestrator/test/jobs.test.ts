import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../src/db.js";
import { WORKER_ID, renewLease } from "../src/lease.js";
import {
  cancelTask,
  getTask,
  isRetryableJobError,
  registerTaskEffect,
  retryTask,
  setTaskExecutor,
  startTaskWorker,
  stopTaskWorker,
  submitTask,
  type ExecutionOptions,
} from "../src/jobs.js";

interface RecordedCall {
  agentId: string;
  text: string;
  chain: string[];
  taskId: number;
  options: ExecutionOptions;
}

const calls: RecordedCall[] = [];
/** Resolvers handed out by `holdResponse`, in call order. */
const held: ((value: string) => void)[] = [];
let respond: (call: RecordedCall) => Promise<string> = async () => "ok";
let rejectNext: Error | null = null;

function holdResponse() {
  return () => new Promise<string>((resolve) => held.push(resolve));
}

function releaseHeld(value: string) {
  held.shift()?.(value);
}

function flush() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

setTaskExecutor(async (_agentId, text, chain, _conversationId, taskId, options) => {
  const call: RecordedCall = { agentId: "coder", text, chain, taskId, options };
  calls.push(call);
  if (rejectNext) {
    const error = rejectNext;
    rejectNext = null;
    throw error;
  }
  return respond(call);
});

beforeEach(() => {
  db.prepare(`DELETE FROM tasks`).run();
  db.prepare(
    `INSERT INTO agents (id,name,model_backend,model,enabled) VALUES ('coder','Coder','ollama','qwen3:8b',1)
     ON CONFLICT(id) DO UPDATE SET enabled=1`
  ).run();
  calls.length = 0;
  held.length = 0;
  respond = async () => "ok";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("task submission", () => {
  it("throws for an unknown or disabled agent", () => {
    expect(() => submitTask("ghost", "hello")).toThrow(/Unknown agent/);
    db.prepare(`UPDATE agents SET enabled=0 WHERE id='coder'`).run();
    try {
      expect(() => submitTask("coder", "hello")).toThrow(/disabled/);
    } finally {
      db.prepare(`UPDATE agents SET enabled=1 WHERE id='coder'`).run();
    }
  });

  it("runs persisted completion effects", async () => {
    const seen: string[] = [];
    registerTaskEffect("test-effect", (payload) => { seen.push(String(payload.value)); });
    const taskId = submitTask("coder", "effect", {
      effects: [{ kind: "test-effect", payload: { value: "durable" } }],
    });
    await flush();
    await flush();
    expect(seen).toEqual(["durable"]);
    expect(db.prepare(`SELECT status FROM task_effects WHERE task_id=?`).get(taskId))
      .toMatchObject({ status: "done" });
  });

  it("dedupes on idempotency key", () => {
    const first = submitTask("coder", "once", { idempotencyKey: "wf:1" });
    const second = submitTask("coder", "twice", { idempotencyKey: "wf:1" });
    expect(second).toBe(first);
    expect(db.prepare(`SELECT count(*) AS n FROM tasks`).get()).toMatchObject({ n: 1 });
  });
});

describe("claiming and execution", () => {
  it("runs a submitted task to done", async () => {
    const seenDone: string[] = [];
    const taskId = submitTask("coder", "say hi", { onDone: (r) => seenDone.push(r) });
    await flush();
    const task = getTask(taskId) as { status: string; result: string | null; attempt: number };
    expect(task.status).toBe("done");
    expect(task.result).toBe("ok");
    expect(task.attempt).toBe(1);
    expect(seenDone).toEqual(["ok"]);
    expect(calls[0]?.options.signal).toBeInstanceOf(AbortSignal);
  });

  it("carries the delegation call chain through the durable task row", async () => {
    const taskId = submitTask("coder", "agent-to-agent ask", {
      callChain: ["orchestrator", "portfolio"],
    });
    await flush();
    expect(getTask(taskId)).toMatchObject({ status: "done" });
    expect(calls[0]?.chain).toEqual(["orchestrator", "portfolio"]);
    // An ask without an explicit chain still round-trips as an empty list
    // rather than vanishing, so loop checks keep working.
    const plainTaskId = submitTask("coder", "plain ask");
    await flush();
    expect(calls[1]?.chain).toEqual([]);
  });

  it("preserves a structured needs-input outcome as terminal", async () => {
    respond = async (call) => {
      db.prepare(`UPDATE tasks SET status='needs_input' WHERE id=?`).run(call.taskId);
      return "Which repository should I use?";
    };
    const taskId = submitTask("coder", "ambiguous work");
    await flush();
    expect(getTask(taskId)).toMatchObject({
      status: "needs_input",
      result: "Which repository should I use?",
    });
    respond = async () => "resolved";
    expect(retryTask(taskId, "Use Agent City")).toBe(true);
    await flush();
    expect(getTask(taskId)).toMatchObject({ status: "done", result: "resolved", text: "Use Agent City" });
  });

  it("serializes tasks for the same agent but not across agents", async () => {
    respond = holdResponse();
    const first = submitTask("coder", "first");
    const second = submitTask("coder", "second");
    await flush();
    expect(calls).toHaveLength(1);
    expect((getTask(first) as { status: string }).status).toBe("running");
    expect((getTask(second) as { status: string }).status).toBe("queued");
    releaseHeld("done");
    await flush();
    expect(calls).toHaveLength(2);
    releaseHeld("done too");
    await flush();
    expect((getTask(second) as { status: string }).status).toBe("done");
    expect(calls.map((c) => c.text)).toEqual(["first", "second"]);
  });

  it("renews the lease while a task runs", async () => {
    vi.useFakeTimers();
    respond = holdResponse();
    const taskId = submitTask("coder", "long job");
    await vi.advanceTimersByTimeAsync(0);
    const before = (getTask(taskId) as { lease_expires_at: string }).lease_expires_at;
    // SQLite's datetime('now') reads the real clock, so count heartbeat writes
    // instead of comparing second-granularity timestamps.
    let heartbeats = 0;
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("heartbeat_at=datetime('now')")) heartbeats++;
      return prepare(sql);
    });
    try {
      await vi.advanceTimersByTimeAsync(90_000);
      expect(heartbeats).toBeGreaterThanOrEqual(2);
      expect((getTask(taskId) as { lease_owner: string }).lease_owner).toBeTruthy();
    } finally {
      vi.restoreAllMocks();
      releaseHeld("done");
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});

describe("retry classification", () => {
  it("isRetryableJobError matches transient network failures only", () => {
    expect(isRetryableJobError(new Error("fetch failed"))).toBe(true);
    expect(isRetryableJobError(new Error("ECONNREFUSED 127.0.0.1:11434"))).toBe(true);
    expect(isRetryableJobError(new Error("provider busy, overloaded"))).toBe(true);
    expect(isRetryableJobError(new Error("SyntaxError: unexpected token"))).toBe(false);
    expect(isRetryableJobError(new Error("Agent refused the task"))).toBe(false);
  });

  it("requeues once with backoff when attempts remain", async () => {
    const seenError: Error[] = [];
    const taskId = submitTask("coder", "flaky", {
      maxAttempts: 2,
      onError: (e) => seenError.push(e),
    });
    rejectNext = new Error("fetch failed");
    await flush();
    const queued = getTask(taskId) as { status: string; attempt: number; not_before: string };
    expect(queued.status).toBe("queued");
    expect(queued.attempt).toBe(1);
    expect(queued.not_before).toBeTruthy();
    // onError fires only when retries are exhausted.
    expect(seenError).toEqual([]);
  });

  it("gives up after the final attempt", async () => {
    const seenError: Error[] = [];
    const taskId = submitTask("coder", "doomed", {
      maxAttempts: 2,
      onError: (e) => seenError.push(e),
    });
    db.prepare(`UPDATE tasks SET attempt=2 WHERE id=?`).run(taskId);
    rejectNext = new Error("fetch failed");
    await flush();
    const failed = getTask(taskId) as { status: string; error: string };
    expect(failed.status).toBe("error");
    expect(failed.error).toContain("fetch failed");
    expect(seenError).toHaveLength(1);
  });

  it("never retries a non-transient failure", async () => {
    const taskId = submitTask("coder", "broken", { maxAttempts: 3 });
    rejectNext = new Error("invalid tool arguments");
    await flush();
    expect((getTask(taskId) as { status: string }).status).toBe("error");
    expect(calls).toHaveLength(1);
  });
});

describe("cancellation", () => {
  it("cancels a queued task immediately", async () => {
    respond = holdResponse();
    const running = submitTask("coder", "running one");
    const queued = submitTask("coder", "still queued");
    await flush();

    expect(cancelTask(queued)).toBe(true);
    expect((getTask(queued) as { status: string }).status).toBe("cancelled");

    // The running task keeps its slot; cancelling it aborts the signal.
    expect(cancelTask(running)).toBe(true);
    expect(calls[0].options.signal?.aborted).toBe(true);
    releaseHeld("late result");
    await flush();
    // A successful run after cancellation is still recorded as cancelled.
    const done = getTask(running) as { status: string; result: string | null };
    expect(done.status).toBe("cancelled");
    expect(done.result).toBe("late result");
  });

  it("records cancelled instead of retrying an aborted run", async () => {
    let rejectFirst!: (error: Error) => void;
    respond = (call) => {
      if (call.text === "abort me") {
        return new Promise<string>((_resolve, reject) => (rejectFirst = reject));
      }
      return Promise.resolve("ok");
    };
    const taskId = submitTask("coder", "abort me", { maxAttempts: 3 });
    await flush();
    cancelTask(taskId);
    rejectFirst(new Error("This operation was aborted"));
    await flush();
    const task = getTask(taskId) as { status: string; attempt: number };
    expect(task.status).toBe("cancelled");
    expect(task.attempt).toBeLessThan(3);
  });

  it("refuses to cancel a finished task", async () => {
    const taskId = submitTask("coder", "quick");
    await flush();
    expect((getTask(taskId) as { status: string }).status).toBe("done");
    expect(cancelTask(taskId)).toBe(false);
  });
});

describe("restart recovery", () => {
  it("requeues tasks left starting or running by a previous process", async () => {
    const staleRunning = submitTask("coder", "crashed mid-run");
    const fresh = submitTask("coder", "fresh work");
    await flush();
    // Simulate a crash: put a task back into a claimed state without a live owner.
    db.prepare(
      `UPDATE tasks SET status='running',lease_owner='agent-city-999999',heartbeat_at=NULL,
       lease_expires_at=datetime('now','-1 minute') WHERE id=?`
    ).run(staleRunning);

    startTaskWorker();
    // The worker's first pump is on a 50ms timer.
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    const recovered = getTask(staleRunning) as { status: string; attempt: number };
    expect(recovered.status).toBe("done");
    // The requeued crash survivor runs again rather than being lost.
    expect(calls.some((c) => c.taskId === staleRunning && c.text === "crashed mid-run")).toBe(true);
    expect((getTask(fresh) as { status: string }).status).toBe("done");
  });

  it("only starts its worker once per process", () => {
    expect(() => { startTaskWorker(); startTaskWorker(); }).not.toThrow();
    expect(db.prepare(`SELECT count(*) AS n FROM tasks WHERE status IN ('starting','running')`).get())
      .toMatchObject({ n: 0 });
  });
});

describe("interruption is not failure", () => {
  it("requeues a task the worker shut down under, without spending an attempt", async () => {
    // A backend that runs until the worker aborts it, the way the CLI backends do.
    respond = (call) => new Promise<string>((_resolve, reject) => {
      call.options.signal?.addEventListener("abort", () => reject(new Error("Task cancelled")), { once: true });
    });
    const taskId = submitTask("coder", "long deploy");
    await flush();
    expect((getTask(taskId) as { status: string; attempt: number })).toMatchObject({
      status: "running",
      attempt: 1,
    });

    // A restart aborts in-flight work; the task itself never errored.
    await stopTaskWorker();

    const interrupted = getTask(taskId) as { status: string; attempt: number; error: string | null };
    expect(interrupted.status).toBe("queued");
    expect(interrupted.error).toBeNull();
    expect(interrupted.attempt).toBe(0);

    // Restarting runs it again instead of leaving it for dead.
    respond = async () => "deployed";
    startTaskWorker();
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    expect(getTask(taskId)).toMatchObject({ status: "done", result: "deployed" });
  });

  it("recovers a lease held by a dead worker before it expires", async () => {
    const taskId = submitTask("coder", "orphaned by a fast restart");
    await flush();
    // A crash and an immediate restart: the lease is still live, its owner is not.
    db.prepare(
      `UPDATE tasks SET status='running',lease_owner='999999:dead',
       lease_expires_at=datetime('now','+3 minutes') WHERE id=?`
    ).run(taskId);

    await stopTaskWorker();
    startTaskWorker();
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    expect(getTask(taskId)).toMatchObject({ status: "done" });
  });
});

describe("lease renewal", () => {
  it("extends the lease of a row this worker owns", () => {
    const taskId = submitTask("coder", "long run");
    db.prepare(
      `UPDATE tasks SET status='running',lease_owner=?,heartbeat_at=datetime('now','-5 minutes'),
       lease_expires_at=datetime('now','-2 minutes') WHERE id=?`
    ).run(WORKER_ID, taskId);

    renewLease({ table: "tasks", id: taskId, leaseSeconds: 180, status: "running", heartbeat: true });

    // A renewal that misses its row is indistinguishable from a dead worker, so
    // the whole queue would treat live work as abandoned.
    const row = db.prepare(
      `SELECT lease_expires_at > datetime('now') AS live, heartbeat_at > datetime('now','-1 minute') AS beating
       FROM tasks WHERE id=?`
    ).get(taskId) as { live: number; beating: number };
    expect(row).toMatchObject({ live: 1, beating: 1 });
  });

  it("leaves a row owned by another worker alone", () => {
    const taskId = submitTask("coder", "someone else's run");
    db.prepare(
      `UPDATE tasks SET status='running',lease_owner='999999:other',
       lease_expires_at=datetime('now','-2 minutes') WHERE id=?`
    ).run(taskId);

    renewLease({ table: "tasks", id: taskId, leaseSeconds: 180, status: "running", heartbeat: true });

    expect(db.prepare(`SELECT lease_expires_at > datetime('now') AS live FROM tasks WHERE id=?`).get(taskId))
      .toMatchObject({ live: 0 });
  });
});
