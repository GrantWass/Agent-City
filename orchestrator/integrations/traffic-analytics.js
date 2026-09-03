import crypto from "node:crypto";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const exec = promisify(execFile);
const server = new McpServer({ name: "traffic-analytics", version: "0.1.0" });
const text = (value) => ({ content: [{ type: "text", text: String(value) }] });

/** Projects the user actually tracks. Override with TRAFFIC_VERCEL_PROJECTS
 * (comma-separated) rather than reporting on every toy deploy in the account. */
const VERCEL_FOCUS = (
  process.env.TRAFFIC_VERCEL_PROJECTS ?? "ultron,neural-network-visualizer,portfolio-new,travel-map"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const b64url = (value) => Buffer.from(value).toString("base64url");
const isoDay = (date) => date.toISOString().slice(0, 10);

function dateWindow(days) {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 2);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - Math.max(1, days) + 1);
  return { startDate: isoDay(start), endDate: isoDay(end) };
}

async function googleToken() {
  const filename = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!filename) throw new Error("GOOGLE_APPLICATION_CREDENTIALS is not configured");
  const credentials = JSON.parse(fs.readFileSync(filename, "utf8"));
  if (credentials.type !== "service_account" || !credentials.client_email || !credentials.private_key) {
    throw new Error("Google credential file is not a service-account JSON key");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/webmasters.readonly",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claim}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(unsigned), credentials.private_key).toString("base64url");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error_description || payload.error || `Google OAuth ${response.status}`);
  return payload.access_token;
}

