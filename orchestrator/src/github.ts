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
  // Same cadence, second job: discover every open PR on the enabled projects,
  // not just the ones our own workflows opened.
  if (await discoverOpenPullRequests()) emitEvent({ type: "knowledge" });
}

export function startGithubSync() {
  setTimeout(() => void syncGithubPullRequests(), 10_000);
  setInterval(() => void syncGithubPullRequests(), 5 * 60_000);
}

// ---- Open PR discovery ---------------------------------------------------------

const ghRun = promisify(execFile);

interface DiscoveredPr {
  number: number;
  title: string;
  headRefName: string;
  baseRefName: string;
  isDraft?: boolean;
  reviewDecision?: string | null;
  url: string;
  updatedAt: string;
}

export interface OpenPrRow {
  repo: string;
  number: number;
  title: string;
  head_branch: string;
  base_branch: string;
  is_draft: number;
  review_decision: string;
  url: string;
  updated_at: string;
}

function projectRepos(): string[] {
  return [
    ...new Set(
      (
        db
          .prepare(
            `SELECT DISTINCT github_repo AS repo FROM projects
             WHERE enabled = 1 AND github_repo IS NOT NULL AND github_repo != ''`
          )
          .all() as { repo: string }[]
      ).map((r) => r.repo)
    ),
  ];
}

/** Replaces one repo's cached open PRs with the fresh list; PRs that closed,
 * merged, or disappeared upstream drop out of the cache here. */
export function replaceRepoPullRequests(repo: string, prs: DiscoveredPr[]) {
  const upsert = db.prepare(
    `INSERT INTO discovered_prs
       (repo,number,title,head_branch,base_branch,is_draft,review_decision,url,updated_at)
     VALUES (@repo,@number,@title,@headRefName,@baseRefName,@isDraft,@reviewDecision,@url,@updatedAt)
     ON CONFLICT(repo,number) DO UPDATE SET title=excluded.title,
       head_branch=excluded.head_branch, base_branch=excluded.base_branch,
       is_draft=excluded.is_draft, review_decision=excluded.review_decision,
       url=excluded.url, updated_at=excluded.updated_at, synced_at=datetime('now')`
  );
  const tx = db.transaction((rows: DiscoveredPr[]) => {
    for (const row of rows) {
      // gh reports "no review yet" as null; the column is NOT NULL.
      const pr = { ...row, reviewDecision: row.reviewDecision ?? "" };
      upsert.run({ repo, ...pr, isDraft: pr.isDraft ? 1 : 0 });
    }
    const numbers = rows.map((r) => r.number);
    if (numbers.length) {
      db.prepare(
        `DELETE FROM discovered_prs WHERE repo = ? AND number NOT IN (${numbers.map(() => "?").join(",")})`
      ).run(repo, ...numbers);
    } else {
      db.prepare(`DELETE FROM discovered_prs WHERE repo = ?`).run(repo);
    }
  });
  tx(prs);
}

async function discoverOpenPullRequests(): Promise<boolean> {
  const before = db
    .prepare(
      `SELECT repo, number, review_decision FROM discovered_prs ORDER BY repo, number`
    )
    .all();
  for (const repo of projectRepos().slice(0, 10)) {
    try {
      const { stdout } = await ghRun(
        "gh",
        [
          "pr", "list", "--repo", repo, "--state", "open", "--limit", "50",
          "--json", "number,title,headRefName,baseRefName,isDraft,reviewDecision,url,updatedAt",
        ],
        { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
      );
      replaceRepoPullRequests(repo, JSON.parse(stdout || "[]") as DiscoveredPr[]);
    } catch {
      // Discovery is observational like the findings sync above; a CLI or
      // network failure leaves the last good snapshot in place.
    }
  }
  const after = db
    .prepare(
      `SELECT repo, number, review_decision FROM discovered_prs ORDER BY repo, number`
    )
    .all();
  return JSON.stringify(before) !== JSON.stringify(after);
}

export function queryOpenPrs(args: { repo?: string; limit?: number } = {}): OpenPrRow[] {
  const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);
  if (args.repo) {
    return db
      .prepare(`SELECT * FROM discovered_prs WHERE repo = ? ORDER BY number LIMIT ?`)
      .all(String(args.repo), limit) as OpenPrRow[];
  }
  return db
    .prepare(`SELECT * FROM discovered_prs ORDER BY repo, number LIMIT ?`)
    .all(limit) as OpenPrRow[];
}

