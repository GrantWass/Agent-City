import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { parseJsonColumn } from "./util.js";

export type TraceEventType =
  | "queued"
  | "claimed"
  | "started"
  | "model_call"
  | "progress"
  | "tool_call"
  | "tool_result"
  | "reasoning"
  | "delegation"
  | "approval"
  | "fallback"
  | "validation"
  | "validation_warning"
  | "completed"
  | "failed"
  | "cancelled"
  | "blocked"
  | "needs_input";

export function traceTask(
  taskId: number | undefined,
  agentId: string,
  eventType: TraceEventType,
  payload: Record<string, unknown> = {},
  spanId?: string,
  parentSpanId?: string
) {
  if (!taskId) return spanId ?? randomUUID();
  const id = spanId ?? randomUUID();
  db.prepare(
    `INSERT INTO execution_traces
      (task_id,agent_id,event_type,span_id,parent_span_id,payload)
     VALUES (?,?,?,?,?,?)`
  ).run(taskId, agentId, eventType, id, parentSpanId ?? null, JSON.stringify(payload));
  emitEvent({ type: "trace", taskId, agentId, eventType });
  return id;
}

export function listTaskTraces(taskId: number) {
  return db.prepare(
    `SELECT id,task_id,agent_id,event_type,span_id,parent_span_id,payload,created_at
     FROM execution_traces WHERE task_id=? ORDER BY id`
  ).all(taskId).map((row) => {
    const item = row as Record<string, unknown>;
    item.payload = parseJsonColumn(String(item.payload), {});
    return item;
  });
}
