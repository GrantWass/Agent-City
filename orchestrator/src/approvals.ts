import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { notify } from "./notify.js";

const DESTRUCTIVE_TOOL_PATTERN = /^(write_file|edit_file|move_file|delete|remove)/i;

export function isDestructive(toolName: string): boolean {
  return DESTRUCTIVE_TOOL_PATTERN.test(toolName);
}

const pending = new Map<number, { resolve: (approved: boolean) => void }>();
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

export function requestApproval(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>,
  reason: string = ""
): Promise<boolean> {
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

  return new Promise<boolean>((resolve) => {
    pending.set(id, { resolve });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        db.prepare(`UPDATE approvals SET status = 'timed_out' WHERE id = ?`).run(id);
        recordDeniedApproval(agentId, toolName, args, reason);
        emitEvent({ type: "approval_decided", id, agentId, approved: false });
        resolve(false);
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
  db.prepare(`UPDATE approvals SET status = ? WHERE id = ?`).run(
    approved ? "approved" : "denied",
    id
  );
  if (row) {
    if (!approved) {
      recordDeniedApproval(row.agent_id, row.tool_name, JSON.parse(row.arguments), row.reason);
    }
    emitEvent({ type: "approval_decided", id, agentId: row.agent_id, approved });
  }
  entry.resolve(approved);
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
