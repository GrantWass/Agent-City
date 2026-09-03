import { describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import {
  chatServers,
  createAgent,
  defaultAgentFor,
  deleteAgent,
  getAgent,
  hasCapability,
  listAgents,
  listCategories,
  updateAgent,
} from "../src/roster.js";

describe("shipped specialists", () => {
  it("includes a code reviewer with an explicit merge gate", () => {
    const reviewer = defaultAgentFor("code-review")!;
    expect(reviewer.modelBackend).toBe("opencode");
    expect(reviewer.systemPrompt).toMatch(/Merge only when the current task explicitly/);
    expect(reviewer.systemPrompt).toMatch(/Never use an admin bypass/);
    expect(reviewer.systemPrompt).toMatch(/Local validation is a required part of review/);
    expect(reviewer.systemPrompt).toMatch(/Record each exact command and outcome/);
    expect(reviewer.systemPrompt).toMatch(/explicitly authorizes conflict resolution/);
    expect(reviewer.systemPrompt).toMatch(/normal non-force push/);
    expect(reviewer.systemPrompt).toMatch(/remote head has not changed/);
  });
});

describe("roster CRUD", () => {
  it("creates an agent with defaults and lists it", () => {
    const agent = createAgent({ id: "alpha", name: "Alpha", role: "tester" });
    expect(agent.id).toBe("alpha");
    expect(agent.enabled).toBe(true);
    expect(agent.modelBackend).toBe("codex-cli");
    expect(agent.model).toBe("codex");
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

  it("rejects invalid backends and refuses to delete active agents", () => {
    expect(() => createAgent({ id: "bad-backend", modelBackend: "shell" })).toThrow(/Unknown model backend/);
    createAgent({ id: "busy" });
    db.prepare(
      `INSERT INTO tasks (agent_id,conversation_id,text,status) VALUES ('busy',1,'work','queued')`
    ).run();
    expect(() => deleteAgent("busy")).toThrow(/active tasks/);
    expect(getAgent("busy")).toBeTruthy();
  });
});

describe("categories", () => {
  it("stores and trims a category", () => {
    const agent = createAgent({ id: "cat-a", category: "  Coding  " });
    expect(agent.category).toBe("Coding");
  });

  it("defaults to ungrouped and lists distinct categories in use", () => {
    createAgent({ id: "cat-b" });
    createAgent({ id: "cat-c", category: "Personal" });
    expect(getAgent("cat-b")!.category).toBe("");
    const cats = listCategories();
    expect(cats).toContain("Coding");
    expect(cats).toContain("Personal");
    // Ungrouped agents contribute nothing, and there are no duplicates.
    expect(cats).toEqual([...new Set(cats)].sort());
  });

  it("can move an agent between categories and clear one", () => {
    createAgent({ id: "cat-d", category: "Coding" });
    expect(updateAgent("cat-d", { category: "Research" })!.category).toBe("Research");
    expect(updateAgent("cat-d", { category: "" })!.category).toBe("");
  });
});

describe("workspace file access", () => {
  it("grants scoped filesystem tools when a workspace is set", () => {
    createAgent({ id: "ws-a", workspaceDir: "/tmp/ws-a-test" });
    const ids = chatServers(getAgent("ws-a")!).map((s) => s.id);
    expect(ids).toContain("workspace-ws-a");
  });

  it("adds nothing when no workspace is set", () => {
    createAgent({ id: "ws-b" });
    expect(chatServers(getAgent("ws-b")!)).toEqual([]);
  });

  it("scopes the filesystem server to the workspace directory", () => {
    createAgent({ id: "ws-c", workspaceDir: "/tmp/ws-c-test" });
    const ws = chatServers(getAgent("ws-c")!).find((s) => s.id === "workspace-ws-c")!;
    expect(ws.args).toContain("/tmp/ws-c-test");
    // Codex gets the full workspace tool set.
    expect(ws.onlyTools).toEqual([
      "read_text_file",
      "write_file",
      "edit_file",
      "list_directory_with_sizes",
      "list_directory",
      "read_multiple_files",
      "search_files",
      "directory_tree",
      "get_file_info",
      "create_directory",
      "move_file",
    ]);
  });

  it("keeps explicitly attached servers alongside the workspace", () => {
    createAgent({
      id: "ws-d",
      workspaceDir: "/tmp/ws-d-test",
      mcpServerSpecs: [{ id: "canvas", kind: "node", script: "/tmp/canvas.js" }],
    });
    const ids = chatServers(getAgent("ws-d")!).map((s) => s.id);
    expect(ids).toEqual(["search-ws-d", "workspace-ws-d", "canvas"]);
  });

  it("gives each agent its own workspace server id", () => {
    createAgent({ id: "ws-e", workspaceDir: "/tmp/ws-e-test" });
    createAgent({ id: "ws-f", workspaceDir: "/tmp/ws-f-test" });
    const e = chatServers(getAgent("ws-e")!).find((s) => s.id === "workspace-ws-e")!;
    const f = chatServers(getAgent("ws-f")!).find((s) => s.id === "workspace-ws-f")!;
    // A shared id would let the MCP client cache serve one agent the other's
    // directory, which is a cross-agent read.
    expect(e.id).not.toBe(f.id);
    expect(e.args).toContain("/tmp/ws-e-test");
    expect(f.args).toContain("/tmp/ws-f-test");
  });
});

describe("workspace content search", () => {
  it("attaches a grep server scoped to the workspace", () => {
    createAgent({ id: "ws-g", workspaceDir: "/tmp/ws-g-test" });
    const search = chatServers(getAgent("ws-g")!).find((s) => s.id === "search-ws-g")!;
    expect(search).toBeTruthy();
    // The directory is passed as an argument, so one agent cannot grep another's.
    expect(search.args).toContain("/tmp/ws-g-test");
    expect(search.args.some((a) => a.endsWith("grep.js"))).toBe(true);
  });

  it("gives each agent its own search server, scoped to its own directory", () => {
    createAgent({ id: "ws-h", workspaceDir: "/tmp/ws-h-test" });
    createAgent({ id: "ws-i", workspaceDir: "/tmp/ws-i-test" });
    const h = chatServers(getAgent("ws-h")!).find((s) => s.id === "search-ws-h")!;
    const i = chatServers(getAgent("ws-i")!).find((s) => s.id === "search-ws-i")!;
    expect(h.args).toContain("/tmp/ws-h-test");
    expect(i.args).toContain("/tmp/ws-i-test");
  });

  it("adds no search server when there is no workspace", () => {
    createAgent({ id: "ws-j" });
    expect(chatServers(getAgent("ws-j")!)).toEqual([]);
  });
});
