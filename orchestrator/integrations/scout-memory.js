import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Memory for trending-repo scouting: which repos have already been reported.
 * Without this, a repo that sits in the trending list for a week gets
 * announced seven times. Backed by the orchestrator's HTTP API so the state
 * lives in the one SQLite database, not in a side process's own file.
 */

const API = `http://127.0.0.1:${process.env.PORT || 3001}`;

const text = (value) => ({ content: [{ type: "text", text: String(value) }] });

async function api(path, init) {
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(`Agent City API unreachable at ${API} — is the orchestrator running?`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

const server = new McpServer({ name: "scout-memory", version: "0.1.0" });

server.tool(
  "scout_seen",
  "GitHub repositories already covered in earlier trend reports. Check this before writing today's report so you only surface what is genuinely new.",
  {},
  async () => {
    const repos = await api("/scout/repos");
    if (!repos.length) return text("Nothing reported yet — every repo you find is new.");
    return text(
      repos.map((r) => `${r.fullName}${r.title ? ` — ${r.title}` : ""}`).join("\n")
    );
  }
);

server.tool(
  "scout_mark",
  "Record the repositories your report just covered, so tomorrow's report skips them. Pass owner/name; an optional title is kept as context.",
  {
    repos: z
      .array(z.object({ fullName: z.string(), title: z.string().optional() }))
      .min(1)
      .max(25),
  },
  async ({ repos }) => {
    const out = await api("/scout/repos", {
      method: "POST",
      body: JSON.stringify({
        repos: repos.map((r) => ({ fullName: r.fullName, title: r.title ?? "" })),
      }),
    });
    return text(`Marked ${out.marked} repo(s) as reported.`);
  }
);

await server.connect(new StdioServerTransport());
