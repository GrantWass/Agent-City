import { execFileSync } from "node:child_process";
import path from "node:path";
import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { githubSlug } from "./worktree.js";

export interface Project {
  id: string;
  name: string;
  workspace_dir: string;
  github_repo: string | null;
  default_branch: string;
  category: string;
  risk_level: "low" | "medium" | "high";
  validation_commands: string;
  protected_paths: string;
  auto_pr: number;
  max_concurrent_workflows: number;
  daily_budget_usd: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectInput {
  id?: string;
  name?: string;
  workspaceDir?: string;
  githubRepo?: string | null;
  defaultBranch?: string;
  category?: string;
  riskLevel?: "low" | "medium" | "high";
  validationCommands?: string[];
  protectedPaths?: string[];
  autoPr?: boolean;
  maxConcurrentWorkflows?: number;
  dailyBudgetUsd?: number;
  enabled?: boolean;
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
}

function githubRepo(dir: string): string | null {
  try {
    return githubSlug(execFileSync("git", ["remote", "get-url", "origin"], { cwd: dir, encoding: "utf8" }).trim());
  } catch {
    return null;
  }
}

export function listProjects(): Project[] {
  return db.prepare(`SELECT * FROM projects ORDER BY category, name`).all() as Project[];
}

export function getProject(id: string): Project | undefined {
  return db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as Project | undefined;
}

export function createProject(input: ProjectInput): Project {
  const workspace = path.resolve(String(input.workspaceDir ?? "").trim());
  if (!input.workspaceDir?.trim()) throw new Error("Project workspace is required");
  let id = slug(input.id?.trim() || path.basename(workspace));
  const base = id;
  let suffix = 2;
  while (getProject(id)) id = `${base}-${suffix++}`;
  db.prepare(
    `INSERT INTO projects
      (id,name,workspace_dir,github_repo,default_branch,category,risk_level,
       validation_commands,protected_paths,auto_pr,max_concurrent_workflows,daily_budget_usd,enabled)
     VALUES (@id,@name,@workspace,@githubRepo,@defaultBranch,@category,@riskLevel,
       @validationCommands,@protectedPaths,@autoPr,@maxConcurrent,@dailyBudget,@enabled)`
  ).run({
    id,
    name: input.name?.trim() || path.basename(workspace),
    workspace,
    githubRepo: input.githubRepo === undefined ? githubRepo(workspace) : input.githubRepo,
    defaultBranch: input.defaultBranch?.trim() || "main",
    category: input.category?.trim() || "",
    riskLevel: input.riskLevel ?? "medium",
    validationCommands: JSON.stringify(input.validationCommands ?? []),
    protectedPaths: JSON.stringify(input.protectedPaths ?? [".env", "secrets.*", "*.pem"]),
    autoPr: input.autoPr === false ? 0 : 1,
    maxConcurrent: Math.max(1, Math.round(input.maxConcurrentWorkflows ?? 1)),
    dailyBudget: Math.max(0, Number(input.dailyBudgetUsd ?? 10)),
    enabled: input.enabled === false ? 0 : 1,
  });
  emitEvent({ type: "control" });
  return getProject(id)!;
}

export function updateProject(id: string, input: ProjectInput): Project | undefined {
  if (!getProject(id)) return undefined;
  const map: Record<string, [string, (value: unknown) => unknown]> = {
    name: ["name", String], workspaceDir: ["workspace_dir", (v) => path.resolve(String(v))],
    githubRepo: ["github_repo", (v) => v || null], defaultBranch: ["default_branch", String],
    category: ["category", String], riskLevel: ["risk_level", String],
    validationCommands: ["validation_commands", (v) => JSON.stringify(v ?? [])],
    protectedPaths: ["protected_paths", (v) => JSON.stringify(v ?? [])],
    autoPr: ["auto_pr", (v) => v ? 1 : 0],
    maxConcurrentWorkflows: ["max_concurrent_workflows", (v) => Math.max(1, Math.round(Number(v)))],
    dailyBudgetUsd: ["daily_budget_usd", (v) => Math.max(0, Number(v))],
    enabled: ["enabled", (v) => v ? 1 : 0],
  };
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, [column, transform]] of Object.entries(map)) {
    if (!(key in input)) continue;
    sets.push(`${column} = ?`);
    values.push(transform((input as Record<string, unknown>)[key]));
  }
  if (sets.length) {
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    emitEvent({ type: "control" });
  }
  return getProject(id);
}

/** Creates one project per distinct configured workspace without overwriting user choices. */
export function syncProjectsFromAgents(): number {
  const rows = db.prepare(
    `SELECT workspace_dir, MIN(name) AS name, MIN(category) AS category
     FROM agents WHERE workspace_dir IS NOT NULL AND trim(workspace_dir) != ''
     GROUP BY workspace_dir`
  ).all() as { workspace_dir: string; name: string; category: string }[];
  let created = 0;
  for (const row of rows) {
    let project = db.prepare(`SELECT * FROM projects WHERE workspace_dir = ?`).get(row.workspace_dir) as Project | undefined;
    if (!project) {
      project = createProject({ name: row.name, workspaceDir: row.workspace_dir, category: row.category });
      created++;
    }
    db.prepare(`UPDATE agents SET project_id = ? WHERE workspace_dir = ? AND project_id IS NULL`).run(project.id, row.workspace_dir);
    db.prepare(
      `UPDATE routines SET project_id = ? WHERE project_id IS NULL AND agent_id IN
       (SELECT id FROM agents WHERE project_id = ?)`
    ).run(project.id, project.id);
  }
  return created;
}

export function activeProjectKnowledge(projectId: string): string {
  const rows = db.prepare(
    `SELECT kind, title, content FROM project_knowledge
     WHERE project_id = ? AND status = 'active' ORDER BY reviewed_at DESC, id DESC LIMIT 20`
  ).all(projectId) as { kind: string; title: string; content: string }[];
  const decisions = db.prepare(
    `SELECT title, decision, rationale FROM decisions
     WHERE project_id = ? AND status = 'active' ORDER BY id DESC LIMIT 20`
  ).all(projectId) as { title: string; decision: string; rationale: string }[];
  if (!rows.length && !decisions.length) return "";
  return [
    "[Active project knowledge — current policy, not conversational speculation]",
    ...rows.map((r) => `- ${r.kind}: ${r.title} — ${r.content}`),
    ...decisions.map((d) => `- decision: ${d.title} — ${d.decision}${d.rationale ? ` (${d.rationale})` : ""}`),
  ].join("\n");
}
