import { db } from "./db.js";
import { emitEvent } from "./events.js";

/**
 * Per-million-token prices for backends that bill but don't report spend.
 * Anything absent is treated as free, which is correct for local models and
 * honest for unknown ones — a wrong guess is worse than a visible zero.
 */
const PRICING: Record<string, { input: number; output: number }> = {
  "deepseek-chat": { input: 0.27, output: 1.1 },
  "deepseek-reasoner": { input: 0.55, output: 2.19 },
};

export function priceFor(model: string): { input: number; output: number } | undefined {
  return PRICING[model];
}

export interface RecordUsageInput {
  agentId: string;
  taskId?: number | null;
  backend: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Actual spend when the backend reports it; otherwise derived from PRICING. */
  costUsd?: number;
}

export function recordUsage(input: RecordUsageInput) {
  const { inputTokens, outputTokens } = input;
  if (!inputTokens && !outputTokens && !input.costUsd) return;

  const price = PRICING[input.model];
  const cost =
    input.costUsd ??
    (price ? (inputTokens * price.input + outputTokens * price.output) / 1_000_000 : 0);

  db.prepare(
    `INSERT INTO usage_events (agent_id, task_id, backend, model, input_tokens, output_tokens, cost_usd)
     VALUES (@agentId, @taskId, @backend, @model, @inputTokens, @outputTokens, @cost)`
  ).run({
    agentId: input.agentId,
    taskId: input.taskId ?? null,
    backend: input.backend,
    model: input.model,
    inputTokens,
    outputTokens,
    cost,
  });

  emitEvent({ type: "usage", agentId: input.agentId });
}

export interface UsageRow {
  agent_id: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

export interface UsageSummary {
  days: number;
  totals: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  byAgent: UsageRow[];
  byModel: { model: string; backend: string; calls: number; cost_usd: number; tokens: number }[];
  daily: { day: string; cost_usd: number; tokens: number }[];
}

export function summarizeUsage(days = 30): UsageSummary {
  const since = `-${Math.max(1, Math.min(365, Math.round(days)))} days`;

  const byAgent = db
    .prepare(
      `SELECT agent_id,
              count(*) AS calls,
              COALESCE(sum(input_tokens), 0) AS input_tokens,
              COALESCE(sum(output_tokens), 0) AS output_tokens,
              COALESCE(sum(cost_usd), 0) AS cost_usd
       FROM usage_events
       WHERE created_at >= datetime('now', ?)
       GROUP BY agent_id
       ORDER BY cost_usd DESC, input_tokens + output_tokens DESC`
    )
    .all(since) as UsageRow[];

  const byModel = db
    .prepare(
      `SELECT model, backend,
              count(*) AS calls,
              COALESCE(sum(cost_usd), 0) AS cost_usd,
              COALESCE(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage_events
       WHERE created_at >= datetime('now', ?)
       GROUP BY model, backend
       ORDER BY cost_usd DESC, tokens DESC`
    )
    .all(since) as UsageSummary["byModel"];

  const daily = db
    .prepare(
      `SELECT date(created_at, 'localtime') AS day,
              COALESCE(sum(cost_usd), 0) AS cost_usd,
              COALESCE(sum(input_tokens + output_tokens), 0) AS tokens
       FROM usage_events
       WHERE created_at >= datetime('now', ?)
       GROUP BY day
       ORDER BY day`
    )
    .all(since) as UsageSummary["daily"];

  const totals = byAgent.reduce(
    (acc, r) => ({
      calls: acc.calls + r.calls,
      inputTokens: acc.inputTokens + r.input_tokens,
      outputTokens: acc.outputTokens + r.output_tokens,
      costUsd: acc.costUsd + r.cost_usd,
    }),
    { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
  );

  return { days, totals, byAgent, byModel, daily };
}
