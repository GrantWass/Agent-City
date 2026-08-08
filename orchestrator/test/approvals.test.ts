import { describe, expect, it } from "vitest";
import {
  decideApproval,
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
  });

  it("passes read-only tools through", () => {
    expect(isDestructive("read_file")).toBe(false);
    expect(isDestructive("list_directory")).toBe(false);
    expect(isDestructive("recall_history")).toBe(false);
    expect(isDestructive("get_upcoming_assignments")).toBe(false);
  });
});

describe("approval flow", () => {
  it("resolves true when approved", async () => {
    const pending = requestApproval("tester", "write_file", { path: "a.txt" });
    const [row] = listPendingApprovals() as { id: number }[];
    expect(row).toBeTruthy();
    expect(decideApproval(row.id, true)).toBe(true);
    await expect(pending).resolves.toBe(true);
  });

  it("resolves false when denied, and clears from the pending list", async () => {
    const pending = requestApproval("tester", "delete_file", { path: "b.txt" });
    const [row] = listPendingApprovals() as { id: number }[];
    expect(decideApproval(row.id, false)).toBe(true);
    await expect(pending).resolves.toBe(false);
    expect(listPendingApprovals().length).toBe(0);
  });

  it("rejects decisions for unknown or already-decided approvals", () => {
    expect(decideApproval(99999, true)).toBe(false);
  });
});

describe("needsApproval", () => {
  it("pauses on destructive tools by default", () => {
    const agent = { autoApprove: [] };
    expect(needsApproval(agent, "write_file")).toBe(true);
    expect(needsApproval(agent, "delete_thing")).toBe(true);
  });

  it("never pauses on read-only tools", () => {
    expect(needsApproval({ autoApprove: [] }, "read_file")).toBe(false);
    expect(needsApproval({ autoApprove: [] }, "list_courses")).toBe(false);
  });

  it("skips the prompt for tools the agent is trusted with", () => {
    const agent = { autoApprove: ["write_file"] };
    expect(needsApproval(agent, "write_file")).toBe(false);
    // Trust is per-tool, not blanket.
    expect(needsApproval(agent, "delete_file")).toBe(true);
  });
});
