import { describe, expect, it } from "vitest";
import { deepseekBackend } from "../src/backends/deepseek.js";
import { runCodexCli } from "../src/backends/codex-cli.js";
import { runClaudeCode } from "../src/backends/claude-code.js";

describe("test model policy", () => {
  it("forces agent execution toward Ollama", () => {
    expect(process.env.NODE_ENV).toBe("test");
    expect(process.env.AGENT_TEST_BACKEND).toBe("ollama");
    expect(process.env.DEEPSEEK_API_KEY).toBeUndefined();
  });

  it("refuses DeepSeek before making a request", async () => {
    await expect(deepseekBackend.chat([], "test", "deepseek-4-flash")).rejects.toThrow(
      "DeepSeek is disabled in tests"
    );
  });

  it("does not spawn coding CLIs unless a test explicitly opts in", async () => {
    await expect(runCodexCli("test", process.cwd())).rejects.toThrow(
      "Codex CLI execution is disabled in tests"
    );
    await expect(runClaudeCode("test", process.cwd())).rejects.toThrow(
      "Claude Code execution is disabled in tests"
    );
  });
});
