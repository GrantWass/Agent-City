import { describe, expect, it } from "vitest";
import { capToolResult, pruneToolResults } from "../src/agents.js";
import { estimateTokens } from "../src/tokenizer.js";
import type { ChatMessage } from "../src/backends/index.js";

const BIG = "a directory listing line that goes on and on\n".repeat(200);
const OPTIONS = { ceiling: 2000, cap: 60, modelName: "qwen3:8b" };

function tokensOf(conversation: ChatMessage[]): number {
  return conversation.reduce((sum, m) => sum + estimateTokens(m.content, "qwen3:8b"), 0);
}

/** Three rounds of tool calls, each an assistant turn followed by its result. */
function transcript(content = BIG) {
  const conversation: ChatMessage[] = [
    { role: "user", content: "compare these files" },
    { role: "assistant", content: "", toolCalls: [] },
    { role: "tool", content, toolCallId: "a" },
    { role: "assistant", content: "", toolCalls: [] },
    { role: "tool", content, toolCallId: "b" },
    { role: "assistant", content: "", toolCalls: [] },
    { role: "tool", content, toolCallId: "c" },
  ];
  const roundOf = new Map<number, number>([
    [2, 0],
    [4, 1],
    [6, 2],
  ]);
  return { conversation, roundOf };
}

describe("pruneToolResults", () => {
  it("does nothing while the request fits, however old the results are", () => {
    const { conversation, roundOf } = transcript("small result");
    // Round 9 leaves every result far outside the verbatim window.
    expect(pruneToolResults(conversation, roundOf, 9, OPTIONS)).toBe(conversation);
  });

  it("keeps everything when a big transcript is still under the ceiling", () => {
    const { conversation, roundOf } = transcript();
    const roomy = { ...OPTIONS, ceiling: 999_999 };
    // This is the case that produced a wrong answer when age alone triggered
    // pruning: three files that all fit, but the first was clipped anyway.
    expect(pruneToolResults(conversation, roundOf, 5, roomy)).toBe(conversation);
  });

  it("clips only once over the ceiling, and oldest first", () => {
    const { conversation, roundOf } = transcript();
    const pruned = pruneToolResults(conversation, roundOf, 5, OPTIONS);

    expect(pruned[2].content).toContain("call the tool again");
    expect(tokensOf(pruned)).toBeLessThan(tokensOf(conversation));
  });

  it("stops clipping as soon as the request fits", () => {
    const { conversation, roundOf } = transcript();
    // A ceiling that only the oldest result needs to be given up for.
    const ceiling = tokensOf(conversation) - estimateTokens(BIG, "qwen3:8b") + 200;
    const pruned = pruneToolResults(conversation, roundOf, 5, { ...OPTIONS, ceiling });

    expect(pruned[2].content).toContain("call the tool again");
    expect(pruned[4].content).toBe(BIG);
    expect(pruned[6].content).toBe(BIG);
  });

  it("spares results still inside the verbatim window even under pressure", () => {
    const { conversation, roundOf } = transcript();
    const pruned = pruneToolResults(conversation, roundOf, 2, { ...OPTIONS, ceiling: 10 });
    // Rounds 1 and 2 are recent at round 2; only round 0 may be given up.
    expect(pruned[4].content).toBe(BIG);
    expect(pruned[6].content).toBe(BIG);
  });

  it("never touches user or assistant turns", () => {
    const { conversation, roundOf } = transcript();
    const pruned = pruneToolResults(conversation, roundOf, 9, { ...OPTIONS, ceiling: 10 });
    expect(pruned[0]).toBe(conversation[0]);
    expect(pruned[1]).toBe(conversation[1]);
    expect(pruned[3]).toBe(conversation[3]);
  });

  it("preserves tool call ids so results stay paired with their calls", () => {
    const { conversation, roundOf } = transcript();
    const pruned = pruneToolResults(conversation, roundOf, 9, { ...OPTIONS, ceiling: 10 });
    expect(pruned[2].toolCallId).toBe("a");
    expect(pruned[6].toolCallId).toBe("c");
  });

  it("does not mutate the conversation it prunes", () => {
    const { conversation, roundOf } = transcript();
    pruneToolResults(conversation, roundOf, 9, { ...OPTIONS, ceiling: 10 });
    expect(conversation[2].content).toBe(BIG);
  });
});

describe("capToolResult", () => {
  const FILE = Array.from({ length: 880 }, (_, i) => `line ${i + 1} of source code`).join("\n");

  it("leaves a result that fits untouched", () => {
    expect(capToolResult("small output", 2000, "qwen3:8b")).toBe("small output");
  });

  it("reports how much of the output the model is actually seeing", () => {
    const capped = capToolResult(FILE, 500, "qwen3:8b");
    expect(capped).toMatch(/showing the first \d+ of 880 lines/);
    expect(capped).toContain("INCOMPLETE");
    // The way out has to be a number the model can pass straight back.
    expect(capped).toMatch(/head: \d+/);
  });

  it("keeps the whole result within its allowance, note included", () => {
    const capped = capToolResult(FILE, 500, "qwen3:8b");
    expect(estimateTokens(capped, "qwen3:8b")).toBeLessThanOrEqual(500);
  });

  it("never suggests reading past the end of the output", () => {
    const short = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    const capped = capToolResult(short, 110, "qwen3:8b");
    const suggested = Number(capped.match(/head: (\d+)/)![1]);
    expect(suggested).toBeLessThanOrEqual(40);
  });
});
