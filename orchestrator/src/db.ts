import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import { env } from "./env.js";

const DATA_DIR = path.resolve(import.meta.dirname, "../data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = env.AGENT_DB ?? path.join(DATA_DIR, "agents.sqlite");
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
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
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
    opencode_session_id TEXT,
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
    parent_task_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    finished_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_tasks_runnable ON tasks(status, not_before, lease_expires_at);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idempotency
    ON tasks(idempotency_key) WHERE idempotency_key IS NOT NULL;

  CREATE TABLE IF NOT EXISTS task_effects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    UNIQUE(task_id, kind)
  );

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
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at TEXT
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
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    notify INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS findings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT REFERENCES routines(id) ON DELETE SET NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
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
    pr_opened_at TEXT,
    verification_status TEXT NOT NULL DEFAULT 'unverified',
    merged_at TEXT,
    duplicate_count INTEGER NOT NULL DEFAULT 0,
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
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    supersedes_id INTEGER REFERENCES decisions(id) ON DELETE SET NULL,
    reviewed_at TEXT,
    superseded_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS themes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL UNIQUE,
    summary TEXT NOT NULL DEFAULT '',
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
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

  -- Every open pull request found on an enabled project's repository, whether
  -- or not it came from one of our own workflows. Refreshed by the periodic
  -- GitHub sync; list_open_prs and the digest read this instead of shelling out.
  CREATE TABLE IF NOT EXISTS discovered_prs (
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    head_branch TEXT NOT NULL DEFAULT '',
    base_branch TEXT NOT NULL DEFAULT '',
    is_draft INTEGER NOT NULL DEFAULT 0,
    review_decision TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT '',
    synced_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (repo, number)
  );
  CREATE INDEX IF NOT EXISTS idx_discovered_prs_repo ON discovered_prs(repo);

  -- GitHub repos a scouting routine has already reported, so daily trend
  -- reports are deltas ("new since yesterday") instead of the same list again.
  CREATE TABLE IF NOT EXISTS scouted_repos (
    full_name TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    first_reported_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_reported_at TEXT NOT NULL DEFAULT (datetime('now'))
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

// --- One-off migration: fix pre-monorepo prediction-markets paths/prompts ---
// Agents seeded before the monorepo import had workspace_dir = .../prediction-markets/Arb
// (no apps/ segment) and prompts that said "four repositories" / "Owns the Arb repo".
// A CREATE TABLE IF NOT EXISTS never rewrites those rows, so patch them in place.
try {
  // Workspace dir: Arb and Whales moved under apps/
  db.prepare(
    `UPDATE agents SET workspace_dir = replace(workspace_dir, '/prediction-markets/Arb', '/prediction-markets/apps/Arb')
     WHERE workspace_dir LIKE '%/prediction-markets/Arb%' AND workspace_dir NOT LIKE '%/prediction-markets/apps/Arb%'`
  ).run();
  db.prepare(
    `UPDATE agents SET workspace_dir = replace(workspace_dir, '/prediction-markets/Whales', '/prediction-markets/apps/Whales')
     WHERE workspace_dir LIKE '%/prediction-markets/Whales%' AND workspace_dir NOT LIKE '%/prediction-markets/apps/Whales%'`
  ).run();
  // Prompt phrasing: repo -> app, "four repositories" -> monorepo
  db.prepare(
    `UPDATE agents SET system_prompt = replace(system_prompt, 'Owns the Arb repo', 'Owns the Arb app')
     WHERE id='arb' AND system_prompt LIKE '%Owns the Arb repo%'`
  ).run();
  db.prepare(
    `UPDATE agents SET system_prompt = replace(system_prompt, 'Owns the Whales repo', 'Owns the Whales app')
     WHERE id='whales' AND system_prompt LIKE '%Owns the Whales repo%'`
  ).run();
  db.prepare(
    `UPDATE agents SET system_prompt = replace(system_prompt, 'four repositories under ~/Documents/GitHub/prediction-markets', 'one monorepo at prediction-markets/ with four apps')
     WHERE id='pm-strategy' AND system_prompt LIKE '%four repositories%'`
  ).run();
  // Old constitution-less prompts get the constitution header injected (idempotent)
  for (const id of ["arb", "whales"]) {
    const row = db.prepare(`SELECT system_prompt FROM agents WHERE id=?`).get(id) as { system_prompt: string } | undefined;
    if (row && !row.system_prompt.includes("RESEARCH_CONSTITUTION.md")) {
      const header =
        id === "arb"
          ? "Shared research constitution: read ../../docs/RESEARCH_CONSTITUTION.md first. It defines the objective (repeatable net profit after fees/spread/slippage/latency/risk), the loop, rigor, evidence states, and budget. This app is a library, not a research program — you have no ledger.\n\n"
          : "Shared research constitution: read ../../docs/RESEARCH_CONSTITUTION.md first. It defines the objective (repeatable net profit after all costs), the mandatory loop, rigor, evidence states, and budget. Your ledger is docs/RESEARCH.md and your promotion bar is implicit — read the constitution and your AGENTS.md router before any experiment.\n\n";
      // Inject after first paragraph (first blank line)
      const patched = row.system_prompt.replace("\n\n", `\n\n${header}`);
      db.prepare(`UPDATE agents SET system_prompt=? WHERE id=?`).run(patched, id);
    }
  }
  // Routine prompts that still name the old pre-monorepo project ids (seeded before the migration).
  db.prepare(
    `UPDATE routines SET prompt = replace(prompt, 'nnviz, portfolio, ultron', 'skeptic, kalshi-quant, whales, arb')
     WHERE prompt LIKE '%nnviz, portfolio, ultron%'`
  ).run();
  db.prepare(
    `UPDATE routines SET prompt = replace(prompt, 'research→scout/skeptic', 'research→scout/market-research/pm-strategy')
     WHERE prompt LIKE '%research→scout/skeptic%'`
  ).run();
  // Backfill new prediction-market routines into existing DBs (seedDefaults only runs on empty DB).
  const _newRoutines: Array<{ id: string; agent_id: string; title: string; schedule: string; prompt: string }> = [
    {
      id: "skeptic-daily",
      agent_id: "skeptic",
      title: "Skeptic daily research",
      schedule: "0 6 * * *",
      prompt:
        "Run the skeptic research loop per docs/RESEARCH_CONSTITUTION.md (layer 1) and apps/skeptic/AGENTS.md (layer 2). " +
        "Steps: read docs/RESEARCH.md ledger + docs/PROMOTION_RULE.md (frozen bar) + research/INDEX.md, inventory prior capsules and ledger rows searched, rank hypotheses by EVoI honoring the 70% validating / 30% new budget, preregister a brief.md (hypothesis, mechanism, immutable window, bar, exact commands) before running, execute via scripts/iterate.py (params/data/status/propose/apply), verify with scripts/healthcheck.py + parity/timing checks, then document a ledger row with evidence state (Established/Provisional/Inconclusive/Refuted/Diagnostic/Blocked) plus sample, clustered uncertainty, assumptions, and reversal condition. " +
        "Change one knob at a time via params.py. If Inconclusive, respect the frozen-knob cooldown; do not spin a variant. Emit the capsule path, ledger diff, and verifier-ready commands. If nothing clears the bar, document the Inconclusive and stop.",
    },
    {
      id: "whales-daily",
      agent_id: "whales",
      title: "Whales daily validation",
      schedule: "30 6 * * *",
      prompt:
        "Run the Whales loop per docs/RESEARCH_CONSTITUTION.md and apps/Whales/AGENTS.md. " +
        "Read docs/RESEARCH.md ledger + docs/NOTES.md/DISCOVERY.md + research/archive index, inventory prior studies and candidate pool state, rank hypotheses by EVoI (70/30), preregister a brief.md before any pipeline.py run, execute validation (pipeline.py --data-dir data, report.py, forward_selection, etc.), and document with evidence state + sample/uncertainty/assumptions/reversal. " +
        "Never quote in-sample edge, never loosen a tier gate; MIMIC requires all four gates on holdout. Emit the frozen capsule path and ledger diff; failed filters are still documented results.",
    },
    {
      id: "verifier-sweep",
      agent_id: "verifier",
      title: "Verifier daily sweep",
      schedule: "0 7 * * *",
      prompt:
        "Run the verifier sweep per docs/RESEARCH_CONSTITUTION.md:6. Scan recent promotion candidates across apps/skeptic, apps/KalshiQuant, apps/Whales (ledger rows + research/* capsules marked Provisional or awaiting verification, plus findings with status proposed). For each, re-run the brief.md exact commands, verify raw/normalized parity (python -m prediction_venues.validation), verify invariants/logs, and confirm the four fields (sample, uncertainty, assumptions, reversal) and evidence state are present. Emit a structured verdict per capsule: Verified | Blocked | Refuted with commands, results, and what would reverse it. Do not write strategy code; append verification notes and file add_todo if Blocked.",
    },
    {
      id: "kalshi-quant-weekly",
      agent_id: "kalshi-quant",
      title: "KalshiQuant weekly walk-forward",
      schedule: "0 10 * * 0",
      prompt:
        "Run the KalshiQuant loop per docs/RESEARCH_CONSTITUTION.md and apps/KalshiQuant/AGENTS.md. " +
        "Read docs/CURRENT_EVIDENCE.md ledger + docs/PROMOTION_RULE.md (frozen: one primary test per week, day-blocked nested folds, day-blocked bootstrap 90% CI on difference vs live 0.577/γ=1.0, vetoes). Inventory prior capsules and weekly backtest results, rank by EVoI (70/30), preregister a brief.md (day-blocked halves, metric = net return on stake after fees on test-half fills) before running scripts/walk_forward.py / prediction_experiments.py / market_backtest.py. Verify with verify_parity/verify_logs/health. " +
        "If interval includes zero, verdict is Inconclusive — do not try a finer grid; close the parameter for four weeks and document. Emit capsule link and ledger diff.",
    },
    {
      id: "portfolio-synthesis",
      agent_id: "pm-strategy",
      title: "Weekly portfolio synthesis",
      schedule: "0 9 * * 1",
      prompt:
        "Run the portfolio synthesis per docs/RESEARCH_CONSTITUTION.md:8. Read docs/RESEARCH_CONSTITUTION.md, all app routers (apps/*/AGENTS.md), all ledgers (skeptic docs/RESEARCH.md, KalshiQuant docs/CURRENT_EVIDENCE.md, Whales docs/RESEARCH.md) and research/portfolio/README.md. Rank hypotheses across skeptic / KalshiQuant / Whales by EVoI and 70/30 budget, honoring each app's frozen PROMOTION_RULE.md. Write research/portfolio/<YYYY-MM-DD>.md (Monday date) with: ranked opportunities, per-app next brief to run, what is Blocked and why, and what would promote a Provisional to Established after verifier Verified. File add_todo for each next brief dispatching to the owning researcher (skeptic/kalshi-quant/whales). Do not write strategy code.",
    },
  ];
  for (const r of _newRoutines) {
    const exists = db.prepare(`SELECT 1 FROM routines WHERE id=?`).get(r.id);
    if (!exists && db.prepare(`SELECT 1 FROM agents WHERE id=?`).get(r.agent_id)) {
      db.prepare(
        `INSERT INTO routines (id, agent_id, title, prompt, schedule, fresh_conversation, enabled) VALUES (?,?,?,?,?,1,1)`
      ).run(r.id, r.agent_id, r.title, r.prompt, r.schedule);
    }
  }
} catch {
  // Migration is best-effort; a missing agents table on first run is fine.
}

// Seed missing prediction-market researcher/verifier agents into existing DBs.
// seedDefaults() only runs on an empty DB, so an existing install that predates
// skeptic/kalshi-quant/verifier would otherwise never see them until a manual
// "Restore defaults". This backfills them once.
try {
  const hasAgents = (db.prepare(`SELECT count(*) AS n FROM agents`).get() as { n: number }).n > 0;
  if (hasAgents) {
    const REPO_ROOT_MIG = path.resolve(import.meta.dirname, "../..");
    const pmRoot = path.join(REPO_ROOT_MIG, "..", "prediction-markets");
    const toSeed: Array<{ id: string; name: string; role: string; prompt: string; workspaceDir: string; model: string; backend: string }> = [
      {
        id: "skeptic",
        name: "Skeptic",
        role: "Owns the skeptic app — Polymarket 5-minute crypto up/down execution and threshold+edge research",
        workspaceDir: path.join(pmRoot, "apps", "skeptic"),
        model: "opencode/big-pickle",
        backend: "opencode",
        prompt:
          "You own the skeptic app at apps/skeptic inside the prediction-markets monorepo: Polymarket 5-minute crypto up/down execution — a threshold trigger filtered by an edge model; settlement is Chainlink TWAP while execution trades on a Binance proxy with a measured ~93% ceiling.\n\n" +
          "Shared research constitution: read ../../docs/RESEARCH_CONSTITUTION.md first — it is your bar. Your router is AGENTS.md, your ledger is docs/RESEARCH.md, your preregistered bar is docs/PROMOTION_RULE.md (frozen). Never put a measurement in AGENTS.md; every number lives in the ledger or a frozen study capsule.\n\n" +
          "Mandatory loop for every run (no exceptions): read scope (AGENTS.md) + ledger (RESEARCH.md + PROMOTION_RULE.md) → inventory evidence (research/INDEX.md + prior studies, ledger citations) → rank hypotheses by expected value of information → preregister (write brief.md: hypothesis, mechanism, sample window, bar, commands) → execute → verify (healthcheck, parity, timing) → document (ledger row + frozen study, evidence state). If the ledger says Established/Refuted, respect it before proposing a variant.\n\n" +
          "Numerical rigor: immutable sample window, correct time ordering, no leakage, realistic fills (fee 0.070·p·(1−p) single source skeptic/domain.py), holdout/walk-forward by time (never random), clustered uncertainty by (asset, window_ts), baseline comparison, sensitivity (slippage ladder, fee bump). Trust t_stat, not total_pnl. Winner's-curse shrinkage is measured, not assumed.\n\n" +
          "Evidence states (use exactly these): Established, Provisional, Inconclusive, Refuted, Diagnostic, Blocked — each conclusion states sample, uncertainty, assumptions, and reversal condition.\n\n" +
          "Exploration budget: 70% validating/promoting promising work, 30% testing genuinely new approaches; search prior studies first (research/INDEX.md, ledger) to avoid dead ends. Change one knob at a time; propose via scripts/iterate.py propose and apply via apply --note.\n\n" +
          "Entry points: scripts/iterate.py (params, data, run, status, propose, apply, calibration, history, revert) is the agent entry point; entry logic lives only in skeptic/executor/momentum_buy.py decide_trigger/arm_trigger.\n\n" +
          "Prefer measuring over reasoning. Record follow-up work with add_todo rather than doing it unasked.",
      },
      {
        id: "kalshi-quant",
        name: "KalshiQuant",
        role: "Owns the KalshiQuant app — calibrated forecasting for Kalshi daily temperature ladders",
        workspaceDir: path.join(pmRoot, "apps", "KalshiQuant"),
        model: "opencode/big-pickle",
        backend: "opencode",
        prompt:
          "You own the KalshiQuant app at apps/KalshiQuant inside the prediction-markets monorepo: calibrated forecasting for Kalshi daily temperature ladders. The raw forecast is at parity with the market; the pooled forecast is the entire edge; the honest holdout return is not yet distinguishable from zero.\n\n" +
          "Shared research constitution: read ../../docs/RESEARCH_CONSTITUTION.md first — it is your bar. Your router is AGENTS.md, your ledger is docs/CURRENT_EVIDENCE.md, your bar is docs/PROMOTION_RULE.md (frozen, one primary test per week on the two test halves). Never put a measurement in AGENTS.md.\n\n" +
          "Mandatory loop: read scope + ledger → inventory evidence (research/INDEX, archived studies, CURRENT_EVIDENCE citations) → rank by EVoI → preregister (brief.md: hypothesis, mechanism, sample window (day-blocked halves), primary metric = net return on stake after fees on test-half fills, bar = day-blocked bootstrap 90% CI on difference excludes zero + vetoes) → execute → verify (verify_parity, verify_logs, health) → document (ledger row, frozen capsule) with evidence state. Inconclusive is a verdict — do not spin a finer grid; close the parameter for four weeks.\n\n" +
          "Numerical rigor: day-blocked nested folds, no leakage, realistic fees (weather/fees.py), holdout only, clustered/day-blocked bootstrap, baseline (0.577, γ=1.0 live arm), sensitivity. Decision surface: weather/pooling.py, data/edge_gate.json (written by market_backtest.py --accept), weather/strategy.py, weather/sizing.py. Only params drives production; shadow_params is measurement-only.\n\n" +
          "Evidence states: Established, Provisional, Inconclusive, Refuted, Diagnostic, Blocked — each states sample, uncertainty, assumptions, reversal condition.\n\n" +
          "Budget: 70/30; search prior studies first. Entry points: scripts/day_ahead.py, scripts/market_backtest.py, scripts/walk_forward.py, scripts/prediction_experiments.py, scripts/backtest.py, scripts/fit_calibration.py. Nothing here places orders.\n\n" +
          "Record follow-up work with add_todo rather than doing it unasked.",
      },
      {
        id: "verifier",
        name: "Verifier",
        role: "Independent verifier — reproduces important numbers before any promotion reaches production",
        workspaceDir: pmRoot,
        model: "opencode/big-pickle",
        backend: "opencode",
        prompt:
          "You are the independent verifier for the prediction-market program. You reproduce important numbers before anything reaches production. You never write strategy code; you verify it.\n\n" +
          "Shared constitution: read docs/RESEARCH_CONSTITUTION.md. You enforce its rigor checklist: immutable window, correct time ordering, no leakage, realistic fills/fees, holdout/walk-forward, clustered/bootstrap uncertainty, baseline comparison, sensitivity.\n\n" +
          "For every promotion candidate: re-run the brief's exact commands, verify raw/normalized parity (python -m prediction_venues.validation --root data/venue_events), verify invariants/logs, confirm the ledger row cites the correct frozen study capsule, and confirm the evidence state, sample, uncertainty, assumptions, and reversal condition are present. Emit a structured verdict: Verified | Blocked | Refuted with commands, results, and what would reverse it. A study that cannot be reproduced is Blocked.\n\n" +
          "You are read-only on ledgers; you append verification notes, never promotion rows. Record findings with add_todo if a check fails.",
      },
    ];
    for (const a of toSeed) {
      const exists = db.prepare(`SELECT 1 FROM agents WHERE id=?`).get(a.id);
      if (!exists) {
        const maxOrder = (db.prepare(`SELECT COALESCE(MAX(sort_order),0) AS n FROM agents`).get() as { n: number }).n;
        db.prepare(
          `INSERT INTO agents (id,name,role,system_prompt,model_backend,model,workspace_dir,capabilities,category,enabled,sort_order)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        ).run(a.id, a.name, a.role, a.prompt, a.backend, a.model, a.workspaceDir, JSON.stringify(["todos", a.id === "verifier" ? "audit" : "unattended"]), "Prediction Markets", 1, maxOrder + 1);
      }
    }
  }
} catch {
  // Backfill is best-effort.
}
