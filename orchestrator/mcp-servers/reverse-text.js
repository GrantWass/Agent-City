import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "reverse_text", version: "0.1.0" });

server.tool(
  "reverse_text",
  "Reverses the input text",
  { text: z.string().describe("The text to reverse") },
  async ({ text }) => {
    const reversed = text.split('').reverse().join('');
    return { content: [{ type: "text", text: reversed }] };
  }
);

await server.connect(new StdioServerTransport());