import { useCallback, useEffect, useState } from "react";
import {
  clearCompletedTodos,
  createTodo,
  deleteTodo,
  fetchTodos,
  updateTodo,
  type Agent,
  type AgentEvent,
  type Todo,
} from "./api";

interface Props {
  agents: Agent[];
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

const PRIORITY_LABEL: Record<number, string> = { 1: "high", 2: "normal", 3: "low" };

export function TodoPanel({ agents, onEvent }: Props) {
  const [todos, setTodos] = useState<Todo[]>([]);
  const [draft, setDraft] = useState("");
  const [showDone, setShowDone] = useState(false);

  const refresh = useCallback(() => {
    fetchTodos("all").then(setTodos).catch(console.error);
  }, []);

  useEffect(refresh, [refresh]);

  // Agents write to this list through their tools, so follow the server's signal.
  useEffect(() => {
    return onEvent((event) => {
      if (event.type === "todos") refresh();
    });
  }, [onEvent, refresh]);

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.trim()) return;
    await createTodo({ text: draft });
    setDraft("");
    refresh();
  }

  async function cycleStatus(todo: Todo) {
    const next =
      todo.status === "open" ? "in_progress" : todo.status === "in_progress" ? "done" : "open";
    await updateTodo(todo.id, { status: next });
    refresh();
  }

  async function handleAssign(todo: Todo, agentId: string) {
    await updateTodo(todo.id, { assignedAgentId: agentId || null });
    refresh();
  }

  async function handlePriority(todo: Todo, priority: number) {
    await updateTodo(todo.id, { priority });
    refresh();
  }

  const visible = todos.filter((t) => showDone || t.status !== "done");
  const openCount = todos.filter((t) => t.status !== "done").length;
  const doneCount = todos.length - openCount;

  return (
    <div className="todos">
      <form onSubmit={handleAdd} className="todo-add">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add a todo…"
        />
        <button type="submit" disabled={!draft.trim()}>
          Add
        </button>
      </form>

      <div className="todo-meta">
        <span className="muted small">
          {openCount} open · {doneCount} done
        </span>
        <div className="row">
          <label className="check inline small">
            <input
              type="checkbox"
              checked={showDone}
              onChange={(e) => setShowDone(e.target.checked)}
            />
            <span>Show done</span>
          </label>
          {doneCount > 0 && (
            <button
              className="ghost small"
              onClick={async () => {
                await clearCompletedTodos();
                refresh();
              }}
            >
              Clear done
            </button>
          )}
        </div>
      </div>

      <ul className="todo-list">
        {visible.length === 0 && <p className="muted small">Nothing here yet.</p>}
        {visible.map((todo) => (
          <li key={todo.id} className={`todo todo-${todo.status} prio-${todo.priority}`}>
            <button
              className="todo-check"
              onClick={() => cycleStatus(todo)}
              title={`Status: ${todo.status} — click to advance`}
            >
              {todo.status === "done" ? "✓" : todo.status === "in_progress" ? "~" : ""}
            </button>
            <div className="todo-body">
              <span className="todo-text">{todo.text}</span>
              {/* Dispatched work reports back into notes; without this the result
                  of an item an agent ran would only exist in a conversation. */}
              {todo.notes && <p className="todo-notes">{todo.notes}</p>}
              <div className="todo-controls">
                <select
                  value={todo.priority}
                  onChange={(e) => handlePriority(todo, Number(e.target.value))}
                  title="Priority"
                >
                  {[1, 2, 3].map((p) => (
                    <option key={p} value={p}>
                      {PRIORITY_LABEL[p]}
                    </option>
                  ))}
                </select>
                <select
                  value={todo.assigned_agent_id ?? ""}
                  onChange={(e) => handleAssign(todo, e.target.value)}
                  title="Assign to an agent — they start on it immediately"
                >
                  <option value="">unassigned</option>
                  {agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                      {a.enabled ? "" : " (off)"}
                    </option>
                  ))}
                </select>
                {todo.task_id && todo.status === "in_progress" && (
                  <span className="tag running" title={`Running as task #${todo.task_id}`}>
                    running
                  </span>
                )}
                {todo.created_by !== "user" && (
                  <span className="tag" title="Added by an agent">
                    {todo.created_by}
                  </span>
                )}
              </div>
            </div>
            <button
              className="ghost danger small"
              onClick={async () => {
                await deleteTodo(todo.id);
                refresh();
              }}
              title="Delete"
            >
              ×
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
