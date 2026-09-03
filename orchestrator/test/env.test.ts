import { describe, expect, it } from "vitest";
import { env, envSchema } from "../src/env.js";

describe("environment validation", () => {
  it("applies documented defaults without any configuration", () => {
    expect(env.PORT).toBe(3001);
    expect(env.HOST).toBe("127.0.0.1");
    expect(env.OLLAMA_NUM_CTX).toBe(16384);
    expect(env.MAX_CLOUD_CONCURRENCY).toBeGreaterThanOrEqual(1);
    expect(env.DEEPSEEK_BASE_URL).toMatch(/^https?:\/\//);
  });

  it("rejects short API tokens", () => {
    expect(envSchema.safeParse({ API_TOKEN: "guessable" }).success).toBe(false);
  });

  it("requires authentication when listening beyond loopback", () => {
    expect(envSchema.safeParse({ HOST: "0.0.0.0" }).success).toBe(false);
    expect(envSchema.safeParse({ HOST: "0.0.0.0", API_TOKEN: "x".repeat(24) }).success).toBe(true);
  });

  it("reflects the test harness's Ollama override", () => {
    // setup.ts pins this before any module loads; env must see it.
    expect(env.OLLAMA_HOST).toBe(process.env.OLLAMA_HOST);
    expect(env.OLLAMA_HOST).toMatch(/^http/);
  });

  it("coerces numeric strings instead of letting NaN through", () => {
    const result = envSchema.safeParse({ PORT: "3002", OLLAMA_NUM_CTX: "8192" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.PORT).toBe(3002);
      expect(result.data.OLLAMA_NUM_CTX).toBe(8192);
    }
  });

  it("rejects garbage values with a named field", () => {
    const result = envSchema.safeParse({ PORT: "not-a-port" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toContain("PORT");
    }
  });

  it("rejects a malformed URL rather than failing hours later at fetch time", () => {
    const result = envSchema.safeParse({ OLLAMA_HOST: "not a url" });
    expect(result.success).toBe(false);
  });
});