async function gscQuery(siteUrl, days, dimensions = []) {
  const response = await fetch(
    `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${await googleToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ ...dateWindow(days), dimensions, rowLimit: dimensions.length ? 10 : 1 }),
    }
  );
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message || `Search Console API ${response.status}`);
  return payload.rows ?? [];
}

/** Every Search Console property the service account can read. */
async function gscSites() {
  const response = await fetch("https://www.googleapis.com/webmasters/v3/sites", {
    headers: { authorization: `Bearer ${await googleToken()}` },
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error?.message || `Search Console API ${response.status}`);
  const sites = (payload.siteEntry ?? []).map((s) => s.siteUrl);
  // The env var, when set, narrows the sweep to one property.
  return process.env.GSC_SITE_URL ? sites.filter((s) => s === process.env.GSC_SITE_URL) : sites;
}

async function searchReport(days, siteFilter) {
  let sites;
  try {
    sites = await gscSites();
  } catch (error) {
    return `Search Console unavailable: ${error.message}`;
  }
  if (siteFilter) sites = sites.filter((s) => s === siteFilter);
  if (!sites.length) return siteFilter ? `No Search Console property matches ${siteFilter}.` : "No Search Console properties are accessible to the configured service account.";
  const reports = await Promise.all(sites.map(async (site) => {
    try {
      const [total, queries, pages] = await Promise.all([
        gscQuery(site, days),
        gscQuery(site, days, ["query"]),
        gscQuery(site, days, ["page"]),
      ]);
      const row = total[0] ?? {};
      if (!row.clicks && !row.impressions) return `${site}\n  No search traffic in this window.`;
      const lines = [
        `${site} — Google Search Console (${days} finalized days):`,
        `Clicks: ${Math.round(row.clicks ?? 0)} | Impressions: ${Math.round(row.impressions ?? 0)} | CTR: ${((row.ctr ?? 0) * 100).toFixed(1)}% | Average position: ${(row.position ?? 0).toFixed(1)}`,
      ];
      if (queries.length) lines.push("Top queries:", ...queries.map((r) => `  ${r.keys[0]} — ${r.clicks} clicks / ${r.impressions} impressions`));
      if (pages.length) lines.push("Top pages:", ...pages.map((r) => `  ${r.keys[0]} — ${r.clicks} clicks / ${r.impressions} impressions`));
      return lines.join("\n");
    } catch (error) {
      return `${site}\n  Unavailable: ${error.message}`;
    }
  }));
  return reports.join("\n\n");
}

async function vercelProjects() {
  try {
    const { stdout } = await exec("vercel", ["projects", "ls", "--json"], { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
    const parsed = JSON.parse(stdout);
    const wanted = new Set(VERCEL_FOCUS);
    const projects = (parsed.projects ?? [])
      .filter((p) => wanted.has(p.name))
      .map((p) => ({ name: p.name, url: p.latestProductionUrl ?? "" }));
    if (projects.length) return projects;
    throw new Error("none of the focused projects returned");
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Vercel CLI is not installed; run `npm i -g vercel` and `vercel login`");
    // Fall back to the single-project configuration the server used historically.
    if (process.env.VERCEL_ANALYTICS_PROJECT) {
      return [{ name: process.env.VERCEL_ANALYTICS_PROJECT, url: "" }];
    }
    throw error;
  }
}

async function vercelMetric(project, metric, args = []) {
  try {
    const { stdout } = await exec("vercel", ["metrics", metric, "--project", project, "--prod", "--format", "json", ...args], { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("Vercel CLI is not installed; run `npm i -g vercel` and `vercel login`");
    throw new Error(String(error.stderr || error.message || error).trim().slice(0, 500));
  }
}

async function vercelReport(days, projectFilter) {
  const since = `${days}d`;
  let projects;
  try {
    projects = await vercelProjects();
  } catch (error) {
    return `Vercel Analytics unavailable: ${error.message}`;
  }
  if (projectFilter) projects = projects.filter((p) => p.name === projectFilter);
  if (!projects.length) return projectFilter ? `No Vercel project named ${projectFilter}.` : "No Vercel projects found.";
  const reports = await Promise.all(projects.map(async ({ name, url }) => {
    try {
      const [views, visitors, paths] = await Promise.all([
        vercelMetric(name, "vercel.analytics_pageview.count", ["--since", since]),
        vercelMetric(name, "vercel.analytics_pageview.count", ["--aggregation", "unique/visitor_id", "--since", since]),
        vercelMetric(name, "vercel.analytics_pageview.count", ["--group-by", "request_path", "--since", since]),
      ]);
      const pageviews = views.summary?.[0]?.vercel_analytics_pageview_count_sum ?? 0;
      const uniqueVisitors = visitors.summary?.[0]?.vercel_analytics_pageview_count_unique_visitor_id ?? 0;
      if (!pageviews) return `${name}${url ? ` (${url})` : ""}\n  No pageviews in this window.`;
      const topPaths = (paths.summary ?? []).slice(0, 8).map((row) =>
        `  ${row.request_path} — ${row.vercel_analytics_pageview_count_sum} pageviews`
      );
      return [
        `${name}${url ? ` (${url})` : ""} — Vercel Web Analytics (${days} days):`,
        `Pageviews: ${pageviews} | Unique visitors: ${uniqueVisitors}`,
        ...(topPaths.length ? ["Top paths:", ...topPaths] : []),
      ].join("\n");
    } catch (error) {
      return `${name}\n  Unavailable: ${error.message}`;
    }
  }));
  return reports.join("\n\n");
}

server.tool("get_search_traffic", "Read-only Search Console clicks, impressions, CTR, position, top queries and pages for every accessible property (or one specific site).", {
  days: z.number().int().min(1).max(90).optional(),
  site: z.string().optional().describe("Restrict to one Search Console property URL"),
}, async ({ days = 7, site }) => {
  return text(await searchReport(days, site));
});

server.tool("get_vercel_traffic", "Read-only Vercel Web Analytics pageviews, unique visitors and top paths for every project in the account (or one specific project).", {
  days: z.number().int().min(1).max(90).optional(),
  project: z.string().optional().describe("Restrict to one Vercel project name"),
}, async ({ days = 7, project }) => {
  return text(await vercelReport(days, project));
});

server.tool("get_daily_traffic_report", "Combined read-only traffic report across every Vercel project and every Search Console property.", {
  days: z.number().int().min(1).max(90).optional(),
}, async ({ days = 7 }) => {
  const [vercel, search] = await Promise.all([vercelReport(days), searchReport(days)]);
  return text(`${vercel}\n\n${search}`);
});

await server.connect(new StdioServerTransport());
