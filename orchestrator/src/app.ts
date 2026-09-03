import { timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import { env } from "./env.js";
import { bus, type AgentEvent } from "./events.js";
import { extractError, HttpError } from "./util.js";
import { taskRoutes } from "./routes/tasks.js";
import { rosterRoutes } from "./routes/roster.js";
import { conversationRoutes } from "./routes/conversations.js";
import { approvalRoutes } from "./routes/approvals.js";
import { todoRoutes } from "./routes/todos.js";
import { controlPlaneRoutes } from "./routes/control-plane.js";
import { knowledgeRoutes } from "./routes/knowledge.js";
import { routineRoutes } from "./routes/routines.js";
import { opsRoutes } from "./routes/ops.js";
import { readRoutes } from "./routes/read.js";

export async function createApp(logger = true) {
  const app = Fastify({ logger });
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof HttpError ? error.statusCode : 500;
    if (status === 500) app.log.error(error);
    void reply.code(status).send({ error: extractError(error) });
  });
  await app.register(cors, {
    origin: (origin, callback) => {
      const allowed = new Set(env.CORS_ORIGINS.split(",").map((value) => value.trim()).filter(Boolean));
      callback(null, !origin || allowed.has(origin));
    },
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });
  await app.register(websocket);
  if (env.API_TOKEN) {
    app.addHook("onRequest", async (request, reply) => {
      if (request.url === "/health" || request.method === "OPTIONS") return;
      const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
      const queryToken = (request.query as { token?: string } | undefined)?.token ?? "";
      const received = Buffer.from(bearer || queryToken);
      const expected = Buffer.from(env.API_TOKEN!);
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
    });
  }
  for (const routes of [taskRoutes, rosterRoutes, conversationRoutes, approvalRoutes,
    todoRoutes, controlPlaneRoutes, knowledgeRoutes, routineRoutes, opsRoutes, readRoutes]) {
    await app.register(routes);
  }
  app.register(async (scope) => {
    scope.get("/ws", { websocket: true }, (socket) => {
      const onEvent = (event: AgentEvent) => socket.send(JSON.stringify(event));
      bus.on("event", onEvent);
      socket.on("close", () => bus.off("event", onEvent));
    });
  });
  return app;
}
