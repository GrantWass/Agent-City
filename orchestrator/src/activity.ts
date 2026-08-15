import { db } from "./db.js";

export type ActivityScope = "tasks" | "workflows" | "workflow_steps" | "routines" | "findings" | "incidents" | "usage" | "github";

export interface ActivityQuery {
  scope: ActivityScope;
  agentId?: string;
  projectId?: string;
  start?: string;
  end?: string;
  failuresOnly?: boolean;
  workflowRunId?: number;
  limit?: number;
}

function dateValue(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
  return date.toISOString().replace("T", " ").slice(0, 19);
}

interface ScopeSpec {
  select: string;
  from: string;
  time: string;
  agent?: string;
  project?: string;
  failure?: string;
  workflow?: string;
}

const SPECS: Record<ActivityScope, ScopeSpec> = {
  tasks: {
    select: `t.id,t.agent_id,a.project_id,t.status,t.text,COALESCE(t.error,t.result,'') AS detail,t.created_at,t.finished_at`,
    from: `tasks t LEFT JOIN agents a ON a.id=t.agent_id`, time: "t.created_at", agent: "t.agent_id", project: "a.project_id", failure: `t.status='error'`,
  },
  workflows: {
    select: `w.id,w.workflow_type,w.project_id,w.routine_id,w.status,w.current_step,COALESCE(w.error,w.result,'') AS detail,w.created_at,w.updated_at,w.finished_at`,
    from: `workflow_runs w`, time: "w.created_at", project: "w.project_id", failure: `w.status='failed'`, workflow: "w.id",
    agent: `EXISTS (SELECT 1 FROM workflow_steps af WHERE af.run_id=w.id AND af.agent_id=?)`,
  },
  workflow_steps: {
    select: `s.id,s.run_id,w.project_id,s.step_type,s.agent_id,s.status,s.attempt,s.max_attempts,s.not_before,s.task_id,COALESCE(s.error,s.result,'') AS detail,s.started_at,s.finished_at,s.created_at`,
    from: `workflow_steps s JOIN workflow_runs w ON w.id=s.run_id`, time: "s.created_at", agent: "s.agent_id", project: "w.project_id", failure: `s.status='failed' OR s.error IS NOT NULL`, workflow: "s.run_id",
  },
  routines: {
    select: `rr.id,rr.routine_id,rr.agent_id,rr.project_id,rr.status,COALESCE(rr.error,rr.result,'') AS detail,rr.created_at,rr.started_at,rr.finished_at`,
    from: `routine_runs rr`, time: "rr.created_at", agent: "rr.agent_id", project: "rr.project_id", failure: `rr.status='error'`, workflow: "rr.workflow_run_id",
  },
  findings: {
    select: `f.id,f.project_id,f.investigator_agent_id,f.implementer_agent_id,f.kind,f.title,f.status,f.confidence,f.verification_status,f.pr_url,f.created_at,f.updated_at`,
    from: `findings f`, time: "f.created_at", project: "f.project_id", failure: `f.status IN ('failed','rejected') OR f.verification_status='checks_failed'`,
    agent: `(f.investigator_agent_id=? OR f.implementer_agent_id=?)`,
  },
  incidents: {
    select: `i.incident_key,i.title,i.status,i.severity,i.occurrence_count,i.message,i.first_seen_at,i.last_seen_at,i.resolved_at`,
    from: `incidents i`, time: "i.first_seen_at", failure: `i.status='open'`,
  },
  usage: {
    select: `u.id,u.agent_id,a.project_id,u.backend,u.model,u.input_tokens,u.output_tokens,u.cost_usd,u.created_at`,
    from: `usage_events u LEFT JOIN agents a ON a.id=u.agent_id`, time: "u.created_at", agent: "u.agent_id", project: "a.project_id",
  },
  github: {
    select: `g.finding_id,f.project_id,f.title,g.pr_url,g.state,g.merge_state_status,g.review_decision,g.checks_status,g.checks_json,g.synced_at`,
    from: `github_pr_state g JOIN findings f ON f.id=g.finding_id`, time: "g.synced_at", project: "f.project_id", failure: `g.checks_status='checks_failed'`,
    agent: `(f.investigator_agent_id=? OR f.implementer_agent_id=?)`,
  },
};

export function queryActivity(input: ActivityQuery) {
  const spec = SPECS[input.scope];
  if (!spec) throw new Error(`Unknown activity scope: ${input.scope}`);
  if (input.agentId && !spec.agent) throw new Error(`Agent filtering is not available for ${input.scope}`);
  if (input.projectId && !spec.project) throw new Error(`Project filtering is not available for ${input.scope}`);
  if (input.failuresOnly && !spec.failure) throw new Error(`Failure filtering is not available for ${input.scope}`);
  if (input.workflowRunId !== undefined && !spec.workflow) throw new Error(`Workflow filtering is not available for ${input.scope}`);
  const clauses: string[] = [];
  const values: unknown[] = [];
  const addFilter = (expression: string | undefined, value: unknown, repeats = 1) => {
    if (!expression || value === undefined || value === null || value === "") return;
    clauses.push(expression.includes("?") ? expression : `${expression}=?`);
    for (let i = 0; i < repeats; i++) values.push(value);
  };
  addFilter(spec.agent, input.agentId, spec.agent?.match(/\?/g)?.length ?? 1);
  addFilter(spec.project, input.projectId);
  const start = dateValue(input.start);
  const end = dateValue(input.end);
  if (start) { clauses.push(`${spec.time}>=?`); values.push(start); }
  if (end) { clauses.push(`${spec.time}<=?`); values.push(end); }
  if (input.failuresOnly && spec.failure) clauses.push(`(${spec.failure})`);
  if (input.workflowRunId !== undefined && spec.workflow) addFilter(spec.workflow, Math.round(input.workflowRunId));
  const limit = Math.max(1, Math.min(100, Math.round(Number(input.limit) || 20)));
  const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
  const records = db.prepare(`SELECT ${spec.select} FROM ${spec.from}${where} ORDER BY ${spec.time} DESC LIMIT ?`).all(...values, limit) as Record<string, unknown>[];
  if (input.scope === "github") {
    for (const row of records) {
      try { row.checks = JSON.parse(String(row.checks_json ?? "[]")); } catch { row.checks = []; }
      delete row.checks_json;
    }
  }
  const usageTotals = input.scope === "usage" ? db.prepare(
    `SELECT COALESCE(sum(u.input_tokens),0) AS inputTokens,
      COALESCE(sum(u.output_tokens),0) AS outputTokens,COALESCE(sum(u.cost_usd),0) AS costUsd
     FROM ${spec.from}${where}`
  ).get(...values) as { inputTokens: number; outputTokens: number; costUsd: number } : undefined;
  const totals = usageTotals ? { ...usageTotals, costUsd: Math.round(usageTotals.costUsd * 1_000_000) / 1_000_000 } : undefined;
  return { scope: input.scope, filters: { agentId: input.agentId, projectId: input.projectId, start, end, failuresOnly: Boolean(input.failuresOnly), workflowRunId: input.workflowRunId }, count: records.length, totals, records };
}
