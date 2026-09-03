import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { recordUsage, summarizeUsage } from "../src/usage.js";

beforeEach(() => {
  db.prepare(`DELETE FROM usage_events`).run();
});

describe("recordUsage", () => {
  it("stores a call and rolls it up per agent", () => {
    recordUsage({
      agentId: "a",
      backend: "ollama",
      model: "qwen3:8b",
      inputTokens: 100,
      outputTokens: 50,
    });
    const summary = summarizeUsage(30);
    expect(summary.totals.calls).toBe(1);
    expect(summary.totals.inputTokens).toBe(100);
    expect(summary.totals.outputTokens).toBe(50);
    expect(summary.byAgent[0].agent_id).toBe("a");
  });

  it("treats local models as free", () => {
    recordUsage({
      agentId: "a",
      backend: "ollama",
      model: "qwen3:8b",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(summarizeUsage().totals.costUsd).toBe(0);
  });

  it("prices known cloud models from the tokens reported", () => {
    recordUsage({
      agentId: "a",
      backend: "deepseek",
      model: "deepseek-v4-flash",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    // 0.27 in + 1.10 out per million.
    expect(summarizeUsage().totals.costUsd).toBeCloseTo(1.37, 6);
  });

  it("prefers a backend-reported cost over the price table", () => {
    recordUsage({
      agentId: "a",
      backend: "claude-code",
      model: "claude-code",
      inputTokens: 500,
      outputTokens: 100,
      costUsd: 0.042,
    });
    expect(summarizeUsage().totals.costUsd).toBeCloseTo(0.042, 6);
  });

  it("charges nothing for models it has no price for", () => {
    recordUsage({
      agentId: "a",
      backend: "deepseek",
      model: "some-unlisted-model",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(summarizeUsage().totals.costUsd).toBe(0);
  });

  it("ignores empty calls rather than writing noise rows", () => {
    recordUsage({ agentId: "a", backend: "ollama", model: "m", inputTokens: 0, outputTokens: 0 });
    expect(summarizeUsage().totals.calls).toBe(0);
  });
});

describe("summarizeUsage", () => {
  it("groups by agent and orders the most expensive first", () => {
    recordUsage({
      agentId: "cheap",
      backend: "deepseek",
      model: "deepseek-v4-flash",
      inputTokens: 1000,
      outputTokens: 10,
    });
    recordUsage({
      agentId: "pricey",
      backend: "claude-code",
      model: "claude-code",
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 5,
    });
    const summary = summarizeUsage();
    expect(summary.byAgent.map((r) => r.agent_id)).toEqual(["pricey", "cheap"]);
    expect(summary.byAgent[0].cost_usd).toBeCloseTo(5, 6);
  });

  it("groups by model and by day", () => {
    recordUsage({ agentId: "a", backend: "ollama", model: "qwen3:8b", inputTokens: 5, outputTokens: 5 });
    recordUsage({ agentId: "b", backend: "ollama", model: "qwen3:8b", inputTokens: 5, outputTokens: 5 });
    const summary = summarizeUsage();
    expect(summary.byModel).toHaveLength(1);
    expect(summary.byModel[0].calls).toBe(2);
    expect(summary.daily).toHaveLength(1);
    expect(summary.daily[0].tokens).toBe(20);
  });

  it("excludes events outside the window", () => {
    recordUsage({ agentId: "a", backend: "ollama", model: "m", inputTokens: 5, outputTokens: 5 });
    db.prepare(`UPDATE usage_events SET created_at = datetime('now', '-40 days')`).run();
    expect(summarizeUsage(30).totals.calls).toBe(0);
    expect(summarizeUsage(60).totals.calls).toBe(1);
  });
});
