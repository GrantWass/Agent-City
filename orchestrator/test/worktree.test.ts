import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  finishWorktree,
  githubSlug,
  isGitRepo,
  openWorktree,
  removeWorktree,
} from "../src/worktree.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** safe.bareRepository=explicit is set globally here, so the stand-in remote has
 * to be addressed by --git-dir rather than by cwd. */
function bare(...args: string[]): string {
  return execFileSync("git", ["--git-dir", origin, ...args], { encoding: "utf8" }).trim();
}

let root: string;
let repo: string;
let origin: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-test-"));
  origin = path.join(root, "origin.git");
  repo = path.join(root, "checkout");

  // A bare repo stands in for GitHub, so push is exercised for real.
  fs.mkdirSync(origin);
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin], { encoding: "utf8" });
  git(root, "clone", "--quiet", origin, "checkout");
  git(repo, "config", "user.email", "test@localhost");
  git(repo, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "app.ts"), "export const shipped = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "initial");
  git(repo, "push", "--quiet", "-u", "origin", "main");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("repo detection", () => {
  it("recognises a git repo and rejects a plain directory", async () => {
    expect(await isGitRepo(repo)).toBe(true);
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain);
    expect(await isGitRepo(plain)).toBe(false);
  });

  it("returns no handle for a non-repo workspace, so the caller runs in place", async () => {
    const plain = path.join(root, "plain2");
    fs.mkdirSync(plain);
    expect(await openWorktree(plain, "agent", "some task")).toBeNull();
  });
});

describe("github slug", () => {
  it("reads owner/repo from https and ssh remotes", () => {
    expect(githubSlug("https://github.com/GrantWass/skeptic.git")).toBe("GrantWass/skeptic");
    expect(githubSlug("https://github.com/GrantWass/skeptic")).toBe("GrantWass/skeptic");
    expect(githubSlug("git@github.com:GrantWass/skeptic.git")).toBe("GrantWass/skeptic");
    expect(githubSlug("https://gitlab.com/x/y.git")).toBeNull();
  });
});

describe("isolation from the user's checkout", () => {
  it("branches into a separate directory, leaving the checkout on its own branch", async () => {
    const handle = (await openWorktree(repo, "kalshi", "Improve the fee model"))!;
    expect(handle.dir).not.toContain(repo);
    expect(handle.branch).toMatch(/^agents\/kalshi\/\d{8}-\d{6}-[0-9a-f]{4}-improve-the-fee-model$/);
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(fs.existsSync(path.join(handle.dir, "app.ts"))).toBe(true);
    await removeWorktree(handle);
  });

  it("never commits the user's uncommitted work", async () => {
    // The real repos all looked like this: work in progress sitting in the tree,
    // including deletions. Committing "everything that changed" would take it.
    fs.writeFileSync(path.join(repo, "app.ts"), "export const halfFinished = 2;\n");
    fs.writeFileSync(path.join(repo, "scratch.txt"), "notes to self\n");
    fs.rmSync(path.join(repo, "app.ts"));
    fs.writeFileSync(path.join(repo, "app.ts"), "export const halfFinished = 2;\n");

    const handle = (await openWorktree(repo, "kalshi", "add a helper"))!;
    fs.writeFileSync(path.join(handle.dir, "helper.ts"), "export const helper = () => 1;\n");
    const result = await finishWorktree(handle, { title: "Added a helper", outcome: "Added a helper" });

    expect(result.empty).toBe(false);
    expect(result.pushed).toBe(true);
    const committed = bare("show", "--name-only", "--format=", result.branch).split("\n");
    expect(committed).toEqual(["helper.ts"]);
    // The checkout still has its work in progress, uncommitted.
    expect(fs.readFileSync(path.join(repo, "app.ts"), "utf8")).toContain("halfFinished");
    expect(git(repo, "status", "--porcelain")).toContain("scratch.txt");
  });

  it("never commits the node_modules symlink it made for the agent", async () => {
    // The first live run shipped a stray `node_modules` symlink blob in its PR:
    // the link is scaffolding so the agent can build, not a change to review.
    fs.mkdirSync(path.join(repo, "node_modules", "left-pad"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), '{"name":"demo"}\n');
    git(repo, "add", "package.json");
    git(repo, "commit", "--quiet", "-m", "add package.json");
    git(repo, "push", "--quiet", "origin", "main");

    const handle = (await openWorktree(repo, "portfolio", "tweak the layout"))!;
    expect(handle.links.length).toBeGreaterThan(0);
    // The agent can resolve dependencies while it works.
    expect(fs.existsSync(path.join(handle.dir, "node_modules", "left-pad"))).toBe(true);

    fs.writeFileSync(path.join(handle.dir, "layout.css"), "body { margin: 0 }\n");
    const result = await finishWorktree(handle, { title: "Tweaked the layout", outcome: "Tweaked the layout" });

    const committed = bare("show", "--name-only", "--format=", result.branch).split("\n");
    expect(committed).toEqual(["layout.css"]);
  });

  it("branches from the remote tip, not the dirty local HEAD", async () => {
    fs.writeFileSync(path.join(repo, "app.ts"), "local mess\n");
    const handle = (await openWorktree(repo, "a", "task"))!;
    expect(fs.readFileSync(path.join(handle.dir, "app.ts"), "utf8")).toBe("export const shipped = 1;\n");
    await removeWorktree(handle);
  });
});

