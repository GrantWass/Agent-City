import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { notify } from "./notify.js";
import { toSqliteStamp, extractError } from "./util.js";

// Re-exported for callers that still associate the worker identity with the
// control plane; the single definition lives beside the lease machinery.
export { WORKER_ID } from "./lease.js";

export interface ProviderState {
  provider: string;
  status: "available" | "degraded" | "unavailable";
  unavailable_until: string | null;
  failure_reason: string | null;
  consecutive_failures: number;
  checked_at: string;
}

function nextLocalMidnight(): Date {
  const date = new Date();
  date.setHours(24, 1, 0, 0);
  return date;
}

export function quotaResetAt(error: unknown): Date | null {
  const message = extractError(error);
  if (!/(?:hit your limit|quota|rate.?limit)[\s\S]{0,200}\breset(?:s|ting)?\b/i.test(message)) return null;
  const relative = message.match(/resets?\s+in\s+(\d+)\s*(minute|hour)/i);
  if (relative) {
    const amount = Number(relative[1]);
    return new Date(Date.now() + amount * (relative[2].toLowerCase() === "hour" ? 3600_000 : 60_000));
  }
  return nextLocalMidnight();
}

// A degraded provider with no known reset is retried after this long without
// a successful or failing call; the next real failure re-marks it immediately.
const DEGRADED_RECOVERY_MS = 15 * 60 * 1000;

function expired(state: ProviderState): boolean {
  if (state.status === "unavailable") {
    return !state.unavailable_until ||
      new Date(`${state.unavailable_until}Z`).getTime() <= Date.now();
  }
  if (state.status === "degraded") {
    return new Date(`${state.checked_at}Z`).getTime() <= Date.now() - DEGRADED_RECOVERY_MS;
  }
  return false;
}

export function getProviderState(provider: string): ProviderState {
  const state = db.prepare(`SELECT * FROM provider_state WHERE provider = ?`).get(provider) as
    | ProviderState
    | undefined;
  if (!state) {
    return {
      provider, status: "available", unavailable_until: null, failure_reason: null,
      consecutive_failures: 0, checked_at: toSqliteStamp(new Date()),
    };
  }
  // Health rows must decay on read: nothing else runs unless something believes
  // a provider is usable, so a stale outage would otherwise deadlock dispatch.
  if (expired(state)) {
    markProviderAvailable(provider);
    return { ...state, status: "available", unavailable_until: null, failure_reason: null, consecutive_failures: 0 };
  }
  return state;
}

export function listProviderStates(): ProviderState[] {
  return db.prepare(`SELECT provider FROM provider_state ORDER BY provider`).all()
    .map((row) => getProviderState((row as { provider: string }).provider));
}

export function providerAvailable(provider: string): boolean {
  const state = getProviderState(provider);
  if (state.status !== "unavailable") return true;
  if (!state.unavailable_until) return false;
  if (new Date(`${state.unavailable_until}Z`).getTime() > Date.now()) return false;
  markProviderAvailable(provider);
  return true;
}

export function recordProviderFailure(provider: string, error: unknown): Date | null {
  const reason = extractError(error).slice(0, 2000);
  const reset = quotaResetAt(error);
  db.prepare(
    `INSERT INTO provider_state
      (provider,status,unavailable_until,failure_reason,consecutive_failures,checked_at)
     VALUES (?,?,?,?,1,datetime('now'))
     ON CONFLICT(provider) DO UPDATE SET
       status=excluded.status, unavailable_until=excluded.unavailable_until,
       failure_reason=excluded.failure_reason,
       consecutive_failures=provider_state.consecutive_failures+1, checked_at=datetime('now')`
  ).run(provider, reset ? "unavailable" : "degraded", reset ? toSqliteStamp(reset) : null, reason);
  emitEvent({ type: "control" });
  if (reset) {
    void reportIncident(
      `provider:${provider}:quota`, `${provider} unavailable`,
      `Work is deferred until ${reset.toLocaleString()}. ${reason}`, "high"
    );
  } else {
    // Notify on the 3rd consecutive failure — first two may be transient.
    const row = db.prepare(
      `SELECT consecutive_failures FROM provider_state WHERE provider = ?`
    ).get(provider) as { consecutive_failures: number } | undefined;
    if (row && row.consecutive_failures === 3) {
      void reportIncident(
        `provider:${provider}:failed`, `${provider} degraded`,
        `${row.consecutive_failures} consecutive failures. Latest: ${reason}`, "default"
      );
    }
  }
  return reset;
}

export function markProviderAvailable(provider: string) {
  db.prepare(
    `INSERT INTO provider_state (provider,status,checked_at) VALUES (?,'available',datetime('now'))
     ON CONFLICT(provider) DO UPDATE SET status='available', unavailable_until=NULL,
       failure_reason=NULL, consecutive_failures=0, checked_at=datetime('now')`
  ).run(provider);
  resolveIncident(`provider:${provider}:quota`);
  emitEvent({ type: "control" });
}

export async function reportIncident(
  key: string,
  title: string,
  message: string,
  severity: "high" | "default" = "default"
): Promise<void> {
  const existing = db.prepare(`SELECT status, notified_at FROM incidents WHERE incident_key = ?`).get(key) as
    { status: string; notified_at: string | null } | undefined;
  db.prepare(
    `INSERT INTO incidents (incident_key,title,message,severity)
     VALUES (?,?,?,?)
     ON CONFLICT(incident_key) DO UPDATE SET title=excluded.title,message=excluded.message,
       severity=excluded.severity,status='open',occurrence_count=incidents.occurrence_count+1,
       last_seen_at=datetime('now'),resolved_at=NULL`
  ).run(key, title, message.slice(0, 4000), severity);
  // One push opens the incident; repeats update its count without notification spam.
  if (!existing || existing.status === "resolved") {
    await notify(title, message, { priority: severity, tags: severity === "high" ? "warning" : "" });
    db.prepare(`UPDATE incidents SET notified_at = datetime('now') WHERE incident_key = ?`).run(key);
  }
  emitEvent({ type: "control" });
}

export function resolveIncident(key: string) {
  db.prepare(
    `UPDATE incidents SET status='resolved', resolved_at=datetime('now')
     WHERE incident_key=? AND status!='resolved'`
  ).run(key);
}

export function listIncidents(status = "open") {
  return db.prepare(
    `SELECT * FROM incidents WHERE (? = 'all' OR status = ?) ORDER BY last_seen_at DESC`
  ).all(status, status);
}

export function budgetAvailable(projectId: string | null): boolean {
  if (!projectId) return true;
  const row = db.prepare(
    `SELECT p.daily_budget_usd AS budget, COALESCE(SUM(u.cost_usd),0) AS spent
     FROM projects p LEFT JOIN agents a ON a.project_id=p.id
     LEFT JOIN usage_events u ON u.agent_id=a.id AND u.created_at >= datetime('now','start of day')
     WHERE p.id=? GROUP BY p.id`
  ).get(projectId) as { budget: number; spent: number } | undefined;
  return !row || row.spent < row.budget;
}

export function projectCapacityAvailable(projectId: string | null, workflowRunId?: number): boolean {
  if (!projectId) return true;
  const row = db.prepare(
    `SELECT max_concurrent_workflows AS cap,
      (SELECT count(*) FROM workflow_runs w WHERE w.project_id=p.id AND w.status='running'
       AND (? IS NULL OR w.id != ?)) AS active
     FROM projects p WHERE id=?`
  ).get(workflowRunId ?? null, workflowRunId ?? null, projectId) as { cap: number; active: number } | undefined;
  return !row || row.active < row.cap;
}
