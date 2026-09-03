import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { projectCapacityAvailable, providerAvailable, quotaResetAt, recordProviderFailure, getProviderState, listProviderStates, markProviderAvailable } from "../src/control.js";
import { createProject, syncProjectsFromAgents } from "../src/projects.js";
import { enqueueInvestigationWorkflow, listWorkflowRuns } from "../src/workflows.js";

beforeEach(() => {
  for (const table of ["workflow_steps", "workflow_runs", "routine_runs", "provider_state", "incidents", "projects"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare(`DELETE FROM routines`).run();
  db.prepare(`DELETE FROM agents`).run();
});

describe("project registry", () => {
  it("discovers configured workspaces and links their agents", () => {
    db.prepare(`INSERT INTO agents (id,name,workspace_dir) VALUES ('a','Alpha','/tmp/alpha-project')`).run();
    expect(syncProjectsFromAgents()).toBe(1);
    const project = db.prepare(`SELECT * FROM projects`).get() as { id: string };
    expect(project.id).toContain("alpha-project");
    expect((db.prepare(`SELECT project_id FROM agents WHERE id='a'`).get() as { project_id: string }).project_id).toBe(project.id);
  });

  it("stores project safety and budget policy", () => {
    const project = createProject({ workspaceDir: "/tmp/beta", dailyBudgetUsd: 3, protectedPaths: ["config/live.json"] });
    expect(project.daily_budget_usd).toBe(3);
    expect(JSON.parse(project.protected_paths)).toContain("config/live.json");
  });
});

describe("provider health", () => {
  it("opens a cooldown for quota errors with a reset", () => {
    const error = new Error("You've hit your limit · resets 12am (America/Chicago)");
    expect(quotaResetAt(error)).toBeInstanceOf(Date);
    expect(recordProviderFailure("claude-code", error)).toBeInstanceOf(Date);
    expect(providerAvailable("claude-code")).toBe(false);
  });

  it("lazily recovers an expired unavailability on read", () => {
    recordProviderFailure("claude-code", new Error("You've hit your limit · resets in 1 hour"));
    db.prepare(`UPDATE provider_state SET unavailable_until=datetime('now','-1 minute') WHERE provider='claude-code'`).run();
    expect(getProviderState("claude-code")).toMatchObject({ status: "available", failure_reason: null });
    expect(listProviderStates()).toMatchObject([{ provider: "claude-code", status: "available" }]);
    expect((db.prepare(`SELECT status FROM incidents WHERE incident_key='provider:claude-code:quota'`).get() as { status: string }).status).toBe("resolved");
  });

  it("recovers a degraded provider once its last failure goes stale", () => {
    markProviderAvailable("codex-cli");
    recordProviderFailure("codex-cli", new Error("spawn codex ENOENT"));
    expect(getProviderState("codex-cli").status).toBe("degraded");
    db.prepare(`UPDATE provider_state SET checked_at=datetime('now','-16 minutes') WHERE provider='codex-cli'`).run();
    expect(getProviderState("codex-cli")).toMatchObject({ status: "available", consecutive_failures: 0 });
  });
});

describe("durable workflow queue", () => {
  it("persists the investigation step before any task starts", () => {
    db.prepare(`INSERT INTO agents (id,name,model_backend,model) VALUES ('investigator','I','claude-code','claude-code')`).run();
    db.prepare(`INSERT INTO routines (id,agent_id,title,prompt) VALUES ('nightly','investigator','Nightly','inspect')`).run();
    const rr = db.prepare(`INSERT INTO routine_runs (routine_id,agent_id) VALUES ('nightly','investigator')`).run();
    const id = enqueueInvestigationWorkflow({
      routineId: "nightly", routineRunId: Number(rr.lastInsertRowid), projectId: null,
      investigatorAgentId: "investigator", implementerAgentId: null, prompt: "inspect", autoDispatch: false,
    });
    expect(listWorkflowRuns()).toMatchObject([{ id, status: "queued", current_step: "investigate" }]);
    expect((db.prepare(`SELECT status FROM workflow_steps WHERE run_id=?`).get(id) as { status: string }).status).toBe("pending");
  });

  it("does not block a workflow's next step on its own project slot", () => {
    const project = createProject({ workspaceDir: "/tmp/capacity", maxConcurrentWorkflows: 1 });
    const first = db.prepare(
      `INSERT INTO workflow_runs (workflow_type,project_id,status) VALUES ('test',?,'running')`
    ).run(project.id);
    expect(projectCapacityAvailable(project.id, Number(first.lastInsertRowid))).toBe(true);
    db.prepare(`INSERT INTO workflow_runs (workflow_type,project_id,status) VALUES ('test',?,'running')`).run(project.id);
    expect(projectCapacityAvailable(project.id, Number(first.lastInsertRowid))).toBe(false);
  });
});
