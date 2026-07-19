import { describe, expect, it } from "vitest";
import { isFallbackWorthy, isNetworkError } from "../src/agents.js";

describe("isNetworkError", () => {
  it("recognizes connectivity failures", () => {
    expect(isNetworkError(new Error("fetch failed"))).toBe(true);
    expect(isNetworkError(new Error("getaddrinfo ENOTFOUND api.deepseek.com"))).toBe(true);
    expect(isNetworkError(new Error("connect ECONNREFUSED 127.0.0.1:9"))).toBe(true);
    expect(isNetworkError(new Error("Claude Code task timed out after 10 minutes"))).toBe(true);
    expect(isNetworkError(new Error("socket hang up"))).toBe(true);
  });

  it("does not flag application-level errors", () => {
    expect(isNetworkError(new Error("DEEPSEEK_API_KEY is not set"))).toBe(false);
    expect(isNetworkError(new Error("DeepSeek request failed: 401 unauthorized"))).toBe(false);
    expect(isNetworkError(new Error("Unknown agent: bogus"))).toBe(false);
    expect(isNetworkError(new Error("Tool not available to this agent: write_file"))).toBe(false);
  });
});

describe("isFallbackWorthy", () => {
  it("falls back on missing cloud API keys as well as network errors", () => {
    expect(isFallbackWorthy(new Error("DEEPSEEK_API_KEY is not set"))).toBe(true);
    expect(isFallbackWorthy(new Error("fetch failed"))).toBe(true);
    expect(isFallbackWorthy(new Error("DeepSeek request failed: 401 unauthorized"))).toBe(false);
    expect(isFallbackWorthy(new Error("Unknown agent: bogus"))).toBe(false);
  });
});
