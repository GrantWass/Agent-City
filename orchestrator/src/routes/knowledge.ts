import type { FastifyInstance } from "fastify";
import { addDecision, linkTheme, listDecisions, listFindings, listThemes, updateFinding } from "../findings.js";

export async function knowledgeRoutes(app: FastifyInstance) {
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
}
