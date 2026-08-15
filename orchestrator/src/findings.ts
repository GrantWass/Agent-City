import { db } from "./db.js";
import { emitEvent } from "./events.js";
import { z } from "zod";

export type FindingStatus =
  | "proposed"
  | "accepted"
  | "implementing"
  | "review"
  | "done"
  | "rejected"
  | "failed";

export interface Finding {
  id: number;
  routine_id: string | null;
  project_id: string | null;
  source_task_id: number | null;
  investigator_agent_id: string;
  implementer_agent_id: string | null;
  kind: string;
  title: string;
  summary: string;
  evidence: string;
  reproduction: string;
  hypothesis: string;
  acceptance_criteria: string;
  risks: string;
  non_goals: string;
  confidence: number;
  auto_eligible: number;
  status: FindingStatus;
  implementation_task_id: number | null;
  implementation_result: string | null;
  pr_url: string | null;
  pr_opened_at: string | null;
  verification_status: string;
  merged_at: string | null;
  duplicate_count: number;
  created_at: string;
  updated_at: string;
}

export interface FindingPayload {
  kind: "bug" | "maintenance" | "feature" | "investigation" | "none";
  title: string;
  summary: string;
  evidence: string;
  reproduction?: string;
  hypothesis?: string;
  acceptanceCriteria: string;
  risks?: string;
  nonGoals?: string;
  confidence: number;
  autoEligible: boolean;
  themes?: { title: string; summary?: string }[];
}

export interface FindingContext {
  routineId: string | null;
  sourceTaskId: number;
  investigatorAgentId: string;
  implementerAgentId?: string | null;
  projectId?: string | null;
}

const findingPayloadSchema = z.object({
  kind: z.enum(["bug", "maintenance", "feature", "investigation", "none"]),
  title: z.string().default(""),
  summary: z.string().default(""),
  evidence: z.string().default(""),
  reproduction: z.string().optional(),
  hypothesis: z.string().optional(),
  acceptanceCriteria: z.string().default(""),
  risks: z.string().optional(),
  nonGoals: z.string().optional(),
  confidence: z.coerce.number().min(0).max(1).default(0),
  autoEligible: z.boolean().default(false),
  themes: z.array(z.object({ title: z.string().min(1), summary: z.string().optional() })).max(3).optional(),
});

const FINDING_STATUSES: FindingStatus[] = [
  "proposed",
  "accepted",
  "implementing",
  "review",
  "done",
  "rejected",
  "failed",
];

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseFindingResult(result: string): FindingPayload | null {
  const fenced = result.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidates = [fenced, result.slice(result.indexOf("{"), result.lastIndexOf("}") + 1)];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = findingPayloadSchema.safeParse(JSON.parse(candidate));
      if (!parsed.success) continue;
      if (parsed.data.kind === "none") return null;
      const payload = parsed.data as FindingPayload;
      if (!payload.title || !payload.summary || !payload.evidence || !payload.acceptanceCriteria) {
        continue;
      }
      return payload;
    } catch {
      // Try the next representation; prose around valid JSON is common.
    }
  }
  return null;
}

