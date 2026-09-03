import type { FastifyInstance } from "fastify";
import { BACKENDS } from "../backends/index.js";
import { CLI_BACKENDS } from "../agent-runtime/cli-task.js";
import { listModels } from "../models.js";
import { checkPromptTools } from "../validate.js";
import {
  CAPABILITIES,
  createAgent,
  defaultAgentIds,
  deleteAgent,
  getAgent,
  listAgents,
  listCategories,
  resetAgentPrompt,
  updateAgent,
  type AgentInput,
} from "../roster.js";
import { listToolServers } from "../tool-servers.js";
import { badRequest, HttpError, required } from "../util.js";

export async function rosterRoutes(app: FastifyInstance) {
  /** Config-time prompt lint: names in the prompt that resolve to no tool the
   * agent actually has. Advisory only — returned alongside the saved agent. */
  async function promptWarnings(agentId: string): Promise<string[]> {
    const agent = getAgent(agentId);
    if (!agent) return [];
    const { unknown } = await checkPromptTools(agent);
    return unknown.map((name) => `Prompt mentions '${name}' but no attached tool provides it`);
  }

  app.get("/agents", async () => listAgents());

  app.get("/capabilities", async () => CAPABILITIES);

  app.get("/agents/categories", async () => listCategories());

  // The chat backends from the registry plus the CLI backends, which run their
  // own agentic loop and so have no chat entry in BACKENDS.
  app.get("/backends", async () => [...Object.keys(BACKENDS), ...CLI_BACKENDS]);

  // One flat list of concrete model choices; the backend rides along with each.
  app.get("/models", async () => listModels());

  // Ready-made tool servers, so attaching one never means typing a path.
  app.get("/tool-servers", async () => listToolServers());

  app.post<{ Body: AgentInput }>("/agents", async (req, reply) => {
    const agent = badRequest(() => createAgent(req.body ?? {}));
    return reply.code(201).send({ ...agent, promptWarnings: await promptWarnings(agent.id) });
  });

  app.get<{ Params: { id: string } }>("/agents/:id", async (req, reply) => {
    return required(getAgent(req.params.id), "No such agent");
  });

  app.patch<{ Params: { id: string }; Body: AgentInput }>("/agents/:id", async (req, reply) => {
    const agent = badRequest(() => required(updateAgent(req.params.id, req.body ?? {}), "No such agent"));
    return { ...agent, promptWarnings: await promptWarnings(agent.id) };
  });

  app.delete<{ Params: { id: string } }>("/agents/:id", async (req, reply) => {
    try { required(deleteAgent(req.params.id), "No such agent"); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, (error as Error).message);
    }
    return { ok: true };
  });

  // ---- Shipped defaults ----

  app.get("/agents/defaults", async () => defaultAgentIds());

  app.post<{ Params: { id: string } }>("/agents/:id/reset-prompt", async (req, reply) => {
    const agent = resetAgentPrompt(req.params.id);
    if (!agent) {
      return reply.code(404).send({ error: "No such agent, or it has no shipped default" });
    }
    return agent;
  });
}
