import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { env } from "./env.js";

const run = promisify(execFile);

/**
 * Isolation for unattended coding runs.
 *
 * An agent running with permissions skipped will edit whatever it is pointed at,
 * so it must not be pointed at the user's checkout. Every real repo here had
 * uncommitted work in it — 53 staged deletions in one, live trade CSVs being
 * rewritten every few seconds in another — and "commit what you changed" in a
 * tree like that sweeps up the user's work-in-progress and calls it the agent's.
 *
 * So the agent gets its own worktree, branched from origin's default branch. The
 * user's checkout is never touched, uncommitted work stays uncommitted, and a
 * branch plus a compare link falls out for free. Worktrees share the object
 * store, so this costs a checkout of the tracked files and nothing more — which
 * matters when one of these repos carries 15 GB of history.
 */

const WORKTREE_ROOT = env.AGENT_WORKTREE_ROOT ?? path.join(os.homedir(), ".agent-console", "worktrees");

export interface WorktreeHandle {
  dir: string;
  branch: string;
  repoDir: string;
  defaultBranch: string;
  /** The commit the branch started from, so "did anything happen" can be asked
   * of the branch rather than of the index. */
  baseSha: string;
  /** node_modules symlinks made for this run, removed before anything is
   * committed — a linked dependency tree is scaffolding, not a change. */
  links: string[];
}

/**
 * What the branch should say for itself. The commit subject, the PR title and
 * the PR body are three different audiences, and deriving all three from the
 * task text — as this did — titled every PR with the instruction the agent was
 * given rather than the work it did.
 */
export interface WorktreeReport {
  /** Commit subject and PR title: what changed, in one line. */
  title: string;
  /** What the agent concluded and did — the top of the PR body. */
  outcome: string;
  /** Reviewer background (evidence, reproduction, risks), folded away. */
  details?: string;
}

export interface WorktreeResult {
  /** A GitHub "open a PR" link, when the branch reached the remote. */
  compareUrl?: string;
  /** The created pull request URL when GitHub CLI is authenticated. */
  prUrl?: string;
  branch: string;
  pushed: boolean;
  filesChanged: number;
  /** Set when there was nothing to commit — the run read but never wrote. */
  empty: boolean;
  /** Why the branch did not reach the remote, if it did not. */
  note?: string;
}

/** First non-empty line, so a title never comes out blank or fenced. */
function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim())
    .find((line) => line && !line.startsWith("```")) ?? "";
}

/**
 * The reviewer's verdict first, the investigator's background folded away. The
 * previous body led with the prompt the implementer was given, which measured
 * 72-82% of the text on the first three real PRs and buried the outcome.
 */
function renderPrBody(outcome: string, details?: string): string {
  const body = [outcome.trim()];
  if (details?.trim()) {
    body.push(
      `<details>\n<summary>Investigator's finding</summary>\n\n${details.trim()}\n</details>`
    );
  }
  body.push("🤖 Opened by Agent Console. Verify before merging.");
  return body.join("\n\n").slice(0, 8000);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  // execFile with a fixed argv[0]: nothing an agent emits can become a command,
  // and GIT_TERMINAL_PROMPT keeps a credential prompt from hanging a 3am run
  // forever instead of failing.
  const { stdout } = await run("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    maxBuffer: 1024 * 1024 * 16,
  });
  return stdout.trim();
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    return (await git(dir, "rev-parse", "--is-inside-work-tree")) === "true";
  } catch {
    return false;
  }
}

/** origin's default branch, falling back to main then master. */
async function defaultBranchOf(repoDir: string): Promise<string> {
  try {
    const ref = await git(repoDir, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
    const name = ref.split("/").pop();
    if (name) return name;
  } catch {
    /* origin/HEAD is often unset on a clone; fall through */
  }
  for (const candidate of ["main", "master"]) {
    try {
      await git(repoDir, "rev-parse", "--verify", `refs/remotes/origin/${candidate}`);
      return candidate;
    } catch {
      /* try the next one */
    }
  }
  return "main";
}

/** github.com/owner/repo from an https or ssh remote, or null for anything else. */
export function githubSlug(remoteUrl: string): string | null {
  const match = remoteUrl.match(/github\.com[:/](.+?)(?:\.git)?$/);
  return match ? match[1] : null;
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40)
      // Trim after slicing, not before: cutting mid-word otherwise leaves a
      // branch name ending in a dash.
      .replace(/^-+|-+$/g, "") || "task"
  );
}

/**
 * Timestamp to the second plus a random suffix. Minute resolution alone collided:
 * a routine that fails retries once, and the retry is the same agent running the
 * same task text, so it landed on a branch name that already existed and the
 * whole run died on `worktree add`.
 */
