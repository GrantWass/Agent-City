import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { db } from "./db.js";
import { restoreToolRegistrations, startTaskWorker } from "./agents.js";
import { taskRoutes } from "./routes/tasks.js";
import {
  CAPABILITIES,
  addAutoApprove,
  createAgent,
  deleteAgent,
  defaultAgentIds,
  getAgent,
  listAgents,
  listCategories,
  resetAgentPrompt,
  restoreDefaultAgents,
  seedDefaults,
  updateAgent,
  type AgentInput,
} from "./roster.js";
import {
  createRoutine,
  deleteRoutine,
  getRoutine,
  listRoutines,
  runRoutine,
  scheduleDescription,
  startRoutines,
  updateRoutine,
  type RoutineInput,
} from "./routines.js";
import {
  addTodo,
  clearCompleted,
  deleteTodo,
  listTodos,
  updateTodo,
  type TodoInput,
} from "./todos.js";
import { BACKENDS } from "./backends/index.js";
import { listModels } from "./models.js";
import { listToolServers } from "./tool-servers.js";
import { CRON_PRESETS, describeCron, isValidCron } from "./cron.js";
import { summarizeUsage } from "./usage.js";
import { buildDigest } from "./digest.js";
import { checkMcpServer, checkPath } from "./validate.js";
import type { McpServerSpec } from "./mcp.js";
import { bus, type AgentEvent } from "./events.js";
import { decideApproval, getDeniedApprovals, listPendingApprovals } from "./approvals.js";
import {
  activateConversation,
  createConversation,
  deleteConversation,
  getActiveConversationId,
  getConversationMessages,
  listConversations,
} from "./conversations.js";
import {
  addDecision,
  linkTheme,
  listDecisions,
  listFindings,
  listThemes,
  updateFinding,
} from "./findings.js";
import { createProject, getProject, listProjects, syncProjectsFromAgents, updateProject, type ProjectInput } from "./projects.js";
import { listIncidents, listProviderStates } from "./control.js";
import { listWorkflowRuns, startWorkflowWorker, workflowMetrics } from "./workflows.js";
import { startGithubSync, syncGithubPullRequests } from "./github.js";
import { startTelegram } from "./telegram.js";
import { buildDailyBriefing, sendDailyBriefing, startDailyBriefing } from "./briefing.js";
import { queryActivity, type ActivityQuery, type ActivityScope } from "./activity.js";

seedDefaults();
syncProjectsFromAgents();
restoreToolRegistrations();
startTaskWorker();

const app = Fastify({ logger: true });

// The default allow-list is GET/HEAD/POST; the config and todo endpoints are
// PATCH/DELETE, which the browser blocks at preflight without this.
await app.register(cors, {
  origin: true,
  methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
});
await app.register(websocket);
await app.register(taskRoutes);

// ---- Roster ------------------------------------------------------------------

app.get("/agents", async () => listAgents());

app.get("/capabilities", async () => CAPABILITIES);

app.get("/agents/categories", async () => listCategories());

app.get("/backends", async () => [...Object.keys(BACKENDS), "claude-code", "codex-cli"]);

// One flat list of concrete model choices; the backend rides along with each.
app.get("/models", async () => listModels());

// Ready-made tool servers, so attaching one never means typing a path.
app.get("/tool-servers", async () => listToolServers());

