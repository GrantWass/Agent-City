# Agent Console — project brief

A control panel for a fleet of AI agents. Two npm workspaces: `orchestrator/`
(Fastify + better-sqlite3 + WS, TypeScript, ESM) and `frontend/` (React 19 + Vite).

The organizing principle: **an agent is data, not code.** Roster, prompts,
models, tools, capabilities, and schedules all live in SQLite and are edited
through the UI. Adding or reconfiguring an agent must never require a deploy.

## Commands

```sh
npm run dev                              # both: API on :3001, UI on :5173
npm run dev:api / npm run dev:ui         # one at a time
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
- `orchestrator/src/todos.ts` — the shared backlog and its built-in tools, split
  by ownership: the `todos` capability grants `list_todos`/`add_todo` so any
  agent can record work, while `todos-owner` adds `complete_todo`/`assign_todo`
  and should belong to exactly one agent (the orchestrator by default). Giving an
  item an owner *dispatches* it — `setTodoDispatcher` is injected by `agents.ts`
  rather than imported, since the dependency arrow only runs one way. Only a
  change of owner starts work, so editing a running item doesn't restart it, and
  an agent's note to itself (`created_by === owner`) is never dispatched.
- `orchestrator/src/digest.ts` — the "what happened overnight" query: routine
  runs, failed tasks, approvals that stalled or were refused, backlog churn, and
  spend, over one window. Read-only; every field comes from a table something
  else already writes.
- `orchestrator/src/routines.ts` — DB-backed schedules driven by cron
  expressions, one-shot retry on failure, last-run status per routine. `isDue`
  compares the last matching cron slot against `last_run_at`, so a run missed
  while the machine was asleep still fires.
- `orchestrator/src/cron.ts` — 5-field cron parser/matcher plus `previousMatch`
  and a plain-language `describeCron` for the UI. No dependency.
- `orchestrator/src/usage.ts` — per-call token and cost accounting. Backends
  report real usage (Ollama eval counts, DeepSeek `usage`, the Claude Code CLI's
  `total_cost_usd`); unknown models are recorded as free rather than guessed at.
- `orchestrator/src/worktree.ts` — isolation for the `unattended` capability.
  Branches off `origin/<default>` into a throwaway git worktree, runs the agent
  there, then commits, pushes and returns a GitHub compare link. Worktrees share
  the object store, so this is cheap even against a 15GB history.
- `orchestrator/src/validate.ts` — config-time checks: start an MCP server and
  list its tools, or stat a workspace directory.
- `orchestrator/src/conversations.ts` — conversations, rolling summaries, FTS5
  recall, agent-to-agent side-channels.
- `orchestrator/src/backends/` — ollama (num_ctx 16384), deepseek, claude-code
  (headless `claude -p`, sessions resumed per conversation).
- `orchestrator/src/tool-servers.ts` — discovers attachable servers so the config
  form is a pick list, never a path field.
- `orchestrator/src/mcp.ts` — MCP client, plus `isSecretPath`: credential files
  are refused at the `callTool` choke point whatever the workspace allows.
  `McpServerSpec` is the serializable,
  UI-editable form; `onlyTools` allowlists keep tool specs small. The `browser`
  kind resolves to `@playwright/mcp` pointed at the user's own Chrome over CDP —
  supported but attached to no agent by default; prefer an API or CLI.
- `orchestrator/integrations/` — `canvas.js`, `grep.js` (`search_text` over a
  workspace, attached automatically by `chatServers` and scoped by argv, since
  the filesystem server's `search_files` matches names not contents), `web.js`
  (keyless `fetch_url` / `search_web`, ~300 tokens a call), and
  `aws-cost.js` (read-only spend via the local `aws` CLI — `execFile` with a
  fixed argv, never a shell, and rendered summaries rather than Cost Explorer's
  JSON so a 16k local model can consume them; each query bills $0.01).
- `orchestrator/src/models.ts` — one flat model list for the config picker;
  Ollama entries come from a live `/api/tags` call so the UI shows what is
  actually pulled. The backend is derived from the chosen model, never picked
  separately in the UI.
- `frontend/src/` — `AgentSidebar` (grouped by the agent's free-text
  `category`), `ConversationView`, `AgentConfigPanel`, `DigestPanel` (the default
  tab), `TodoPanel`, `RoutinePanel`, `UsagePanel`, `ActivityLog`, `ApprovalTray`.

## Conventions & guardrails

- Small, focused diffs. Match existing style; comments only for non-obvious constraints.
- Never modify `orchestrator/.env`, `orchestrator/sandbox/`, or `orchestrator/data/`
  (reading the DB for analysis is fine — SQLite at `orchestrator/data/agents.sqlite`).
- New per-agent behavior belongs behind a capability flag in `roster.ts`, never
  behind a hardcoded agent id. If you write `agentId === "..."`, reconsider.
- Schema changes need a migration in `db.ts`: `CREATE TABLE IF NOT EXISTS` will
  not alter an existing table, so a new column is invisible until you add it
  explicitly with `addColumn`.
- Never put a `<button>` inside a `<label>` — the label proxies the click and the
  button never fires.
- Approval gates writes only; everything else runs unprompted. An unanswered
  request resolves as `timed_out`, which is not a denial and must never be
  recorded as one — routines run while the user is asleep.
- The approval tray never sees a claude-code agent: that backend runs the CLI
  with its own permission system (`acceptEdits`, or `--dangerously-skip-permissions`
  under `unattended`). The tray protects the chat backends only. Don't reason
  about a claude-code agent's blast radius in terms of approvals.
- `unattended` grants skipped permissions *and* worktree isolation, and the two
  must not be split. Every real workspace here had uncommitted work in it, so an
  agent committing "what changed" in the user's checkout would file their
  work-in-progress as its own. Anything that runs on a schedule needs this flag,
  because an approval nobody answers just burns ten minutes and then proceeds
  without the write.
- Verify before finishing: typecheck what you touched; run the orchestrator test
  suite for orchestrator changes. For user-facing behavior, drive the real app
  (curl the API, Playwright screenshots) rather than trusting types — CORS,
  preflight, and form wiring bugs are invisible to `tsc`.
- A workspace directory grants file tools on every backend via `chatServers`;
  `workspaceTools` sizes the set to the model's context window.
- Context is managed in three places, and they are easy to confuse. `tokenizer.ts`
  estimates and grades; `buildContext` fills history newest-first, compressing by
  age tier before measuring; the tool loop caps each result and prunes stale ones.
  Pruning is triggered by *pressure*, never by age alone — clipping a result that
  would have fit costs a correct answer, as an agent comparing four files proved.
  Budget the fixed costs (system prompt, tool specs) by measuring them, not by
  percentage: the guessed split had a 16k model pruning at 7k.
- When a small model can't answer, suspect the tool set before the window. Asked
  which of four files was longest, qwen3:8b read all four (truncated, wrong);
  given `list_directory_with_sizes` it answers in one call. Asked what a function
  deep in a 34KB file returns, it can't page there — `search_text` returns the
  answer with surrounding lines in ~160 tokens. Small models do not reliably take
  a second hop, so a tool should answer in one call rather than point at one.
- Context discipline is a core design value: the local model is small (qwen3:8b),
  so keep system prompts lean and tool lists allowlisted. Concretely: a full
  `browser_snapshot` is ~9k tokens and the 24 Playwright tool specs ~4.6k, so the
  browser belongs on claude-code/DeepSeek agents and `web.js` on local ones.
- Claude Code's `--allowedTools` is an allowlist, not an addition — omitting
  WebFetch/WebSearch silently removes them.
- Commit style: imperative summary.

## Ideas backlog

Use the in-app todo list (`/todos`), not a markdown file.