describe("finishing a run", () => {
  it("reports empty and cleans up when the agent only read", async () => {
    const handle = (await openWorktree(repo, "a", "just look around"))!;
    const result = await finishWorktree(handle, { title: "I looked and changed nothing", outcome: "I looked and changed nothing" });
    expect(result.empty).toBe(true);
    expect(result.filesChanged).toBe(0);
    expect(fs.existsSync(handle.dir)).toBe(false);
    // No branch was pushed for a run that did nothing.
    expect(bare("branch", "--list", result.branch)).toBe("");
  });

  it("pushes work the agent committed itself, with a clean index", async () => {
    // An agent with permissions skipped has git too. One staged and committed its
    // own test file, leaving nothing in the index; "nothing staged" was read as
    // "nothing happened" and the worktree was deleted with the commit on it.
    const handle = (await openWorktree(repo, "skeptic", "add tests"))!;
    fs.writeFileSync(path.join(handle.dir, "test_kelly.py"), "def test(): pass\n");
    git(handle.dir, "-c", "user.email=a@b", "-c", "user.name=Agent", "add", "test_kelly.py");
    git(handle.dir, "-c", "user.email=a@b", "-c", "user.name=Agent", "commit", "--quiet",
      "-m", "Add unit tests for kelly stake sizing");
    expect(git(handle.dir, "status", "--porcelain")).toBe("");

    const result = await finishWorktree(handle, { title: "Added tests", outcome: "Added tests" });

    expect(result.empty).toBe(false);
    expect(result.pushed).toBe(true);
    expect(result.filesChanged).toBe(1);
    // The agent's own commit message survives rather than being rewritten.
    expect(bare("log", "-1", "--format=%s", result.branch)).toBe(
      "Add unit tests for kelly stake sizing"
    );
  });

  it("pushes both the agent's commit and anything it left uncommitted", async () => {
    const handle = (await openWorktree(repo, "skeptic", "mixed work"))!;
    fs.writeFileSync(path.join(handle.dir, "committed.py"), "x = 1\n");
    git(handle.dir, "-c", "user.email=a@b", "-c", "user.name=Agent", "add", "committed.py");
    git(handle.dir, "-c", "user.email=a@b", "-c", "user.name=Agent", "commit", "--quiet", "-m", "first");
    fs.writeFileSync(path.join(handle.dir, "leftover.py"), "y = 2\n");

    const result = await finishWorktree(handle, { title: "Mixed work", outcome: "Mixed work" });
    expect(result.pushed).toBe(true);
    expect(result.filesChanged).toBe(2);
    const files = bare("diff", "--name-only", `main..${result.branch}`).split("\n").sort();
    expect(files).toEqual(["committed.py", "leftover.py"]);
  });

  it("titles the commit with the finding, not the instruction the agent was given", async () => {
    // Every early PR was titled "[finding #N] Independently verify and, only if
    // verified, implement this finding." — the prompt's first line, which says
    // nothing about the change.
    const handle = (await openWorktree(repo, "kalshi-builder", "implement finding 3"))!;
    fs.writeFileSync(path.join(handle.dir, "engine.py"), "kelly = edge / p\n");
    const result = await finishWorktree(handle, {
      title: "[finding #3] NO-side trades use the wrong Kelly denominator",
      outcome: "Verified and fixed.\n\nNO Kelly now divides by p_market.",
      details: "Evidence: decision_engine.py:159",
    });

    expect(bare("log", "-1", "--format=%s", result.branch)).toBe(
      "[finding #3] NO-side trades use the wrong Kelly denominator"
    );
    expect(bare("log", "-1", "--format=%b", result.branch)).toContain("NO Kelly now divides");
  });

  it("rewrites the throwaway worktree path out of the report", async () => {
    // The worktree is deleted moments later, so an absolute path an agent quotes
    // is a dead link by the time a human opens the PR.
    const handle = (await openWorktree(repo, "nnviz-builder", "fix the panel"))!;
    fs.writeFileSync(path.join(handle.dir, "panel.tsx"), "export const x = 1;\n");
    const result = await finishWorktree(handle, {
      title: "Fix the panel",
      outcome: `Changed ${handle.dir}/panel.tsx so it refetches.`,
    });

    const body = bare("log", "-1", "--format=%b", result.branch);
    expect(body).not.toContain(handle.dir);
    expect(body).toContain("Changed panel.tsx so it refetches.");
  });

  it("pushes a branch and builds a compare link", async () => {
    // A GitHub remote is needed for the link; the bare repo stands in for push.
    git(repo, "remote", "set-url", "--push", "origin", origin);
    git(repo, "remote", "set-url", "origin", "https://github.com/GrantWass/demo.git");
    git(repo, "config", `remote.origin.pushurl`, origin);

    const handle = (await openWorktree(repo, "nnviz", "fix the optimizer"))!;
    fs.writeFileSync(path.join(handle.dir, "opt.py"), "x = 1\n");
    const result = await finishWorktree(handle, { title: "Fixed it", outcome: "Fixed it" });

    expect(result.pushed).toBe(true);
    expect(result.filesChanged).toBe(1);
    expect(result.compareUrl).toBe(
      `https://github.com/GrantWass/demo/compare/${result.branch}?expand=1`
    );
  });

  it("keeps the work when the push fails rather than discarding it", async () => {
    const handle = (await openWorktree(repo, "a", "task"))!;
    fs.writeFileSync(path.join(handle.dir, "new.ts"), "export const x = 1;\n");
    fs.rmSync(origin, { recursive: true, force: true });

    const result = await finishWorktree(handle, { title: "Work that cannot be pushed", outcome: "Work that cannot be pushed" });
    expect(result.pushed).toBe(false);
    expect(result.note).toMatch(/push failed/i);
    // The commit survives locally, so nothing the agent did is lost.
    expect(fs.existsSync(handle.dir)).toBe(true);
    expect(git(handle.dir, "log", "-1", "--format=%s")).toBe("Work that cannot be pushed");
  });
});
