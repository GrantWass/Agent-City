import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "count-open-todos", version: "0.1.0" });

server.tool(
  "count_open_todos",
  "Counts the number of unchecked '- [ ]' checklist items in a markdown checklist.",
  { markdown: z.string().describe("Markdown text containing a checklist") },
  async ({ markdown }) => {
    const matches = markdown.match(/^\s*[-*+]\s+\[ \]/gm) || [];
    return { content: [{ type: "text", text: String(matches.length) }] };
  }
);

await server.connect(new StdioServerTransport());
