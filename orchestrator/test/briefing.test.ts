import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { buildDailyBriefing } from "../src/briefing.js";

beforeEach(() => {
  for (const table of ["daily_briefings", "routine_runs", "usage_events", "decisions", "approvals"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

describe("daily briefing", () => {
  it("includes runs, spending, and decisions that need attention", () => {
    db.prepare(`INSERT INTO routine_runs (agent_id,status,created_at) VALUES ('night-agent','done',datetime('now'))`).run();
    db.prepare(`INSERT INTO usage_events (agent_id,backend,model,cost_usd,input_tokens,output_tokens) VALUES ('night-agent','codex-cli','codex',1.25,100,50)`).run();
    db.prepare(`INSERT INTO decisions (title,context,decision,status) VALUES ('Choose release','context','decision','needs_review')`).run();
    const body = buildDailyBriefing().body;
    expect(body).toContain("What ran: 1");
    expect(body).toContain("Spend: $1.25 · 150 tokens · 1 calls");
    expect(body).toContain("Decision #");
    expect(body).toContain("Choose release");
  });
});
