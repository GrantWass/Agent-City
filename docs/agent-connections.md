# Native coding-tool connections

The relay launches the installed coding tools in the selected local project. It never interpolates a prompt into a shell command and never collects provider credentials from the phone.

| Tool | Connection | Follow-up context | Permissions |
| --- | --- | --- | --- |
| Codex | `codex app-server --listen stdio://`, bidirectional JSON-RPC | Native thread start/resume | Command, file, and permission-scope approval requests |
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` | Native session ID / `--resume` | Native `can_use_tool` control requests |
| OpenCode v2 | Password-protected local `opencode serve`, HTTP requests plus SSE | Native session in the chosen project location | Native permission requests and one-time replies |

The browser uses same-origin HTTP and an SSE stream with event IDs. It reconnects after its last event; disconnecting the browser does not cancel the underlying turn. Stop explicitly interrupts the provider. Only one turn can run per chat, but separate chats can run independently.

Native tool configuration remains in effect. No universal permission bypass, automatic agent roster, or parallel agent coordination is injected by Agent City. A model may still use its own native tools according to project configuration.

Structured question/form tools fall back to plain chat rather than exposing a provider-specific form editor. The user can answer in the next message. Relay chat history is deliberately in-memory; project registrations are the only relay settings saved to disk.

Validated with installed Codex 0.152.0, Claude Code 2.1.280, and OpenCode 2.0.32. Fixture tests cover wire messages; local CLI handshakes verify startup without inference. A full paid coding turn with each account has not been run as part of these checks.

## Official protocol references

- [Codex app-server](https://learn.chatgpt.com/docs/app-server)
- [Claude Code headless mode](https://code.claude.com/docs/en/headless)
- [Anthropic SDK control protocol implementation](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py)
- [OpenCode v2 API](https://opencode.ai/docs/api)
- [OpenCode v2 migration](https://opencode.ai/docs/migrate-v1)

## Model picker

Choices name a model family. The relay picks the newest version the installed tool offers and hides families with none (`orchestrator/src/relay/models.ts`). Account quotas and provider access still apply.
