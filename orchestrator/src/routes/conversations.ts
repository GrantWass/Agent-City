import type { FastifyInstance } from "fastify";
import {
  activateConversation,
  createConversation,
  deleteConversation,
  getActiveConversationId,
  getConversationMessages,
  listConversations,
} from "../conversations.js";

export async function conversationRoutes(app: FastifyInstance) {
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
}
