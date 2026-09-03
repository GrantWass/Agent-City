import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Read-only Discord access over the REST API: list servers and channels, and
 * read recent messages. Uses a bot token (DISCORD_BOT_TOKEN) rather than a
 * gateway connection so the process stays a plain request/response tool.
 *
 * Setup: create a bot at discord.com/developers/applications, enable the
 * "Message Content Intent" (without it every message body comes back empty),
 * invite it to the server with the bot scope + View Channels permission, and
 * set DISCORD_BOT_TOKEN in the environment.
 */
const API = "https://discord.com/api/v10";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_CHARS = 12000;

function text(s) {
  return { content: [{ type: "text", text: String(s) }] };
}

let token;
async function discordGet(path, params) {
  if (!token) throw new Error("DISCORD_BOT_TOKEN is not set — add it to orchestrator/.env");
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    headers: { Authorization: `Bot ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 401) throw new Error("Discord rejected the token (401) — check DISCORD_BOT_TOKEN");
  if (res.status === 403) {
    throw new Error("Discord refused access (403) — the bot is missing View Channels permission on this channel, or you are reading another bot's DMs, which Discord never allows");
  }
  if (!res.ok) throw new Error(`Discord ${res.status} ${res.statusText}: ${await res.text().catch(() => "")}`);
  return res.json();
}

/** Message Content Intent off means content === "" everywhere; say so once, loudly. */
function renderMessage(m, emptyContent) {
  const time = m.timestamp?.slice(0, 16).replace("T", " ") ?? "";
  const author = m.author?.display_name || m.author?.global_name || m.author?.username || "unknown";
  let line = `[${time}] ${author}:`;
  const body = (m.content ?? "").replace(/\s+\n/g, "\n").trim();
  line += body ? ` ${body}` : emptyContent && !m.attachments?.length ? " (no content — enable Message Content Intent)" : "";
  const reactions = (m.reactions ?? []).map((r) => `${r.emoji?.name ?? "?"}×${r.count}`).join(" ");
  if (reactions) line += `  [${reactions}]`;
  for (const a of m.attachments ?? []) line += `\n    [attachment] ${a.filename} ${a.url}`;
  return line;
}

function summarizeMessages(messages) {
  // Oldest last, so reading top-to-bottom follows the conversation.
  const ordered = [...messages].reverse();
  const emptyContent = ordered.length > 0 && ordered.every((m) => !(m.content ?? "").trim());
  const lines = ordered.map((m) => renderMessage(m, emptyContent));
  let out = lines.join("\n");
  if (out.length > MAX_CHARS) out = `${out.slice(0, MAX_CHARS)}\n…[truncated]`;
  return out || "(no messages returned)";
}

const server = new McpServer({ name: "discord", version: "0.1.0" });

server.tool(
  "discord_servers",
  "List the Discord servers (guilds) the bot can see, with their ids.",
  {},
  async () => {
    try {
      const guilds = await discordGet("/users/@me/guilds");
      if (!guilds.length) return text("The bot is not a member of any servers — invite it with OAuth2 → bot scope.");
      return text(guilds.map((g) => `${g.id} — ${g.name}`).join("\n"));
    } catch (err) {
      return text(`Error: ${err.message}`);
    }
  }
);

server.tool(
  "discord_channels",
  "List the readable text channels of one Discord server, with their ids.",
  { server_id: z.string().describe("Guild id from discord_servers") },
  async ({ server_id }) => {
    try {
      const channels = await discordGet(`/guilds/${encodeURIComponent(server_id)}/channels`);
      const textChannels = channels.filter((c) => c.type === 0);
      if (!textChannels.length) return text("No text channels visible to the bot in that server.");
      const byCategory = new Map();
      for (const c of channels) if (c.type === 4) byCategory.set(c.id, c.name);
      return text(
        textChannels
          .map((c) => `${c.id} — #${c.name}${byCategory.get(c.parent_id) ? ` (${byCategory.get(c.parent_id)})` : ""}`)
          .join("\n")
      );
    } catch (err) {
      return text(`Error: ${err.message}`);
    }
  }
);

server.tool(
  "discord_read",
  "Read recent messages from one Discord channel, oldest first. One call answers " +
    "'what has been discussed' — start here before paginating with before_message_id.",
  {
    channel_id: z.string().describe("Channel id from discord_channels"),
    limit: z.number().optional().describe(`Messages to fetch, 1–${MAX_LIMIT} (default ${DEFAULT_LIMIT})`),
    before_message_id: z.string().optional().describe("Fetch messages older than this message id (pagination)"),
  },
  async ({ channel_id, limit, before_message_id }) => {
    try {
      const messages = await discordGet(`/channels/${encodeURIComponent(channel_id)}/messages`, {
        limit: Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT),
        ...(before_message_id ? { before: before_message_id } : {}),
      });
      if (!messages.length) return text("(no messages returned)");
      const header = before_message_id ? `${messages.length} older messages:\n` : "";
      return text(header + summarizeMessages(messages));
    } catch (err) {
      return text(`Error: ${err.message}`);
    }
  }
);

await server.connect(new StdioServerTransport());
if (process.env.NODE_ENV !== "test") {
  await import("dotenv/config");
  token = process.env.DISCORD_BOT_TOKEN?.trim();
}