function stamp(now = new Date()): string {
  const time = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `${time}-${randomBytes(2).toString("hex")}`;
}

/**
 * Node projects need their dependencies to build, and a fresh worktree has none.
 * Installing them per run would cost minutes and gigabytes, so link to the ones
 * the user's checkout already has. Linked rather than copied, and only where the
 * worktree has a package.json but no node_modules of its own.
 *
 * Python venvs get the same treatment. Without it the worktree has no pytest at
 * all — one implementer reported "pytest was unavailable" and shipped a change to
 * live trading gating logic validated by nothing but a hand-traced scenario.
 */
function linkDependencies(repoDir: string, worktreeDir: string): string[] {
  const created: string[] = [];
  for (const name of [".venv", "venv"]) {
    const source = path.join(repoDir, name);
    const link = path.join(worktreeDir, name);
    if (fs.existsSync(source) && !fs.existsSync(link)) {
      try {
        fs.symlinkSync(source, link, "dir");
        created.push(link);
      } catch {
        /* the agent loses its interpreter, not the run */
      }
    }
  }
  const stack = [""];
  while (stack.length) {
    const relative = stack.pop()!;
    const target = path.join(worktreeDir, relative);
    if (!fs.existsSync(path.join(target, "package.json"))) {
      // Only descend one level looking for a nested app (e.g. repo/portfolio).
      if (relative === "") {
        for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith(".")) stack.push(entry.name);
        }
      }
      continue;
    }
    const source = path.join(repoDir, relative, "node_modules");
    const link = path.join(target, "node_modules");
    if (fs.existsSync(source) && !fs.existsSync(link)) {
      try {
        fs.symlinkSync(source, link, "dir");
        created.push(link);
      } catch {
        /* a missing node_modules only costs the agent a build, not the run */
      }
    }
    if (relative === "") {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") {
          stack.push(entry.name);
        }
      }
    }
  }
  return created;
}

/**
 * Branch off origin's default branch in a scratch worktree. Returns null when the
 * directory is not a git repo. Unattended callers must treat that as a hard stop;
 * silently running a permissionless agent in the user's checkout is never safe.
 */
