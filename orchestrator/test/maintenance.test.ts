import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { runMaintenance } from "../src/maintenance.js";

beforeEach(() => {
  db.prepare(`DELETE FROM tasks`).run();
  db.prepare(`DELETE FROM approvals`).run();
});

describe("maintenance", () => {
  it("removes old terminal work but preserves queued and referenced tasks", () => {
    const old = db.prepare(
      `INSERT INTO tasks (agent_id,conversation_id,text,status,finished_at)
       VALUES ('a',1,'old','done',datetime('now','-200 days'))`
    ).run();
    db.prepare(
      `INSERT INTO tasks (agent_id,conversation_id,text,status,created_at)
       VALUES ('a',1,'queued','queued',datetime('now','-200 days'))`
    ).run();

    expect(runMaintenance().tasks).toBe(1);
    expect(db.prepare(`SELECT id FROM tasks WHERE id=?`).get(old.lastInsertRowid)).toBeUndefined();
    expect(db.prepare(`SELECT text FROM tasks`).all()).toMatchObject([{ text: "queued" }]);
  });
});
