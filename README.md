# Agent Console

A control panel for a small fleet of AI agents. Each agent has its own system
prompt, model backend, scoped MCP tools, conversations, and memory — and all of
it is editable from the UI. Nothing about an agent lives in code.

![stack](https://img.shields.io/badge/stack-Fastify%20%C2%B7%20SQLite%20%C2%B7%20React-blue)

## What's in the UI

- **Agent list** — live status (idle / working / waiting / error), unread replies,
  and the tool an agent is currently running.
- **Conversations** — per-agent threads with a context meter, so you can see how
  much of the history budget a thread is using before it starts summarizing.
- **Config** — name, role, system prompt, backend + model, workspace directory,
  MCP servers, and capability flags. Add, disable, or delete agents here.
- **Todos** — one shared backlog. Agents read and write it through built-in
  tools, so "what's outstanding?" has a single answer.
- **Routines** — scheduled prompts per agent on a cron expression (presets or
  free text, validated live), with last-run status and a "run now" button. A run
  missed while the machine was off still fires once it comes back.
- **Usage** — token and cost accounting per agent, model, and day. Numbers come
  from the backends themselves, so local models read as free and cloud spend is
  actual rather than estimated.
- **Approvals** — destructive tool calls pause until you approve or deny them.
  "Always allow" trusts that one tool for that one agent from then on.

Config validates before it bites: **Test connection** actually starts an MCP
server and lists its tools, and **Check** stats a workspace directory. Edited a
default agent's prompt into a corner? **Reset to default** restores the shipped
one, and **Restore defaults** recreates default agents you deleted.

## Default agents

Seeded on first run into an empty database, then yours to change:

| Agent | Role | Backend |
|---|---|---|
| **Orchestrator** | Routes work to the others; owns the shared todo list | Ollama |
| **Coder** | Writes code and builds reusable MCP tools for other agents | Claude Code CLI |
| **Maintainer** | Improves this project itself | Claude Code CLI |
| **Coursework** | Canvas courses, assignments, deadlines | Ollama |

## Capabilities

Capability flags gate the built-in tools an agent is offered, so behavior is a
checkbox rather than a hardcoded agent id:

- `todos` — can read and write the shared todo list
- `toolsmith` — can build MCP tool servers and attach them to other agents
- `directives` — honors `REGISTER_TOOL:` / `TODO:` lines in claude-code replies

## Prerequisites

- **Node.js 22+**
- **[Ollama](https://ollama.com)** running locally with the default model pulled:
  ```sh
  ollama pull qwen3:8b
  ```
- **[Claude Code CLI](https://claude.com/claude-code)** installed and logged in
  (`claude` on your PATH) — powers the claude-code agents
- *(Optional)* A **DeepSeek API key** to switch agents to a DeepSeek model

## Setup

```sh
npm install
npm run dev --workspace orchestrator   # API on :3001
npm run dev --workspace frontend       # UI on :5173
```

Optional environment (`orchestrator/.env`):

| Variable | Purpose |
|---|---|
| `DEEPSEEK_API_KEY` | Enables the DeepSeek backend |
| `CANVAS_API_TOKEN`, `CANVAS_BASE_URL` | Canvas integration for the Coursework agent |
| `NTFY_TOPIC` | Push notifications for routine results and approvals |
| `ROUTINES_DISABLED` | Set to skip scheduled routines (useful in development) |
| `AGENT_DB` | Override the SQLite path (tests use `:memory:`) |

## Tests

```sh
npm test --workspace orchestrator   # vitest, in-memory DB
npx tsc --noEmit                    # in orchestrator/
npx tsc -b --noEmit                 # in frontend/
```
