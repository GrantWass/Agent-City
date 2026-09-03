import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { notify } from "./notify.js";

// Agents run everything they're given except writes: reads, searches and
// lookups are theirs to make, and only changing something on disk pauses for
// the user. Names are matched unanchored so an MCP server's prefixed tool
// (mcp__workspace__write_file) is caught too.
const DESTRUCTIVE_TOOL_PATTERN =
  /(write|edit|move|delete|remove|create|update|execute|run_command|send|publish|deploy|merge|browser_(click|type|press|select|drag|upload))/i;

export function isDestructive(toolName: string): boolean {
  return DESTRUCTIVE_TOOL_PATTERN.test(toolName);
}

/** An unanswered request is not a refusal, and the agent shouldn't hear one. */
export type ApprovalOutcome = "approved" | "denied" | "timed_out";

const pending = new Map<number, { resolve: (outcome: ApprovalOutcome) => void }>();
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

export function recoverPendingApprovals() {
  db.prepare(
    `UPDATE approvals SET status='timed_out',decided_at=datetime('now') WHERE status='pending'`
  ).run();
}

export function requestApproval(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>,
  reason: string = ""
): Promise<ApprovalOutcome> {
  const result = db
    .prepare(
      `INSERT INTO approvals (agent_id, tool_name, arguments, reason) VALUES (?, ?, ?, ?)`
    )
    .run(agentId, toolName, JSON.stringify(args), reason);
  const id = Number(result.lastInsertRowid);

  emitEvent({
    type: "approval_requested",
    id,
    agentId,
    toolName,
    arguments: args,
    reason,
  });
  notify(`Approval needed: ${agentId}`, `${toolName}${reason ? " — " + reason : ""}`, {
    priority: "high",
    tags: "hourglass_flowing_sand",
  });

  return new Promise<ApprovalOutcome>((resolve) => {
    pending.set(id, { resolve });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        // Nobody was at the desk. Recording this as a denial would teach the
        // agent that the user refuses work they were merely asleep for.
        db.prepare(
          `UPDATE approvals SET status = 'timed_out', decided_at = datetime('now') WHERE id = ?`
        ).run(id);
        emitEvent({ type: "approval_decided", id, agentId, approved: false });
        resolve("timed_out");
      }
    }, APPROVAL_TIMEOUT_MS);
  });
}

export function decideApproval(id: number, approved: boolean): boolean {
  const entry = pending.get(id);
  if (!entry) return false;
  pending.delete(id);
  const row = db
    .prepare(`SELECT agent_id, tool_name, arguments, reason FROM approvals WHERE id = ?`)
    .get(id) as { agent_id: string; tool_name: string; arguments: string; reason: string } | undefined;
  db.prepare(`UPDATE approvals SET status = ?, decided_at = datetime('now') WHERE id = ?`).run(
    approved ? "approved" : "denied",
    id
  );
  if (row) {
    if (!approved) {
      recordDeniedApproval(row.agent_id, row.tool_name, JSON.parse(row.arguments), row.reason);
    }
    emitEvent({ type: "approval_decided", id, agentId: row.agent_id, approved });
  }
  entry.resolve(approved ? "approved" : "denied");
  return true;
}

export function listPendingApprovals() {
  return db
    .prepare(
      `SELECT id, agent_id, tool_name, arguments, reason, created_at, status FROM approvals WHERE status = 'pending' ORDER BY created_at DESC`
    )
    .all();
}

function recordDeniedApproval(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>,
  reason: string
) {
  db.prepare(
    `INSERT INTO denied_approvals (agent_id, tool_name, arguments, reason) VALUES (?, ?, ?, ?)`
  ).run(agentId, toolName, JSON.stringify(args), reason);
}

export function getDeniedApprovals(agentId: string, limit: number = 10) {
  return db
    .prepare(
      `SELECT tool_name, arguments, reason, denied_at FROM denied_approvals WHERE agent_id = ? ORDER BY denied_at DESC LIMIT ?`
    )
    .all(agentId, limit);
}
