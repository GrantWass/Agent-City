import type { FastifyInstance } from "fastify";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { McpServerSpec } from "../mcp.js";
import { db } from "../db.js";
import { buildDigest } from "../digest.js";
import { summarizeUsage } from "../usage.js";
import { checkMcpServer, checkPath } from "../validate.js";
import { notify, notificationsConfigured } from "../notify.js";
import { sendTelegramToOwner } from "../telegram.js";
import { listProviderStates } from "../control.js";
import { operationalHealth } from "../maintenance.js";

const BOOTED_AT = new Date().toISOString();
/** What this dist was built from, stamped by scripts/write-build-info.mjs.
 * Absent when running from source under tsx. */
const BUILD = (() => {
  try {
    const info = JSON.parse(readFileSync(new URL("../build-info.json", import.meta.url), "utf8"));
    return { sha: String(info.sha), builtAt: String(info.builtAt) };
  } catch {
    return null;
  }
})();
/** Where the checkout stands now, which is not what is running unless someone
 * rebuilt. Asking git at runtime for `gitSha` reported the working tree back to
 * you and made a stale process look current. */
const CHECKOUT_SHA = (() => {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: import.meta.dirname, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
})();

export async function opsRoutes(app: FastifyInstance) {
  // Answers "what is actually running" — source edits only go live after a
  // rebuild plus process restart, and this is how you notice the difference.
  app.get("/health", async () => {
    const { queue, stalled, degraded } = operationalHealth();
    return {
      ok: !degraded,
      status: degraded ? "degraded" : "healthy",
      gitSha: BUILD?.sha ?? CHECKOUT_SHA,
      builtAt: BUILD?.builtAt ?? null,
      checkoutSha: CHECKOUT_SHA,
      stale: BUILD ? BUILD.sha !== CHECKOUT_SHA : false,
      bootedAt: BOOTED_AT,
      uptimeSeconds: Math.floor(process.uptime()),
      pid: process.pid,
      queue,
      stalled,
      providers: listProviderStates(),
      database: {
        pageCount: db.pragma("page_count", { simple: true }),
        freePages: db.pragma("freelist_count", { simple: true }),
        journalMode: db.pragma("journal_mode", { simple: true }),
      },
      notifications: notificationsConfigured() ? "configured" : "none",
    };
  });

  // What ran while nobody was watching, in one call.
  app.get<{ Querystring: { hours?: string } }>("/digest", async (req) => {
    return buildDigest(Number(req.query.hours ?? 24));
  });

  // Push a message to the user: Telegram when configured, else the ntfy phone
  // topic. Agents reach this through the console MCP server.
  app.post<{ Body: { title?: string; message?: string } }>("/notify", async (req, reply) => {
    const title = String(req.body?.title ?? "").trim() || "Agent City";
    const message = String(req.body?.message ?? "").trim();
    if (!message) return reply.code(400).send({ error: "message is required" });
    try {
      if (await sendTelegramToOwner(`${title}\n\n${message.slice(0, 3500)}`)) {
        return { sent: true, channel: "telegram" };
      }
      if (!notificationsConfigured()) {
        return { sent: false, channel: "none" };
      }
      await notify(title, message.slice(0, 1800));
      return { sent: true, channel: "ntfy" };
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  app.get<{ Querystring: { days?: string } }>("/usage", async (req) => {
    return summarizeUsage(Number(req.query.days ?? 30));
  });

  app.post<{ Body: { spec: McpServerSpec } }>("/validate/mcp-server", async (req, reply) => {
    const spec = req.body?.spec;
    if (!spec) return reply.code(400).send({ error: "Missing 'spec' in body" });
    return checkMcpServer(spec);
  });

  app.post<{ Body: { path: string; expect?: "dir" | "file" } }>(
    "/validate/path",
    async (req, reply) => {
      const target = req.body?.path;
      if (typeof target !== "string") {
        return reply.code(400).send({ error: "Missing 'path' string in body" });
      }
      return checkPath(target, req.body.expect === "file" ? "file" : "dir");
    }
  );

  // ---- Scout memory -------------------------------------------------------------

  // Backs the scout-memory MCP server: what a trending-repos routine has
  // already reported, so its next report is a delta rather than a repeat.
  app.get("/scout/repos", async () =>
    db.prepare(`SELECT full_name AS fullName, title FROM scouted_repos ORDER BY last_reported_at DESC`).all()
  );
  app.post<{ Body: { repos?: { fullName?: string; title?: string }[] } }>(
    "/scout/repos",
    async (req, reply) => {
      const repos = Array.isArray(req.body?.repos) ? req.body.repos : [];
      const clean = repos
        .map((r) => ({ fullName: String(r?.fullName ?? "").trim(), title: String(r?.title ?? "").slice(0, 200) }))
        .filter((r) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r.fullName));
      if (!clean.length) return reply.code(400).send({ error: "No valid repo names (expected owner/name)" });
      const mark = db.prepare(
        `INSERT INTO scouted_repos (full_name, title) VALUES (?, ?)
         ON CONFLICT(full_name) DO UPDATE SET last_reported_at=datetime('now')`
      );
      db.transaction(() => clean.forEach((r) => mark.run(r.fullName, r.title)))();
      return { marked: clean.length };
    }
  );
}
