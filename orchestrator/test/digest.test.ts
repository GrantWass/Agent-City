import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { buildDigest, summarizeResult } from "../src/digest.js";

function seedAgent(id: string) {
  db.prepare(`INSERT OR IGNORE INTO agents (id, name) VALUES (?, ?)`).run(id, id);
}

beforeEach(() => {
  for (const table of ["tasks", "todos", "approvals", "usage_events", "routines", "discovered_prs"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

describe("buildDigest", () => {
  it("reports a quiet window as quiet", () => {
    const digest = buildDigest(24);
    expect(digest.quiet).toBe(true);
    expect(digest.tasks.done).toBe(0);
  });

  it("counts tasks by outcome and lists the failures", () => {
    db.prepare(
      `INSERT INTO tasks (agent_id, text, status) VALUES ('coder', 'ok job', 'done')`
    ).run();
    db.prepare(
      `INSERT INTO tasks (agent_id, text, status, error) VALUES ('coder', 'bad job', 'error', 'boom')`
    ).run();

    const digest = buildDigest(24);
    expect(digest.tasks).toMatchObject({ done: 1, failed: 1 });
    expect(digest.failures).toHaveLength(1);
    expect(digest.failures[0].error).toBe("boom");
    expect(digest.quiet).toBe(false);
  });

  it("separates unanswered approvals from refusals", () => {
    db.prepare(
      `INSERT INTO approvals (agent_id, tool_name, arguments, status)
       VALUES ('coder', 'write_file', '{}', 'timed_out'),
              ('coder', 'delete_file', '{}', 'denied'),
              ('coder', 'edit_file', '{}', 'approved')`
    ).run();

    const digest = buildDigest(24);
    // Approved calls aren't blockers and don't belong in the morning read.
    expect(digest.blocked.map((b) => b.status).sort()).toEqual(["denied", "timed_out"]);
  });

  it("shows what the backlog gained and lost", () => {
    db.prepare(`INSERT INTO todos (text, status) VALUES ('new thing', 'open')`).run();
    db.prepare(
      `INSERT INTO todos (text, status, done_at) VALUES ('old thing', 'done', datetime('now'))`
    ).run();

    const digest = buildDigest(24);
    expect(digest.todos.added.map((t) => t.text)).toContain("new thing");
    expect(digest.todos.completed.map((t) => t.text)).toEqual(["old thing"]);
    expect(digest.todos.openCount).toBe(1);
  });

  it("lists an item raised and finished in the same window only once", () => {
    db.prepare(
      `INSERT INTO todos (text, status, done_at) VALUES ('quick one', 'done', datetime('now'))`
    ).run();

    const digest = buildDigest(24);
    expect(digest.todos.completed.map((t) => t.text)).toEqual(["quick one"]);
    expect(digest.todos.added).toEqual([]);
  });

  it("reads done_at whether it was stored as ISO or SQLite time", () => {
    db.prepare(`INSERT INTO todos (text, status, done_at) VALUES ('legacy', 'done', ?)`).run(
      new Date().toISOString()
    );
    expect(buildDigest(24).todos.completed.map((t) => t.text)).toEqual(["legacy"]);
  });

  it("excludes anything older than the window", () => {
    db.prepare(
      `INSERT INTO tasks (agent_id, text, status, created_at)
       VALUES ('coder', 'ancient', 'done', datetime('now', '-3 days'))`
    ).run();
    expect(buildDigest(24).tasks.done).toBe(0);
    expect(buildDigest(24 * 7).tasks.done).toBe(1);
  });

  it("totals spend over the window", () => {
    seedAgent("coder");
    db.prepare(
      `INSERT INTO usage_events (agent_id, backend, model, input_tokens, output_tokens, cost_usd)
       VALUES ('coder', 'deepseek', 'deepseek-4-flash', 1000, 500, 0.02)`
    ).run();

    const digest = buildDigest(24);
    expect(digest.cost).toMatchObject({ tokens: 1500, calls: 1 });
    expect(digest.cost.costUsd).toBeCloseTo(0.02);
  });

  it("includes routines that ran, with their status", () => {
    seedAgent("orchestrator");
    db.prepare(
      `INSERT INTO routines (id, agent_id, title, prompt, last_run_at, last_status, last_result)
       VALUES ('checkin', 'orchestrator', 'Morning check-in', 'go', datetime('now'), 'done', 'All clear')`
    ).run();

    const digest = buildDigest(24);
    expect(digest.routines).toHaveLength(1);
    expect(digest.routines[0]).toMatchObject({ last_status: "done", last_result: "All clear" });
  });

  it("summarises a fenced-diff result instead of printing a dangling code fence", () => {
    // A routine result is the agent's last message, and implementers open with a
    // diff. The digest used to slice mid-fence and show no news at all.
    const raw = [
      "```diff",
      "diff --git a/x.py b/x.py",
      "@@",
      "-  bad",
      "+  good",
      "```",
      "",
      "Fixed the NO-side Kelly denominator.",
      "",
      "Opened https://github.com/GrantWass/KalshiQuant/pull/1",
    ].join("\n");

    expect(summarizeResult(raw)).toBe(
      "Fixed the NO-side Kelly denominator. — https://github.com/GrantWass/KalshiQuant/pull/1"
    );
  });

  it("leaves a plain result alone and passes null through", () => {
    expect(summarizeResult("All clear")).toBe("All clear");
    expect(summarizeResult(null)).toBeNull();
  });
});
