# Agent Console — project brief

A control panel for a fleet of AI agents. Two npm workspaces: `orchestrator/`
(Fastify + better-sqlite3 + WS, TypeScript, ESM) and `frontend/` (React 19 + Vite).

The organizing principle: **an agent is data, not code.** Roster, prompts,
models, tools, capabilities, and schedules all live in SQLite and are edited
through the UI. Adding or reconfiguring an agent must never require a deploy.

## Commands

```sh
npm run dev --workspace orchestrator     # API on :3001
npm run dev --workspace frontend         # UI on :5173
npm test --workspace orchestrator        # vitest, in-memory DB, fast
npx tsc --noEmit                         # in orchestrator/
npx tsc -b --noEmit                      # in frontend/
```

## Architecture map

- `orchestrator/src/roster.ts` — the agent roster: DB-backed CRUD, capability
  flags, MCP server specs, and the first-run seed. This is the source of truth
  for who the agents are.
- `orchestrator/src/agents.ts` — execution only: `execTask`, per-agent task
  queues, the tool loop, `ask_agent` (runs in the target's side-channel
  conversation), offline fallback to local Ollama (`isFallbackWorthy`), and the
  toolsmith flow (`REGISTER_TOOL:` / `TODO:` directives).
- `orchestrator/src/todos.ts` — the shared backlog plus the built-in
  `list_todos` / `add_todo` / `complete_todo` tools agents call.
- `orchestrator/src/routines.ts` — DB-backed daily schedules, once per local
  day, one-shot retry on failure, last-run status recorded per routine.
- `orchestrator/src/conversations.ts` — conversations, rolling summaries, FTS5
  recall, agent-to-agent side-channels.
- `orchestrator/src/backends/` — ollama (num_ctx 16384), deepseek, claude-code
  (headless `claude -p`, sessions resumed per conversation).
- `orchestrator/src/mcp.ts` — MCP client. `McpServerSpec` is the serializable,
  UI-editable form; `onlyTools` allowlists keep tool specs small.
- `frontend/src/` — `AgentSidebar`, `ConversationView`, `AgentConfigPanel`,
  `TodoPanel`, `RoutinePanel`, `ActivityLog`, `ApprovalTray`.

## Conventions & guardrails

- Small, focused diffs. Match existing style; comments only for non-obvious constraints.
- Never modify `orchestrator/.env`, `orchestrator/sandbox/`, or `orchestrator/data/`
  (reading the DB for analysis is fine — SQLite at `orchestrator/data/agents.sqlite`).
- New per-agent behavior belongs behind a capability flag in `roster.ts`, never
  behind a hardcoded agent id. If you write `agentId === "..."`, reconsider.
- Verify before finishing: typecheck what you touched; run the orchestrator test
  suite for orchestrator changes. For user-facing behavior, drive the real app
  (curl the API, Playwright screenshots) rather than trusting types — CORS,
  preflight, and form wiring bugs are invisible to `tsc`.
- Context discipline is a core design value: the local model is small (qwen3:8b),
  so keep system prompts lean and tool lists allowlisted.
- Commit style: imperative summary.

## Ideas backlog

Use the in-app todo list (`/todos`), not a markdown file.
