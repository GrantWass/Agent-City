import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Read-only web access that costs almost nothing in context, for agents on small
 * local models that can't drive a real browser. No API key required: search falls
 * back to DuckDuckGo's HTML endpoint, and upgrades itself if a key is present.
 */
const DEFAULT_CHARS = 2500;
const MAX_CHARS = 15000;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36";

function text(s) {
  return { content: [{ type: "text", text: String(s) }] };
}

function truncate(body, limit) {
  const max = Math.min(Math.max(Number(limit) || DEFAULT_CHARS, 200), MAX_CHARS);
  if (body.length <= max) return body;
  return `${body.slice(0, max)}\n\n…[truncated ${body.length - max} more characters]`;
}

function decodeEntities(s) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
    if (named[code]) return named[code];
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return whole;
  });
}

/** Strips a page down to readable text. Crude on purpose — cheap beats perfect here. */
function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<\/(p|div|section|article|li|tr|h[1-6])>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleOf(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim() : "";
}

async function get(url, headers = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/json;q=0.9,*/*;q=0.8", ...headers },
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res;
}

const server = new McpServer({ name: "web", version: "0.1.0" });

server.tool(
  "fetch_url",
  "Fetch a web page and return its readable text. Use this to read a specific URL. " +
    "Content is truncated — raise maxChars only if you need more.",
  {
    url: z.string().describe("Absolute URL, including https://"),
    maxChars: z.number().optional().describe(`Characters to return (default ${DEFAULT_CHARS})`),
  },
  async ({ url, maxChars }) => {
    if (!/^https?:\/\//i.test(url)) return text("Error: url must start with http:// or https://");
    try {
      const res = await get(url);
      const type = res.headers.get("content-type") ?? "";
      const raw = await res.text();
      if (type.includes("json")) return text(truncate(raw, maxChars));
      const body = htmlToText(raw);
      const title = titleOf(raw);
      return text(`# ${title || url}\n${res.url}\n\n${truncate(body, maxChars)}`);
    } catch (err) {
      return text(`Error fetching ${url}: ${err.message}`);
    }
  }
);

/** Brave and Tavily are used when a key exists; otherwise DuckDuckGo needs none. */
async function searchBrave(query, key, limit) {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(limit));
  const res = await get(url, { "X-Subscription-Token": key, Accept: "application/json" });
  const data = await res.json();
  return (data.web?.results ?? []).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: (r.description ?? "").replace(/<[^>]+>/g, ""),
  }));
}

async function searchTavily(query, key, limit) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: key, query, max_results: limit }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const data = await res.json();
  return (data.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content ?? "" }));
}

async function searchDuckDuckGo(query, limit) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const html = await (await get(url)).text();
  const results = [];
  const re = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && results.length < limit) {
    let link = decodeEntities(m[1]);
    // DuckDuckGo wraps results in a redirect; unwrap to the real destination.
    const wrapped = link.match(/[?&]uddg=([^&]+)/);
    if (wrapped) link = decodeURIComponent(wrapped[1]);
    if (!/^https?:/i.test(link)) continue;
    results.push({ title: decodeEntities(m[2].replace(/<[^>]+>/g, "")).trim(), url: link, snippet: "" });
  }
  return results;
}

server.tool(
  "search_web",
  "Search the web and return the top results as title, URL and snippet. Follow up with " +
    "fetch_url on whichever result looks right.",
  {
    query: z.string().describe("What to search for"),
    limit: z.number().optional().describe("How many results (default 5, max 10)"),
  },
  async ({ query, limit }) => {
    const count = Math.min(Math.max(Number(limit) || 5, 1), 10);
    const brave = process.env.BRAVE_API_KEY;
    const tavily = process.env.TAVILY_API_KEY;
    try {
      const results = brave
        ? await searchBrave(query, brave, count)
        : tavily
          ? await searchTavily(query, tavily, count)
          : await searchDuckDuckGo(query, count);
      if (!results.length) return text(`No results for "${query}".`);
      return text(
        results
          .map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${r.snippet.slice(0, 200)}` : ""}`)
          .join("\n")
      );
    } catch (err) {
      return text(`Search failed: ${err.message}`);
    }
  }
);

await server.connect(new StdioServerTransport());
