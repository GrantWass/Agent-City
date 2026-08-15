import { db } from "./db.js";
import { emitEvent } from "./events.js";

export type TodoStatus = "open" | "in_progress" | "done";

export interface Todo {
  id: number;
  text: string;
  notes: string;
  status: TodoStatus;
  /** 1 = high, 2 = normal, 3 = low. */
  priority: number;
  assigned_agent_id: string | null;
  created_by: string;
  /** The task started when this item was handed to an agent, if it was. */
  task_id: number | null;
  dispatched_at: string | null;
  created_at: string;
  updated_at: string;
  done_at: string | null;
}

const STATUSES: TodoStatus[] = ["open", "in_progress", "done"];

export function listTodos(status?: string): Todo[] {
  if (status && status !== "all") {
    return db
      .prepare(`SELECT * FROM todos WHERE status = ? ORDER BY priority, id DESC`)
      .all(status) as Todo[];
  }
  // Open work first, newest within a priority band; done items sink to the bottom.
  return db
    .prepare(
      `SELECT * FROM todos
       ORDER BY (status = 'done'), priority, id DESC`
    )
    .all() as Todo[];
}

export function getTodo(id: number): Todo | undefined {
  return db.prepare(`SELECT * FROM todos WHERE id = ?`).get(id) as Todo | undefined;
}

// ---- Dispatch ----------------------------------------------------------------

/** Starts the item and returns the task id, or null if the agent can't take it. */
type Dispatcher = (todo: Todo) => number | null;

let dispatcher: Dispatcher | null = null;

/**
 * Registered by agents.ts. Injected rather than imported because agents.ts owns
 * task execution and already depends on this module — the arrow can only go one way.
 */
export function setTodoDispatcher(fn: Dispatcher | null) {
  dispatcher = fn;
}

/**
 * Handing an item to an agent is what starts it. Only a change of owner triggers
 * this, so editing the text or priority of running work doesn't restart it.
 */
function dispatch(todo: Todo): Todo {
  if (!dispatcher || !todo.assigned_agent_id || todo.status !== "open") return todo;

  db.prepare(
    `UPDATE todos SET status = 'in_progress', dispatched_at = datetime('now'),
     updated_at = datetime('now') WHERE id = ?`
  ).run(todo.id);

  let taskId: number | null = null;
  try {
    taskId = dispatcher(getTodo(todo.id)!);
  } catch {
    taskId = null;
  }

  if (taskId === null) {
    // Nobody picked it up (disabled agent, or a note an agent wrote to itself);
    // put it back so it stays visible as outstanding work.
    db.prepare(`UPDATE todos SET status = 'open', dispatched_at = NULL WHERE id = ?`).run(todo.id);
    return getTodo(todo.id)!;
  }

  db.prepare(`UPDATE todos SET task_id = ? WHERE id = ?`).run(taskId, todo.id);
  emitEvent({ type: "todos" });
  return getTodo(todo.id)!;
}

function appendNote(existing: string, line: string): string {
  return existing ? `${existing}\n\n${line}` : line;
}

/**
 * Closing the loop: the dispatched task finished, so the item is done and its
 * result is kept on the item itself rather than only in a conversation.
 */
export function completeDispatchedTodo(id: number, result: string) {
  const todo = getTodo(id);
  if (!todo) return;
  db.prepare(
    `UPDATE todos SET status = 'done', done_at = datetime('now'), notes = ?,
     updated_at = datetime('now') WHERE id = ?`
  ).run(appendNote(todo.notes, `Result: ${result.slice(0, 1000)}`), id);
  emitEvent({ type: "todos" });
}

