import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { db } from "../src/db.js";

const app = await createApp(false);
beforeAll(() => app.ready());
afterAll(() => app.close());

describe("read-only query routes", () => {
  it("lists every reachable table with columns, excluding telegram_state", async () => {
    const res = await app.inject({ method: "GET", url: "/read/tables" });
    expect(res.statusCode).toBe(200);
    const schema = res.json();
    expect(schema.agents).toContain("id");
    expect(schema.messages).toContain("content");
    expect(schema).not.toHaveProperty("telegram_state");
  });

  it("returns rows newest-first and respects the limit", async () => {
    db.prepare(`INSERT INTO todos (text) VALUES ('read-test a')`).run();
    db.prepare(`INSERT INTO todos (text) VALUES ('read-test b')`).run();
    const [a, b] = db
      .prepare(`SELECT id FROM todos WHERE text LIKE 'read-test%' ORDER BY id`)
      .all() as { id: number }[];
    const res = await app.inject({ method: "GET", url: "/read/rows?table=todos&limit=1" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.count).toBe(1);
    expect(body.records[0].id).toBe(b.id);
    const one = await app.inject({ method: "GET", url: `/read/rows?table=todos&id=${a.id}` });
    expect(one.json().records.map((r: { id: number }) => r.id)).toEqual([a.id]);
  });

  it("reads tables whose primary key is not an id column", async () => {
    db.prepare(
      `INSERT OR IGNORE INTO provider_state (provider, status, failure_reason) VALUES ('readtest', 'available', 'probe')`
    ).run();
    const res = await app.inject({ method: "GET", url: "/read/rows?table=provider_state&limit=100" });
    expect(res.statusCode).toBe(200);
    expect(res.json().records.map((r: { provider: string }) => r.provider)).toContain("readtest");
  });

  it("refuses tables outside the allowlist", async () => {
    for (const table of ["telegram_state", "sqlite_master", "exec_status; DROP TABLE todos"]) {
      const res = await app.inject({ method: "GET", url: `/read/rows?table=${encodeURIComponent(table)}` });
      expect(res.statusCode).toBe(400);
    }
    expect(db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_master'`).get()).toBeTruthy();
  });
});