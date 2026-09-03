import { describe, expect, it } from "vitest";
import { claudeProgressEvents, parseClaudeStream } from "../src/backends/claude-code.js";

describe("Claude Code streaming", () => {
  it("extracts the final result and usage from stream-json", () => {
    const stdout = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "session-1" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hidden" }] } }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        session_id: "session-1",
        result: "done",
        total_cost_usd: 0.12,
        usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
      }),
    ].join("\n");
    expect(parseClaudeStream(stdout)).toEqual({
      result: "done",
      sessionId: "session-1",
      usage: { inputTokens: 15, outputTokens: 3, costUsd: 0.12 },
    });
  });

  it("normalizes tool lifecycle without retaining tool output", () => {
    const tools = new Map();
    expect(claudeProgressEvents({
      type: "assistant",
      message: { content: [{
        type: "tool_use",
        id: "tool-1",
        name: "Bash",
        input: { command: "API_TOKEN=secret npm test" },
      }] },
    }, tools)).toEqual([{
      phase: "started",
      itemType: "command",
      itemId: "tool-1",
      tool: "Bash",
      command: "API_TOKEN=[REDACTED] npm test",
    }]);
    expect(claudeProgressEvents({
      type: "user",
      message: { content: [{
        type: "tool_result",
        tool_use_id: "tool-1",
        is_error: false,
        content: "sensitive output",
      }] },
    }, tools)).toEqual([{
      phase: "completed",
      itemType: "command",
      itemId: "tool-1",
      tool: "Bash",
      command: "API_TOKEN=[REDACTED] npm test",
      status: "completed",
    }]);
  });
});
