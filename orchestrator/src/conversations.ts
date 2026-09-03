import { db } from "./db.js";

export interface ConversationRecord {
  id: number;
  agent_id: string;
  title: string;
  created_at: string;
}

export function listConversations(agentId: string): ConversationRecord[] {
  return db
    .prepare(`SELECT * FROM conversations WHERE agent_id = ? ORDER BY id DESC`)
    .all(agentId) as ConversationRecord[];
}

export function createConversation(agentId: string): ConversationRecord {
  const result = db.prepare(`INSERT INTO conversations (agent_id) VALUES (?)`).run(agentId);
  const id = Number(result.lastInsertRowid);
  db.prepare(`UPDATE agents SET active_conversation_id = ? WHERE id = ?`).run(id, agentId);
  return db.prepare(`SELECT * FROM conversations WHERE id = ?`).get(id) as ConversationRecord;
}

export function activateConversation(agentId: string, conversationId: number): boolean {
  const row = db
    .prepare(`SELECT id FROM conversations WHERE id = ? AND agent_id = ?`)
    .get(conversationId, agentId);
  if (!row) return false;
  db.prepare(`UPDATE agents SET active_conversation_id = ? WHERE id = ?`).run(
    conversationId,
    agentId
  );
  return true;
}

/**
 * Each agent's standing side-channel for incoming agent-to-agent messages.
 * Created lazily and NEVER made active, so asks don't stain the thread the
 * user (or the agent's own work) currently has open.
 */
export function getA2AConversationId(agentId: string): number {
  const row = db
    .prepare(`SELECT id FROM conversations WHERE agent_id = ? AND kind = 'a2a'`)
    .get(agentId) as { id: number } | undefined;
  if (row) return row.id;
  const result = db
    .prepare(`INSERT INTO conversations (agent_id, title, kind) VALUES (?, 'Agent messages', 'a2a')`)
    .run(agentId);
  return Number(result.lastInsertRowid);
}

export function getActiveConversationId(agentId: string): number {
  const row = db
    .prepare(`SELECT active_conversation_id FROM agents WHERE id = ?`)
    .get(agentId) as { active_conversation_id: number | null } | undefined;
  if (row?.active_conversation_id) return row.active_conversation_id;
  return createConversation(agentId).id;
}

export function getConversationMessages(conversationId: number) {
  return db
    .prepare(
      `SELECT role, content, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC`
    )
    .all(conversationId);
}

/**
 * Routine runs that get fresh conversations (the Builder's daily rounds) would
 * silt up the dropdown forever; prune old ones. Git history remains the
 * permanent record of what those rounds actually changed.
 */
export function pruneOldRoutineConversations(
  agentId: string,
  titlePrefix: string,
  days = 14
): number {
  const rows = db
    .prepare(
      `SELECT id FROM conversations
       WHERE agent_id = ? AND title LIKE ? AND created_at < datetime('now', ?)`
    )
    .all(agentId, `${titlePrefix}%`, `-${days} days`) as { id: number }[];
  for (const row of rows) deleteConversation(agentId, row.id);
  return rows.length;
}

/**
 * Trim A2A side-channel conversations to a fixed message cap so they don't
 * grow without bound. Keeps the most recent messages and their FTS entries.
 */
export function pruneA2AMessages(agentId: string, cap = 200): number {
  const row = db
    .prepare(`SELECT id FROM conversations WHERE agent_id = ? AND kind = 'a2a'`)
    .get(agentId) as { id: number } | undefined;
  if (!row) return 0;
  const count = db
    .prepare(`SELECT count(*) AS n FROM messages WHERE conversation_id = ?`)
    .get(row.id) as { n: number };
  if (count.n <= cap) return 0;
  const keep = db
    .prepare(`SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?`)
    .all(row.id, cap) as { id: number }[];
  const minId = keep.length ? keep[keep.length - 1].id : 0;
  db.prepare(`DELETE FROM messages_fts WHERE conversation_id = ? AND rowid IN
    (SELECT id FROM messages WHERE conversation_id = ? AND id < ?)`).run(row.id, row.id, minId);
  db.prepare(`DELETE FROM messages WHERE conversation_id = ? AND id < ?`).run(row.id, minId);
  return count.n - cap;
}

export function deleteConversation(agentId: string, conversationId: number): boolean {
  const row = db
    .prepare(`SELECT id FROM conversations WHERE id = ? AND agent_id = ?`)
    .get(conversationId, agentId);
  if (!row) return false;

  db.prepare(`DELETE FROM messages_fts WHERE conversation_id = ?`).run(conversationId);
  db.prepare(`DELETE FROM messages WHERE conversation_id = ?`).run(conversationId);
  db.prepare(`DELETE FROM conversations WHERE id = ?`).run(conversationId);

  const active = db
    .prepare(`SELECT active_conversation_id FROM agents WHERE id = ?`)
    .get(agentId) as { active_conversation_id: number | null } | undefined;
  if (active?.active_conversation_id === conversationId) {
    db.prepare(`UPDATE agents SET active_conversation_id = NULL WHERE id = ?`).run(agentId);
  }
  return true;
}

