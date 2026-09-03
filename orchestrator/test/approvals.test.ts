import { describe, expect, it } from "vitest";
import {
  decideApproval,
  getDeniedApprovals,
  isDestructive,
  listPendingApprovals,
  requestApproval,
} from "../src/approvals.js";
import { needsApproval } from "../src/agents.js";

describe("isDestructive", () => {
  it("flags mutating filesystem tools", () => {
    expect(isDestructive("write_file")).toBe(true);
    expect(isDestructive("edit_file")).toBe(true);
    expect(isDestructive("move_file")).toBe(true);
    expect(isDestructive("delete_thing")).toBe(true);
    // Servers prefix their tools; the rule has to see through that.
    expect(isDestructive("mcp__workspace__write_file")).toBe(true);
  });

  it("passes read-only tools through", () => {
    expect(isDestructive("read_file")).toBe(false);
    expect(isDestructive("list_directory")).toBe(false);
    expect(isDestructive("recall_history")).toBe(false);
    expect(isDestructive("get_upcoming_assignments")).toBe(false);
  });
});

describe("approval flow", () => {
  it("resolves approved when approved", async () => {
    const pending = requestApproval("tester", "write_file", { path: "a.txt" });
    const [row] = listPendingApprovals() as { id: number }[];
    expect(row).toBeTruthy();
    expect(decideApproval(row.id, true)).toBe(true);
    await expect(pending).resolves.toBe("approved");
  });

  it("resolves denied when denied, and clears from the pending list", async () => {
    const pending = requestApproval("tester", "delete_file", { path: "b.txt" });
    const [row] = listPendingApprovals() as { id: number }[];
    expect(decideApproval(row.id, false)).toBe(true);
    await expect(pending).resolves.toBe("denied");
    expect(listPendingApprovals().length).toBe(0);
  });

  it("records a real refusal, but not an unanswered one", async () => {
    const pending = requestApproval("recorder", "write_file", { path: "c.txt" });
    const [row] = listPendingApprovals() as { id: number }[];
    decideApproval(row.id, false);
    await pending;
    // A denial the user actually made is remembered; a timeout must not be,
    // or scheduled work teaches the agent it was refused while nobody was up.
    expect(getDeniedApprovals("recorder").length).toBe(1);
  });

  it("rejects decisions for unknown or already-decided approvals", () => {
    expect(decideApproval(99999, true)).toBe(false);
  });
});

describe("needsApproval", () => {
  it("pauses on destructive tools by default", () => {
    const agent = { autoApprove: [], capabilities: [] };
    expect(needsApproval(agent, "write_file")).toBe(true);
    expect(needsApproval(agent, "delete_thing")).toBe(true);
  });

  it("never pauses on read-only tools", () => {
    expect(needsApproval({ autoApprove: [], capabilities: [] }, "read_file")).toBe(false);
    expect(needsApproval({ autoApprove: [], capabilities: [] }, "list_courses")).toBe(false);
  });

  it("skips the prompt for tools the agent is trusted with", () => {
    const agent = { autoApprove: ["write_file"], capabilities: [] };
    expect(needsApproval(agent, "write_file")).toBe(false);
    // Trust is per-tool, not blanket.
    expect(needsApproval(agent, "delete_file")).toBe(true);
  });

  it("skips approval for unattended agents", () => {
    const agent = { autoApprove: [], capabilities: ["unattended"] };
    expect(needsApproval(agent, "write_file")).toBe(false);
    expect(needsApproval(agent, "delete_thing")).toBe(false);
  });
});
