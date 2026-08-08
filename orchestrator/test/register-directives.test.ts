import { describe, expect, it } from "vitest";
import { parseRegisterDirectives, parseTodoDirectives } from "../src/agents.js";

describe("parseRegisterDirectives", () => {
  it("extracts a single directive on its own line", () => {
    const reply = "Tool built and tested.\nREGISTER_TOOL: word-count.js coursework";
    expect(parseRegisterDirectives(reply)).toEqual([
      { filename: "word-count.js", agentId: "coursework" },
    ]);
  });

  it("extracts multiple directives", () => {
    const reply = "Done.\nREGISTER_TOOL: a.js orchestrator\nsome text\nREGISTER_TOOL: b.js coder\n";
    expect(parseRegisterDirectives(reply)).toEqual([
      { filename: "a.js", agentId: "orchestrator" },
      { filename: "b.js", agentId: "coder" },
    ]);
  });

  it("ignores inline mentions that are not directives", () => {
    const reply = "You could use REGISTER_TOOL: x.js orchestrator if you want.";
    expect(parseRegisterDirectives(reply)).toEqual([]);
  });

  it("returns empty for replies without directives", () => {
    expect(parseRegisterDirectives("Nothing to register here.")).toEqual([]);
  });
});

describe("parseTodoDirectives", () => {
  it("extracts todo lines and trims them", () => {
    const reply = "Fixed the bug.\nTODO:   add a regression test  \nTODO: update the README";
    expect(parseTodoDirectives(reply)).toEqual([
      "add a regression test",
      "update the README",
    ]);
  });

  it("ignores inline mentions and unrelated replies", () => {
    expect(parseTodoDirectives("I left a TODO: comment in the file.")).toEqual([]);
    expect(parseTodoDirectives("All done.")).toEqual([]);
  });
});