/** Rendered summary, not raw JSON — same reasoning as integrations/aws-cost.js. */
export function renderOpenPrs(rows: OpenPrRow[]): string {
  if (!rows.length) return "No open pull requests are cached. They refresh every few minutes.";
  const lines = rows.map((pr) => {
    const flags: string[] = [];
    if (pr.is_draft) flags.push("draft");
    if (pr.review_decision && pr.review_decision !== "REVIEW_REQUIRED") {
      flags.push(`review ${pr.review_decision.toLowerCase().replace(/_/g, " ")}`);
    }
    return (
      `${pr.repo}#${pr.number}${flags.length ? ` [${flags.join(", ")}]` : ""} ${pr.title}\n` +
      `    ${pr.head_branch} → ${pr.base_branch} · updated ${pr.updated_at.slice(0, 10)}\n` +
      `    ${pr.url}`
    );
  });
  return lines.join("\n");
}

/** What list_open_prs hands back to the model. */
export function openPrSummary(args: { repo?: unknown; limit?: unknown } = {}): string {
  const repo = typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : undefined;
  return renderOpenPrs(queryOpenPrs({ repo, limit: Number(args.limit) || undefined }));
}

/** Live per-PR state straight from GitHub, bypassing the polled discovered_prs
 * snapshot. Use when a PR must be verified right now (actually merged? failing
 * checks? review decision?) rather than trusting the last sync. */
export async function livePrStatus(repo: string, number: number): Promise<string> {
  try {
    const { stdout } = await run(
      "gh",
      [
        "pr", "view", String(number), "--repo", repo,
        "--json", "state,mergeStateStatus,mergedAt,reviewDecision,statusCheckRollup,isDraft,title,url,headRefName,baseRefName,updatedAt",
      ],
      { env: process.env, maxBuffer: 4 * 1024 * 1024 }
    );
    const pr = JSON.parse(stdout) as {
      state?: string;
      mergeStateStatus?: string;
      mergedAt?: string | null;
      reviewDecision?: string | null;
      isDraft?: boolean;
      title?: string;
      url?: string;
      headRefName?: string;
      baseRefName?: string;
      updatedAt?: string;
      statusCheckRollup?: { name?: string; context?: string; conclusion?: string; state?: string }[];
    };
    const rollup = pr.statusCheckRollup ?? [];
    const checks = rollup.slice(0, 12).map((c) => {
      const verdict = c.conclusion ?? c.state;
      return `${c.name ?? c.context ?? "check"}${verdict ? `: ${verdict.toLowerCase()}` : ""}`;
    });
    return [
      `${repo}#${number}${pr.title ? ` — ${pr.title}` : ""}`,
      `  state: ${pr.state ?? "?"}${pr.mergedAt ? ` · merged ${pr.mergedAt.slice(0, 19)}` : ""}${pr.isDraft ? " · draft" : ""}`,
      `  mergeability: ${(pr.mergeStateStatus ?? "?").toLowerCase()}`,
      `  review: ${pr.reviewDecision ?? "none"}`,
      checks.length ? `  checks: ${checks.join(", ")}${rollup.length > 12 ? ` (+${rollup.length - 12} more)` : ""}` : "  checks: none",
      pr.url ?? "",
    ].filter(Boolean).join("\n");
  } catch (err) {
    return `Error reading PR ${repo}#${number}: ${(err as Error).message}`;
  }
}
