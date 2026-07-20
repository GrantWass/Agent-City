import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { notify } from "./notify.js";

db.exec(`
  CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const DESTRUCTIVE_TOOL_PATTERN = /^(write_file|edit_file|move_file|delete|remove)/i;

export function isDestructive(toolName: string): boolean {
  return DESTRUCTIVE_TOOL_PATTERN.test(toolName);
}

const pending = new Map<number, { resolve: (approved: boolean) => void }>();
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

export function requestApproval(
  agentId: string,
  toolName: string,
  args: Record<string, unknown>
): Promise<boolean> {
  const result = db
    .prepare(`INSERT INTO approvals (agent_id, tool_name, arguments) VALUES (?, ?, ?)`)
    .run(agentId, toolName, JSON.stringify(args));
  const id = Number(result.lastInsertRowid);

  emitEvent({ type: "approval_requested", id, agentId, toolName, arguments: args });
  notify(`Approval needed: ${agentId}`, `${toolName} ${JSON.stringify(args).slice(0, 200)}`, {
    priority: "high",
    tags: "hourglass_flowing_sand",
  });

  return new Promise<boolean>((resolve) => {
    pending.set(id, { resolve });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        db.prepare(`UPDATE approvals SET status = 'timed_out' WHERE id = ?`).run(id);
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
  const row = db.prepare(`SELECT agent_id FROM approvals WHERE id = ?`).get(id) as
    | { agent_id: string }
    | undefined;
  db.prepare(`UPDATE approvals SET status = ? WHERE id = ?`).run(
    approved ? "approved" : "denied",
    id
  );
  if (row) {
    emitEvent({ type: "approval_decided", id, agentId: row.agent_id, approved });
  }
  entry.resolve(approved);
  return true;
}

export function listPendingApprovals() {
  return db.prepare(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY id ASC`).all();
}
