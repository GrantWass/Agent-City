import type { FastifyInstance } from "fastify";
import { cancelTask, getTask, listTasks, retryTask, submitTask } from "../agents.js";
import { taskListQuerySchema, taskSubmissionSchema } from "../contracts.js";
import { listTaskTraces } from "../traces.js";

export async function taskRoutes(app: FastifyInstance) {
  app.post<{ Params: { id: string }; Body: unknown }>("/agents/:id/tasks", async (req, reply) => {
    const parsed = taskSubmissionSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message });
    try {
      return reply.code(202).send({
        taskId: submitTask(req.params.id, parsed.data.task, {
          envelope: parsed.data.envelope,
          idempotencyKey: parsed.data.idempotencyKey,
          maxAttempts: parsed.data.maxAttempts,
        }),
      });
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  app.get<{ Querystring: { limit?: string; agentId?: string } }>("/tasks", async (req, reply) => {
    const parsed = taskListQuerySchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message });
    return listTasks(parsed.data.limit, parsed.data.agentId);
  });

  app.get<{ Params: { id: string } }>("/tasks/:id", async (req, reply) => {
    const task = getTask(Number(req.params.id));
    if (!task) return reply.code(404).send({ error: "No such task" });
    return task;
  });

  app.get<{ Params: { id: string } }>("/tasks/:id/traces", async (req, reply) => {
    if (!getTask(Number(req.params.id))) return reply.code(404).send({ error: "No such task" });
    return listTaskTraces(Number(req.params.id));
  });

  app.post<{ Params: { id: string } }>("/tasks/:id/cancel", async (req, reply) => {
    if (!cancelTask(Number(req.params.id))) {
      return reply.code(409).send({ error: "Task is not cancellable" });
    }
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Body: { task?: string } }>("/tasks/:id/retry", async (req, reply) => {
    if (!retryTask(Number(req.params.id), req.body?.task)) {
      return reply.code(409).send({ error: "Task is not retryable" });
    }
    return { ok: true };
  });
}
