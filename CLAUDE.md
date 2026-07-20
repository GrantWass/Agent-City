# Agent City — project brief

A 3D medieval-village UI where AI agents live as villagers. Two npm workspaces:
`orchestrator/` (Fastify + better-sqlite3 + WS, TypeScript, ESM) and `frontend/`
(React 19 + React Three Fiber + Vite).

## Commands

```sh
npm run dev --workspace orchestrator     # API on :3001
npm run dev --workspace frontend         # UI on :5173
npm test --workspace orchestrator       # vitest, in-memory DB, fast
npx tsc --noEmit                        # in orchestrator/
npx tsc -b --noEmit                     # in frontend/
```

## Architecture map

- `orchestrator/src/agents.ts` — agent roster + system prompts, task execution
  (`execTask`), per-agent task queues, `ask_agent` (agent-to-agent, runs in the
  target's "Town business" side-channel conversation), tool loop, offline
  fallback to local Ollama (`isFallbackWorthy`), Artisan tool-building flow
  (`REGISTER_TOOL:` directives), Builder daily-round prompt.
- `orchestrator/src/routines.ts` — scheduled daily routines (Builder round,
  Mayor check-in, Librarian sweep), once per local day, one-shot retry on failure.
- `orchestrator/src/conversations.ts` — conversations, rolling summaries, FTS5
  recall, a2a side-channels, pruning.
- `orchestrator/src/backends/` — ollama (num_ctx 16384), deepseek, claude-code
  (headless `claude -p`, sessions resumed per conversation).
- `orchestrator/src/mcp.ts` — MCP client; `onlyTools` allowlists keep tool specs
  small (context discipline matters: local model is qwen3:8b).
- `orchestrator/src/notify.ts` — ntfy.sh push (routine results, approvals).
- `orchestrator/mcp-servers/` — Artisan-built MCP tools. `orchestrator/integrations/`
  — hand-written ones (Canvas).
- `frontend/src/scene/` — the 3D village (Buildings, AgentAvatar, CityScene,
  SkyExtras). `TaskPanel`/`ActivityLog`/`ApprovalTray` — the 2D UI.

## Conventions & guardrails

- Small, focused diffs. Match existing style; comments only for non-obvious constraints.
- Never touch `orchestrator/.env`, `orchestrator/sandbox/`, or `orchestrator/data/`
  contents (reading the DB for analysis is fine — it's SQLite at
  `orchestrator/data/agent-city.sqlite`: `tasks`, `messages`, `conversations` tables).
- Always verify before finishing: typecheck both workspaces you touched; run the
  orchestrator test suite if you touched orchestrator code.
- Commit style: `builder: <what>` for Builder rounds; otherwise imperative summary.
- The 3D look is deliberate: low-poly, warm golden-hour palette, fog stays LOW
  (~0.011), no text labels on buildings, UI text small/compact.
- User-facing behavior verification pattern: boot both dev servers and drive the
  real app (curl the API; Playwright for screenshots) rather than trusting types.

## Feature proposals

Append new ideas to `PROPOSALS.md` (dated, grounded, with a rough approach).
Don't re-propose existing entries or already-built features.
