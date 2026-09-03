# Running Agent Console

How to start the API and the UI, and how to get a code change live. For what the
app *is*, prerequisites, and the full environment variable table, see
[README.md](README.md).

Two processes make up the app:

| Process | What it is | Port |
|---|---|---|
| **API** (`orchestrator/`) | Fastify + SQLite + WebSocket. Runs the agents, the task queue, and the routines. | `3001` |
| **UI** (`frontend/`) | React + Vite dev server. Talks to the API over HTTP and WS. | `5173` |

The UI is **never** served by the API — there is no static-file route. Something
has to run Vite for you to have a page to open, in every mode below.

---

## First time

```sh
npm install
cp -n orchestrator/.env.example orchestrator/.env   # optional; -n won't clobber an existing one
```

Nothing in `.env` is required to boot. Agents that need a key report it as a
failure on the job rather than crashing the server.

---

## Mode 1 — both in the foreground

```sh
npm run dev            # API on :3001, UI on :5173, Ctrl-C stops both
```

Then open <http://localhost:5173>.

One side at a time:

```sh
npm run dev:api        # API only
npm run dev:ui         # UI only
```

The API runs under `tsx watch`, so it reloads on save. **This is the mode that
dies with your terminal** — close it and no routine fires until you start it
again.

---

## Mode 2 — API in the background, UI when you want it

This is how the machine is set up to run day to day. The API is a launchd user
agent: it starts at login, restarts on crash, and keeps routines firing whether
or not a terminal is open.

```sh
bash orchestrator/scripts/install-service.sh            # install and start
bash orchestrator/scripts/install-service.sh --remove   # uninstall
launchctl kickstart -k gui/$(id -u)/com.agentconsole.orchestrator   # restart
```

With the service running, the API is already on `:3001`. Start **only** the UI:

```sh
npm run dev:ui
```

> **Do not run `npm run dev` while the service is installed.** Both want port
> 3001; the second one loses and exits. See Troubleshooting.

launchd starts processes with a nearly empty PATH, so `install-service.sh`
resolves `node`, `codex`, `claude`, `opencode`, `git` and `aws` at install time
and pins them into the plist. A PATH that works in your shell does not apply
there — **if you change Node versions with nvm, re-run the install script.**

---

## Deploying a change to the background service

The service runs compiled JavaScript from `orchestrator/dist/`, not your source.
Editing a file changes nothing until you rebuild *and* restart:

```sh
npm run build --workspace orchestrator
launchctl kickstart -k gui/$(id -u)/com.agentconsole.orchestrator
```

Both halves matter. A build without a restart leaves the old process running; a
restart without a build reloads the same old code.

**Let the queue drain first.** A restart aborts whatever agents are mid-run.
Interrupted tasks now requeue and pick themselves back up on boot, so nothing is
lost — but an agent twenty minutes into a coding run starts that run over.

```sh
sqlite3 -readonly orchestrator/data/agents.sqlite \
  "select id, agent_id, status from tasks where status in ('queued','starting','running')"
```

Empty output means nothing is in flight.

### Confirming what is actually running

```sh
curl -s localhost:3001/health | python3 -m json.tool
```

```jsonc
{
  "ok": true,
  "status": "healthy",
  "gitSha": "1026c60",        // the commit dist/ was BUILT from
  "builtAt": "2026-09-03...", // when the build ran
  "checkoutSha": "1026c60",   // where your working tree stands now
  "stale": false,             // true = you have rebuilt-worthy changes
  "bootedAt": "2026-09-03...",
  "queue": { "active": 0, "oldestQueuedSeconds": 0, "expiredLeases": 0 }
}
```

`stale: true` — a `gitSha` that trails `checkoutSha` — means you committed
something the running process was never built with. It compares *commits*, so
uncommitted edits won't trip it; for those, compare `builtAt` against when you
last saved. That distinction exists because it once didn't: `gitSha` was read
from the checkout at request time, so a process running a days-old build still
reported today's commit, and a deploy that never happened looked done.

`ok: false` / `"status": "degraded"` points at the `stalled` block in the same
response — pending approvals, routine runs stuck over six hours, failed task
effects, or blocked tasks.

### Logs

```sh
tail -f ~/Library/Logs/agent-console/orchestrator.log     # stdout
tail -f ~/Library/Logs/agent-console/orchestrator.err.log # stderr
```

`graceful shutdown started` in the log marks a restart. Worth knowing: a batch of
tasks all ending at the same instant is a restart, not an agent failure.

---

## Tests

```sh
npm test                              # full suite, in-memory DB, ~20s
npm test --workspace orchestrator     # same thing, explicitly
cd orchestrator && npx tsc --noEmit   # typecheck the API
cd frontend && npx tsc -b --noEmit    # typecheck the UI
```

Tests are local-model-only by policy: the harness selects Ollama, removes the
DeepSeek key, and blocks Codex/Claude/OpenCode execution unless an integration
test sets `ALLOW_CLI_MODEL_TESTS=1`.

---

## Troubleshooting

**`EADDRINUSE` on 3001, or `npm run dev`'s api side exits immediately**
The launchd service already holds the port. Either use `npm run dev:ui`, or stop
the service while you work in the foreground:

```sh
launchctl bootout gui/$(id -u)/com.agentconsole.orchestrator   # stop until login
bash orchestrator/scripts/install-service.sh                   # start it again
```

**The UI loads but everything is empty**
The API isn't up, or the browser is being refused. Check `curl localhost:3001/health`
first. If the API is fine, it's the origin allowlist — `CORS_ORIGINS` must contain
the exact origin you opened, and `http://localhost:5173` and `http://127.0.0.1:5173`
are different origins to a browser. CORS failures are invisible to `tsc` and to
the test suite; they only show up in the browser console.

**A change doesn't seem to have taken effect**
Check `stale` in `/health` before debugging the code. Rebuild and restart.

**Ollama models missing from the model picker**
The picker lists what `ollama list` actually has, live. If Ollama isn't running,
its entries drop out of the list rather than appearing and failing later.

**Routines aren't firing**
They need a live process — that's the whole argument for Mode 2. Check that
`ROUTINES_DISABLED` isn't set, and that the agent the routine belongs to is
enabled. A routine missed while the machine slept fires once on wake rather than
backfilling every slot it missed.

**A task is stuck in `running` with nothing happening**
It should recover on its own: leases are renewed every 30 seconds, and a task
whose worker died is swept back to `queued` on the next poll. If one genuinely
sits there, cancel it from the Jobs panel or:

```sh
curl -X POST localhost:3001/tasks/<id>/cancel
```
