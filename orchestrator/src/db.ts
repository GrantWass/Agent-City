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
    model_backend TEXT NOT NULL DEFAULT 'codex-cli',
    model TEXT NOT NULL DEFAULT 'codex',
    -- Working directory for claude-code agents; NULL means a per-agent sandbox.
    workspace_dir TEXT,
    -- JSON array of McpServerSpec.
    mcp_servers TEXT NOT NULL DEFAULT '[]',
    -- JSON array of capability flags ('toolsmith', 'actions', 'todos', ...).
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
    codex_session_id TEXT,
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
    status TEXT NOT NULL DEFAULT 'queued',
    result TEXT,
    error TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 2,
    not_before TEXT NOT NULL DEFAULT (datetime('now')),
    lease_owner TEXT,
    lease_expires_at TEXT,
    heartbeat_at TEXT,
    idempotency_key TEXT,
    cancel_requested_at TEXT,
    task_envelope TEXT NOT NULL DEFAULT '{}',
    execution_options TEXT NOT NULL DEFAULT '{}',
    warnings TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    finished_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id, created_at);
  -- idx_tasks_runnable is created after the migrations below: the queue columns
  -- it indexes arrive via addColumn, and CREATE TABLE IF NOT EXISTS does not add
  -- them to a tasks table that predates them.

  CREATE TABLE IF NOT EXISTS execution_traces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    span_id TEXT,
    parent_span_id TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_execution_traces_task
    ON execution_traces(task_id, id);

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
    workflow TEXT NOT NULL DEFAULT 'standard',
    implementer_agent_id TEXT,
    auto_dispatch INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
    source_task_id INTEGER,
    investigator_agent_id TEXT NOT NULL,
    implementer_agent_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    evidence TEXT NOT NULL,
    reproduction TEXT NOT NULL DEFAULT '',
    hypothesis TEXT NOT NULL DEFAULT '',
    acceptance_criteria TEXT NOT NULL,
    risks TEXT NOT NULL DEFAULT '',
    non_goals TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 0,
    auto_eligible INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'proposed',
    implementation_task_id INTEGER,
    implementation_result TEXT,
    pr_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    context TEXT NOT NULL,
    decision TEXT NOT NULL,
    rationale TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    supersedes_id INTEGER REFERENCES decisions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS themes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL UNIQUE,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'emerging',
    occurrence_count INTEGER NOT NULL DEFAULT 0,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS theme_findings (
    theme_id INTEGER NOT NULL REFERENCES themes(id) ON DELETE CASCADE,
    finding_id INTEGER NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    PRIMARY KEY (theme_id, finding_id)
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    workspace_dir TEXT NOT NULL UNIQUE,
    github_repo TEXT,
    default_branch TEXT NOT NULL DEFAULT 'main',
    category TEXT NOT NULL DEFAULT '',
    risk_level TEXT NOT NULL DEFAULT 'medium',
    validation_commands TEXT NOT NULL DEFAULT '[]',
    protected_paths TEXT NOT NULL DEFAULT '[]',
    auto_pr INTEGER NOT NULL DEFAULT 1,
    max_concurrent_workflows INTEGER NOT NULL DEFAULT 1,
    daily_budget_usd REAL NOT NULL DEFAULT 10,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS routine_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
    agent_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    task_id INTEGER,
    workflow_run_id INTEGER,
    status TEXT NOT NULL DEFAULT 'queued',
    result TEXT,
    error TEXT,
    scheduled_for TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS workflow_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workflow_type TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
    routine_run_id INTEGER REFERENCES routine_runs(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    current_step TEXT,
    input TEXT NOT NULL DEFAULT '{}',
    result TEXT,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS workflow_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    step_type TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempt INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 2,
    not_before TEXT NOT NULL DEFAULT (datetime('now')),
    task_id INTEGER,
    input TEXT NOT NULL DEFAULT '{}',
    result TEXT,
    error TEXT,
    lease_owner TEXT,
    lease_expires_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_workflow_steps_runnable
    ON workflow_steps(status, not_before, lease_expires_at);

  CREATE TABLE IF NOT EXISTS provider_state (
    provider TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'available',
    unavailable_until TEXT,
    failure_reason TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    checked_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS incidents (
    incident_key TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'default',
    status TEXT NOT NULL DEFAULT 'open',
    occurrence_count INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    notified_at TEXT,
    resolved_at TEXT
  );

  CREATE TABLE IF NOT EXISTS project_knowledge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'active',
    reviewed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS telegram_state (
    bot_key TEXT PRIMARY KEY,
    update_offset INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS daily_briefings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slot_date TEXT NOT NULL UNIQUE,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS github_pr_state (
    finding_id INTEGER PRIMARY KEY REFERENCES findings(id) ON DELETE CASCADE,
    pr_url TEXT NOT NULL,
    state TEXT NOT NULL,
    merge_state_status TEXT NOT NULL DEFAULT '',
    review_decision TEXT NOT NULL DEFAULT '',
    checks_status TEXT NOT NULL DEFAULT 'unknown',
    checks_json TEXT NOT NULL DEFAULT '[]',
    synced_at TEXT NOT NULL DEFAULT (datetime('now'))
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
addColumn("routines", "workflow", `TEXT NOT NULL DEFAULT 'standard'`);
addColumn("routines", "implementer_agent_id", `TEXT`);
addColumn("routines", "auto_dispatch", `INTEGER NOT NULL DEFAULT 0`);
addColumn("routines", "project_id", `TEXT REFERENCES projects(id) ON DELETE SET NULL`);
addColumn("agents", "project_id", `TEXT REFERENCES projects(id) ON DELETE SET NULL`);
addColumn("findings", "project_id", `TEXT REFERENCES projects(id) ON DELETE SET NULL`);
addColumn("findings", "verification_status", `TEXT NOT NULL DEFAULT 'unverified'`);
addColumn("findings", "merged_at", `TEXT`);
addColumn("findings", "pr_opened_at", `TEXT`);
addColumn("findings", "duplicate_count", `INTEGER NOT NULL DEFAULT 0`);
addColumn("decisions", "project_id", `TEXT REFERENCES projects(id) ON DELETE SET NULL`);
addColumn("decisions", "reviewed_at", `TEXT`);
addColumn("decisions", "superseded_at", `TEXT`);
addColumn("themes", "project_id", `TEXT REFERENCES projects(id) ON DELETE SET NULL`);
addColumn("todos", "task_id", `INTEGER`);
addColumn("todos", "dispatched_at", `TEXT`);
// Approvals that nobody answered used to be filed as refusals; the distinction
// matters, so record when a decision actually arrived.
addColumn("approvals", "decided_at", `TEXT`);
addColumn("conversations", "codex_session_id", `TEXT`);
addColumn("tasks", "attempt", `INTEGER NOT NULL DEFAULT 0`);
addColumn("tasks", "max_attempts", `INTEGER NOT NULL DEFAULT 2`);
addColumn("tasks", "not_before", `TEXT NOT NULL DEFAULT '1970-01-01 00:00:00'`);
addColumn("tasks", "lease_owner", `TEXT`);
addColumn("tasks", "lease_expires_at", `TEXT`);
addColumn("tasks", "heartbeat_at", `TEXT`);
addColumn("tasks", "idempotency_key", `TEXT`);
addColumn("tasks", "cancel_requested_at", `TEXT`);
addColumn("tasks", "task_envelope", `TEXT NOT NULL DEFAULT '{}'`);
addColumn("tasks", "execution_options", `TEXT NOT NULL DEFAULT '{}'`);
addColumn("tasks", "started_at", `TEXT`);
addColumn("tasks", "warnings", `TEXT NOT NULL DEFAULT '[]'`);

// Structured agent actions replaced the old line-oriented directive parser.
db.exec(`UPDATE agents SET capabilities=replace(capabilities,'"directives"','"actions"')
  WHERE capabilities LIKE '%"directives"%'`);

// Approval promises live in one process. After a restart no caller is waiting
// on an old promise, so close it honestly and let the recovered task request a
// fresh approval if the action is still required.
db.exec(`UPDATE approvals SET status='timed_out',decided_at=datetime('now') WHERE status='pending'`);

db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_runnable
  ON tasks(status, not_before, lease_expires_at)`);

db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency
  ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL`);

// Leased tasks are recoverable work. A restart returns them to the queue rather
// than declaring them failed; idempotency and isolated worktrees protect side
// effects when an interrupted attempt is retried.
db.exec(`
  UPDATE tasks
  SET status = 'queued',
      error = COALESCE(error, 'Interrupted: retrying after orchestrator restart'),
      lease_owner = NULL,
      lease_expires_at = NULL,
      heartbeat_at = NULL,
      not_before = datetime('now')
  WHERE status IN ('running', 'starting')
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
