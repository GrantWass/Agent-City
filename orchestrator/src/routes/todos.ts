import type { FastifyInstance } from "fastify";
import { addTodo, clearCompleted, deleteTodo, listTodos, updateTodo, type TodoInput } from "../todos.js";
import { badRequest, required } from "../util.js";

export async function todoRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { status?: string } }>("/todos", async (req) => {
    return listTodos(req.query.status);
  });

  app.post<{ Body: TodoInput }>("/todos", async (req, reply) => {
    return reply.code(201).send(badRequest(() => addTodo(req.body ?? {})));
  });

  app.patch<{ Params: { id: string }; Body: TodoInput }>("/todos/:id", async (req, reply) => {
    return required(updateTodo(Number(req.params.id), req.body ?? {}), "No such todo");
  });

  app.delete<{ Params: { id: string } }>("/todos/:id", async (req, reply) => {
    required(deleteTodo(Number(req.params.id)), "No such todo");
    return { ok: true };
  });

  app.post("/todos/clear-completed", async () => ({ removed: clearCompleted() }));
}
