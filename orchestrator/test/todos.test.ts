import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import {
  addTodo,
  callTodoTool,
  clearCompleted,
  deleteTodo,
  listTodos,
  updateTodo,
  TODO_OWNER_TOOLS,
  TODO_WRITE_TOOLS,
} from "../src/todos.js";

beforeEach(() => {
  db.prepare(`DELETE FROM todos`).run();
});

describe("todo store", () => {
  it("adds an item with sensible defaults", () => {
    const todo = addTodo({ text: "  write the docs  " });
    expect(todo.text).toBe("write the docs");
    expect(todo.status).toBe("open");
    expect(todo.priority).toBe(2);
    expect(todo.created_by).toBe("user");
  });

  it("rejects empty text", () => {
    expect(() => addTodo({ text: "   " })).toThrow(/required/);
  });

  it("clamps priority into the 1-3 band", () => {
    expect(addTodo({ text: "a", priority: 99 }).priority).toBe(3);
    expect(addTodo({ text: "b", priority: -5 }).priority).toBe(1);
  });

  it("sets done_at on completion and clears it on reopen", () => {
    const todo = addTodo({ text: "ship it" });
    const done = updateTodo(todo.id, { status: "done" })!;
    expect(done.status).toBe("done");
    expect(done.done_at).toBeTruthy();

    const reopened = updateTodo(todo.id, { status: "open" })!;
    expect(reopened.done_at).toBeNull();
  });

  it("ignores unknown statuses rather than corrupting the row", () => {
    const todo = addTodo({ text: "keep" });
    expect(updateTodo(todo.id, { status: "nonsense" })!.status).toBe("open");
  });

  it("sorts open work above completed work", () => {
    const first = addTodo({ text: "one" });
    addTodo({ text: "two" });
    updateTodo(first.id, { status: "done" });
    expect(listTodos().map((t) => t.text)).toEqual(["two", "one"]);
  });

  it("filters by status and clears completed items", () => {
    const done = addTodo({ text: "done one" });
    addTodo({ text: "open one" });
    updateTodo(done.id, { status: "done" });

    expect(listTodos("open").map((t) => t.text)).toEqual(["open one"]);
    expect(clearCompleted()).toBe(1);
    expect(listTodos("all").length).toBe(1);
  });

  it("reports missing rows instead of throwing", () => {
    expect(updateTodo(4242, { text: "x" })).toBeUndefined();
    expect(deleteTodo(4242)).toBe(false);
  });
});

describe("agent-facing todo tools", () => {
  it("adds and lists through the tool interface, attributing the caller", () => {
    const added = callTodoTool("add_todo", { text: "call the bank" }, "orchestrator");
    expect(added).toMatch(/^Added #\d+: call the bank$/);
    expect(listTodos()[0].created_by).toBe("orchestrator");

    const listed = callTodoTool("list_todos", {}, "orchestrator");
    expect(listed).toContain("call the bank");
    expect(listed).toContain("[ ]");
  });

  it("completes by id and reports unknown ids", () => {
    const todo = addTodo({ text: "finish" });
    expect(callTodoTool("complete_todo", { id: todo.id }, "orchestrator")).toContain("Completed");
    expect(listTodos("done").length).toBe(1);
    expect(callTodoTool("complete_todo", { id: 999 }, "orchestrator")).toContain("no todo");
  });

  it("validates arguments coming from the model", () => {
    expect(callTodoTool("add_todo", {}, "a")).toContain("Error");
    expect(callTodoTool("complete_todo", { id: "abc" }, "a")).toContain("Error");
    expect(callTodoTool("bogus_tool", {}, "a")).toContain("unknown todo tool");
  });

  it("says so plainly when the list is empty", () => {
    expect(callTodoTool("list_todos", {}, "a")).toBe("The todo list is empty.");
  });
});

describe("todo ownership split", () => {
  it("offers recording tools separately from acting tools", () => {
    expect(TODO_WRITE_TOOLS.map((t) => t.name)).toEqual(["list_todos", "add_todo"]);
    expect(TODO_OWNER_TOOLS.map((t) => t.name)).toEqual(["complete_todo", "assign_todo"]);
  });

  it("assigns an item to an agent and changes priority", () => {
    const todo = addTodo({ text: "route this" });
    const out = callTodoTool("assign_todo", { id: todo.id, agentId: "coder", priority: 1 }, "orchestrator");
    expect(out).toContain("@coder");
    const updated = listTodos("open")[0];
    expect(updated.assigned_agent_id).toBe("coder");
    expect(updated.priority).toBe(1);
  });

  it("unassigns with an empty agentId", () => {
    const todo = addTodo({ text: "hand back", assignedAgentId: "coder" });
    callTodoTool("assign_todo", { id: todo.id, agentId: "" }, "orchestrator");
    expect(listTodos("open")[0].assigned_agent_id).toBeNull();
  });

  it("validates assign arguments", () => {
    const todo = addTodo({ text: "x" });
    expect(callTodoTool("assign_todo", { id: "nope" }, "a")).toContain("must be a number");
    expect(callTodoTool("assign_todo", { id: todo.id }, "a")).toContain("agentId or a priority");
    expect(callTodoTool("assign_todo", { id: 9999, agentId: "z" }, "a")).toContain("no todo");
  });
});
