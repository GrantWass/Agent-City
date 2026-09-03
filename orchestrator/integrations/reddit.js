import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Read-only Reddit access. Reddit's unauthenticated JSON endpoints are blocked
 * on many networks, so set up a "script" app at reddit.com/prefs/apps (type:
 * script, redirect url http://localhost) and provide its id/secret plus your
 * Reddit username/password — that uses the official OAuth API (~100 req/min).
 * Without credentials it falls back to the public JSON endpoints, which may
 * 403 depending on network.
 */
const UA = "agent-city-research/0.1 (personal reader)";
const API = "https://oauth.reddit.com";
const PUBLIC_API = "https://www.reddit.com";
const DEFAULT_LIMIT = 25;
const MAX_POSTS = 50;
const MAX_COMMENTS = 40;
const MAX_CHARS = 12000;

function text(s) {
  return { content: [{ type: "text", text: String(s) }] };
}

let cachedToken = null;

async function accessToken() {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const id = process.env.REDDIT_CLIENT_ID?.trim();
  const secret = process.env.REDDIT_CLIENT_SECRET?.trim();
  const username = process.env.REDDIT_USERNAME?.trim();
  const password = process.env.REDDIT_PASSWORD?.trim();
  const res = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
    },
    body: new URLSearchParams({ grant_type: "password", username, password }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Reddit auth failed (${res.status}) — check REDDIT_CLIENT_ID/SECRET/USERNAME/PASSWORD`);
  const data = await res.json();
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return cachedToken.value;
}

function credentialsConfigured() {
  const id = process.env.REDDIT_CLIENT_ID?.trim();
  const secret = process.env.REDDIT_CLIENT_SECRET?.trim();
  const username = process.env.REDDIT_USERNAME?.trim();
  const password = process.env.REDDIT_PASSWORD?.trim();
  return Boolean(id && secret && username && password);
}

async function redditGet(path, params) {
  const base = credentialsConfigured() ? API : PUBLIC_API;
  const headers = { Accept: "application/json", "User-Agent": UA };
  if (base === API) headers.Authorization = `Bearer ${await accessToken()}`;
  const url = new URL(base + path);
  url.searchParams.set("raw_json", "1");
  for (const [k, v] of Object.entries(params ?? {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (res.status === 403 && base === PUBLIC_API) {
    throw new Error(
      "Reddit blocked unauthenticated access from this network — create a script app at " +
        "reddit.com/prefs/apps and set REDDIT_CLIENT_ID, REDDIT_CLIENT_SECRET, REDDIT_USERNAME, REDDIT_PASSWORD"
    );
  }
  if (res.status === 429) throw new Error("Rate limited by Reddit — wait a minute before the next call");
  if (!res.ok) throw new Error(`Reddit ${res.status} ${res.statusText}`);
  return res.json();
}

function stripHtml(s) {
  return String(s ?? "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").trim();
}

/** Reddit timestamps are epoch seconds; render as compact UTC. */
function when(epochSeconds) {
  return new Date(epochSeconds * 1000).toISOString().slice(0, 16).replace("T", " ");
}

function summarizePost(p) {
  const lines = [
    `[${when(p.created_utc)}] "${p.title}" — score ${p.score}, ${p.num_comments} comments`,
    `    ${p.permalink ? `https://www.reddit.com${p.permalink}` : p.url}`,
  ];
  const body = stripHtml(p.selftext);
  if (body) lines.push(`    ${body.slice(0, 800)}${body.length > 800 ? "…" : ""}`);
  return lines.join("\n");
}

function summarizePosts(listing, posts) {
  if (!posts?.length) return `(no posts returned)`;
  const header = `${posts.length} ${listing} posts:\n`;
  let out = header + posts.map(summarizePost).join("\n\n");
  if (out.length > MAX_CHARS) out = `${out.slice(0, MAX_CHARS)}\n…[truncated]`;
  return out;
}

const LISTINGS = ["new", "hot", "top"];

const server = new McpServer({ name: "reddit", version: "0.1.0" });

server.tool(
  "reddit_posts",
  "Read recent posts from one subreddit. One call covers 'what's being discussed' — " +
    "use 'new' for fresh activity, 'hot' for what's getting traction.",
  {
    subreddit: z.string().describe("Subreddit name without r/, e.g. polymarket"),
    listing: z.enum(LISTINGS).optional().describe("Which feed to read (default new)"),
    limit: z.number().optional().describe(`Posts to fetch, 1–${MAX_POSTS} (default ${DEFAULT_LIMIT})`),
  },
  async ({ subreddit, listing, limit }) => {
    const which = listing ?? "new";
    try {
      const data = await redditGet(`/r/${encodeURIComponent(subreddit)}/${which}.json`, {
        limit: Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_POSTS),
      });
      const posts = (data.data?.children ?? []).map((c) => c.data);
      return text(summarizePosts(`${which} r/${subreddit}`, posts));
    } catch (err) {
      return text(`Error: ${err.message}`);
    }
  }
);

server.tool(
  "reddit_search",
  "Search one subreddit or all of Reddit for posts matching a query.",
  {
    query: z.string().describe("Search terms"),
    subreddit: z.string().optional().describe("Restrict to this subreddit (without r/)"),
    limit: z.number().optional().describe(`Results to fetch, 1–${MAX_POSTS} (default ${DEFAULT_LIMIT})`),
  },
  async ({ query, subreddit, limit }) => {
    try {
      const base = subreddit ? `/r/${encodeURIComponent(subreddit)}/search.json` : "/search.json";
      const data = await redditGet(base, {
        q: query,
        restrict_sr: subreddit ? "1" : undefined,
        sort: "new",
        limit: Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_POSTS),
      });
      const posts = (data.data?.children ?? []).map((c) => c.data);
      return text(summarizePosts(`search "${query}"`, posts));
    } catch (err) {
      return text(`Error: ${err.message}`);
    }
  }
);

server.tool(
  "reddit_comments",
  "Read the comment thread of one post. Pass the post's URL or permalink.",
  {
    post_url: z.string().describe("Full URL or /r/… permalink of the post"),
    limit: z.number().optional().describe(`Top-level comments to fetch (default 20, max ${MAX_COMMENTS})`),
  },
  async ({ post_url, limit }) => {
    try {
      let path = post_url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
      if (!path.endsWith(".json")) path += ".json";
      const data = await redditGet(path, { limit: Math.min(Math.max(Number(limit) || 20, 1), MAX_COMMENTS) });
      const children = Array.isArray(data) ? (data[1]?.data?.children ?? []) : [];
      const comments = children.filter((c) => c.kind === "t1").map((c) => c.data);
      if (!comments.length) return text("(no comments returned)");
      const lines = comments.map((c) => {
        const body = stripHtml(c.body);
        return `[${c.score}] ${body.slice(0, 600)}${body.length > 600 ? "…" : ""}`;
      });
      let out = `${comments.length} top-level comments:\n${lines.join("\n\n")}`;
      if (out.length > MAX_CHARS) out = `${out.slice(0, MAX_CHARS)}\n…[truncated]`;
      return text(out);
    } catch (err) {
      return text(`Error: ${err.message}`);
    }
  }
);

await server.connect(new StdioServerTransport());
