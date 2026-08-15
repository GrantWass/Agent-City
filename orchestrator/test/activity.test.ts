import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import { queryActivity } from "../src/activity.js";

beforeEach(() => {
  for (const table of ["github_pr_state", "workflow_steps", "workflow_runs", "findings", "usage_events", "tasks", "agents", "projects"]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare(`INSERT INTO projects (id,name,workspace_dir) VALUES ('alpha','Alpha','/tmp/activity-alpha')`).run();
  db.prepare(`INSERT INTO agents (id,name,project_id) VALUES ('builder','Builder','alpha'),('other','Other',NULL)`).run();
});

describe("operational activity queries", () => {
  it("filters failures by agent, project, and date range", () => {
    db.prepare(`INSERT INTO tasks (agent_id,text,status,error) VALUES ('builder','bad task','error','boom'),('builder','good task','done',NULL),('other','other task','error','nope')`).run();
    const result = queryActivity({ scope: "tasks", agentId: "builder", projectId: "alpha", start: "2020-01-01", failuresOnly: true });
    expect(result.count).toBe(1);
    expect(result.records[0]).toMatchObject({ agent_id: "builder", text: "bad task", detail: "boom" });
  });

  it("returns full step attempts for one workflow", () => {
    const run = db.prepare(`INSERT INTO workflow_runs (workflow_type,project_id,status) VALUES ('test','alpha','running')`).run();
    const runId = Number(run.lastInsertRowid);
    db.prepare(`INSERT INTO workflow_steps (run_id,step_type,agent_id,status,attempt,error) VALUES (?,'implement','builder','pending',1,'retry later')`).run(runId);
    const result = queryActivity({ scope: "workflow_steps", workflowRunId: runId });
    expect(result.records[0]).toMatchObject({ run_id: runId, attempt: 1 });
    expect(result.records[0].detail).toBe("retry later");
  });

  it("totals token and dollar usage and exposes GitHub review state", () => {
    db.prepare(`INSERT INTO usage_events (agent_id,backend,model,input_tokens,output_tokens,cost_usd) VALUES ('builder','codex-cli','codex',100,25,0.75)`).run();
    db.prepare(`INSERT INTO usage_events (agent_id,backend,model,input_tokens,output_tokens,cost_usd) VALUES ('builder','codex-cli','codex',20,5,0.10)`).run();
    expect(queryActivity({ scope: "usage", projectId: "alpha", limit: 1 }).totals).toEqual({ inputTokens: 120, outputTokens: 30, costUsd: 0.85 });
    const finding = db.prepare(
      `INSERT INTO findings (project_id,source_task_id,investigator_agent_id,kind,title,summary,evidence,acceptance_criteria)
       VALUES ('alpha',1,'builder','bug','Broken check','summary','evidence','fixed')`
    ).run();
    db.prepare(
      `INSERT INTO github_pr_state (finding_id,pr_url,state,merge_state_status,review_decision,checks_status,checks_json)
       VALUES (?,'https://github.com/o/r/pull/1','OPEN','BLOCKED','REVIEW_REQUIRED','checks_failed','[]')`
    ).run(Number(finding.lastInsertRowid));
    const github = queryActivity({ scope: "github", projectId: "alpha", failuresOnly: true });
    expect(github.records[0]).toMatchObject({ review_decision: "REVIEW_REQUIRED", checks_status: "checks_failed" });
  });
});
