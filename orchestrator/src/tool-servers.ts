import fs from "node:fs";
import path from "node:path";
const INTEGRATIONS_DIR = path.resolve(import.meta.dirname, "../integrations");
const MCP_SERVERS_DIR = path.resolve(import.meta.dirname, "../mcp-servers");
import { DEFAULT_CDP_ENDPOINT, type McpServerSpec } from "./mcp.js";

export interface ToolServerOption {
  /** Suggested spec id, and the value the picker round-trips. */
  id: string;
  label: string;
  description: string;
  group: string;
  /** Ready to attach as-is — the point is that no path has to be typed. */
  spec: McpServerSpec;
  /** False when it needs setup first (e.g. Chrome not running). */
  ready: boolean;
  note?: string;
}

/** Hand-written blurbs for the shipped integrations; discovered files fall back to their name. */
const KNOWN: Record<string, { label: string; description: string }> = {
  "canvas.js": {
    label: "Canvas",
    description: "Courses, assignments, deadlines and missing submissions",
  },
  "web.js": {
    label: "Web",
    description: "Fetch a page and search the web — cheap enough for local models",
  },
  "aws-cost.js": {
    label: "AWS costs",
    description: "Read-only cloud spend by service, via your configured aws CLI profile",
  },
  "traffic-analytics.js": {
    label: "Traffic analytics",
    description: "Read-only Vercel Web Analytics and Google Search Console traffic",
  },
  "discord.js": {
    label: "Discord",
    description: "Read Discord servers, channels and recent messages (needs DISCORD_BOT_TOKEN)",
  },
  "reddit.js": {
    label: "Reddit",
    description: "Read subreddits, search posts, read comment threads (OAuth script app recommended)",
  },
};

function scripts(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".js"))
      .sort();
  } catch {
    return [];
  }
}

function idFor(filename: string): string {
  return filename.replace(/\.js$/, "").replace(/[^a-zA-Z0-9-]/g, "-");
}

/**
 * Everything an agent can be given, as ready-made specs. Attaching a tool should
 * be picking from a list, not knowing where a file lives on disk.
 */
export async function listToolServers(): Promise<ToolServerOption[]> {
  const options: ToolServerOption[] = [];

  for (const filename of scripts(INTEGRATIONS_DIR)) {
    const known = KNOWN[filename];
    const id = idFor(filename);
    options.push({
      id,
      label: known?.label ?? id,
      description: known?.description ?? `Integration from ${filename}`,
      group: "Integrations",
      spec: { id, kind: "node", script: path.join(INTEGRATIONS_DIR, filename) },
      ready: true,
    });
  }

  for (const filename of scripts(MCP_SERVERS_DIR)) {
    const id = idFor(filename);
    options.push({
      id: `tool-${id}`,
      label: id,
      description: `Built by an agent (${filename})`,
      group: "Agent-built tools",
      spec: { id: `tool-${id}`, kind: "node", script: path.join(MCP_SERVERS_DIR, filename) },
      ready: true,
    });
  }

  // Chrome control is supported but off by default; surface why it isn't ready.
  const chromeUp = await fetch(`${DEFAULT_CDP_ENDPOINT.replace(/\/$/, "")}/json/version`, {
    signal: AbortSignal.timeout(1500),
  })
    .then((r) => r.ok)
    .catch(() => false);

  options.push({
    id: "browser",
    label: "Browser (not in use)",
    description: "Drives your own Chrome. Snapshots are expensive and clicks skip approvals.",
    group: "Advanced",
    spec: { id: "browser", kind: "browser" },
    ready: chromeUp,
    note: chromeUp ? undefined : "Chrome isn't running — start it with `npm run chrome`",
  });

  options.push({
    id: "custom",
    label: "Custom command…",
    description: "Run any MCP server yourself",
    group: "Advanced",
    spec: { id: "custom", kind: "command", command: "", args: [] },
    ready: true,
  });

  return options;
}

/** True when a spec came from the pick-list, so the UI can hide its path. */
export function isManagedScript(script: string): boolean {
  const dir = path.dirname(script);
  return dir === INTEGRATIONS_DIR || dir === MCP_SERVERS_DIR;
}