export interface RecallResult {
  role: string;
  content: string;
  title: string;
  created_at: string;
}

export interface GlobalRecallResult extends RecallResult {
  agent_id: string;
}

/**
 * FTS recall across every agent's messages — the orchestrator's "has anyone
 * ever dealt with this" check. Nothing here is scoped to a single thread; the
 * orchestrator uses this before claiming a question is unanswered.
 */
export function searchAllHistory(query: string): GlobalRecallResult[] {
  const terms = query.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const match = terms.map((t) => `"${t}"`).join(" OR ");

  return db
    .prepare(
      `SELECT m.role, m.content, c.title, m.created_at, c.agent_id
       FROM messages_fts f
       JOIN messages m ON m.id = f.message_id
       JOIN conversations c ON c.id = m.conversation_id
       WHERE messages_fts MATCH ?
       ORDER BY m.importance DESC, rank, m.created_at DESC LIMIT 10`
    )
    .all(match) as GlobalRecallResult[];
}

export function searchHistory(
  agentId: string,
  query: string,
  excludeConversationId: number,
  includeCurrent = false
): RecallResult[] {
  // FTS5 MATCH syntax chokes on punctuation; reduce the query to bare terms.
  const terms = query.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const match = terms.map((t) => `"${t}"`).join(" OR ");

  // By default skip the conversation the caller is reading right now, so the
  // live thread doesn't shadow older material. includeCurrent widens the search
  // to it — used to recover the agent's own earlier statements once the thread
  // has been compressed by buildContext.
  const where = includeCurrent
    ? "f.agent_id = ? AND messages_fts MATCH ?"
    : "f.agent_id = ? AND messages_fts MATCH ? AND m.conversation_id != ?";
  const params = includeCurrent ? [agentId, match] : [agentId, match, excludeConversationId];

  return db
    .prepare(
      `SELECT m.role, m.content, c.title, m.created_at, m.importance
       FROM messages_fts f
       JOIN messages m ON m.id = f.message_id
       JOIN conversations c ON c.id = m.conversation_id
       WHERE ${where}
       ORDER BY m.importance DESC, rank, m.created_at DESC LIMIT 5`
    )
    .all(...params) as RecallResult[];
}

export function getSummaryState(conversationId: number): {
  summary: string;
  summarizedThrough: number;
} {
  const row = db
    .prepare(`SELECT summary, summarized_through FROM conversations WHERE id = ?`)
    .get(conversationId) as { summary: string; summarized_through: number } | undefined;
  return { summary: row?.summary ?? "", summarizedThrough: row?.summarized_through ?? 0 };
}

export function setSummaryState(
  conversationId: number,
  summary: string,
  summarizedThrough: number
) {
  db.prepare(`UPDATE conversations SET summary = ?, summarized_through = ? WHERE id = ?`).run(
    summary,
    summarizedThrough,
    conversationId
  );
}

type BackendSessionColumn = "claude_session_id" | "codex_session_id" | "opencode_session_id";

export function getSessionId(conversationId: number, column: BackendSessionColumn): string | null {
  const row = db
    .prepare(`SELECT ${column} FROM conversations WHERE id = ?`)
    .get(conversationId) as Record<string, string | null> | undefined;
  return row?.[column] ?? null;
}

export function setSessionId(conversationId: number, column: BackendSessionColumn, sessionId: string) {
  db.prepare(`UPDATE conversations SET ${column} = ? WHERE id = ?`).run(sessionId, conversationId);
}

/** @deprecated Use getSessionId(cId, 'claude_session_id') */
export function getClaudeSessionId(conversationId: number): string | null {
  return getSessionId(conversationId, "claude_session_id");
}
/** @deprecated Use setSessionId(cId, 'claude_session_id', id) */
export function setClaudeSessionId(conversationId: number, sessionId: string) {
  setSessionId(conversationId, "claude_session_id", sessionId);
}
/** @deprecated Use getSessionId(cId, 'codex_session_id') */
export function getCodexSessionId(conversationId: number): string | null {
  return getSessionId(conversationId, "codex_session_id");
}
/** @deprecated Use setSessionId(cId, 'codex_session_id', id) */
export function setCodexSessionId(conversationId: number, sessionId: string) {
  setSessionId(conversationId, "codex_session_id", sessionId);
}
/** @deprecated Use getSessionId(cId, 'opencode_session_id') */
export function getOpenCodeSessionId(conversationId: number): string | null {
  return getSessionId(conversationId, "opencode_session_id");
}
/** @deprecated Use setSessionId(cId, 'opencode_session_id', id) */
export function setOpenCodeSessionId(conversationId: number, sessionId: string) {
  setSessionId(conversationId, "opencode_session_id", sessionId);
}

export function maybeSetTitle(conversationId: number, firstMessage: string) {
  const row = db
    .prepare(`SELECT title FROM conversations WHERE id = ?`)
    .get(conversationId) as { title: string } | undefined;
  if (row && (row.title === "New conversation" || row.title === "")) {
    const title = firstMessage.length > 48 ? `${firstMessage.slice(0, 48)}…` : firstMessage;
    db.prepare(`UPDATE conversations SET title = ? WHERE id = ?`).run(title, conversationId);
  }
}
