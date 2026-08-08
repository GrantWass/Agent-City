import { describe, expect, it } from "vitest";
import {
  createAgent,
  deleteAgent,
  getAgent,
  hasCapability,
  listAgents,
  updateAgent,
} from "../src/roster.js";

describe("roster CRUD", () => {
  it("creates an agent with defaults and lists it", () => {
    const agent = createAgent({ id: "alpha", name: "Alpha", role: "tester" });
    expect(agent.id).toBe("alpha");
    expect(agent.enabled).toBe(true);
    expect(agent.mcpServerSpecs).toEqual([]);
    expect(listAgents().map((a) => a.id)).toContain("alpha");
  });

  it("rejects malformed and duplicate ids", () => {
    expect(() => createAgent({ id: "Bad Id" })).toThrow(/lowercase/);
    expect(() => createAgent({ id: "" })).toThrow(/lowercase/);
    expect(() => createAgent({ id: "alpha" })).toThrow(/already exists/);
  });

  it("patches only the fields provided", () => {
    createAgent({ id: "beta", name: "Beta", role: "original", model: "qwen3:8b" });
    const updated = updateAgent("beta", { role: "changed" })!;
    expect(updated.role).toBe("changed");
    expect(updated.name).toBe("Beta");
    expect(updated.model).toBe("qwen3:8b");
  });

  it("round-trips mcp server specs and capabilities through JSON columns", () => {
    createAgent({
      id: "gamma",
      mcpServerSpecs: [{ id: "fs", kind: "filesystem", dir: "/tmp/gamma" }],
      capabilities: ["todos", "bogus-capability"],
    });
    const agent = getAgent("gamma")!;
    expect(agent.mcpServerSpecs).toEqual([{ id: "fs", kind: "filesystem", dir: "/tmp/gamma" }]);
    // Unknown flags are dropped rather than trusted.
    expect(agent.capabilities).toEqual(["todos"]);
    expect(hasCapability(agent, "todos")).toBe(true);
    expect(hasCapability(agent, "toolsmith")).toBe(false);
  });

  it("disabling keeps the agent but hides it from the active roster", () => {
    createAgent({ id: "delta" });
    updateAgent("delta", { enabled: false });
    expect(getAgent("delta")!.enabled).toBe(false);
    expect(listAgents(false).map((a) => a.id)).not.toContain("delta");
    expect(listAgents().map((a) => a.id)).toContain("delta");
  });

  it("deletes an agent and reports unknown ids", () => {
    createAgent({ id: "epsilon" });
    expect(deleteAgent("epsilon")).toBe(true);
    expect(getAgent("epsilon")).toBeUndefined();
    expect(deleteAgent("epsilon")).toBe(false);
  });

  it("returns undefined when patching an agent that does not exist", () => {
    expect(updateAgent("ghost", { role: "x" })).toBeUndefined();
  });
});
