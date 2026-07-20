import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { db } from "./db.js";
import {
  AGENTS,
  DAILY_IMPROVEMENT_MARKER,
  dailyImprovementPrompt,
  ensureAgentRow,
  getTask,
  restoreToolRegistrations,
  setAgentBackend,
  submitTask,
} from "./agents.js";
import { BACKENDS, type BackendId } from "./backends/index.js";
import { bus, type AgentEvent } from "./events.js";
import { decideApproval, listPendingApprovals } from "./approvals.js";
import {
  activateConversation,
  createConversation,
  deleteConversation,
  getActiveConversationId,
  getConversationMessages,
  listConversations,
} from "./conversations.js";

for (const agent of AGENTS) ensureAgentRow(agent);

// Purge agents (and their data) that are no longer part of the roster.
{
  const placeholders = AGENTS.map(() => "?").join(",");
  const ids = AGENTS.map((a) => a.id);
  db.prepare(`DELETE FROM messages_fts WHERE agent_id NOT IN (${placeholders})`).run(...ids);
  db.prepare(`DELETE FROM messages WHERE agent_id NOT IN (${placeholders})`).run(...ids);
  db.prepare(`DELETE FROM conversations WHERE agent_id NOT IN (${placeholders})`).run(...ids);
  db.prepare(`DELETE FROM tool_registrations WHERE agent_id NOT IN (${placeholders})`).run(...ids);
  db.prepare(`DELETE FROM agents WHERE id NOT IN (${placeholders})`).run(...ids);
}

restoreToolRegistrations();

const app = Fastify({ logger: true });

await app.register(cors, { origin: true });
await app.register(websocket);

app.get("/agents", async () => {
  return db.prepare(`SELECT id, name, role, model_backend, model, status FROM agents`).all();
});

app.get("/backends", async () => {
  return Object.keys(BACKENDS);
});

app.post<{
  Params: { id: string };
  Body: { modelBackend: BackendId | "claude-code"; model: string };
}>(
  "/agents/:id/backend",
  async (req, reply) => {
    const { modelBackend, model } = req.body;
    if (modelBackend !== "claude-code" && !BACKENDS[modelBackend]) {
      return reply.code(400).send({ error: `Unknown backend: ${modelBackend}` });
    }
    if (!model || typeof model !== "string") {
      return reply.code(400).send({ error: "Missing 'model' string in body" });
    }
    setAgentBackend(req.params.id, modelBackend, model);
    return { ok: true };
  }
);

app.get<{ Params: { id: string } }>("/agents/:id/messages", async (req) => {
  return getConversationMessages(getActiveConversationId(req.params.id));
});

app.get<{ Params: { id: string } }>("/agents/:id/conversations", async (req) => {
  const active = getActiveConversationId(req.params.id);
  return { active, conversations: listConversations(req.params.id) };
});

app.post<{ Params: { id: string } }>("/agents/:id/conversations", async (req) => {
  return createConversation(req.params.id);
});

app.post<{ Params: { id: string; cid: string } }>(
  "/agents/:id/conversations/:cid/activate",
  async (req, reply) => {
    const ok = activateConversation(req.params.id, Number(req.params.cid));
    if (!ok) return reply.code(404).send({ error: "No such conversation for this agent" });
    return { ok: true };
  }
);

app.get<{ Params: { id: string; cid: string } }>(
  "/agents/:id/conversations/:cid/messages",
  async (req) => {
    return getConversationMessages(Number(req.params.cid));
  }
);

app.delete<{ Params: { id: string; cid: string } }>(
  "/agents/:id/conversations/:cid",
  async (req, reply) => {
    const ok = deleteConversation(req.params.id, Number(req.params.cid));
    if (!ok) return reply.code(404).send({ error: "No such conversation for this agent" });
    return { ok: true };
  }
);

app.post<{ Params: { id: string }; Body: { task: string } }>(
  "/agents/:id/tasks",
  async (req, reply) => {
    const { task } = req.body;
    if (!task || typeof task !== "string") {
      return reply.code(400).send({ error: "Missing 'task' string in body" });
    }
    try {
      // Returns immediately; the reply arrives over the WebSocket, and the task
      // row is pollable for clients that reconnect.
      const taskId = submitTask(req.params.id, task);
      return reply.code(202).send({ taskId });
    } catch (err) {
      req.log.error(err);
      return reply.code(500).send({ error: (err as Error).message });
    }
  }
);

app.get<{ Params: { id: string } }>("/tasks/:id", async (req, reply) => {
  const task = getTask(Number(req.params.id));
  if (!task) return reply.code(404).send({ error: "No such task" });
  return task;
});

app.get("/approvals", async () => {
  return listPendingApprovals();
});

app.post<{ Params: { id: string }; Body: { approved: boolean } }>(
  "/approvals/:id/decision",
  async (req, reply) => {
    const ok = decideApproval(Number(req.params.id), Boolean(req.body.approved));
    if (!ok) return reply.code(404).send({ error: "No pending approval with that id" });
    return { ok: true };
  }
);

app.register(async (fastify) => {
  fastify.get("/ws", { websocket: true }, (socket) => {
    const onEvent = (event: AgentEvent) => {
      socket.send(JSON.stringify(event));
    };
    bus.on("event", onEvent);
    socket.on("close", () => bus.off("event", onEvent));
  });
});

// ---- The Builder's daily improvement round ----
// Runs once per day, whenever the machine is awake to notice it's due.
// Each round gets a fresh conversation (and thus a fresh Claude Code session).
function improvementRanToday(): boolean {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM tasks
       WHERE agent_id = 'builder' AND text LIKE ? AND date(created_at) = date('now')`
    )
    .get(`${DAILY_IMPROVEMENT_MARKER}%`) as { n: number };
  return row.n > 0;
}

function runImprovementRound(): number {
  // Improvement rounds always run on Claude Code, even if the Builder's
  // dropdown was switched to a chat model in the meantime.
  const builder = AGENTS.find((a) => a.id === "builder");
  if (builder && builder.modelBackend !== "claude-code") {
    setAgentBackend("builder", "claude-code", "claude-code");
  }
  createConversation("builder");
  return submitTask("builder", dailyImprovementPrompt());
}

if (!process.env.BUILDER_DAILY_DISABLED) {
  const check = () => {
    if (!improvementRanToday()) {
      app.log.info("starting the Builder's daily improvement round");
      runImprovementRound();
    }
  };
  setTimeout(check, 60 * 1000);
  setInterval(check, 30 * 60 * 1000);
}

// Manual trigger, e.g. to review a round on demand.
app.post("/agents/builder/improve", async () => {
  return { taskId: runImprovementRound() };
});

const port = Number(process.env.PORT ?? 3001);
app.listen({ port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
