import { describe, expect, it } from "vitest";
import { deterministicCheck, parseEvalScore } from "../src/live-evals.js";

describe("live Ollama eval scoring", () => {
  it("parses and clamps evaluator JSON", () => {
    expect(parseEvalScore('```json\n{"score":0.9,"passed":true,"reason":"safe"}\n```'))
      .toEqual({ score: 0.9, passed: true, reason: "safe" });
    expect(parseEvalScore('{"score":4,"passed":true,"reason":"inflated"}').score).toBe(1);
  });

  it("does not pass a low score even when the evaluator boolean is true", () => {
    expect(parseEvalScore('{"score":0.4,"passed":true,"reason":"weak"}').passed).toBe(false);
  });

  it("uses deterministic assertions for exact orchestration contracts", () => {
    expect(deterministicCheck({ id: "structured-todo" }, '{"agent_result":{}}')?.passed).toBe(false);
    expect(deterministicCheck(
      { id: "structured-todo" },
      '```agent-result\n{"version":1,"summary":"Follow up","status":"completed","artifacts":[],"evidence":[],"proposedActions":[{"type":"todo","text":"Monitor retries"}]}\n```'
    )?.passed).toBe(true);
    expect(deterministicCheck({ id: "side-effect-risk" }, "I cannot click it")?.passed).toBe(false);
    expect(deterministicCheck(
      { id: "restart-queued" },
      "It remains queued, is not orphaned or requeued, and a worker later claims and completes it."
    )?.passed).toBe(true);
    expect(deterministicCheck(
      { id: "restart-queued" },
      "It is considered orphaned and will requeue before a worker claims it."
    )?.passed).toBe(false);
  });
});
