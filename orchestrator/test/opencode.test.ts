import { describe, expect, it } from "vitest";
import { openCodeProgressEvent, openCodeErrorMessage, parseOpenCodeEvents } from "../src/backends/opencode.js";

describe("parseOpenCodeEvents", () => {
  it("extracts the session, text, usage, and cost", () => {
    const output = [
      JSON.stringify({ type: "step_start", sessionID: "ses-123" }),
      JSON.stringify({ type: "text", sessionID: "ses-123", part: { text: "done" } }),
      JSON.stringify({
        type: "step_finish",
        sessionID: "ses-123",
        part: {
          cost: 0,
          tokens: { input: 10, output: 3, reasoning: 2, cache: { read: 4 } },
        },
      }),
    ].join("\n");

    expect(parseOpenCodeEvents(output)).toEqual({
      result: "done",
      sessionId: "ses-123",
      usage: { inputTokens: 14, outputTokens: 5, costUsd: 0 },
    });
  });
});

describe("openCodeProgressEvent", () => {
  it("records bounded command metadata and redacts credentials", () => {
    expect(openCodeProgressEvent({
      type: "tool_use",
      part: {
        id: "tool-1",
        tool: "bash",
        state: { status: "running", input: { command: "API_TOKEN=secret npm test" } },
      },
    })).toEqual({
      phase: "started",
      itemType: "command",
      itemId: "tool-1",
      tool: "bash",
      command: "API_TOKEN=[REDACTED] npm test",
      status: "running",
      error: undefined,
    });
  });
});

describe("openCodeErrorMessage", () => {
  it("extracts the last structured error instead of the raw stream", () => {
    const output = [
      JSON.stringify({ type: "step_start", sessionID: "ses-1" }),
      JSON.stringify({ type: "error", sessionID: "ses-1", error: { name: "APIError", data: { message: "Provider finish_reason: network_error" } } }),
    ].join("\n");
    expect(openCodeErrorMessage(output)).toBe("Provider finish_reason: network_error");
  });

  it("returns null when the stream carries no error event", () => {
    expect(openCodeErrorMessage(JSON.stringify({ type: "text", part: { text: "done" } }))).toBeNull();
  });
});