/** A failed run reopens the item — with the reason attached — instead of losing it. */
export function failDispatchedTodo(id: number, message: string) {
  const todo = getTodo(id);
  if (!todo) return;
  db.prepare(
    `UPDATE todos SET status = 'open', notes = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(appendNote(todo.notes, `Attempt failed: ${message.slice(0, 500)}`), id);
  emitEvent({ type: "todos" });
}

/** Reconnect durable task outcomes to todos after a process restart. */
export function reconcileDispatchedTodos() {
  const rows = db.prepare(
    `SELECT td.id,t.status,t.result,t.error FROM todos td
     JOIN tasks t ON t.id=td.task_id
     WHERE td.status='in_progress' AND t.status IN ('done','error','cancelled')`
  ).all() as { id: number; status: string; result: string | null; error: string | null }[];
  for (const row of rows) {
    if (row.status === "done") completeDispatchedTodo(row.id, row.result ?? "Completed");
    else failDispatchedTodo(row.id, row.error ?? `Task ${row.status}`);
  }
}

export interface TodoInput {
  text?: string;
  notes?: string;
  status?: string;
  priority?: number;
  assignedAgentId?: string | null;
  createdBy?: string;
}

export function addTodo(input: TodoInput): Todo {
  const text = (input.text ?? "").trim();
  if (!text) throw new Error("Todo text is required");

  const result = db
    .prepare(
      `INSERT INTO todos (text, notes, status, priority, assigned_agent_id, created_by)
       VALUES (@text, @notes, @status, @priority, @assignedAgentId, @createdBy)`
    )
    .run({
      text,
      notes: input.notes ?? "",
      status: STATUSES.includes(input.status as TodoStatus) ? input.status! : "open",
      priority: clampPriority(input.priority),
      assignedAgentId: input.assignedAgentId ?? null,
      createdBy: input.createdBy ?? "user",
    });

  emitEvent({ type: "todos" });
  return dispatch(getTodo(Number(result.lastInsertRowid))!);
}

function clampPriority(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(3, Math.max(1, Math.round(n))) : 2;
}

export function updateTodo(id: number, patch: TodoInput): Todo | undefined {
  const before = getTodo(id);
  if (!before) return undefined;

  const sets: string[] = [];
  const values: unknown[] = [];

  if (patch.text !== undefined) {
    sets.push("text = ?");
    values.push(String(patch.text).trim());
  }
  if (patch.notes !== undefined) {
    sets.push("notes = ?");
    values.push(String(patch.notes));
  }
  if (patch.priority !== undefined) {
    sets.push("priority = ?");
    values.push(clampPriority(patch.priority));
  }
  if (patch.assignedAgentId !== undefined) {
    sets.push("assigned_agent_id = ?");
    values.push(patch.assignedAgentId || null);
  }
  if (patch.status !== undefined && STATUSES.includes(patch.status as TodoStatus)) {
    sets.push("status = ?");
    values.push(patch.status);
    // done_at tracks the transition, so reopening an item clears it.
    sets.push(patch.status === "done" ? "done_at = datetime('now')" : "done_at = NULL");
  }

  if (sets.length) {
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE todos SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    emitEvent({ type: "todos" });
  }

  const after = getTodo(id)!;
  const handedOver =
    after.assigned_agent_id && after.assigned_agent_id !== before.assigned_agent_id;
  return handedOver ? dispatch(after) : after;
}

export function deleteTodo(id: number): boolean {
  const result = db.prepare(`DELETE FROM todos WHERE id = ?`).run(id);
  if (result.changes === 0) return false;
  emitEvent({ type: "todos" });
  return true;
}

export function clearCompleted(): number {
  const result = db.prepare(`DELETE FROM todos WHERE status = 'done'`).run();
  if (result.changes > 0) emitEvent({ type: "todos" });
  return result.changes;
}

// ---- Agent-facing tools ------------------------------------------------------

/** Any agent with the 'todos' capability can see the list and record new items. */
export const TODO_WRITE_TOOLS = [
  {
    name: "list_todos",
    description:
      "List items on the shared todo list. Use this before answering questions about " +
      "outstanding work, and before adding an item so you don't duplicate one.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["open", "in_progress", "done", "all"],
          description: "Which items to list; defaults to open.",
        },
      },
    },
  },
  {
    name: "add_todo",
    description:
      "Add an item to the shared todo list. Use this when something needs doing later " +
      "rather than right now.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Short description of the task" },
        notes: { type: "string", description: "Optional extra detail" },
        priority: { type: "number", description: "1 = high, 2 = normal, 3 = low" },
        assignedAgentId: {
          type: "string",
          description: "Optional agent to own it — naming one starts them on it right away",
        },
      },
      required: ["text"],
    },
  },
];

/**
 * Acting on the list — closing items and handing them out — belongs to the one
 * agent that owns it, so items don't get quietly closed by whoever touched them.
 */
export const TODO_OWNER_TOOLS = [
  {
    name: "complete_todo",
    description: "Mark an item on the shared todo list as done, by its numeric id.",
    parameters: {
      type: "object",
      properties: { id: { type: "number", description: "The todo id" } },
      required: ["id"],
    },
  },
  {
    name: "assign_todo",
    description:
      "Assign an item on the shared todo list to an agent, or change its priority. " +
      "Assigning starts the work: the agent runs the item immediately and the result " +
      "is recorded on it, so only assign something you want done now.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "number", description: "The todo id" },
        agentId: { type: "string", description: "Agent to own it; empty string to unassign" },
        priority: { type: "number", description: "1 = high, 2 = normal, 3 = low" },
      },
      required: ["id"],
    },
  },
];

export const TODO_TOOLS = [...TODO_WRITE_TOOLS, ...TODO_OWNER_TOOLS];

function formatTodo(todo: Todo): string {
  const box = todo.status === "done" ? "x" : todo.status === "in_progress" ? "~" : " ";
  const owner = todo.assigned_agent_id ? ` @${todo.assigned_agent_id}` : "";
  const prio = todo.priority === 1 ? " (high)" : todo.priority === 3 ? " (low)" : "";
  return `- [${box}] #${todo.id} ${todo.text}${prio}${owner}`;
}

/** Dispatches the built-in todo tools; returns the text handed back to the model. */
export function callTodoTool(
  name: string,
  args: Record<string, unknown>,
  callerId: string
): string {
  if (name === "list_todos") {
    const status = typeof args.status === "string" ? args.status : "open";
    const items = listTodos(status);
    if (!items.length) return status === "open" ? "The todo list is empty." : "No matching items.";
    return items.map(formatTodo).join("\n");
  }

  if (name === "add_todo") {
    const text = String(args.text ?? "").trim();
    if (!text) return "Error: 'text' is required.";
    const todo = addTodo({
      text,
      notes: typeof args.notes === "string" ? args.notes : "",
      priority: typeof args.priority === "number" ? args.priority : 2,
      assignedAgentId: typeof args.assignedAgentId === "string" ? args.assignedAgentId : null,
      createdBy: callerId,
    });
    return `Added #${todo.id}: ${todo.text}`;
  }

  if (name === "complete_todo") {
    const id = Number(args.id);
    if (!Number.isFinite(id)) return "Error: 'id' must be a number.";
    const todo = updateTodo(id, { status: "done" });
    return todo ? `Completed #${todo.id}: ${todo.text}` : `Error: no todo with id ${id}.`;
  }

  if (name === "assign_todo") {
    const id = Number(args.id);
    if (!Number.isFinite(id)) return "Error: 'id' must be a number.";
    const patch: TodoInput = {};
    if (typeof args.agentId === "string") patch.assignedAgentId = args.agentId || null;
    if (typeof args.priority === "number") patch.priority = args.priority;
    if (!Object.keys(patch).length) return "Error: give an agentId or a priority.";
    const todo = updateTodo(id, patch);
    if (!todo) return `Error: no todo with id ${id}.`;
    const owner = todo.assigned_agent_id ? `@${todo.assigned_agent_id}` : "nobody";
    const started =
      todo.status === "in_progress" ? " They have started on it; you'll see the result on the item." : "";
    return `Updated #${todo.id}: ${todo.text} — assigned to ${owner}, priority ${todo.priority}.${started}`;
  }

  return `Error: unknown todo tool '${name}'`;
}

export const TODO_TOOL_NAMES = TODO_TOOLS.map((t) => t.name);
