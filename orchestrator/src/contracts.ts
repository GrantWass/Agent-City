import { z } from "zod";

export const taskEnvelopeSchema = z.object({
  version: z.literal(1).default(1),
  objective: z.string().min(1),
  context: z.array(z.string()).default([]),
  constraints: z.array(z.string()).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  allowedActions: z.array(z.string()).default([]),
  expectedArtifacts: z.array(z.string()).default([]),
  projectId: z.string().nullable().optional(),
  parentTaskId: z.number().int().positive().optional(),
});

export type TaskEnvelope = z.infer<typeof taskEnvelopeSchema>;

export const taskSubmissionSchema = z.object({
  task: z.string().trim().min(1).max(100_000),
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  maxAttempts: z.number().int().min(1).max(5).optional(),
  envelope: taskEnvelopeSchema.optional(),
});

export const taskListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  agentId: z.string().optional(),
});

export const artifactSchema = z.object({
  kind: z.enum(["file", "url", "branch", "pull_request", "finding", "text"]),
  label: z.string(),
  value: z.string(),
});

export const proposedActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("todo"), text: z.string().min(1), notes: z.string().optional() }),
  z.object({
    type: z.literal("register_tool"),
    filename: z.string().min(1),
    agentId: z.string().min(1),
  }),
]);

export const executionResultSchema = z.object({
  version: z.literal(1).default(1),
  summary: z.string(),
  status: z.enum(["completed", "needs_input", "blocked"]).default("completed"),
  artifacts: z.array(artifactSchema).default([]),
  proposedActions: z.array(proposedActionSchema).default([]),
  evidence: z.array(z.string()).default([]),
});

export type ExecutionResult = z.infer<typeof executionResultSchema>;

export const executionOptionsSchema = z.object({
  discardWorktree: z.boolean().default(false),
  pr: z.object({ title: z.string().optional(), details: z.string().optional() }).optional(),
  model: z.string().optional(),
  callChain: z.array(z.string()).default([]),
});

export type ParsedExecutionOptions = z.infer<typeof executionOptionsSchema>;

export function envelopeFromText(objective: string, extra: Partial<TaskEnvelope> = {}): TaskEnvelope {
  return taskEnvelopeSchema.parse({ version: 1, objective, ...extra });
}

export function renderTaskEnvelope(envelope: TaskEnvelope): string {
  const sections = [envelope.objective];
  const add = (title: string, values: string[]) => {
    if (values.length) sections.push(`${title}:\n${values.map((value) => `- ${value}`).join("\n")}`);
  };
  add("Context", envelope.context);
  add("Constraints", envelope.constraints);
  add("Acceptance criteria", envelope.acceptanceCriteria);
  add("Allowed actions", envelope.allowedActions);
  add("Expected artifacts", envelope.expectedArtifacts);
  return sections.join("\n\n");
}
