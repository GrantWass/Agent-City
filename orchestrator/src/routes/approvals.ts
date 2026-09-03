import type { FastifyInstance } from "fastify";
import { addAutoApprove } from "../roster.js";
import { decideApproval, getDeniedApprovals, listPendingApprovals } from "../approvals.js";

export async function approvalRoutes(app: FastifyInstance) {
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
}
