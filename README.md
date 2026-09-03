# Agent Console

A control panel for a small fleet of AI agents. Each agent has its own system
prompt, model backend, scoped MCP tools, conversations, and memory — and all of
it is editable from the UI. Nothing about an agent lives in code.

![stack](https://img.shields.io/badge/stack-Fastify%20%C2%B7%20SQLite%20%C2%B7%20React-blue)

## What's in the UI

- **Agent list** — grouped by category (Coding, Core, …) with collapsible
  sections, live status (idle / working / waiting / error), unread replies, and
  the tool an agent is currently running.
- **Conversations** — per-agent threads with a context meter, so you can see how
  much of the history budget a thread is using before it starts summarizing.
- **Jobs** — every message and background assignment is a durable job. See whether
  it is queued, running, retrying, complete, failed, or cancelled; inspect its
  execution trace; and cancel work without losing the conversation.
  Structured-output validation warnings appear on the job rather than being
  silently discarded.
- **Config** — name, role, category, system prompt, model, workspace directory,
  and tools. One model list covers Codex CLI, Claude Code, OpenCode, DeepSeek and whatever you have
  pulled in Ollama; picking one sets its backend for you. Add, disable, or delete
  agents here.
- **Digest** — what happened while you weren't watching: routines that ran and
  what they said, failed tasks with their errors, calls that stalled waiting for
  approval, backlog added and closed, and the spend. Opens by default.
- **Todos** — one shared backlog, and a queue rather than a notepad. Any agent
  can record an item it runs into; only the owner (the Orchestrator by default)
  completes and assigns them. **Assigning an item starts it** — the agent runs it
  in its side channel and the result is written back onto the item, so the loop
  closes without anyone retyping the task. A failed run reopens the item with the
  reason attached.
- **Routines** — scheduled prompts per agent on a cron expression (presets or
  free text, validated live), with last-run status and a "run now" button. A run
  missed while the machine was off still fires once it comes back.
- **Usage** — token and cost accounting per agent, model, and day. Numbers come
  from the backends themselves, so local models read as free and cloud spend is
  actual rather than estimated.
- **Approvals** — agents run everything except writes on their own; only a call
  that changes something on disk pauses for you. "Always allow" trusts that one
  tool for that one agent from then on. A request nobody answers expires as
  unanswered, not as a refusal — scheduled work shouldn't learn that you said no
  while you were asleep. Expired and denied calls both surface in the Digest.

Config validates before it bites: **Test connection** actually starts an MCP
server and lists its tools, and **Check** stats a workspace directory. Edited a
default agent's prompt into a corner? **Reset to default** restores the shipped
one, and **Restore defaults** recreates default agents you deleted.

## Default agents

Seeded on first run into an empty database, then yours to change:

| Agent | Category | Role | Backend |
|---|---|---|---|
| **Orchestrator** | Core | Routes work to the others; owns the shared todo list | Codex CLI |
| **Coder** | Coding | Writes code and builds reusable MCP tools for other agents | Codex CLI |
| **Maintainer** | Coding | Improves this project itself | Codex CLI |
| **Coursework** | Personal | Canvas courses, assignments, deadlines | Codex CLI |
| **Cloud** | Personal | AWS spend — what it costs and what changed | Codex CLI |

Categories are free text — rename them, or add your own, in an agent's config.

Defaults only seed into an *empty* database, so an agent added to the shipped set
after your database exists won't appear on its own — **Restore defaults** in the
sidebar creates the ones you're missing without touching the agents you have.

## Web access

The default posture is **APIs and CLIs first**. Agents read the web, but nothing
drives a browser unless you turn it on.

- **Local-model agents** get `web.js`: `fetch_url` and `search_web`, roughly 300
  tokens a call, no API key needed (DuckDuckGo by default; set `BRAVE_API_KEY` or
  `TAVILY_API_KEY` to upgrade).
- **Codex CLI and Claude Code agents** use their CLI's own web capabilities.
- When a service matters, the durable move is to have the Coder write an MCP
  server against its API — cheaper, testable, and it survives redesigns.

### Browser control (supported, not in use)

The `browser` MCP server kind runs
[`@playwright/mcp`](https://github.com/microsoft/playwright-mcp) against **your
own Chrome** over the DevTools Protocol, so an agent acts inside sessions you are
already logged into and no credentials are stored here.

It ships switched off, deliberately:

- Chrome has to already be running, so unattended routines fail without it.
- One `browser_snapshot` costs ~9k tokens (vs ~300 for `fetch_url`).
- `browser_click` does not match the destructive-tool pattern, so it **bypasses
  the approval tray** and can act in your name without asking.
- Page structure changes break silently in a way APIs do not.

Turn it on for a specific agent when a site has no API and you need an
authenticated session — ideally an agent you invoke by hand, not one on a cron.
Add a `browser` server in that agent's config, then:

```sh
npm run chrome --workspace orchestrator             # dedicated profile, port 9222
npm run chrome --workspace orchestrator -- --main   # your real profile (quit Chrome first)
```

The dedicated profile is the default: Chrome will not enable remote debugging on
a profile that is already running, and pointing an agent at your primary session
is a bigger blast radius than most tasks need. Log into what the agent needs once
in that profile — it persists.

## Tools

An agent's Tools section has two halves. **Built-in** tools are checkboxes, so
behavior is configuration rather than a hardcoded agent id:

- **Read & add todos** — see the shared list and put items on it
- **Manage todos** — complete and assign items; best kept on a single agent
- **Build new tools** — write tool servers and attach them to other agents
- **Apply structured actions** — validate and apply proposed todos or tool
  registrations from a versioned agent result
- **Run unattended** — for scheduled coding work, see below

**Connected tools** are MCP servers picked from a list — the shipped integrations,
anything an agent has built, or a custom command — each with a Test connection
button. Nothing requires typing a path.

Shipped integrations:

- **Web** — `fetch_url` and `search_web`, keyless, ~300 tokens a call
- **Search** — `search_text` greps a workspace and returns matches with the lines
  around them. Attached automatically whenever an agent has a workspace directory,
  and scoped to it. This is what makes file work viable on a local model: finding
  a function costs ~160 tokens instead of reading a 34KB file that gets truncated
- **Canvas** — courses, assignments, deadlines, missing submissions
- **AWS costs** — read-only spend by service through your configured `aws` CLI
  profile. No keys are stored here; it shells out to `aws` with a fixed argv and
  never a shell, so nothing an agent says can become a command. Cost Explorer
  bills **$0.01 per query**, which the tool descriptions tell the agent about.
  Needs `ce:GetCostAndUsage` on whichever identity `aws configure` set up.
- **Traffic analytics** — read-only Vercel Web Analytics (through an authenticated
  `vercel` CLI) plus Google Search Console clicks, impressions, CTR, position,
  top queries and pages (through a service account with property access).

Setting an agent's **workspace directory** gives it scoped file access on any
backend. How much depends on the model: agents under a 32k context window get
read, write, edit and list; larger ones (Codex CLI, DeepSeek, Claude Code) also get
`search_files`, `directory_tree` and batch reads, since the fuller set costs
~3.2k tokens of tool spec.

Credential files are refused regardless of workspace — `.env`, `.creds*`,
`.netrc`, `id_rsa`, `*.pem`, `secrets.*` and similar. Directory listings still
show the names; only the contents are blocked. This applies to the MCP tool path;
coding CLI agents use their CLI's own permission system instead.

## Unattended coding runs

A scheduled coding agent has a problem the approval tray cannot solve: a write
that pauses for permission at 3am waits ten minutes for a human who is asleep,
then carries on having written nothing. The **Run unattended** capability fixes
that by removing the prompt — and, in the same flag, removing the thing that made
the prompt necessary.

An unattended run happens in a **throwaway git worktree** branched from
`origin`'s default branch, never in your checkout:

- Your working tree is untouched, so uncommitted work stays uncommitted. This
  matters more than it sounds — every repo tested here had work in progress
  sitting in it, and "commit what changed" would have filed it as the agent's.
- The agent starts from what is actually shipped, not from a half-finished local
  state.
- Whatever it writes is committed to `agents/<agent>/<timestamp>-<task>`, pushed,
  and the task result comes back with a link that opens the PR. A run that
  changed nothing pushes nothing.
- A failed push keeps the worktree so the work is recoverable by hand.
- `node_modules` is symlinked in from your checkout so the agent can build
  without a per-run install, and removed again before anything is committed.

The two halves are deliberately one flag. Skipping permissions *without* the
isolation is the combination that loses work, so the UI does not offer it.

## How interaction works

Messaging still starts in the center conversation panel. Sending a message now
creates a durable job and immediately shows its job number, queue state, and
attempt count below the conversation. You can keep using plain-language prompts,
or choose **Add success criteria** to provide newline-separated acceptance
criteria and constraints. Those fields are delivered as a structured task
contract instead of being blended into agent personality instructions.

The **Jobs** tab shows work from every source: chat, todos, routines, delegation,
and investigation workflows. Open a job to see its trace and final result. A job
survives an orchestrator restart; an interrupted lease returns to the queue. A
cancel request prevents queued work from starting and records cancellation for
running work when the current model call returns.

Risky tools—including filesystem mutation, command execution, sending,
publishing, deploying, merging, and browser interaction—pause in the approval
tray unless that exact tool is trusted for that agent. Pending approval promises
cannot survive a process restart, so stale requests are marked timed out and a
recovered job asks again if it still needs the action.

Agent outputs may include a versioned `agent-result` JSON block containing
artifacts and proposed actions. Unstructured action directives are rejected.

## Investigation handoffs and durable knowledge

A routine can run as a **Claude investigation → Codex handoff**. The Claude
agent must have Run unattended enabled: it receives a disposable worktree where
it may write scratch scripts, instrument code, and temporarily change the
implementation to test a hypothesis. That worktree is discarded after the run,
never committed or passed to the implementer.

The investigator returns a structured finding with evidence, reproduction,
acceptance criteria, risks, confidence, and possible recurring themes. The
finding is always recorded. Automatic Codex dispatch is narrower: it requires a
Codex implementer with Run unattended enabled, at least 80% confidence, and a
finding classified as a reproducible bug or focused maintenance change. Features,
architecture changes, migrations, destructive work, and ambiguous behavior stay
proposed for review.

Codex starts from a clean worktree, independently verifies the evidence, then
implements and pushes through the normal compare-link workflow. The Knowledge
tab keeps three different kinds of memory separate:

- **Findings** are evidence-backed observations and implementation handoffs.
- **Themes** aggregate repeated findings and become established at three links.
- **Decisions** record durable choices, rationale, and supersession rather than
  treating conversational speculation as policy.

### Keeping it running

`npm run dev` dies with its terminal, and a routine only fires if the process is
alive. Install the orchestrator as a launchd user agent instead:

```sh
bash orchestrator/scripts/install-service.sh            # install and start
bash orchestrator/scripts/install-service.sh --remove   # uninstall
```

It restarts on crash, starts at login, and logs to
`~/Library/Logs/agent-console/`. launchd starts processes with a nearly empty
PATH, so the script resolves `node` and `claude` at install time and pins them
into the plist — a PATH that works in your shell is not in scope there. After
changing orchestrator code, rebuild and restart:

```sh
npm run build --workspace orchestrator
launchctl kickstart -k gui/$(id -u)/com.agentconsole.orchestrator
```

Routines missed while the machine was asleep still fire once it wakes, so
disabling sleep is optional — it only controls whether an overnight run happens
on time or late.

## Prerequisites

- **Node.js 22+**
- *(Optional)* **[Ollama](https://ollama.com)** for local fallback, with a model pulled:
  ```sh
  ollama pull qwen3:8b
  ```
- **[Codex CLI](https://developers.openai.com/codex/cli/)** installed and logged in
  (`codex` on your PATH) — powers the default coding agents
- *(Optional)* **Claude Code CLI** installed and logged in (`claude` on your PATH)
  — keeps the Claude Code backend available
- *(Optional)* **[OpenCode](https://opencode.ai/docs)** installed and connected
  (`opencode` on your PATH) — provides the Ox Alpha Free alternative:
  ```sh
  npm install -g opencode-ai
  opencode auth login
  opencode models | grep ox-alpha
  ```
- *(Optional)* A **DeepSeek API key** to switch agents to a DeepSeek model

## Setup

```sh
npm install
npm run dev        # API on :3001 and UI on :5173, Ctrl-C stops both
```

Then open <http://localhost:5173>. To run one side on its own, use `npm run
dev:api` or `npm run dev:ui`. [RUNNING.md](RUNNING.md) covers the same ground in
runbook form: the background service, deploying a change to it, and what to check
when something looks wrong.

Optional environment (`orchestrator/.env`):

| Variable | Purpose |
|---|---|
| `HOST`, `CORS_ORIGINS` | API bind address and browser-origin allowlist; defaults are local-only |
| `API_TOKEN` | Required for a non-loopback `HOST`; send as a bearer token (the UI reads `VITE_ORCHESTRATOR_TOKEN` or `agent-city-api-token` from local storage) |
| `DEEPSEEK_API_KEY` | Enables the DeepSeek backend |
| `CANVAS_API_TOKEN`, `CANVAS_BASE_URL` | Canvas integration for the Coursework agent |
| `NTFY_TOPIC` | Push notifications for routine results and approvals |
| `TELEGRAM_BOT_TOKEN` | Optional Telegram bot token for the Orchestrator concierge |
| `TELEGRAM_ALLOWED_USER_ID` | Only this Telegram account may message the concierge |
| `TELEGRAM_BRIEFING_SCHEDULE` | Local-time cron for the consolidated briefing (default `0 8 * * *`) |
| `DISCORD_BOT_TOKEN` | Enables the read-only Discord integration (bot needs the Message Content Intent) |
| `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET`, `REDDIT_USERNAME`, `REDDIT_PASSWORD` | Reddit script-app credentials for the read-only Reddit integration — see [docs/reddit-setup.md](docs/reddit-setup.md) |
| `BRAVE_API_KEY` / `TAVILY_API_KEY` | Better web search than the keyless default |
| `BROWSER_CDP_URL` | Where Chrome exposes DevTools (default `http://localhost:9222`) |
| `ROUTINES_DISABLED` | Set to skip scheduled routines (useful in development) |
| `GOOGLE_APPLICATION_CREDENTIALS`, `GSC_SITE_URL` | Search Console service-account key path and property |
| `VERCEL_ANALYTICS_PROJECT` | Vercel project used by the traffic analytics integration |
| `AGENT_DB` | Override the SQLite path (tests use `:memory:`) |
| `AGENT_WORKTREE_ROOT` | Override the unattended-worktree directory for restricted service accounts or CI |
| `RETENTION_DAYS` | Retain unreferenced terminal task and operational history (default 180 days) |

## Tests

```sh
npm test              # deterministic unit and integration suite
npm run eval          # orchestration contract and regression catalog
npm run eval:live     # run and score the behavioral catalog with local Ollama
```

Tests set `AGENT_TEST_BACKEND=ollama`, remove the DeepSeek API key, and block
DeepSeek requests. Codex and Claude CLI execution is also blocked in tests unless
an explicit integration test sets `ALLOW_CLI_MODEL_TESTS=1`; their parser tests
remain offline. `OLLAMA_TEST_MODEL` selects the local test model and defaults to
`qwen3:8b`.

`eval:live` is intentionally separate from CI: it makes two local Ollama calls
per scenario and never calls DeepSeek, Codex, or Claude. Set `OLLAMA_EVAL_LIMIT`
for a shorter run, or `OLLAMA_EVAL_IDS=id-one,id-two` for selected scenarios.
CI has no cloud credentials and blocks coding CLI execution.

```sh
npm test --workspace orchestrator   # vitest, in-memory DB
npx tsc --noEmit                    # in orchestrator/
npx tsc -b --noEmit                 # in frontend/
```
