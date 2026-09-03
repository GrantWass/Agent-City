import { describe, expect, it } from "vitest";
import { canFallbackToLocal, isFallbackWorthy, isNetworkError, isRetryableTaskError } from "../src/agents.js";
import { WallClockTimeoutError } from "../src/agent-runtime/errors.js";
import { isRetryableJobError } from "../src/jobs.js";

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

describe("canFallbackToLocal", () => {
  it("does not replace a stateful coding CLI run with a text-only model", () => {
    const timeout = new Error("Codex CLI task timed out after 45 minutes");
    expect(canFallbackToLocal("codex-cli", timeout)).toBe(false);
    expect(canFallbackToLocal("claude-code", timeout)).toBe(false);
    expect(canFallbackToLocal("deepseek", new Error("fetch failed"))).toBe(true);
  });
});

describe("isRetryableTaskError", () => {
  it("retries transient provider failures but not deterministic validation failures", () => {
    expect(isRetryableTaskError(new Error("provider overloaded"))).toBe(true);
    expect(isRetryableTaskError(new Error("rate limit exceeded"))).toBe(true);
    expect(isRetryableTaskError(new Error("validation command failed"))).toBe(false);
    expect(isRetryableTaskError(new Error("protected path changed"))).toBe(false);
  });
});

describe("wall-clock timeouts", () => {
  const timeout = new WallClockTimeoutError("OpenCode CLI task timed out after 45 minutes");

  it("does not retry a run that exhausted its own time limit", () => {
    // Retrying spends the same 45 minutes to arrive in the same place; three
    // attempts is over two hours of an agent going nowhere.
    expect(isRetryableJobError(timeout)).toBe(false);
    expect(isRetryableTaskError(timeout)).toBe(false);
  });

  it("still retries a connectivity timeout, which is transient", () => {
    expect(isRetryableJobError(new Error("connect ETIMEDOUT 1.2.3.4:443"))).toBe(true);
    expect(isRetryableTaskError(new Error("connect ETIMEDOUT 1.2.3.4:443"))).toBe(true);
  });

  it("keeps reading as a network error, so local fallback still applies", () => {
    expect(isNetworkError(timeout)).toBe(true);
    expect(canFallbackToLocal("deepseek", timeout)).toBe(true);
    expect(canFallbackToLocal("opencode", timeout)).toBe(false);
  });
});