export function createFinding(payload: FindingPayload, context: FindingContext): Finding {
  const words = (value: string) => new Set(value.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean));
  const target = words(payload.title);
  const recent = db.prepare(
    `SELECT * FROM findings WHERE (? IS NULL OR project_id=?) AND status NOT IN ('rejected','done')
     ORDER BY id DESC LIMIT 100`
  ).all(context.projectId ?? null, context.projectId ?? null) as Finding[];
  const duplicate = recent.find((row) => {
    const other = words(row.title);
    const intersection = [...target].filter((word) => other.has(word)).length;
    const union = new Set([...target, ...other]).size;
    return union > 0 && intersection / union >= 0.9;
  });
  if (duplicate) {
    db.prepare(
      `UPDATE findings SET duplicate_count=duplicate_count+1,evidence=evidence || '\n\nRepeated evidence: ' || ?,
       confidence=max(confidence,?),updated_at=datetime('now') WHERE id=?`
    ).run(payload.evidence.slice(0, 4000), payload.confidence, duplicate.id);
    emitEvent({ type: "knowledge" });
    return getFinding(duplicate.id)!;
  }
  const result = db.prepare(
    `INSERT INTO findings
       (routine_id, project_id, source_task_id, investigator_agent_id, implementer_agent_id,
        kind, title, summary, evidence, reproduction, hypothesis,
        acceptance_criteria, risks, non_goals, confidence, auto_eligible)
     VALUES (@routineId, @projectId, @sourceTaskId, @investigatorAgentId, @implementerAgentId,
             @kind, @title, @summary, @evidence, @reproduction, @hypothesis,
             @acceptanceCriteria, @risks, @nonGoals, @confidence, @autoEligible)`
  ).run({
    ...context,
    implementerAgentId: context.implementerAgentId ?? null,
    projectId: context.projectId ?? null,
    kind: payload.kind,
    title: payload.title,
    summary: payload.summary,
    evidence: payload.evidence,
    reproduction: payload.reproduction ?? "",
    hypothesis: payload.hypothesis ?? "",
    acceptanceCriteria: payload.acceptanceCriteria,
    risks: payload.risks ?? "",
    nonGoals: payload.nonGoals ?? "",
    confidence: payload.confidence,
    autoEligible: payload.autoEligible ? 1 : 0,
  });
  emitEvent({ type: "knowledge" });
  return getFinding(Number(result.lastInsertRowid))!;
}

export function getFinding(id: number): Finding | undefined {
  return db.prepare(`SELECT * FROM findings WHERE id = ?`).get(id) as Finding | undefined;
}

export function listFindings(status?: string): Finding[] {
  if (status && status !== "all") {
    return db.prepare(`SELECT * FROM findings WHERE status = ? ORDER BY id DESC`).all(status) as Finding[];
  }
  return db.prepare(`SELECT * FROM findings ORDER BY id DESC`).all() as Finding[];
}

export function updateFinding(
  id: number,
  patch: Partial<Pick<Finding, "status" | "implementer_agent_id" | "implementation_task_id" | "implementation_result" | "pr_url" | "verification_status" | "merged_at">>
): Finding | undefined {
  if (!getFinding(id)) return undefined;
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (key === "status" && !FINDING_STATUSES.includes(value as FindingStatus)) continue;
    if (!["status", "implementer_agent_id", "implementation_task_id", "implementation_result", "pr_url", "verification_status", "merged_at"].includes(key)) continue;
    sets.push(`${key} = ?`);
    values.push(value);
  }
  if (sets.length) {
    if (patch.pr_url) {
      sets.push("pr_opened_at = COALESCE(pr_opened_at, datetime('now'))");
    }
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE findings SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    emitEvent({ type: "knowledge" });
  }
  return getFinding(id);
}

export interface Decision {
  id: number;
  title: string;
  context: string;
  decision: string;
  rationale: string;
  status: string;
  supersedes_id: number | null;
  created_at: string;
}

export function listDecisions(): Decision[] {
  return db.prepare(`SELECT * FROM decisions ORDER BY id DESC`).all() as Decision[];
}

