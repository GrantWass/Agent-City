import { describe, expect, it } from "vitest";
import { parseRegisterDirectives } from "../src/agents.js";

describe("parseRegisterDirectives", () => {
  it("extracts a single directive on its own line", () => {
    const reply = "Tool built and tested.\nREGISTER_TOOL: word-count.js scribe";
    expect(parseRegisterDirectives(reply)).toEqual([
      { filename: "word-count.js", agentId: "scribe" },
    ]);
  });

  it("extracts multiple directives", () => {
    const reply =
      "Done.\nREGISTER_TOOL: a.js mayor\nsome text\nREGISTER_TOOL: b.js librarian\n";
    expect(parseRegisterDirectives(reply)).toEqual([
      { filename: "a.js", agentId: "mayor" },
      { filename: "b.js", agentId: "librarian" },
    ]);
  });

  it("ignores inline mentions that are not directives", () => {
    const reply = "You could use REGISTER_TOOL: x.js mayor if you want.";
    expect(parseRegisterDirectives(reply)).toEqual([]);
  });

  it("returns empty for replies without directives", () => {
    expect(parseRegisterDirectives("Nothing to register here.")).toEqual([]);
  });
});
