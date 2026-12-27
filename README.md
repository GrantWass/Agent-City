# Agent City

A private, mobile-friendly chat UI for coding agents running on your laptop. Choose a local project folder, choose **Codex**, **Claude Code**, or **OpenCode**, and send a prompt. Live replies, tool activity, permission requests, and follow-up messages share one interface.

The laptop executes the work using its installed CLI and existing login. Your phone is a remote control, not an execution environment. A disconnected phone does not stop an agent; reconnecting replays the chat's events.

## Run

Requires Node.js 22–26 and at least one installed, authenticated coding CLI on the laptop. OpenCode requires the v2 API. Sign in and verify the desired tool works in a terminal first.

```sh
npm install
npm run build
npm start
```

Open `http://localhost:3001`. Add a project folder and start a chat. Registered folders live in `~/.agent-city` (override with `RELAY_DATA_DIR`). There is no token prompt: anyone who can reach the relay can run agents and access project files.

For development, `npm run dev` runs Vite on port 5173 with the API proxied to port 3001.

## Use your phone

See [phone and remote access setup](docs/remote-access.md). Recommended: run Tailscale on the laptop and phone and expose the loopback relay with `tailscale serve --bg http://127.0.0.1:3001`. Open the resulting private HTTPS URL on your phone. The laptop must remain awake and connected; the phone can use a different Wi-Fi network or cellular.

## Scope

- Project folders are registered explicitly; agents run in the selected folder.
- Chats resume the provider's native session during the relay process lifetime.
- Notes are saved on the laptop in `~/.agent-city/notes.json`, survive relay restarts, and can be sent to a new chat with **Ask this**.
- **Socca** (phone): pick each player's clip from search results (each labelled with what looks off), trim with start/end buttons on a 540p preview the laptop makes, render the stacked comparison on the laptop, then Save to Photos. Open directly with `/?panel=socca`. Hand-set trims are marked manual so `socca propose` and the tiktok weekly loop leave them alone.
- **I-80 Things** reads a local `i80things` checkout (`studio/apps/i80things`, a registered project, or `I80THINGS_DIR`) and lists recent published stories with their article link, Instagram post or profile link, and Facebook group suggestions from `data/groups.json`. It is read-only.
- Replies and tool activity stream to the UI. Native permissions are forwarded to the phone; no blanket permission bypass is enabled.
- Chat history is held in memory and survives browser disconnects, **not relay restarts**. Native tools may maintain their own session files according to their settings. Delete a chat from the sidebar to stop any running agent and discard its history; project files are untouched.
- There is no autonomous roster, reflection, memory database, inter-agent messaging, or task queue. Scheduled jobs are allowed; per-project loops run from launchd/cron (see each project's own docs).
- Existing MCP servers and API integration scripts remain in `orchestrator/mcp-servers` and `orchestrator/integrations`; they are not automatically wired into the new relay. Native CLI project/user configuration remains in effect.
- The cron parser is retained; the relay itself does not start scheduled jobs, but projects may schedule their own (e.g. the `physics` weekly loop via launchd).

A few old source files and one old test containing pre-existing local edits are retained but excluded from the relay build/test suite. The old database is untouched and unused.

## Checks

```sh
npm test
npm run build
npm run lint --workspace frontend
```

Adapter tests use protocol fixtures, not paid live model calls. Availability checks detect executables, not subscription validity. Authentication, provider/model access, and permissions remain subject to the installed coding tool.
