import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";

const DATA_DIR = path.resolve(import.meta.dirname, "../data");
fs.mkdirSync(DATA_DIR, { recursive: true });

// AGENT_DB overrides the path (tests use ":memory:").
const DB_PATH = process.env.AGENT_DB ?? path.join(DATA_DIR, "agents.sqlite");
export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  -- The roster lives here, not in code: every field an agent needs to run is a
  -- column, so adding or reconfiguring an agent is a write, never a deploy.
  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    model_backend TEXT NOT NULL DEFAULT 'ollama',
    model TEXT NOT NULL DEFAULT '',
    -- Working directory for claude-code agents; NULL means a per-agent sandbox.
    workspace_dir TEXT,
    -- JSON array of McpServerSpec.
    mcp_servers TEXT NOT NULL DEFAULT '[]',
    -- JSON array of capability flags ('toolsmith', 'directives', 'todo').
    capabilities TEXT NOT NULL DEFAULT '[]',
    -- JSON array of tool names this agent may run without asking, so routine
    -- work (a coder writing files) stops prompting on every call.
    auto_approve TEXT NOT NULL DEFAULT '[]',
    -- Free-text grouping label for the sidebar; '' means ungrouped.
    category TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'idle',
    active_conversation_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    title TEXT NOT NULL DEFAULT 'New conversation',
    -- 'user' threads belong to the human; 'a2a' is the side-channel for incoming
    -- agent-to-agent messages, so asks never pollute the active thread.
    kind TEXT NOT NULL DEFAULT 'user',
    summary TEXT NOT NULL DEFAULT '',
    summarized_through INTEGER NOT NULL DEFAULT 0,
    claude_session_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    conversation_id INTEGER REFERENCES conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    importance INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);

  CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    conversation_id INTEGER,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    result TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id, created_at);

  CREATE TABLE IF NOT EXISTS tool_registrations (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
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

  CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS denied_approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    arguments TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    denied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Scheduled work, editable from the UI rather than hardcoded.
  CREATE TABLE IF NOT EXISTS routines (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    -- 5-field cron, evaluated in local time.
    schedule TEXT NOT NULL DEFAULT '0 8 * * *',
    fresh_conversation INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT,
    last_status TEXT,
    last_result TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- One shared backlog for the whole system. Agents read and write it through
  -- built-in tools, so there is a single source of truth instead of a per-agent file.
  CREATE TABLE IF NOT EXISTS todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    priority INTEGER NOT NULL DEFAULT 2,
    assigned_agent_id TEXT,
    created_by TEXT NOT NULL DEFAULT 'user',
    -- Set when assigning the item started a task, so the backlog is a queue
    -- rather than a notepad; NULL means nobody has picked it up yet.
    task_id INTEGER,
    dispatched_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    done_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status, priority);

  -- One row per model call. Local models cost nothing but still consume context,
  -- so tokens and cost are tracked separately rather than inferred from each other.
  CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    task_id INTEGER,
    backend TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_usage_agent ON usage_events(agent_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_events(created_at);
`);

// ---- Migrations --------------------------------------------------------------
// CREATE TABLE IF NOT EXISTS never alters an existing table, so columns added
// after a database was first created have to be applied explicitly.

function columns(table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.map((r) => r.name);
}

function addColumn(table: string, column: string, definition: string) {
  if (columns(table).includes(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

addColumn("agents", "auto_approve", `TEXT NOT NULL DEFAULT '[]'`);
addColumn("agents", "category", `TEXT NOT NULL DEFAULT ''`);
addColumn("routines", "schedule", `TEXT NOT NULL DEFAULT '0 8 * * *'`);
addColumn("todos", "task_id", `INTEGER`);
addColumn("todos", "dispatched_at", `TEXT`);
// Approvals that nobody answered used to be filed as refusals; the distinction
// matters, so record when a decision actually arrived.
addColumn("approvals", "decided_at", `TEXT`);

// A task is only ever 'running' inside a live process, so any row still marked
// running at startup belongs to a process that died mid-task. Nothing else ever
// reconciles them: they sat in the Digest as work in flight forever, and under
// launchd — which restarts on crash by design — they accumulate. Interrupted is
// not the same as failed, so say which it was.
db.exec(`
  UPDATE tasks
  SET status = 'error',
      error = COALESCE(error, 'Interrupted: the orchestrator restarted while this task was running'),
      finished_at = datetime('now')
  WHERE status = 'running'
`);

// Routines used to run at "the first tick at or after this local hour"; carry
// that intent over to the equivalent daily cron before the column disappears.
if (columns("routines").includes("earliest_hour")) {
  db.exec(`
    UPDATE routines
    SET schedule = '0 ' || CAST(earliest_hour AS TEXT) || ' * * *'
    WHERE schedule = '0 8 * * *' AND earliest_hour IS NOT NULL
  `);
  db.exec(`ALTER TABLE routines DROP COLUMN earliest_hour`);
}
