import type { FastifyInstance } from "fastify";
import { listIncidents, listProviderStates } from "../control.js";
import { buildDailyBriefing, sendDailyBriefing } from "../briefing.js";
import { syncGithubPullRequests } from "../github.js";
import { createProject, getProject, listProjects, updateProject, type ProjectInput } from "../projects.js";
import { queryActivity, type ActivityQuery, type ActivityScope } from "../activity.js";
import { listWorkflowRuns, workflowMetrics } from "../workflows.js";

export async function controlPlaneRoutes(app: FastifyInstance) {
  app.get("/projects", async () => listProjects());
  app.post<{ Body: ProjectInput }>("/projects", async (req, reply) => {
    try { return reply.code(201).send(createProject(req.body ?? {})); }
    catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
  });
  app.patch<{ Params: { id: string }; Body: ProjectInput }>("/projects/:id", async (req, reply) => {
    const project = updateProject(req.params.id, req.body ?? {});
    return project ?? reply.code(404).send({ error: "No such project" });
  });
  app.get<{ Params: { id: string } }>("/projects/:id", async (req, reply) => getProject(req.params.id) ?? reply.code(404).send({ error: "No such project" }));

  app.get("/workflows", async () => listWorkflowRuns());
  app.get<{ Querystring: { days?: string } }>("/workflow-metrics", async (req) => workflowMetrics(Number(req.query.days ?? 30)));
  app.get("/provider-health", async () => listProviderStates());
  app.get<{ Querystring: Record<string, string | undefined> }>("/activity", async (req, reply) => {
    try {
      return queryActivity({
        scope: String(req.query.scope ?? "tasks") as ActivityScope,
        agentId: req.query.agentId, projectId: req.query.projectId,
        start: req.query.start, end: req.query.end,
        failuresOnly: req.query.failuresOnly === "true",
        workflowRunId: req.query.workflowRunId ? Number(req.query.workflowRunId) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      } satisfies ActivityQuery);
    } catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
  });
  app.get("/briefing/preview", async () => buildDailyBriefing());
  app.post("/briefing/send", async () => ({ sent: await sendDailyBriefing() }));
  app.get<{ Querystring: { status?: string } }>("/incidents", async (req) => listIncidents(req.query.status ?? "open"));
  app.post("/github/sync", async () => { await syncGithubPullRequests(); return { ok: true }; });
}
