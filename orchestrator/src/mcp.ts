import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import { env } from "./env.js";
import { z } from "zod";

export interface McpServerConfig {
  id: string;
  command: string;
  args: string[];
  /** If set, only these tools are offered to the model — servers like the
   * filesystem one expose 14 tools (~3k tokens of specs), which swamps a
   * small local model's context. */
  onlyTools?: string[];
}

export interface McpTool {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const clients = new Map<string, { client: Client; key: string }>();

/** Two servers sharing an id but not a command must never share a connection. */
function cacheKey(config: McpServerConfig): string {
  return JSON.stringify([config.command, config.args]);
}

async function getClient(config: McpServerConfig): Promise<Client> {
  const key = cacheKey(config);
  const cached = clients.get(config.id);
  if (cached) {
    if (cached.key === key) return cached.client;
    // Same id, different target: drop the stale connection rather than serve it.
    clients.delete(config.id);
    void cached.client.close().catch(() => {});
  }

  // Pass the orchestrator's full environment through — the SDK's default child env
  // strips custom vars, which would hide credentials (e.g. CANVAS_API_TOKEN) loaded
  // from .env that integration servers need.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== undefined)
  ) as Record<string, string>;
  const transport = new StdioClientTransport({ command: config.command, args: config.args, env });
  const client = new Client({ name: "agent-orchestrator", version: "0.1.0" });
  await client.connect(transport);
  clients.set(config.id, { client, key });
  return client;
}

export async function listTools(configs: McpServerConfig[]): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  for (const config of configs) {
    const client = await getClient(config);
    const result = await client.listTools();
    for (const tool of result.tools) {
      if (config.onlyTools && !config.onlyTools.includes(tool.name)) continue;
      tools.push({
        serverId: config.id,
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: (tool.inputSchema as Record<string, unknown>) ?? {},
      });
    }
  }
  return tools;
}

export async function callTool(
  configs: McpServerConfig[],
  toolName: string,
  args: Record<string, unknown>
): Promise<string> {
  const tools = await listTools(configs);
  const match = tools.find((t) => t.name === toolName);
  if (!match) throw new Error(`Tool not available to this agent: ${toolName}`);

  const secret = secretArgument(args);
  if (secret) {
    return `Refused: '${secret}' looks like a credentials file. Ask the user for what you need from it rather than reading it.`;
  }

  const config = configs.find((c) => c.id === match.serverId)!;
  const client = await getClient(config);
  const result = await client.callTool({ name: toolName, arguments: args });

  const content = result.content as { type: string; text?: string }[];
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

/**
 * Files an agent must never read or write, whatever its workspace is. A workspace
 * is granted for the code in it, not the credentials that happen to sit alongside;
 * and with a cloud backend, reading one puts it in a third party's request log.
 * Listing a directory still shows these names — only their contents are refused.
 */
const SECRET_FILE_PATTERNS = [
  /^\.env(?!\.example|\.sample|\.template)(\..+)?$/i,
  /^\.?creds?(\..+)?$/i,
  /credentials?$/i,
  /^\.git-credentials$/i,
  /^\.(netrc|npmrc|pypirc)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)$/i,
  /\.(pem|pfx|p12|keystore|jks)$/i,
  /^secrets?\.(json|ya?ml|toml|ini|env)$/i,
  /^service-account.*\.json$/i,
];