export async function openWorktree(
  repoDir: string,
  agentId: string,
  taskText: string
): Promise<WorktreeHandle | null> {
  if (!(await isGitRepo(repoDir))) return null;

  const defaultBranch = await defaultBranchOf(repoDir);
  // Branch from the remote's tip so the agent starts from what is actually
  // shipped, not from whatever half-finished state the local checkout is in.
  let base = `origin/${defaultBranch}`;
  try {
    await git(repoDir, "fetch", "--quiet", "origin", defaultBranch);
  } catch {
    /* offline: the cached remote ref is still better than the dirty checkout */
  }
  try {
    await git(repoDir, "rev-parse", "--verify", base);
  } catch {
    base = "HEAD";
  }

  const branch = `agents/${agentId}/${stamp()}-${slugify(taskText)}`;
  const dir = path.join(WORKTREE_ROOT, path.basename(repoDir), branch.replace(/\//g, "_"));
  fs.mkdirSync(path.dirname(dir), { recursive: true });

  // Stale worktrees from killed runs otherwise make `worktree add` fail.
  await git(repoDir, "worktree", "prune").catch(() => {});
  await git(repoDir, "worktree", "add", "--quiet", "-b", branch, dir, base);
  const links = linkDependencies(repoDir, dir);
  const baseSha = await git(dir, "rev-parse", "HEAD");

  return { dir, branch, repoDir, defaultBranch, baseSha, links };
}

/**
 * Commit whatever the agent changed, push it, and hand back a link that opens a
 * PR. The worktree is removed on success; on a failed push it is left in place so
 * the work is recoverable by hand.
 */
export async function finishWorktree(
  handle: WorktreeHandle,
  report: WorktreeReport,
  protectedPaths: string[] = [],
  createPullRequest = true
): Promise<WorktreeResult> {
  const { dir, branch, repoDir } = handle;
  const title = firstLine(report.title) || "Agent-proposed change";
  // The worktree is deleted a few lines below, so any absolute path the agent
  // quoted is a dead link by the time anyone reads the PR. Make them relative.
  const localPath = new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`, "g");
  const outcome = report.outcome.replace(localPath, "");
  const details = report.details?.replace(localPath, "");

  // Drop the dependency symlinks first. Left in place, `add -A` commits them as
  // symlink blobs and every PR carries a stray node_modules entry — which is
  // exactly what the first live run produced.
  for (const link of handle.links) {
    try {
      fs.unlinkSync(link);
    } catch {
      /* already gone */
    }
  }

  await git(dir, "add", "-A");
  const staged = await git(dir, "diff", "--cached", "--name-only");

  // An agent running with permissions skipped has git too, and will often stage
  // and commit its own work — one wrote a test file, committed it, and left the
  // index clean. Treating "nothing staged" as "nothing happened" then deleted
  // the worktree with the commit still on it. Ask the branch, not the index.
  const ownCommits = await git(dir, "rev-list", "--count", `${handle.baseSha}..HEAD`);
  const agentCommitted = Number(ownCommits) > 0;

  if (!staged && !agentCommitted) {
    await removeWorktree(handle);
    return { branch, pushed: false, filesChanged: 0, empty: true };
  }

  if (staged) {
    await git(dir, "-c", "user.name=Agent Console", "-c", "user.email=agent@localhost", "commit",
      "--quiet", "-m", title.slice(0, 72), "-m", outcome.slice(0, 4000));
  }

  // Count against the base so the total reflects the agent's own commits too.
  const changed = await git(dir, "diff", "--name-only", `${handle.baseSha}..HEAD`);
  const filesChanged = changed ? changed.split("\n").length : 0;
  const protectedDefaults = [".env", ".env.local", ".env.production", "secrets.json", "id_rsa"];
  const patterns = [...protectedDefaults, ...protectedPaths];
  const touched = (changed ? changed.split("\n") : []).filter((file) =>
    patterns.some((pattern) => {
      const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
      return new RegExp(`(^|/)${escaped}$`, "i").test(file);
    })
  );
  if (touched.length) {
    throw new Error(`Refusing to push protected path changes: ${touched.join(", ")}`);
  }

  if (createPullRequest) try {
    await git(dir, "push", "--quiet", "-u", "origin", branch);
  } catch (err) {
    return {
      branch,
      pushed: false,
      filesChanged,
      empty: false,
      note: `Committed on ${branch} but the push failed (${(err as Error).message.split("\n")[0]}). The worktree is kept at ${dir}.`,
    };
  }

  let compareUrl: string | undefined;
  let prUrl: string | undefined;
  try {
    const slug = githubSlug(await git(repoDir, "remote", "get-url", "origin"));
    if (slug) compareUrl = `https://github.com/${slug}/compare/${branch}?expand=1`;
  } catch {
    /* a missing remote costs the link, not the branch */
  }

  try {
    const { stdout } = await run(
      "gh",
      ["pr", "create", "--head", branch, "--base", handle.defaultBranch,
        "--title", title.slice(0, 120), "--body", renderPrBody(outcome, details)],
      { cwd: repoDir, env: process.env, maxBuffer: 1024 * 1024 }
    );
    prUrl = stdout.trim().match(/https:\/\/github\.com\/\S+\/pull\/\d+/)?.[0];
  } catch {
    // The pushed branch and compare URL remain recoverable without gh auth.
  }

  await removeWorktree(handle);
  return { compareUrl, prUrl, branch, pushed: true, filesChanged, empty: false };
}

export async function validateWorktree(dir: string, commands: string[]): Promise<void> {
  for (const command of commands.slice(0, 20)) {
    if (!command.trim()) continue;
    try {
      // `sh -c`, not `-lc`: a login shell re-resolves PATH from the user's
      // profile and picked a different node than the service runs (v24 against
      // a v22 build), so every DB-touching test failed on a native module ABI
      // mismatch. Validation must run on the runtime the service itself uses.
      await run("/bin/sh", ["-c", command], {
        cwd: dir,
        env: { ...process.env, CI: "1" },
        timeout: 10 * 60_000,
        maxBuffer: 1024 * 1024 * 16,
      });
    } catch (error) {
      const detail = (error as { stderr?: string; message?: string }).stderr || (error as Error).message;
      throw new Error(`Project validation failed (${command}): ${String(detail).slice(0, 2000)}`);
    }
  }
}

export async function removeWorktree(handle: WorktreeHandle): Promise<void> {
  try {
    await git(handle.repoDir, "worktree", "remove", "--force", handle.dir);
  } catch {
    /* leaving a directory behind is better than failing a completed task */
  }
}

/** One line for the task result, so the branch is visible without opening the UI. */
export function describeResult(result: WorktreeResult): string {
  if (result.empty) return `\n\n_No files changed — nothing to commit._`;
  if (!result.pushed) return `\n\n⚠️ ${result.note}`;
  const files = `${result.filesChanged} file${result.filesChanged === 1 ? "" : "s"}`;
  const link = result.prUrl
    ? `[Open pull request](${result.prUrl})`
    : `[Open a pull request](${result.compareUrl})`;
  return `\n\n📦 Committed ${files} to \`${result.branch}\`\n→ ${link}`;
}
