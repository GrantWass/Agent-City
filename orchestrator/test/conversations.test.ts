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
  pruneOldRoutineConversations,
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

  it("prunes only old routine conversations matching the title prefix", () => {
    const oldRound = db
      .prepare(
        `INSERT INTO conversations (agent_id, title, created_at)
         VALUES ('tester', '[Round] old one', datetime('now', '-20 days'))`
      )
      .run();
    db.prepare(
      `INSERT INTO conversations (agent_id, title, created_at)
       VALUES ('tester', '[Round] recent one', datetime('now', '-2 days'))`
    ).run();
    db.prepare(
      `INSERT INTO conversations (agent_id, title, created_at)
       VALUES ('tester', 'user thread, old', datetime('now', '-20 days'))`
    ).run();

    const pruned = pruneOldRoutineConversations("tester", "[Round]", 14);
    expect(pruned).toBe(1);
    const titles = listConversations("tester").map((c) => c.title);
    expect(titles).not.toContain("[Round] old one");
    expect(titles).toContain("[Round] recent one");
    expect(titles).toContain("user thread, old");
    void oldRound;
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
