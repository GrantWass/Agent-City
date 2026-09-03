import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { buildDailyBriefing } from "../src/briefing.js";

beforeEach(() => {
  for (const table of ["daily_briefings", "routine_runs", "usage_events", "decisions", "approvals", "todos", "provider_state"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

describe("daily briefing", () => {
  it("includes runs, spending, and decisions that need attention", () => {
    db.prepare(`INSERT INTO routine_runs (agent_id,status,created_at) VALUES ('night-agent','done',datetime('now'))`).run();
    db.prepare(`INSERT INTO usage_events (agent_id,backend,model,cost_usd,input_tokens,output_tokens) VALUES ('night-agent','codex-cli','codex',1.25,100,50)`).run();
    db.prepare(`INSERT INTO decisions (title,context,decision,status) VALUES ('Choose release','context','decision','needs_review')`).run();
    const body = buildDailyBriefing().body;
    expect(body).toContain("Routines: 1 succeeded, 0 failed");
    expect(body).toContain("Spend: $1.25 · 150 tokens · 1 calls");
    expect(body).toContain("Decision #");
    expect(body).toContain("Choose release");
  });

  it("filters empty routine results", () => {
    db.prepare(`INSERT INTO routine_runs (agent_id,status,result,created_at) VALUES ('a','done','Nothing to report',datetime('now'))`).run();
    db.prepare(`INSERT INTO routine_runs (agent_id,status,result,created_at) VALUES ('b','done','Dispatched #14 to engineer',datetime('now'))`).run();
    db.prepare(`INSERT INTO routine_runs (agent_id,status,created_at) VALUES ('c','done',datetime('now'))`).run();
    const body = buildDailyBriefing().body;
    expect(body).toContain("Dispatched #14");
    expect(body).not.toContain("Nothing to report");
  });

  it("shows provider issues when degraded", () => {
    db.prepare(
      `INSERT INTO provider_state (provider,status,failure_reason,consecutive_failures,checked_at)
       VALUES ('opencode','degraded','exit code 1',3,datetime('now'))`
    ).run();
    db.prepare(`INSERT INTO usage_events (agent_id,backend,model,cost_usd,input_tokens,output_tokens) VALUES ('a','deepseek','deepseek-4-pro',0,0,0)`).run();
    const body = buildDailyBriefing().body;
    expect(body).toContain("Provider issues");
    expect(body).toContain("opencode");
    expect(body).toContain("exit code 1");
  });

  it("filters stale todos older than 7 days", () => {
    db.prepare(
      `INSERT INTO todos (text,assigned_agent_id,status,created_at,updated_at)
       VALUES ('old task','agent-a','open',datetime('now','-10 days'),datetime('now','-10 days'))`
    ).run();
    db.prepare(
      `INSERT INTO todos (text,assigned_agent_id,status,created_at,updated_at)
       VALUES ('fresh task','agent-a','open',datetime('now'),datetime('now'))`
    ).run();
    db.prepare(`INSERT INTO usage_events (agent_id,backend,model,cost_usd,input_tokens,output_tokens) VALUES ('a','deepseek','deepseek-4-pro',0,0,0)`).run();
    const body = buildDailyBriefing().body;
    expect(body).toContain("fresh task");
    expect(body).not.toContain("old task");
  });
});
