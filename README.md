# Agent City

A visual multi-agent manager: your AI agents live as villagers in a 3D medieval town. Each agent has its own memory, conversations, and scoped tools. They wander the plaza when idle, walk to their workplace when busy, walk up to each other to talk, and show a glowing status ring (grey = idle, green = working, yellow = waiting for you, red = error).

![stack](https://img.shields.io/badge/stack-Fastify%20%C2%B7%20SQLite%20%C2%B7%20React%20Three%20Fiber-blue)

## The agents

| Agent | Role | Backend |
|---|---|---|
| **The Mayor** | Orchestrator — delegates to the others, checks the town for you | Ollama |
| **The Artisan** | Coder — builds reusable MCP tools for other agents | Claude Code CLI |
| **The Builder** | Village keeper — one small self-improvement to Agent City itself, daily | Claude Code CLI |
| **The Scribe** | Maintains your todo list (`TODO.md` in its archive) | Ollama |
| **The Librarian** | Schoolwork help via your Canvas account (courses, upcoming & missing assignments) | Ollama |
| **The Tax Collector** | Cloud spending tracking — **stub, coming soon** | Ollama |

## Prerequisites

- **Node.js 22+**
- **[Ollama](https://ollama.com)** running locally with the default model pulled:
  ```sh
  ollama pull qwen3:8b
  ```
- **[Claude Code CLI](https://claude.com/claude-code)** installed and logged in (`claude` on your PATH) — powers The Builder
- *(Optional)* A **DeepSeek API key** if you want to switch agents to `deepseek-v4-flash` / `deepseek-v4-pro`

## Setup

```sh
npm install

# optional: DeepSeek support
cp orchestrator/.env.example orchestrator/.env
# then put your DEEPSEEK_API_KEY in orchestrator/.env
```

## Run

Two processes, two terminals:

```sh
# terminal 1 — orchestrator (API + agents), listens on :3001
npm run dev --workspace orchestrator

# terminal 2 — 3D frontend, listens on :5173
npm run dev --workspace frontend
```

Open **http://localhost:5173**.

Run the orchestrator test suite with:

```sh
npm test --workspace orchestrator
```

## Using it

- **Talk to an agent**: click its avatar in the town (or its chip in the top-right), type a task, hit Send. The camera glides to whoever you select.
- **Conversations**: each agent has separate conversations — `+` starts a fresh one (clean memory), the dropdown revisits old ones, `🗑` deletes one permanently (the agent can no longer recall it). Agents automatically search their *own* past conversations when asked about something not in the current one.
- **Approvals**: destructive tool calls (file writes, deletes) pause the agent and pop an Approve/Deny card in the bottom-left. The agent waits (yellow ring) until you decide.
- **Model switching**: per-agent dropdown in the chat header — Ollama models, DeepSeek, or Claude Code.
- **Agent-to-agent**: agents message each other with their `ask_agent` tool (you'll see them walk over to each other). Ask the Mayor to "check on the town" and he'll poll everyone.
- **Getting new tools built**: ask the Artisan (directly or via the Mayor) for a tool — e.g. *"the scribe needs a tool that counts open todos"*. It writes a real MCP server, the orchestrator tests it, and it's attached to that agent permanently.
- **The Builder's daily round**: once a day (first check ~1 min after the orchestrator starts, then every 30 min until it's run), the Builder opens the repo, mines the task/message history for pain points, makes **one small improvement** (code, prompts, tools, or the 3D village), runs typechecks + tests, and commits it as `builder: <description>` — review with `git log`, revert anything you dislike. Trigger manually with `POST /agents/builder/improve`; disable with `BUILDER_DAILY_DISABLED=1`.

## From your phone

The UI is a PWA — open it in your phone's browser and "Add to Home Screen". For access away from home, put the machine on a [Tailscale](https://tailscale.com) tailnet and open `http://<machine-name>:5173`.

> ⚠️ The API has no auth yet. Don't expose ports 3001/5173 to the public internet — use a private tailnet.

## Architecture

```
frontend/  (React 19 + React Three Fiber)     orchestrator/  (Fastify + better-sqlite3)
  3D town, avatars, chat panel  ◄── WS/HTTP ──►  agent registry · task queues · model router
                                                 conversations + FTS5 recall · approvals
                                                      │
                          ┌───────────────────────────┼──────────────────────────┐
                          ▼                           ▼                          ▼
                    Ollama (local)            DeepSeek API              Claude Code CLI
                                                      │
                                     per-agent MCP servers (filesystem, Builder-made tools)
```

Key design points:

- **Per-agent everything**: each agent has its own conversations, its own searchable memory (SQLite FTS5), and an explicit allowlist of MCP tool servers — tool access is opt-in per agent, not global.
- **Tasks are async**: `POST /agents/:id/tasks` returns a task id immediately; replies, status changes, and tool-call activity stream over the WebSocket (pollable at `GET /tasks/:id` after reconnects). Tasks are serialized per agent (no interleaved histories); agents call each other synchronously via `ask_agent` with loop detection and timeouts.
- **Long conversations self-summarize**: past a threshold, older messages fold into a rolling per-conversation summary so context never outgrows the model.
- **Offline fallback**: if a cloud backend (DeepSeek, Claude Code) is unreachable mid-task, the agent silently degrades to the local Ollama model and keeps going (an `offline-fallback` entry appears in the activity log).
- **Context discipline**: MCP servers' tool lists are allowlist-filtered per agent (the filesystem server alone would otherwise inject ~3k tokens of specs), and Ollama runs with a 16k context (`OLLAMA_NUM_CTX` to override).
- **The Builder** runs headless Claude Code (`claude -p`), one resumable session per conversation, scoped to `orchestrator/mcp-servers/`. It registers finished tools by emitting `REGISTER_TOOL: <file> <agentId>`, which the orchestrator verifies with a real MCP handshake before attaching.
- **Sandboxing**: file-capable agents are jailed to their own directory under `orchestrator/sandbox/` by the MCP filesystem server. The Builder's Bash access is *not* hard-jailed — treat its tasks like commands you'd run yourself.

## Data

Everything lives in `orchestrator/data/agent-city.sqlite` (gitignored): agents, conversations, messages, search index, approvals, tool registrations. Delete the file for a factory reset. Agent workspaces are under `orchestrator/sandbox/`; Builder-made tools under `orchestrator/mcp-servers/`.

## Daily routines & phone notifications

Three routines run once per local day, whenever the orchestrator is awake (checked every 30 min; a failed routine retries once after 10 minutes):

- **Builder round** (any hour) — one self-improvement to the codebase, committed to git
- **Librarian sweep** (after 7am) — upcoming + missing Canvas assignments
- **Mayor check-in** (after 8am) — polls the town, summarizes anything needing you

Routine results run in each agent's "Town business" conversation and are **pushed to your phone** if you set up [ntfy](https://ntfy.sh): install the ntfy app, subscribe to the topic in `NTFY_TOPIC` (in `orchestrator/.env` — pick any hard-to-guess string), done. Approval requests push at high priority. Trigger any routine manually: `POST /routines/<id>/run` (ids: `builder-round`, `mayor-checkin`, `librarian-sweep`). Disable all with `ROUTINES_DISABLED=1`.

## Canvas setup (The Librarian)

In Canvas: **Account → Settings → New Access Token**, then put it in `orchestrator/.env`:

```
CANVAS_BASE_URL=https://yourschool.instructure.com
CANVAS_API_TOKEN=<your token>
```

Canvas tokens expire — if the Librarian starts erroring, regenerate the token.

## Roadmap

- [x] Librarian: Canvas LMS integration
- [ ] Tax Collector: cloud billing integration
- [ ] API auth + Tailscale setup docs
- [ ] Push notifications (task done / needs approval)
