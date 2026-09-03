import { db } from "./db.js";
import type { OpenPrRow } from "./github.js";

/**
 * What happened while you weren't watching. Routines fire overnight, todos get
 * dispatched and closed, approvals expire — all of it currently readable only by
 * opening four conversation threads. This is the one screen that answers
 * "what ran, what failed, what changed, what's blocked, what did it cost".
 */

export interface RoutineRun {
  id: number;
  routine_id: string | null;
  title: string;
  agent_id: string;
  last_run_at: string | null;
  last_status: string | null;
  last_result: string | null;
}

export interface TaskRow {
  id: number;
  agent_id: string;
  text: string;
  status: string;
  result: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface TodoChange {
  id: number;
  text: string;
  status: string;
  assigned_agent_id: string | null;
  created_by: string;
  created_at: string;
  done_at: string | null;
}

export interface BlockedCall {
  id: number;
  agent_id: string;
  tool_name: string;
  reason: string;
  status: string;
  created_at: string;
}

export interface Digest {
  since: string;
  hours: number;
  routines: RoutineRun[];
  tasks: { done: number; failed: number; running: number };
  failures: TaskRow[];
  todos: { added: TodoChange[]; completed: TodoChange[]; openCount: number };
  blocked: BlockedCall[];
  prs: OpenPrRow[];
  cost: { costUsd: number; tokens: number; calls: number };
  quiet: boolean;
}

/** SQLite stores timestamps as UTC 'YYYY-MM-DD HH:MM:SS'; compare in the same shape. */
function cutoff(hours: number): string {
  return new Date(Date.now() - hours * 3600_000).toISOString().replace("T", " ").slice(0, 19);
}

/**
 * A routine result is whatever the agent last said, which can open with a fenced
 * diff — the digest then printed a code fence with no closing one and no news in
 * it. Keep the first line that reads like prose, and the PR link if there is one.
 */
export function summarizeResult(result: string | null): string | null {
  if (!result) return result;
  const lines = result.split("\n").map((line) => line.trim());
  let depth = 0;
  const prose: string[] = [];
  for (const line of lines) {
    if (line.startsWith("```")) { depth = depth === 0 ? 1 : 0; continue; }
    if (depth === 0 && line && !line.startsWith("diff ") && !line.startsWith("@@")) prose.push(line);
  }
  const headline = prose.find((line) => line.length > 1) ?? "";
  const link = result.match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0];
  const summary = [headline.slice(0, 200), link].filter(Boolean).join(" — ");
  return summary || result.slice(0, 200);
}

export function buildDigest(hours: number = 24): Digest {
  const safeHours = Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24 * 30) : 24;
  const since = cutoff(safeHours);

  const routines = db
    .prepare(
      `SELECT rr.id,rr.routine_id,COALESCE(r.title,rr.routine_id,'Routine') AS title,rr.agent_id,
       COALESCE(rr.started_at,rr.created_at) AS last_run_at,rr.status AS last_status,
       COALESCE(rr.result,rr.error) AS last_result
       FROM routine_runs rr LEFT JOIN routines r ON r.id=rr.routine_id
       WHERE rr.created_at >= ?
       UNION ALL
       SELECT 0 AS id,r.id AS routine_id,r.title,r.agent_id,r.last_run_at,r.last_status,r.last_result
       FROM routines r
       WHERE r.last_run_at >= ?
         AND NOT EXISTS (SELECT 1 FROM routine_runs rr WHERE rr.routine_id=r.id AND rr.created_at >= ?)
       ORDER BY last_run_at DESC LIMIT 100`
    )
    .all(since, since, since) as RoutineRun[];
  for (const run of routines) run.last_result = summarizeResult(run.last_result);

  const counts = db
    .prepare(
      `SELECT status, COUNT(*) AS n FROM tasks WHERE created_at >= ? GROUP BY status`
    )
    .all(since) as { status: string; n: number }[];
  const byStatus = (s: string) => counts.find((c) => c.status === s)?.n ?? 0;

  const failures = db
    .prepare(
      `SELECT id, agent_id, text, status, result, error, created_at, finished_at
       FROM tasks WHERE status = 'error' AND created_at >= ?
       ORDER BY created_at DESC LIMIT 20`
    )
    .all(since) as TaskRow[];

  const added = db
    .prepare(
      `SELECT id, text, status, assigned_agent_id, created_by, created_at, done_at
       FROM todos WHERE created_at >= ? ORDER BY created_at DESC`
    )
    .all(since) as TodoChange[];

  // done_at was written as an ISO string before it was switched to datetime('now'),
  // so normalize both shapes rather than migrating timestamps under the user.
  const completed = db
    .prepare(
      `SELECT id, text, status, assigned_agent_id, created_by, created_at, done_at
       FROM todos WHERE done_at IS NOT NULL
         AND replace(replace(done_at, 'T', ' '), 'Z', '') >= ?
       ORDER BY done_at DESC`
    )
    .all(since) as TodoChange[];

  // An item raised and finished in the same window is one line, not two.
  const closedIds = new Set(completed.map((t) => t.id));
  const stillAdded = added.filter((t) => !closedIds.has(t.id));

  const openCount = (
    db.prepare(`SELECT COUNT(*) AS n FROM todos WHERE status != 'done'`).get() as { n: number }
  ).n;

  // Both refusals and expiries: either way the agent didn't get to finish.
  const blocked = db
    .prepare(
      `SELECT id, agent_id, tool_name, reason, status, created_at
       FROM approvals WHERE status IN ('denied', 'timed_out', 'pending') AND created_at >= ?
       ORDER BY created_at DESC LIMIT 20`
    )
    .all(since) as BlockedCall[];

  const usage = db
    .prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens,
              COUNT(*) AS calls
       FROM usage_events WHERE created_at >= ?`
    )
    .get(since) as { cost: number; tokens: number; calls: number };

  // Standing state rather than a window event, so it never appears alone and
  // never makes the digest non-quiet — but when anything else ran, the PRs
  // waiting on a human belong in the morning brief.
  const prs = db
    .prepare(
      `SELECT repo,number,title,url,is_draft,review_decision,head_branch,base_branch,updated_at
       FROM discovered_prs ORDER BY repo, number LIMIT 25`
    )
    .all() as OpenPrRow[];

  const tasks = {
    done: byStatus("done"),
    failed: byStatus("error"),
    running: byStatus("running"),
  };

  return {
    since,
    hours: safeHours,
    routines,
    tasks,
    failures,
    todos: { added: stillAdded, completed, openCount },
    blocked,
    prs,
    cost: { costUsd: usage.cost, tokens: usage.tokens, calls: usage.calls },
    // Nothing to report at all — as opposed to a window where work ran and
    // simply cost nothing, which still deserves the summary.
    quiet:
      routines.length === 0 &&
      tasks.done + tasks.failed + tasks.running === 0 &&
      usage.calls === 0 &&
      stillAdded.length === 0 &&
      completed.length === 0 &&
      blocked.length === 0,
  };
}
