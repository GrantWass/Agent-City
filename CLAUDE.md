# Agent City

A mobile chat UI and local laptop relay for Codex, Claude Code, and OpenCode. It lives at `studio/console`; `../README.md` maps the other projects.

- `orchestrator/src/index.ts`: startup.
- `orchestrator/src/relay/`: network-access API, in-memory sessions, streaming and native coding-tool adapters.
- `orchestrator/src/relay/i80.ts`: read-only recent-upload feed from `studio/apps/i80things`.
- `orchestrator/src/relay/socca.ts` + `frontend/src/components/Socca.tsx`: phone panel for socca goal comparisons. The relay forwards a whitelist of routes (state, job, search, use, trim, freeze, scrub, build, cancel) to socca's own `socca ui` server on 127.0.0.1:8722, starting it if nothing answers; media is limited to `media/`, `out/`, `.work/scrub/`. Never expose socca's TikTok, import or match routes.
- `orchestrator/src/relay/tiktok.ts` + `frontend/src/components/PostQueue.tsx`: read-only "Ready to post" queue at the top of Videos, parsed from the physics repo's (`studio/apps/physics`) latest `loop/queue/<week>/INBOX.md`, its clip sidecars and `loop/state/report.md`. Clips are served only from `loop/queue/`. Never write the physics repo's ledger or config, and never add upload, draft or post routes; "Mark posted" is stored in the relay data dir (`tiktok-posted.json`).
- `frontend/src/App.tsx`: project selection, provider selection, mobile chat and permission prompts.
- `orchestrator/integrations/` and `orchestrator/mcp-servers/`: retained integration scripts, not automatically activated.

Run `npm run dev`, or `npm run build && npm start`. Run `npm test` for isolated protocol/API tests and `npm run lint --workspace frontend` for lint.

Never reintroduce predefined autonomous agents, reflection, persistent agent memory, or inter-agent communication. Scheduled jobs are allowed (e.g. launchd timers or cron that run a project's own loop through a coding tool). Use the laptop's existing coding-tool login and project directory. Keep native permissions explicit and forward them to the UI.

Tests must not issue paid model requests or modify real projects. Use mock subprocesses, fixture events, temporary directories and injected adapters. Preserve pre-existing user changes in old files even when excluded from the active build.
