import { db } from "./db.js";
import { env } from "./env.js";
import { reportIncident, resolveIncident } from "./control.js";

export function operationalHealth() {
  const queue = db.prepare(
    `SELECT count(*) AS active,
     COALESCE(max(CASE WHEN status='queued' THEN unixepoch('now')-unixepoch(created_at) END),0) AS oldestQueuedSeconds,
     COALESCE(sum(CASE WHEN status IN ('starting','running') AND lease_expires_at < datetime('now') THEN 1 ELSE 0 END),0) AS expiredLeases
     FROM tasks WHERE status IN ('queued','starting','running','waiting_for_approval')`
  ).get() as { active: number; oldestQueuedSeconds: number; expiredLeases: number };
  const stalled = {
    approvals: (db.prepare(
      `SELECT count(*) AS n FROM approvals WHERE status='pending' AND created_at < datetime('now','-15 minutes')`
    ).get() as { n: number }).n,
    routines: (db.prepare(
      `SELECT count(*) AS n FROM routine_runs WHERE status='running' AND started_at < datetime('now','-6 hours')`
    ).get() as { n: number }).n,
    workflows: (db.prepare(
      `SELECT count(*) AS n FROM workflow_runs WHERE status='running' AND updated_at < datetime('now','-6 hours')`
    ).get() as { n: number }).n,
    effects: (db.prepare(
      `SELECT count(*) AS n FROM task_effects WHERE status='error'`
    ).get() as { n: number }).n,
    blockedTasks: (db.prepare(
      `SELECT count(*) AS n FROM tasks WHERE status IN ('blocked','needs_input')`
    ).get() as { n: number }).n,
  };
  return { queue, stalled, degraded: queue.expiredLeases > 0 || Object.values(stalled).some((n) => n > 0) };
}

export function monitorOperationalHealth() {
  const health = operationalHealth();
  if (!health.degraded) return resolveIncident("orchestrator:stalled");
  void reportIncident(
    "orchestrator:stalled",
    "Agent City has stalled work",
    `Expired leases: ${health.queue.expiredLeases}; stalled approvals: ${health.stalled.approvals}; routines: ${health.stalled.routines}; workflows: ${health.stalled.workflows}; effects: ${health.stalled.effects}; blocked tasks: ${health.stalled.blockedTasks}`,
    "high"
  );
}

/** Remove unreferenced terminal history and keep SQLite healthy. */
export function runMaintenance() {
  const age = `-${env.RETENTION_DAYS} days`;
  const removed = db.transaction(() => {
    const tasks = db.prepare(
      `DELETE FROM tasks WHERE status IN ('done','error','cancelled','blocked','needs_input')
       AND finished_at < datetime('now',?)
       AND NOT EXISTS (SELECT 1 FROM todos WHERE task_id=tasks.id)
       AND NOT EXISTS (SELECT 1 FROM routine_runs WHERE task_id=tasks.id)
       AND NOT EXISTS (SELECT 1 FROM workflow_steps WHERE task_id=tasks.id)
       AND NOT EXISTS (SELECT 1 FROM findings WHERE source_task_id=tasks.id OR implementation_task_id=tasks.id)`
    ).run(age).changes;
    const approvals = db.prepare(
      `DELETE FROM approvals WHERE status!='pending' AND created_at < datetime('now',?)`
    ).run(age).changes;
    const incidents = db.prepare(
      `DELETE FROM incidents WHERE status='resolved' AND resolved_at < datetime('now',?)`
    ).run(age).changes;
    return { tasks, approvals, incidents };
  })();
  db.pragma("wal_checkpoint(PASSIVE)");
  db.pragma("optimize");
  return removed;
}

export function startMaintenance() {
  const timer = setInterval(runMaintenance, 24 * 60 * 60 * 1000);
  timer.unref();
  const monitor = setInterval(monitorOperationalHealth, 5 * 60 * 1000);
  monitor.unref();
  return [timer, monitor];
}