export function addDecision(input: Omit<Decision, "id" | "created_at" | "status"> & { status?: string }): Decision {
  if (!text(input.title) || !text(input.context) || !text(input.decision)) {
    throw new Error("Decision title, context, and decision are required");
  }
  const row = db.prepare(
    `INSERT INTO decisions (title, context, decision, rationale, status, supersedes_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(text(input.title), text(input.context), text(input.decision), text(input.rationale), input.status ?? "active", input.supersedes_id ?? null);
  if (input.supersedes_id) {
    db.prepare(`UPDATE decisions SET status='superseded',superseded_at=datetime('now') WHERE id=?`).run(input.supersedes_id);
  }
  emitEvent({ type: "knowledge" });
  return db.prepare(`SELECT * FROM decisions WHERE id = ?`).get(Number(row.lastInsertRowid)) as Decision;
}

export interface Theme {
  id: number;
  title: string;
  summary: string;
  status: string;
  occurrence_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

export function listThemes(): Theme[] {
  return db.prepare(`SELECT * FROM themes ORDER BY occurrence_count DESC, last_seen_at DESC`).all() as Theme[];
}

export function linkTheme(title: string, summary: string, findingId: number): Theme {
  const finding = getFinding(findingId);
  if (!finding) throw new Error(`No finding with id ${findingId}`);
  const cleanTitle = text(title);
  if (!cleanTitle) throw new Error("Theme title is required");
  db.prepare(
    `INSERT INTO themes (title, summary, project_id) VALUES (?, ?, ?)
     ON CONFLICT(title) DO UPDATE SET summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE themes.summary END,
       last_seen_at = datetime('now')`
  ).run(cleanTitle, text(summary), finding.project_id);
  const theme = db.prepare(`SELECT * FROM themes WHERE title = ?`).get(cleanTitle) as Theme;
  const linked = db.prepare(`INSERT OR IGNORE INTO theme_findings (theme_id, finding_id) VALUES (?, ?)`).run(theme.id, findingId);
  if (linked.changes) {
    db.prepare(
      `UPDATE themes SET occurrence_count = occurrence_count + 1,
       status = CASE WHEN occurrence_count + 1 >= 3 THEN 'established' ELSE status END,
       last_seen_at = datetime('now') WHERE id = ?`
    ).run(theme.id);
  }
  emitEvent({ type: "knowledge" });
  return db.prepare(`SELECT * FROM themes WHERE id = ?`).get(theme.id) as Theme;
}

export const INVESTIGATION_OUTPUT_INSTRUCTIONS = `

You are investigating only. You may create scratch scripts, add temporary instrumentation,
or temporarily alter code to test a hypothesis. Do not commit, push, or leave intended
production changes behind. Another clean-room Codex agent will implement independently.

Finish with exactly one JSON object (a fenced json block is allowed) using:
{"kind":"bug|maintenance|feature|investigation|none","title":"...","summary":"...",
"evidence":"concrete observations, commands, files and outputs","reproduction":"...",
"hypothesis":"...","acceptanceCriteria":"objective checks","risks":"...","nonGoals":"...",
"confidence":0.0,"autoEligible":false,"themes":[{"title":"...","summary":"..."}]}

Set kind to none if there is no evidence-backed finding. autoEligible may be true only for a
reproducible bug or narrowly scoped maintenance change; never for a product feature,
architecture change, migration, destructive change, or ambiguous behavior.`;

export function implementationPrompt(finding: Finding, validationCommands: string[] = []): string {
  // "Run relevant validation" left each implementer to invent its own bar: one
  // ran tsc, one ran pytest, one found pytest missing and hand-traced instead.
  // Naming the commands makes "validated" mean the same thing every night.
  const validation = validationCommands.length
    ? `Validation — these commands define "passing" for this project, and every one of them
must run before you finish:
${validationCommands.map((command) => `  ${command}`).join("\n")}
If a command cannot run at all, say so explicitly in your report rather than substituting
your own check silently.`
    : `Validation — this project defines no validation commands, so use the repo's own
(tests, typecheck, build) and state exactly which you ran.`;

  return `[finding #${finding.id}] Independently verify and, only if verified, implement this finding.
Start from the clean workspace; do not assume the investigator's hypothesis is correct.

${renderFinding(finding)}

${validation}

If the evidence does not hold, make no production change and explain why. Otherwise implement
the smallest appropriate change and report what changed.

Report format — your reply becomes the pull request, so open with a single-line subject of
the form "Fix <what>" describing what you changed (not what you were asked to do), then a
blank line, then what you verified and how. Do not restate the finding; it is attached to
the PR separately.`;
}

/** The investigator's case, for the prompt and for the PR's folded section. */
export function renderFinding(finding: Finding): string {
  return `Kind: ${finding.kind}
Title: ${finding.title}
Summary: ${finding.summary}
Evidence: ${finding.evidence}
Reproduction: ${finding.reproduction || "Not provided"}
Hypothesis: ${finding.hypothesis || "Not provided"}
Acceptance criteria: ${finding.acceptance_criteria}
Risks: ${finding.risks || "None recorded"}
Non-goals: ${finding.non_goals || "None recorded"}`;
}
