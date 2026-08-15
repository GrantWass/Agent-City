import { describe, expect, it } from "vitest";
import { parseCodexEvents } from "../src/backends/codex-cli.js";

describe("parseCodexEvents", () => {
  it("extracts the session, final response, and token usage", () => {
    const output = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-123" }),
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", text: "no" } }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 },
      }),
    ].join("\n");

    expect(parseCodexEvents(output)).toEqual({
      result: "done",
      sessionId: "thread-123",
      usage: { inputTokens: 14, outputTokens: 3 },
    });
  });

  it("ignores non-json diagnostic lines", () => {
    expect(
      parseCodexEvents(
        `warning\n${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } })}`
      ).result
    ).toBe("ok");
  });
});
