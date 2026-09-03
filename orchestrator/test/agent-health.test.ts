import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { agentHealthView } from "../src/agents.js";
import { livePrStatus } from "../src/github.js";

beforeAll(() => {
  db.prepare(
    `INSERT INTO agents (id, name, role, model_backend, model, enabled)
     VALUES ('healthy','Healthy','test','deepseek','deepseek-chat',1),
            ('quota-hit','Quota Hit','test','codex-cli','gpt-x',1)`
  ).run();
  // Force pre-existing state from the shared dev DB out of the picture.
  db.prepare(`DELETE FROM tasks WHERE agent_id IN ('healthy','quota-hit')`).run();
  db.prepare(`DELETE FROM usage_events WHERE agent_id IN ('healthy','quota-hit')`).run();
});

describe("agent_health view", () => {
  it("renders a clean agent with 24h activity and spend", () => {
    db.prepare(
      `INSERT INTO tasks (agent_id, conversation_id, text, status, result, created_at)
       VALUES ('healthy', 1, 'did fine', 'done', 'ok', datetime('now','-1 hour'))`
    ).run();
    db.prepare(
      `INSERT INTO usage_events (agent_id, backend, model, input_tokens, output_tokens, cost_usd, created_at)
       VALUES ('healthy', 'deepseek', 'deepseek-chat', 100, 50, 0.02, datetime('now','-30 minutes'))`
    ).run();
    const out = agentHealthView({ agentId: "healthy" });
    expect(out).toContain("healthy (Healthy) [deepseek::deepseek-chat]");
    expect(out).toContain("$0.02");
    expect(out).toContain("done 1");
    expect(out).toContain("last task #");
    expect(out).not.toContain("⚠");
  });

  it("flags a quota error from the last task so dispatch is data-driven", () => {
    db.prepare(
      `INSERT INTO tasks (agent_id, conversation_id, text, status, error, created_at)
       VALUES ('quota-hit', 1, 'big render', 'error',
               'You''ve hit your limit for Claude Code · resets 12am', datetime('now','-10 minutes'))`
    ).run();
    const out = agentHealthView({ agentId: "quota-hit" });
    expect(out).toContain("You've hit your limit");
    expect(out).toContain("error 1");
  });

  it("surfaces disabled agents rather than hiding them", () => {
    db.prepare(
      `UPDATE agents SET enabled=0 WHERE id='quota-hit'`
    ).run();
    const out = agentHealthView({ agentId: "quota-hit" });
    expect(out).toContain("DISABLED");
    db.prepare(`UPDATE agents SET enabled=1 WHERE id='quota-hit'`).run();
  });
});

describe("pr_status (live GitHub)", () => {
  it("returns an actionable error when gh cannot resolve the PR instead of throwing", async () => {
    const out = await livePrStatus("definitely-not-a-real-owner-x", 1);
    expect(out).toMatch(/^Error reading PR /);
  });
});