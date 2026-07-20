import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";

const DATA_DIR = path.resolve(import.meta.dirname, "../data");
fs.mkdirSync(DATA_DIR, { recursive: true });

// AGENT_CITY_DB overrides the path (tests use ":memory:").
const DB_PATH = process.env.AGENT_CITY_DB ?? path.join(DATA_DIR, "agent-city.sqlite");
export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    model_backend TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'idle',
    active_conversation_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    title TEXT NOT NULL DEFAULT 'New conversation',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    conversation_id INTEGER REFERENCES conversations(id),
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    conversation_id INTEGER,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    result TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tool_registrations (
    agent_id TEXT NOT NULL REFERENCES agents(id),
    filename TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (agent_id, filename)
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content,
    agent_id UNINDEXED,
    conversation_id UNINDEXED,
    message_id UNINDEXED
  );
`);

// Migrate pre-conversation databases in place.
function hasColumn(table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === column);
}

if (!hasColumn("agents", "active_conversation_id")) {
  db.exec(`ALTER TABLE agents ADD COLUMN active_conversation_id INTEGER`);
}
if (!hasColumn("messages", "conversation_id")) {
  db.exec(`ALTER TABLE messages ADD COLUMN conversation_id INTEGER`);
}
if (!hasColumn("conversations", "claude_session_id")) {
  db.exec(`ALTER TABLE conversations ADD COLUMN claude_session_id TEXT`);
}
if (!hasColumn("conversations", "summary")) {
  db.exec(`ALTER TABLE conversations ADD COLUMN summary TEXT NOT NULL DEFAULT ''`);
  db.exec(`ALTER TABLE conversations ADD COLUMN summarized_through INTEGER NOT NULL DEFAULT 0`);
}
// 'user' threads belong to the human; 'a2a' is each agent's side-channel for
// incoming agent-to-agent messages, so asks never pollute the active thread.
if (!hasColumn("conversations", "kind")) {
  db.exec(`ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'user'`);
}

// The per-agent notes table was never used; per-conversation summaries replaced it.
db.exec(`DROP TABLE IF EXISTS notes`);

// Any messages predating conversations get grouped into one "Earlier session"
// conversation per agent, which also becomes that agent's active conversation.
const orphanAgents = db
  .prepare(`SELECT DISTINCT agent_id FROM messages WHERE conversation_id IS NULL`)
  .all() as { agent_id: string }[];

for (const { agent_id } of orphanAgents) {
  const result = db
    .prepare(`INSERT INTO conversations (agent_id, title) VALUES (?, 'Earlier session')`)
    .run(agent_id);
  const conversationId = Number(result.lastInsertRowid);
  db.prepare(`UPDATE messages SET conversation_id = ? WHERE agent_id = ? AND conversation_id IS NULL`).run(
    conversationId,
    agent_id
  );
  db.prepare(
    `UPDATE agents SET active_conversation_id = ? WHERE id = ? AND active_conversation_id IS NULL`
  ).run(conversationId, agent_id);
}

// Backfill the search index for messages that predate it.
const ftsCount = (db.prepare(`SELECT count(*) AS n FROM messages_fts`).get() as { n: number }).n;
if (ftsCount === 0) {
  db.exec(`
    INSERT INTO messages_fts (content, agent_id, conversation_id, message_id)
    SELECT content, agent_id, conversation_id, id FROM messages WHERE conversation_id IS NOT NULL
  `);
}
