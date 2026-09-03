import { describe, expect, it } from "vitest";
import { codexProgressEvent, parseCodexEvents } from "../src/backends/codex-cli.js";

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

describe("codexProgressEvent", () => {
  it("records bounded command lifecycle metadata and redacts credentials", () => {
    expect(codexProgressEvent({
      type: "item.completed",
      item: {
        id: "cmd-1",
        type: "command_execution",
        command: "API_TOKEN=secret curl -H 'Authorization: Bearer abc.def' example.test",
        status: "completed",
        exit_code: 0,
      },
    })).toEqual({
      phase: "completed",
      itemType: "command",
      itemId: "cmd-1",
      command: "API_TOKEN=[REDACTED] curl -H 'Authorization: Bearer [REDACTED]' example.test",
      status: "completed",
      exitCode: 0,
    });
  });

  it("never persists reasoning, agent messages, or command output", () => {
    expect(codexProgressEvent({ type: "item.completed", item: { type: "reasoning", text: "hidden" } })).toBeNull();
    expect(codexProgressEvent({ type: "item.completed", item: { type: "agent_message", text: "answer" } })).toBeNull();
    expect(codexProgressEvent({
      type: "item.completed",
      item: { type: "command_execution", command: "npm test", text: "sensitive output" },
    })).not.toHaveProperty("text");
  });
});
