import type { FastifyInstance } from "fastify";
import { db } from "../db.js";

/**
 * Read-only window into any allowlisted table, newest-first. This is the
 * orchestrator's "know how to access everything" escape hatch: every table that
 * already has a purpose elsewhere is fair game, telegram_state is excluded
 * because it holds the bot token. No raw SQL is ever accepted — the table name
 * must be in this constant and filters are bound parameters.
 */
const READABLE_TABLES = [
  "agents",
  "approvals",
  "conversations",
  "daily_briefings",
  "decisions",
  "denied_approvals",
  "discovered_prs",
  "execution_traces",
  "findings",
  "github_pr_state",
  "incidents",
  "messages",
  "project_knowledge",
  "projects",
  "provider_state",
  "routine_runs",
  "routines",
  "scouted_repos",
  "task_effects",
  "tasks",
  "theme_findings",
  "themes",
  "todos",
  "tool_registrations",
  "usage_events",
  "workflow_runs",
  "workflow_steps",
] as const;

type ReadableTable = (typeof READABLE_TABLES)[number];

const MAX_ROWS = 200;

function isReadableTable(value: string): value is ReadableTable {
  return (READABLE_TABLES as readonly string[]).includes(value);
}

function tableInfo(table: ReadableTable): { name: string; pk: number }[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[];
}

/** Primary-key column, so tables without an integer id (provider_state,
 * incidents, ...) still sort deterministically. */
function orderColumn(table: ReadableTable): string {
  return tableInfo(table).find((c) => c.pk === 1)?.name ?? "rowid";
}

export async function readRoutes(app: FastifyInstance) {
  // Schema for every reachable table: what the model needs to write a useful
  // query_db call instead of guessing column names.
  app.get("/read/tables", async () => {
    const out: Record<string, string[]> = {};
    for (const table of READABLE_TABLES) {
      out[table] = (
        db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      ).map((c) => c.name);
    }
    return out;
  });

  app.get<{ Querystring: { table?: string; id?: string; limit?: string } }>(
    "/read/rows",
    async (req, reply) => {
      const table = String(req.query?.table ?? "").trim();
      if (!isReadableTable(table)) {
        return reply.code(400).send({ error: `Refusing non-allowlisted table '${table}'.` });
      }
      const limit = Math.max(1, Math.min(MAX_ROWS, Math.round(Number(req.query?.limit) || 40)));
      const rawId = req.query?.id;
      const id = rawId !== undefined && rawId !== "" ? Number(rawId) : undefined;
      if (id !== undefined) {
        if (!Number.isFinite(id)) {
          return reply.code(400).send({ error: "id must be a number" });
        }
        if (!tableInfo(table).some((c) => c.name === "id")) {
          return reply.code(400).send({ error: `Table '${table}' has no integer id column; use limit instead.` });
        }
      }
      // The table name only ever comes from the allowlisted constant and the
      // filter is bound, so no user input reaches the SQL string itself.
      const records =
        id !== undefined
          ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`).all(id)
          : db
              .prepare(`SELECT * FROM ${table} ORDER BY ${orderColumn(table)} DESC LIMIT ?`)
              .all(limit);
      return { table, count: records.length, records };
    }
  );
}