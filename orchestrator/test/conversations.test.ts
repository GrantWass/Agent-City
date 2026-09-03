import { beforeAll, describe, expect, it } from "vitest";
import { db } from "../src/db.js";
import {
  activateConversation,
  createConversation,
  deleteConversation,
  getA2AConversationId,
  getActiveConversationId,
  getConversationMessages,
  getSummaryState,
  listConversations,
  maybeSetTitle,
  searchAllHistory,
  searchHistory,
  setSummaryState,
} from "../src/conversations.js";

function insertMessage(agentId: string, conversationId: number, role: string, content: string) {
  const result = db
    .prepare(`INSERT INTO messages (agent_id, conversation_id, role, content) VALUES (?, ?, ?, ?)`)
    .run(agentId, conversationId, role, content);
  db.prepare(
    `INSERT INTO messages_fts (content, agent_id, conversation_id, message_id) VALUES (?, ?, ?, ?)`
  ).run(content, agentId, conversationId, Number(result.lastInsertRowid));
}

beforeAll(() => {
  db.prepare(
    `INSERT INTO agents (id, name, role, model_backend, model) VALUES ('tester', 'Tester', 'test', 'ollama', 'x')`
  ).run();
});

describe("conversations", () => {
  it("auto-creates an active conversation on first use", () => {
    const id = getActiveConversationId("tester");
    expect(id).toBeGreaterThan(0);
    expect(getActiveConversationId("tester")).toBe(id);
  });

  it("creates a fresh conversation and makes it active", () => {
    const before = getActiveConversationId("tester");
    const fresh = createConversation("tester");
    expect(fresh.id).not.toBe(before);
    expect(getActiveConversationId("tester")).toBe(fresh.id);
  });

  it("activates an older conversation and rejects foreign ones", () => {
    const conversations = listConversations("tester");
    const oldest = conversations[conversations.length - 1];
    expect(activateConversation("tester", oldest.id)).toBe(true);
    expect(getActiveConversationId("tester")).toBe(oldest.id);
    expect(activateConversation("someone-else", oldest.id)).toBe(false);
  });

  it("sets a title from the first message only", () => {
    const c = createConversation("tester");
    maybeSetTitle(c.id, "first message here");
    maybeSetTitle(c.id, "should not overwrite");
    const row = listConversations("tester").find((x) => x.id === c.id)!;
    expect(row.title).toBe("first message here");
  });

  it("searches history scoped to the agent, excluding the current conversation", () => {
    const c = createConversation("tester");
    insertMessage("tester", c.id, "user", "my favorite color is vermilion");
    const current = createConversation("tester");

    const hits = searchHistory("tester", "vermilion", current.id);
    expect(hits.length).toBe(1);
    expect(hits[0].content).toContain("vermilion");

    // same conversation excluded
    expect(searchHistory("tester", "vermilion", c.id).length).toBe(0);
    // other agents can't see it
    expect(searchHistory("someone-else", "vermilion", current.id).length).toBe(0);
  });

  it("recalls the agent's own statements in the current thread when asked", () => {
    const current = createConversation("tester");
    insertMessage("tester", current.id, "user", "Praxist, is that worth looking into?");
    insertMessage("tester", current.id, "assistant", "Praxist appears to be unrelated to our stack");

    // default: the live thread is excluded
    expect(searchHistory("tester", "Praxist", current.id).length).toBe(0);
    // includeCurrent: the agent can recover what it said here after compression
    const hits = searchHistory("tester", "Praxist", current.id, true);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.map((h) => h.content).join(" ")).toContain("Praxist");
  });

  it("searchAllHistory searches every agent, not just the caller", () => {
    db.prepare(
      `INSERT OR IGNORE INTO agents (id, name, role, model_backend, model) VALUES ('builder', 'Builder', 'test', 'ollama', 'x')`
    ).run();
    const mine = createConversation("tester");
    insertMessage("tester", mine.id, "assistant", "the fleet switched to margaritaville for deploys");
    const theirs = createConversation("builder");
    insertMessage("builder", theirs.id, "assistant", "I rebuilt margaritaville's config last night");

    const hits = searchAllHistory("margaritaville");
    expect(hits.map((h) => h.agent_id).sort()).toEqual(["builder", "tester"]);
    expect(hits.every((h) => h.content.includes("margaritaville"))).toBe(true);
    expect(searchAllHistory("   !!  ")).toEqual([]);
    expect(searchAllHistory("nonesuch-unique-term")).toEqual([]);
  });

  it("delete purges messages and the search index", () => {
    const c = createConversation("tester");
    insertMessage("tester", c.id, "user", "the secret word is xylophone");
    const other = createConversation("tester");

    expect(searchHistory("tester", "xylophone", other.id).length).toBe(1);
    expect(deleteConversation("tester", c.id)).toBe(true);
    expect(searchHistory("tester", "xylophone", other.id).length).toBe(0);
    expect(getConversationMessages(c.id).length).toBe(0);
    expect(deleteConversation("tester", c.id)).toBe(false);
  });

  it("keeps the agent-to-agent side-channel separate from the active thread", () => {
    const active = getActiveConversationId("tester");
    const a2a = getA2AConversationId("tester");
    expect(a2a).not.toBe(active);
    // creating/fetching the side-channel never steals the active slot
    expect(getActiveConversationId("tester")).toBe(active);
    // and it's a stable, single conversation
    expect(getA2AConversationId("tester")).toBe(a2a);
  });

  it("stores and returns rolling summary state", () => {
    const c = createConversation("tester");
    expect(getSummaryState(c.id)).toEqual({ summary: "", summarizedThrough: 0 });
    setSummaryState(c.id, "user likes short answers", 42);
    expect(getSummaryState(c.id)).toEqual({
      summary: "user likes short answers",
      summarizedThrough: 42,
    });
  });
});
