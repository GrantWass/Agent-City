import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import {
  addTodo,
  completeDispatchedTodo,
  failDispatchedTodo,
  getTodo,
  setTodoDispatcher,
  updateTodo,
} from "../src/todos.js";

/** Stands in for agents.ts, which would really submit a task. */
function recordingDispatcher(accept = true) {
  const seen: number[] = [];
  let nextTaskId = 100;
  setTodoDispatcher((todo) => {
    seen.push(todo.id);
    return accept ? nextTaskId++ : null;
  });
  return seen;
}

beforeEach(() => {
  db.prepare(`DELETE FROM todos`).run();
});

afterEach(() => {
  setTodoDispatcher(null);
});

describe("todo dispatch", () => {
  it("starts work when an item is assigned", () => {
    const seen = recordingDispatcher();
    const todo = addTodo({ text: "check the build" });
    expect(todo.status).toBe("open");

    const assigned = updateTodo(todo.id, { assignedAgentId: "coder" })!;
    expect(seen).toEqual([todo.id]);
    expect(assigned.status).toBe("in_progress");
    expect(assigned.task_id).toBe(100);
    expect(assigned.dispatched_at).toBeTruthy();
  });

  it("starts work when an item is created already assigned", () => {
    const seen = recordingDispatcher();
    const todo = addTodo({ text: "sweep the inbox", assignedAgentId: "coder" });
    expect(seen).toEqual([todo.id]);
    expect(todo.status).toBe("in_progress");
  });

  it("leaves the item open when nobody can take it", () => {
    recordingDispatcher(false);
    const todo = addTodo({ text: "ask the disabled one", assignedAgentId: "ghost" });
    expect(todo.status).toBe("open");
    expect(todo.task_id).toBeNull();
    expect(todo.dispatched_at).toBeNull();
  });

  it("does not restart running work when other fields are edited", () => {
    const seen = recordingDispatcher();
    const todo = addTodo({ text: "long job", assignedAgentId: "coder" });
    updateTodo(todo.id, { priority: 1, text: "long job (urgent)" });
    updateTodo(todo.id, { assignedAgentId: "coder" });
    expect(seen).toEqual([todo.id]);
  });

  it("hands over to a new owner", () => {
    const seen = recordingDispatcher();
    const todo = addTodo({ text: "move me" });
    updateTodo(todo.id, { assignedAgentId: "coder" });
    // Back to open, as a failed run would leave it, then reassigned.
    failDispatchedTodo(todo.id, "backend unreachable");
    updateTodo(todo.id, { assignedAgentId: "maintainer" });
    expect(seen).toEqual([todo.id, todo.id]);
  });

  it("closes the item and keeps the result when the task finishes", () => {
    recordingDispatcher();
    const todo = addTodo({ text: "summarize the logs", assignedAgentId: "coder" });
    completeDispatchedTodo(todo.id, "Nothing unusual in the last 24h.");

    const done = getTodo(todo.id)!;
    expect(done.status).toBe("done");
    expect(done.done_at).toBeTruthy();
    expect(done.notes).toContain("Nothing unusual");
  });

  it("reopens the item with the reason when the task fails", () => {
    recordingDispatcher();
    const todo = addTodo({ text: "flaky job", assignedAgentId: "coder" });
    failDispatchedTodo(todo.id, "timed out");

    const reopened = getTodo(todo.id)!;
    expect(reopened.status).toBe("open");
    expect(reopened.notes).toContain("timed out");
    // Still owned, so reassigning to the same agent is a deliberate retry.
    expect(reopened.assigned_agent_id).toBe("coder");
  });

  it("does nothing without a dispatcher registered", () => {
    const todo = addTodo({ text: "no runner", assignedAgentId: "coder" });
    expect(todo.status).toBe("open");
  });
});
