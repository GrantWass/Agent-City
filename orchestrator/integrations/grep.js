import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Content search over a workspace, scoped to the directory passed as argv[2].
 *
 * The filesystem server's search_files matches file *names*, so an agent looking
 * for a function has only one move: read whole files. On a 16k model that fails —
 * the file is truncated on arrival and the answer is usually past the cut. This
 * returns matching lines with line numbers, so finding something costs tens of
 * tokens instead of thousands, and the agent gets a line number to read around.
 */

const ROOT = path.resolve(process.argv[2] ?? process.cwd());
const MAX_RESULTS = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "data"]);
const TEXT_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|txt|css|html|ya?ml|toml|sh|py|go|rs|java|rb|sql|env\.example)$/i;

function text(s) {
  return { content: [{ type: "text", text: String(s) }] };
}

/** Refuses anything resolving outside the workspace, symlinks included. */
function resolveInRoot(relative) {
  const target = path.resolve(ROOT, relative || ".");
  const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
  if (real !== ROOT && !real.startsWith(ROOT + path.sep)) {
    throw new Error("Path is outside this workspace.");
  }
  return real;
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(full);
    } else if (entry.isFile() && TEXT_FILE.test(entry.name)) {
      yield full;
    }
  }
}

function compile(pattern, regex, caseSensitive) {
  const flags = caseSensitive ? "" : "i";
  if (!regex) pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(pattern, flags);
}

const server = new McpServer({ name: "grep", version: "0.1.0" });

server.tool(
  "search_text",
  "Search the contents of files in your workspace and return matching lines with " +
    "their file and line number. Use this to find a function, a setting or any " +
    "string — it is far cheaper than reading files, and gives you a line number to " +
    "read around afterwards.",
  {
    pattern: z.string().describe("Text to find, e.g. a function name"),
    path: z.string().optional().describe("Subdirectory or file to search; defaults to everything"),
    regex: z.boolean().optional().describe("Treat the pattern as a regular expression"),
    caseSensitive: z.boolean().optional().describe("Match case exactly (default false)"),
    context: z
      .number()
      .optional()
      .describe("Lines of surrounding code to include with each match (default 4, max 30)"),
    maxResults: z.number().optional().describe("Cap on matches (default 20, max 200)"),
  },
  async ({ pattern, path: where, regex, caseSensitive, context, maxResults }) => {
    if (!pattern?.trim()) return text("Give a pattern to search for.");
    let re;
    try {
      re = compile(pattern, Boolean(regex), Boolean(caseSensitive));
    } catch (err) {
      return text(`That is not a valid regular expression: ${err.message}`);
    }

    let start;
    try {
      start = resolveInRoot(where);
    } catch (err) {
      return text(err.message);
    }

    const limit = Math.min(Math.max(Number(maxResults) || 20, 1), MAX_RESULTS);
    // Context by default: a bare match tells a model where the answer is but not
    // what it is, and a small model reliably stops there rather than following up
    // with a second read. Surrounding lines usually answer the question outright.
    const around = Math.min(Math.max(Number(context ?? 4), 0), 30);
    const files = fs.statSync(start).isFile() ? [start] : [...walk(start)];
    const blocks = [];
    let matches = 0;
    let scanned = 0;

    for (const file of files) {
      if (matches >= limit) break;
      let body;
      try {
        if (fs.statSync(file).size > MAX_FILE_BYTES) continue;
        body = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      scanned++;
      const lines = body.split("\n");

      // Merge overlapping windows so a cluster of matches prints once.
      const ranges = [];
      for (let i = 0; i < lines.length && matches < limit; i++) {
        if (!re.test(lines[i])) continue;
        matches++;
        const from = Math.max(0, i - around);
        const to = Math.min(lines.length - 1, i + around);
        const last = ranges[ranges.length - 1];
        if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
        else ranges.push({ from, to });
      }

      for (const range of ranges) {
        const rendered = lines
          .slice(range.from, range.to + 1)
          .map((line, offset) => {
            const number = range.from + offset + 1;
            const trimmed = line.length > 200 ? line.slice(0, 200) + "…" : line;
            return `${String(number).padStart(5)}  ${trimmed}`;
          })
          .join("\n");
        blocks.push(`${path.relative(ROOT, file)}:${range.from + 1}\n${rendered}`);
      }
    }

    if (!matches) return text(`No matches for "${pattern}" in ${scanned} file(s).`);
    const more = matches >= limit ? `\n…[stopped at ${limit} matches; narrow the pattern]` : "";
    return text(`${matches} match(es) for "${pattern}":\n\n${blocks.join("\n\n")}${more}`);
  }
);

await server.connect(new StdioServerTransport());
