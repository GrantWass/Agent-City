import { db } from "./db.js";

/** One worker identity for every queue in the process, so lease ownership is
 * comparable across the task and workflow tables. */
export const WORKER_ID = `${process.pid}:${Math.random().toString(36).slice(2, 10)}`;

export interface LeaseClaim {
  /** Table to claim from; identifier, interpolated only after validation. */
  table: string;
  id: number;
  /** Status a row must currently have to be claimable. */
  fromStatus: string;
  /** Status to move a claimed row into ("starting" by convention). */
  toStatus?: string;
  owner?: string;
  leaseSeconds?: number;
  /** Whether the table carries a heartbeat_at column to stamp on claim. */
  heartbeat?: boolean;
  /** Additional trusted predicate used by queue implementations. */
  where?: string;
  params?: (string | number)[];
}

const IDENTIFIER = /^[a-z_]+$/;

function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  return name;
}

/** Atomically move a pending row into a claimed state, or report that someone
 * else got there first. The lease check makes this safe to race against a
 * dead previous owner. */
export function claimLease(claim: LeaseClaim): boolean {
  const table = assertIdentifier(claim.table);
  const sets = ["lease_owner=?", "lease_expires_at=datetime('now',?)"];
  if (claim.toStatus) sets.push("status=?");
  if (claim.heartbeat) sets.push("heartbeat_at=datetime('now')");
  const result = db.prepare(
    `UPDATE ${table} SET ${sets.join(",")}
     WHERE id=? AND status=? AND (lease_expires_at IS NULL OR lease_expires_at < datetime('now'))
       ${claim.where ? `AND (${claim.where})` : ""}`
  ).run(
    claim.owner ?? WORKER_ID,
    `+${claim.leaseSeconds ?? 180} seconds`,
    ...(claim.toStatus ? [claim.toStatus] : []),
    claim.id,
    claim.fromStatus,
    ...(claim.params ?? [])
  );
  return result.changes === 1;
}

/** Extend a live lease; a no-op unless this worker still owns the row. */
export function renewLease(opts: {
  table: string;
  id: number;
  owner?: string;
  leaseSeconds?: number;
  status?: string;
  heartbeat?: boolean;
}): void {
  const table = assertIdentifier(opts.table);
  const sets = ["lease_expires_at=datetime('now',?)"];
  const values: (string | number)[] = [`+${opts.leaseSeconds ?? 180} seconds`];
  if (opts.heartbeat) {
    sets.push("heartbeat_at=datetime('now')");
  }
  // Bound in placeholder order: the WHERE clause matches id before lease_owner.
  values.push(opts.id, opts.owner ?? WORKER_ID);
  if (opts.status) values.push(opts.status);
  db.prepare(
    `UPDATE ${table} SET ${sets.join(",")} WHERE id=? AND lease_owner=?${opts.status ? " AND status=?" : ""}`
  ).run(...values);
}

/** Boot-time crash recovery: hand every claimed row of a table back to its
 * queue. Runs once per process start, when no other worker can legitimately
 * hold these leases. */
export function recoverLeases(table: string, opts: {
  fromStatuses: string[];
  toStatus: string;
  /** Extra WHERE clause, e.g. steps whose task row never materialized. */
  where?: string;
  params?: (string | number)[];
  heartbeat?: boolean;
}): void {
  const ident = assertIdentifier(table);
  const statusList = opts.fromStatuses.map((s) => `'${s.replace(/'/g, "")}'`).join(",");
  const sets = [`status='${opts.toStatus.replace(/'/g, "")}'`, "lease_owner=NULL", "lease_expires_at=NULL"];
  if (opts.heartbeat) sets.push("heartbeat_at=NULL");
  const extra = opts.where ? ` AND ${opts.where}` : "";
  db.prepare(
    `UPDATE ${table} SET ${sets.join(",")} WHERE status IN (${statusList})${extra}`
  ).run(...(opts.params ?? []));
}
