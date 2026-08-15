import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { db } from "./db.js";
import { emitEvent } from "./events.js";

const run = promisify(execFile);

interface PrState {
  state: string;
  mergeStateStatus: string;
  mergedAt: string | null;
  reviewDecision?: string;
  statusCheckRollup: { name?: string; context?: string; conclusion?: string; status?: string; state?: string; detailsUrl?: string }[];
}

export async function syncGithubPullRequests() {
  const rows = db.prepare(
    `SELECT id,pr_url FROM findings WHERE pr_url LIKE 'https://github.com/%/pull/%'
     AND status IN ('review','done') ORDER BY updated_at DESC LIMIT 100`
  ).all() as { id: number; pr_url: string }[];
  for (const row of rows) {
    try {
      const { stdout } = await run("gh", ["pr", "view", row.pr_url, "--json", "state,mergeStateStatus,mergedAt,reviewDecision,statusCheckRollup"], {
        env: process.env,
        maxBuffer: 1024 * 1024,
      });
      const pr = JSON.parse(stdout) as PrState;
      const checks = pr.statusCheckRollup ?? [];
      const failing = checks.some((c) =>
        (c.conclusion && !["SUCCESS", "NEUTRAL", "SKIPPED"].includes(c.conclusion)) ||
        (c.state && !["SUCCESS", "PENDING", "EXPECTED"].includes(c.state))
      );
      const pending = checks.some((c) =>
        ["PENDING", "EXPECTED"].includes(c.state ?? "") ||
        (!c.conclusion && !c.state && c.status !== "COMPLETED")
      );
      const verification = failing ? "checks_failed" : pending ? "checks_pending" : checks.length ? "checks_passing" : "no_checks";
      db.prepare(
        `INSERT INTO github_pr_state
          (finding_id,pr_url,state,merge_state_status,review_decision,checks_status,checks_json)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(finding_id) DO UPDATE SET pr_url=excluded.pr_url,state=excluded.state,
           merge_state_status=excluded.merge_state_status,review_decision=excluded.review_decision,
           checks_status=excluded.checks_status,checks_json=excluded.checks_json,synced_at=datetime('now')`
      ).run(row.id, row.pr_url, pr.state, pr.mergeStateStatus ?? "", pr.reviewDecision ?? "", verification, JSON.stringify(checks).slice(0, 20000));
      db.prepare(
        `UPDATE findings SET verification_status=?,status=?,merged_at=?,updated_at=datetime('now') WHERE id=?`
      ).run(verification, pr.state === "MERGED" ? "done" : "review", pr.mergedAt, row.id);
      if (pr.state === "MERGED" && pr.mergedAt) {
        db.prepare(
          `UPDATE decisions SET status='needs_review'
           WHERE project_id=(SELECT project_id FROM findings WHERE id=?) AND status='active'
             AND reviewed_at IS NOT NULL AND reviewed_at < ?`
        ).run(row.id, pr.mergedAt.replace("T", " ").slice(0, 19));
      }
    } catch {
      // GitHub sync is observational; a temporary CLI/network failure changes no state.
    }
  }
  if (rows.length) emitEvent({ type: "knowledge" });
}

export function startGithubSync() {
  setTimeout(() => void syncGithubPullRequests(), 10_000);
  setInterval(() => void syncGithubPullRequests(), 5 * 60_000);
}