export function isSecretPath(value: string): boolean {
  const base = value.split(/[\\/]/).filter(Boolean).pop() ?? "";
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

/** The first argument that names a protected file, if any. */
function secretArgument(args: Record<string, unknown>): string | undefined {
  for (const value of Object.values(args)) {
    if (typeof value === "string" && isSecretPath(value)) return value;
    if (Array.isArray(value)) {
      const hit = value.find((v) => typeof v === "string" && isSecretPath(v));
      if (hit) return hit as string;
    }
  }
  return undefined;
}

// The lean set that covers day-to-day file work; the server's other 10 tools
// (trees, media, batch reads, metadata) cost far more context than they earn.
/**
 * list_directory_with_sizes rather than list_directory: it costs 37 more tokens
 * of spec and answers size questions outright. Without it a small model has to
 * read whole files to compare them, which is exactly what it has no room for —
 * an agent asked which of four files was longest read all four, had each one
 * truncated on arrival, and confidently named the wrong one.
 */
const CORE_FS_TOOLS = [
  "read_text_file",
  "write_file",
  "edit_file",
  "list_directory_with_sizes",
];

/**
 * A fuller set for models with room for it. search_files in particular is what
 * turns "has file access" into "can actually find things" — without it an agent
 * has to guess filenames.
 */
export const CAPABLE_FS_TOOLS = [
  ...CORE_FS_TOOLS,
  "list_directory",
  "read_multiple_files",
  "search_files",
  "directory_tree",
  "get_file_info",
  "create_directory",
  "move_file",
];

export { CORE_FS_TOOLS };

export function filesystemServer(id: string, dir: string): McpServerConfig {
  fs.mkdirSync(dir, { recursive: true });
  return {
    id,
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", dir],
    onlyTools: CORE_FS_TOOLS,
  };
}

export function nodeServer(id: string, scriptPath: string, extraArgs: string[] = []): McpServerConfig {
  return { id, command: "node", args: [scriptPath, ...extraArgs] };
}

/**
 * The serializable form of a server, stored per-agent in the DB. Keeping it
 * declarative is what lets the UI attach a tool without a code change.
 */
const baseSpec = { id: z.string().trim().min(1), onlyTools: z.array(z.string()).optional() };
export const mcpServerSpecSchema = z.discriminatedUnion("kind", [
  z.object({ ...baseSpec, kind: z.literal("filesystem"), dir: z.string().min(1) }),
  z.object({ ...baseSpec, kind: z.literal("node"), script: z.string().min(1), args: z.array(z.string()).optional() }),
  z.object({ ...baseSpec, kind: z.literal("command"), command: z.string().min(1), args: z.array(z.string()).optional() }),
  z.object({ ...baseSpec, kind: z.literal("browser"), cdpEndpoint: z.string().url().optional() }),
]);
export type McpServerSpec = z.infer<typeof mcpServerSpecSchema>;

/**
 * NOT ATTACHED TO ANY AGENT BY DEFAULT. Browser control is supported but off:
 * it needs Chrome already running (so unattended routines fail without it), a
 * snapshot costs ~9k tokens, and browser_click bypasses the approval tray. Prefer
 * an API or CLI; attach the `browser` spec kind deliberately when a site has no
 * API and you need an authenticated session.
 *
 * Where the user's Chrome exposes the DevTools Protocol (see scripts/chrome-debug.sh).
 */
export const DEFAULT_CDP_ENDPOINT = env.BROWSER_CDP_URL;

/**
 * The subset of @playwright/mcp's 24 tools worth offering by default. The full set
 * costs ~4.6k tokens of spec; this is ~1.5k, which matters because the spec is
 * resent every turn. Notably excludes browser_evaluate and browser_run_code_unsafe,
 * which execute arbitrary JS in a logged-in session.
 */
export const BROWSER_CORE_TOOLS = [
  "browser_navigate",
  "browser_navigate_back",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_select_option",
  "browser_tabs",
  "browser_wait_for",
];

export function resolveServer(spec: McpServerSpec): McpServerConfig {
  switch (spec.kind) {
    case "filesystem": {
      const server = filesystemServer(spec.id, spec.dir);
      return spec.onlyTools?.length ? { ...server, onlyTools: spec.onlyTools } : server;
    }
    case "node":
      return nodeServer(spec.id, spec.script, spec.args ?? []);
    case "command":
      return {
        id: spec.id,
        command: spec.command,
        args: spec.args ?? [],
        onlyTools: spec.onlyTools,
      };
    case "browser":
      // Attaches to the user's already-running Chrome rather than launching a
      // clean one, so the agent inherits sessions the user is already logged into
      // and no credentials need storing here.
      return {
        id: spec.id,
        command: "npx",
        args: [
          "-y",
          "@playwright/mcp@latest",
          "--cdp-endpoint",
          spec.cdpEndpoint || DEFAULT_CDP_ENDPOINT,
        ],
        onlyTools: spec.onlyTools?.length ? spec.onlyTools : BROWSER_CORE_TOOLS,
      };
  }
}

export function disconnectServer(id: string) {
  const cached = clients.get(id);
  clients.delete(id);
  if (cached) void cached.client.close().catch(() => {});
}

export async function closeAllServers() {
  const open = [...clients.values()];
  clients.clear();
  await Promise.allSettled(open.map(({ client }) => client.close()));
}
