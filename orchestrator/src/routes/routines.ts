import type { FastifyInstance } from "fastify";
import { CRON_PRESETS, describeCron, isValidCron } from "../cron.js";
import {
  createRoutine,
  deleteRoutine,
  getRoutine,
  listRoutines,
  runRoutine,
  scheduleDescription,
  updateRoutine,
  type RoutineInput,
} from "../routines.js";
import { badRequest, required } from "../util.js";

export async function routineRoutes(app: FastifyInstance) {
  app.get("/routines", async () =>
    listRoutines().map((r) => ({ ...r, scheduleText: scheduleDescription(r) }))
  );

  app.get("/cron/presets", async () => CRON_PRESETS);

  app.get<{ Querystring: { expr?: string } }>("/cron/describe", async (req) => {
    const expr = req.query.expr ?? "";
    return { valid: isValidCron(expr), description: describeCron(expr) };
  });

  app.post<{ Body: RoutineInput }>("/routines", async (req, reply) => {
    return reply.code(201).send(badRequest(() => createRoutine(req.body ?? {})));
  });

  app.patch<{ Params: { id: string }; Body: RoutineInput }>("/routines/:id", async (req, reply) => {
    return badRequest(() => required(updateRoutine(req.params.id, req.body ?? {}), "No such routine"));
  });

  app.delete<{ Params: { id: string } }>("/routines/:id", async (req, reply) => {
    required(deleteRoutine(req.params.id), "No such routine");
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>("/routines/:id/run", async (req, reply) => {
    const routine = required(getRoutine(req.params.id), "No such routine");
    return { taskId: badRequest(() => runRoutine(routine)) };
  });
}