app.post<{ Body: AgentInput }>("/agents", async (req, reply) => {
  try {
    return reply.code(201).send(createAgent(req.body ?? {}));
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

app.get<{ Params: { id: string } }>("/agents/:id", async (req, reply) => {
  const agent = getAgent(req.params.id);
  if (!agent) return reply.code(404).send({ error: "No such agent" });
  return agent;
});

app.patch<{ Params: { id: string }; Body: AgentInput }>("/agents/:id", async (req, reply) => {
  try {
    const agent = updateAgent(req.params.id, req.body ?? {});
    if (!agent) return reply.code(404).send({ error: "No such agent" });
    return agent;
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

app.delete<{ Params: { id: string } }>("/agents/:id", async (req, reply) => {
  if (!deleteAgent(req.params.id)) return reply.code(404).send({ error: "No such agent" });
  return { ok: true };
});

// ---- Conversations -----------------------------------------------------------

app.get<{ Params: { id: string } }>("/agents/:id/messages", async (req) => {
  return getConversationMessages(getActiveConversationId(req.params.id));
});

app.get<{ Params: { id: string } }>("/agents/:id/conversations", async (req) => {
  return { active: getActiveConversationId(req.params.id), conversations: listConversations(req.params.id) };
});

app.post<{ Params: { id: string } }>("/agents/:id/conversations", async (req) => {
  return createConversation(req.params.id);
});

app.post<{ Params: { id: string; cid: string } }>(
  "/agents/:id/conversations/:cid/activate",
  async (req, reply) => {
    if (!activateConversation(req.params.id, Number(req.params.cid))) {
      return reply.code(404).send({ error: "No such conversation for this agent" });
    }
    return { ok: true };
  }
);

app.get<{ Params: { id: string; cid: string } }>(
  "/agents/:id/conversations/:cid/messages",
  async (req) => getConversationMessages(Number(req.params.cid))
);

app.delete<{ Params: { id: string; cid: string } }>(
  "/agents/:id/conversations/:cid",
  async (req, reply) => {
    if (!deleteConversation(req.params.id, Number(req.params.cid))) {
      return reply.code(404).send({ error: "No such conversation for this agent" });
    }
    return { ok: true };
  }
);

// ---- Approvals ---------------------------------------------------------------

app.get("/approvals", async () => listPendingApprovals());

app.post<{ Params: { id: string }; Body: { approved: boolean } }>(
  "/approvals/:id/decision",
  async (req, reply) => {
    if (!decideApproval(Number(req.params.id), Boolean(req.body?.approved))) {
      return reply.code(404).send({ error: "No pending approval with that id" });
    }
    return { ok: true };
  }
);

app.get<{ Params: { agentId: string } }>("/agents/:agentId/denials", async (req) => {
  return getDeniedApprovals(req.params.agentId);
});

// "Always allow": trust this tool for this agent from now on. Decides the
// pending request too, so one click both approves and stops future prompts.
app.post<{ Params: { id: string }; Body: { tool: string; approvalId?: number } }>(
  "/agents/:id/auto-approve",
  async (req, reply) => {
    const agent = addAutoApprove(req.params.id, req.body?.tool ?? "");
    if (!agent) return reply.code(404).send({ error: "No such agent, or no tool given" });
    if (typeof req.body?.approvalId === "number") decideApproval(req.body.approvalId, true);
    return agent;
  }
);

// ---- Todos -------------------------------------------------------------------

app.get<{ Querystring: { status?: string } }>("/todos", async (req) => {
  return listTodos(req.query.status);
});

app.post<{ Body: TodoInput }>("/todos", async (req, reply) => {
  try {
    return reply.code(201).send(addTodo(req.body ?? {}));
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

app.patch<{ Params: { id: string }; Body: TodoInput }>("/todos/:id", async (req, reply) => {
  const todo = updateTodo(Number(req.params.id), req.body ?? {});
  if (!todo) return reply.code(404).send({ error: "No such todo" });
  return todo;
});

app.delete<{ Params: { id: string } }>("/todos/:id", async (req, reply) => {
  if (!deleteTodo(Number(req.params.id))) return reply.code(404).send({ error: "No such todo" });
  return { ok: true };
});

app.post("/todos/clear-completed", async () => ({ removed: clearCompleted() }));

// ---- Control plane -----------------------------------------------------------

app.get("/projects", async () => listProjects());
app.post<{ Body: ProjectInput }>("/projects", async (req, reply) => {
  try { return reply.code(201).send(createProject(req.body ?? {})); }
  catch (err) { return reply.code(400).send({ error: (err as Error).message }); }
});
app.patch<{ Params: { id: string }; Body: ProjectInput }>("/projects/:id", async (req, reply) => {
  const project = updateProject(req.params.id, req.body ?? {});
  return project ?? reply.code(404).send({ error: "No such project" });
});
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
app.get<{ Params: { id: string } }>("/projects/:id", async (req, reply) => getProject(req.params.id) ?? reply.code(404).send({ error: "No such project" }));

// ---- Knowledge ---------------------------------------------------------------

app.get<{ Querystring: { status?: string } }>("/findings", async (req) =>
  listFindings(req.query.status)
);

app.patch<{ Params: { id: string }; Body: { status?: string; implementerAgentId?: string | null } }>(
  "/findings/:id",
  async (req, reply) => {
    const patch: Parameters<typeof updateFinding>[1] = {};
    if (req.body?.status !== undefined) patch.status = req.body.status as never;
    if (req.body?.implementerAgentId !== undefined) {
      patch.implementer_agent_id = req.body.implementerAgentId;
    }
    const finding = updateFinding(Number(req.params.id), patch);
    if (!finding) return reply.code(404).send({ error: "No such finding" });
    return finding;
  }
);

app.get("/decisions", async () => listDecisions());
app.post<{ Body: Parameters<typeof addDecision>[0] }>("/decisions", async (req, reply) => {
  try {
    return reply.code(201).send(addDecision(req.body));
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

app.get("/themes", async () => listThemes());
app.post<{ Body: { title: string; summary?: string; findingId: number } }>(
  "/themes/link",
  async (req, reply) => {
    try {
      return linkTheme(req.body.title, req.body.summary ?? "", Number(req.body.findingId));
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  }
);

// ---- Routines ----------------------------------------------------------------

app.get("/routines", async () =>
  listRoutines().map((r) => ({ ...r, scheduleText: scheduleDescription(r) }))
);

app.get("/cron/presets", async () => CRON_PRESETS);

app.get<{ Querystring: { expr?: string } }>("/cron/describe", async (req) => {
  const expr = req.query.expr ?? "";
  return { valid: isValidCron(expr), description: describeCron(expr) };
});

app.post<{ Body: RoutineInput }>("/routines", async (req, reply) => {
  try {
    return reply.code(201).send(createRoutine(req.body ?? {}));
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

app.patch<{ Params: { id: string }; Body: RoutineInput }>("/routines/:id", async (req, reply) => {
  try {
    const routine = updateRoutine(req.params.id, req.body ?? {});
    if (!routine) return reply.code(404).send({ error: "No such routine" });
    return routine;
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

app.delete<{ Params: { id: string } }>("/routines/:id", async (req, reply) => {
  if (!deleteRoutine(req.params.id)) return reply.code(404).send({ error: "No such routine" });
  return { ok: true };
});

app.post<{ Params: { id: string } }>("/routines/:id/run", async (req, reply) => {
  const routine = getRoutine(req.params.id);
  if (!routine) return reply.code(404).send({ error: "No such routine" });
  try {
    return { taskId: runRoutine(routine) };
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }
});

// ---- Digest ------------------------------------------------------------------

// What ran while nobody was watching, in one call.
app.get<{ Querystring: { hours?: string } }>("/digest", async (req) => {
  return buildDigest(Number(req.query.hours ?? 24));
});

// ---- Usage -------------------------------------------------------------------

app.get<{ Querystring: { days?: string } }>("/usage", async (req) => {
  return summarizeUsage(Number(req.query.days ?? 30));
});

// ---- Config validation -------------------------------------------------------

app.post<{ Body: { spec: McpServerSpec } }>("/validate/mcp-server", async (req, reply) => {
  const spec = req.body?.spec;
  if (!spec) return reply.code(400).send({ error: "Missing 'spec' in body" });
  return checkMcpServer(spec);
});

app.post<{ Body: { path: string; expect?: "dir" | "file" } }>(
  "/validate/path",
  async (req, reply) => {
    const target = req.body?.path;
    if (typeof target !== "string") {
      return reply.code(400).send({ error: "Missing 'path' string in body" });
    }
    return checkPath(target, req.body.expect === "file" ? "file" : "dir");
  }
);

// ---- Defaults ----------------------------------------------------------------

app.get("/agents/defaults", async () => defaultAgentIds());

app.post<{ Params: { id: string } }>("/agents/:id/reset-prompt", async (req, reply) => {
  const agent = resetAgentPrompt(req.params.id);
  if (!agent) {
    return reply.code(404).send({ error: "No such agent, or it has no shipped default" });
  }
  return agent;
});

app.post("/agents/restore-defaults", async () => ({ restored: restoreDefaultAgents() }));

// ---- Live events -------------------------------------------------------------

app.register(async (fastify) => {
  fastify.get("/ws", { websocket: true }, (socket) => {
    const onEvent = (event: AgentEvent) => socket.send(JSON.stringify(event));
    bus.on("event", onEvent);
    socket.on("close", () => bus.off("event", onEvent));
  });
});

if (!process.env.ROUTINES_DISABLED) {
  startRoutines((msg) => app.log.info(msg));
}
startWorkflowWorker();
startGithubSync();
startTelegram((message) => app.log.info(message));
startDailyBriefing((message) => app.log.info(message));

// Conversations from routines that open a fresh thread would silt up the list
// forever; keep the last two weeks.
function pruneOldRoutineConversations(days = 14) {
  const ids = db
    .prepare(
      `SELECT c.id FROM conversations c
       JOIN routines r ON r.agent_id = c.agent_id AND c.title LIKE '[' || r.title || ']%'
       WHERE r.fresh_conversation = 1 AND c.created_at < datetime('now', ?)`
    )
    .all(`-${days} days`) as { id: number }[];
  for (const { id } of ids) {
    db.prepare(`DELETE FROM messages_fts WHERE conversation_id = ?`).run(id);
    db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
  }
}
setInterval(() => pruneOldRoutineConversations(), 24 * 60 * 60 * 1000);
pruneOldRoutineConversations();

const port = Number(process.env.PORT ?? 3001);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
