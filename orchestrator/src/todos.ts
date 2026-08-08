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
  return getTodo(Number(result.lastInsertRowid))!;
}

function clampPriority(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(3, Math.max(1, Math.round(n))) : 2;
}

export function updateTodo(id: number, patch: TodoInput): Todo | undefined {
  if (!getTodo(id)) return undefined;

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
    sets.push("done_at = ?");
    values.push(patch.status === "done" ? new Date().toISOString() : null);
  }

  if (sets.length) {
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE todos SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    emitEvent({ type: "todos" });
  }
  return getTodo(id);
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
        assignedAgentId: { type: "string", description: "Optional agent to own it" },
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
      "Assign an item on the shared todo list to an agent, or change its priority.",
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
    return `Updated #${todo.id}: ${todo.text} — assigned to ${owner}, priority ${todo.priority}.`;
  }

  return `Error: unknown todo tool '${name}'`;
}

export const TODO_TOOL_NAMES = TODO_TOOLS.map((t) => t.name);
