import { describe, expect, it } from "vitest";
import {
  MessageTier,
  TRUNCATION_MARKER,
  allocateBudget,
  classifyMessageAge,
  compressToTier,
  estimateTokens,
  getCompressionStrategy,
  getModelConfig,
  tierCap,
  trimToTokenBudget,
} from "../src/tokenizer.js";

describe("estimateTokens", () => {
  it("counts prose by words", () => {
    // Ten short words: the word estimate wins over the character floor.
    expect(estimateTokens("the quick brown fox jumps over the lazy dog now")).toBe(13);
  });

  it("does not under-count dense text", () => {
    // JSON has few whitespace-delimited "words" but many tokens; the word-only
    // estimate read this as a handful and would overfill the window.
    const json = JSON.stringify({ Amount: "0.4000199936", Unit: "USD", Service: "AWS" }).repeat(20);
    const words = json.trim().split(/\s+/).length;
    expect(estimateTokens(json)).toBeGreaterThan(words * 2);
    expect(estimateTokens(json)).toBe(Math.ceil(json.length / 4));
  });

  it("treats empty and blank text as free", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("   ")).toBe(1);
  });
});

describe("trimToTokenBudget", () => {
  it("leaves text that already fits alone", () => {
    const text = "short enough";
    expect(trimToTokenBudget(text, 100)).toBe(text);
  });

  it("cuts to the budget and marks the cut", () => {
    const text = "word ".repeat(500);
    const trimmed = trimToTokenBudget(text, 50);
    expect(trimmed).toContain(TRUNCATION_MARKER);
    expect(estimateTokens(trimmed)).toBeLessThanOrEqual(50);
  });

  it("preserves line structure instead of flattening to one line", () => {
    // The previous implementation split on whitespace and rejoined with spaces,
    // which turned code and tool output into a single unreadable line.
    const code = Array.from({ length: 200 }, (_, i) => `line ${i}\n  indented body`).join("\n");
    const trimmed = trimToTokenBudget(code, 60);
    expect(trimmed).toContain("\n");
    expect(trimmed.startsWith("line 0")).toBe(true);
  });

  it("returns nothing for a zero or negative budget", () => {
    expect(trimToTokenBudget("anything", 0)).toBe("");
    expect(trimToTokenBudget("anything", -5)).toBe("");
  });
});

describe("message tiers", () => {
  it("grades messages by how far back they are", () => {
    expect(classifyMessageAge(99, 100)).toBe(MessageTier.Recent);
    expect(classifyMessageAge(90, 100)).toBe(MessageTier.Medium);
    expect(classifyMessageAge(70, 100)).toBe(MessageTier.Old);
    expect(classifyMessageAge(10, 100)).toBe(MessageTier.Archived);
  });

  it("maps each tier to a strategy", () => {
    expect(getCompressionStrategy(MessageTier.Recent)).toBe("keep_verbatim");
    expect(getCompressionStrategy(MessageTier.Archived)).toBe("move_to_archive");
  });

  it("scales caps with the budget so large models aren't clipped to a local model's size", () => {
    const local = allocateBudget("qwen3:8b").conversationHistory;
    const cloud = allocateBudget("claude-code").conversationHistory;
    expect(tierCap(MessageTier.Medium, cloud)).toBeGreaterThan(tierCap(MessageTier.Medium, local));
    expect(tierCap(MessageTier.Old, local)).toBeLessThan(tierCap(MessageTier.Medium, local));
    expect(tierCap(MessageTier.Recent, local)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("compressToTier", () => {
  const budget = allocateBudget("qwen3:8b").conversationHistory;
  const long = "sentence with several words. ".repeat(400);

  it("keeps recent messages whole", () => {
    expect(compressToTier(long, MessageTier.Recent, budget)).toBe(long);
  });

  it("clips medium and old messages, old more aggressively", () => {
    const medium = compressToTier(long, MessageTier.Medium, budget)!;
    const old = compressToTier(long, MessageTier.Old, budget)!;
    expect(estimateTokens(medium)).toBeLessThan(estimateTokens(long));
    expect(estimateTokens(old)).toBeLessThan(estimateTokens(medium));
  });

  it("drops archived messages to the summary and recall", () => {
    expect(compressToTier(long, MessageTier.Archived, budget)).toBeNull();
  });

  it("leaves a short old message untouched — grading is a ceiling, not a target", () => {
    const short = "Done, the build passed.";
    expect(compressToTier(short, MessageTier.Old, budget)).toBe(short);
  });
});

describe("getModelConfig", () => {
  it("falls back to a small window for unknown models", () => {
    expect(getModelConfig("something-new").contextWindow).toBe(16384);
    expect(getModelConfig("claude-code").contextWindow).toBe(200000);
  });
});
