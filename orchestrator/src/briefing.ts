import { db } from "./db.js";
import { env } from "./env.js";
import { nextMatch, parseCron } from "./cron.js";
import { sendTelegramToOwner } from "./telegram.js";
import { listProviderStates } from "./control.js";
import { toSqliteStamp } from "./util.js";

const DEFAULT_SCHEDULE = "0 8 * * *";
const MAX_TIMER_MS = 2_147_000_000;

function localDate(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

function clip(value: string | null, length = 140): string {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

function lastPeriodStart(end: Date): string {
  const row = db.prepare(`SELECT period_end FROM daily_briefings WHERE status='sent' ORDER BY id DESC LIMIT 1`).get() as
    { period_end: string } | undefined;
  return row?.period_end ?? toSqliteStamp(new Date(end.getTime() - 24 * 3600_000));
}

export function buildDailyBriefing(end = new Date()): { periodStart: string; periodEnd: string; body: string } {
  const periodEnd = toSqliteStamp(end);
  const periodStart = lastPeriodStart(end);
  const routines = db.prepare(
    `SELECT COALESCE(r.title,rr.routine_id,'Routine') AS title,rr.status,COALESCE(rr.error,rr.result,'') AS detail
     FROM routine_runs rr LEFT JOIN routines r ON r.id=rr.routine_id
     WHERE rr.created_at>? AND rr.created_at<=? ORDER BY rr.id`
  ).all(periodStart, periodEnd) as { title: string; status: string; detail: string }[];
  const findings = db.prepare(
    `SELECT id,project_id,title,status,confidence,pr_url,merged_at FROM findings
     WHERE created_at>? AND created_at<=? ORDER BY id`
  ).all(periodStart, periodEnd) as { id: number; project_id: string | null; title: string; status: string; confidence: number; pr_url: string | null; merged_at: string | null }[];
  const prs = db.prepare(
    `SELECT id,title,pr_url,merged_at FROM findings WHERE pr_url IS NOT NULL AND
     ((pr_opened_at>? AND pr_opened_at<=?) OR (merged_at>? AND merged_at<=?)) ORDER BY id`
  ).all(periodStart, periodEnd, periodStart, periodEnd) as { id: number; title: string; pr_url: string; merged_at: string | null }[];
  const failures = db.prepare(
    `SELECT agent_id,text,error FROM tasks WHERE status='error' AND finished_at>? AND finished_at<=? ORDER BY id DESC LIMIT 10`
  ).all(periodStart, periodEnd) as { agent_id: string; text: string; error: string }[];
  const deferred = db.prepare(
    `SELECT s.agent_id,s.step_type,s.not_before,s.error FROM workflow_steps s
     WHERE s.status='pending' AND (s.not_before>datetime('now') OR s.error IS NOT NULL) ORDER BY s.not_before LIMIT 10`
  ).all() as { agent_id: string; step_type: string; not_before: string; error: string | null }[];
  const usage = db.prepare(
    `SELECT COALESCE(sum(cost_usd),0) AS cost,COALESCE(sum(input_tokens+output_tokens),0) AS tokens,count(*) AS calls
     FROM usage_events WHERE created_at>? AND created_at<=?`
  ).get(periodStart, periodEnd) as { cost: number; tokens: number; calls: number };
  const decisions = db.prepare(
    `SELECT id,title,status FROM decisions WHERE status='needs_review' OR
     (created_at>? AND created_at<=? AND reviewed_at IS NULL) ORDER BY id DESC LIMIT 10`
  ).all(periodStart, periodEnd) as { id: number; title: string; status: string }[];
  const approvals = db.prepare(`SELECT id,agent_id,tool_name,reason FROM approvals WHERE status='pending' ORDER BY id`).all() as
    { id: number; agent_id: string; tool_name: string; reason: string }[];
  const pendingTasks = db.prepare(
    `SELECT agent_id, COUNT(*) AS n FROM tasks WHERE status='running' GROUP BY agent_id`
  ).all() as { agent_id: string; n: number }[];
  const openTodos = (
    db.prepare(`SELECT COUNT(*) AS n FROM todos WHERE status != 'done'`).get() as { n: number }
  ).n;
  const recentTodos = db.prepare(
    `SELECT text, assigned_agent_id, status, updated_at FROM todos WHERE status != 'done'
     AND updated_at >= datetime('now', '-7 days') ORDER BY updated_at DESC LIMIT 5`
  ).all() as { text: string; assigned_agent_id: string | null; status: string; updated_at: string }[];
  const providers = listProviderStates().filter((p) => p.status !== "available");

  const lines = [`☀️ Agent City morning briefing`, `Since ${periodStart} UTC`, ""];

  const done = routines.filter((r) => r.status === "done");
  const failed = routines.filter((r) => r.status !== "done");
  // Filter out done routines whose result explicitly says nothing happened.
  const EMPTY_RESULT_RE = /^(?:nothing|no new|no changed|silent|quiet|no action|no completed)/i;
  const meaningful = routines.filter((r) => {
    if (r.status !== "done") return true;
    if (!r.detail) return true; // no result text is fine — it ran
    return !EMPTY_RESULT_RE.test(r.detail.trim());
  });
  if (meaningful.length) {
    lines.push(`Routines: ${done.length} succeeded, ${failed.length} failed`);
    for (const row of meaningful.slice(0, 10)) {
      const icon = row.status === "done" ? "✓" : "✗";
      lines.push(`• ${icon} ${row.title}`);
      if (row.detail) lines.push(`  ${clip(row.detail, 300)}`);
    }
  } else if (failed.length) {
    lines.push(`Routines: ${done.length} succeeded, ${failed.length} failed`);
    for (const row of failed) {
      lines.push(`• ✗ ${row.title}`);
      if (row.detail) lines.push(`  ${clip(row.detail, 300)}`);
    }
  }

  lines.push("", `Findings: ${findings.length || "none"}`);
  for (const row of findings.slice(0, 10)) lines.push(`• #${row.id} ${row.project_id ?? "unscoped"}: ${row.title} (${Math.round(row.confidence * 100)}%, ${row.status})`);
  const opened = prs.filter((row) => !row.merged_at);
  const merged = prs.filter((row) => row.merged_at);
  lines.push("", `PRs: ${opened.length} opened · ${merged.length} merged`);
  for (const row of prs.slice(0, 10)) lines.push(`• ${row.merged_at ? "Merged" : "Opened"} #${row.id}: ${row.pr_url}`);

  if (failures.length) {
    lines.push("", `⚠️ Failures: ${failures.length}`);
    for (const row of failures) lines.push(`• ${row.agent_id}: ${clip(row.error || row.text, 160)}`);
  }

  if (deferred.length) {
    lines.push("", `Deferred: ${deferred.length}`);
    for (const row of deferred) lines.push(`• ${row.agent_id}/${row.step_type} until ${row.not_before}${row.error ? ` — ${clip(row.error)}` : ""}`);
  }

  if (pendingTasks.length) {
    lines.push("", `Running now:`);
    for (const row of pendingTasks) lines.push(`• ${row.agent_id}: ${row.n} task${row.n > 1 ? "s" : ""}`);
  }

  if (recentTodos.length) {
    lines.push("", `Open todos: ${openTodos}`);
    for (const row of recentTodos) {
      const assignee = row.assigned_agent_id ?? "unassigned";
      lines.push(`• [${row.status}] ${clip(row.text, 100)} → ${assignee}`);
    }
  }

  if (providers.length) {
    lines.push("", `⚠️ Provider issues:`);
    for (const p of providers) {
      const until = p.unavailable_until ? ` until ${p.unavailable_until}` : "";
      lines.push(`• ${p.provider}: ${p.status}${until}${p.failure_reason ? ` — ${clip(p.failure_reason, 120)}` : ""}`);
    }
  }

  lines.push("", `Spend: $${usage.cost.toFixed(2)} · ${usage.tokens.toLocaleString()} tokens · ${usage.calls} calls`);

  const needsYou = decisions.length + approvals.length;
  if (needsYou) {
    lines.push("", `⚠️ Needs you: ${needsYou}`);
    for (const row of decisions) lines.push(`• Decision #${row.id}: ${row.title} (${row.status})`);
    for (const row of approvals) lines.push(`• Approval #${row.id}: ${row.agent_id} wants ${row.tool_name}${row.reason ? ` — ${clip(row.reason)}` : ""}`);
  }
  return { periodStart, periodEnd, body: lines.join("\n") };
}

export async function sendDailyBriefing(now = new Date()): Promise<boolean> {
  const slotDate = localDate(now);
  const existing = db.prepare(`SELECT status FROM daily_briefings WHERE slot_date=?`).get(slotDate) as { status: string } | undefined;
  if (existing?.status === "sent") return false;
  const briefing = buildDailyBriefing(now);
  db.prepare(
    `INSERT INTO daily_briefings (slot_date,period_start,period_end,body,status) VALUES (?,?,?,?,'pending')
     ON CONFLICT(slot_date) DO UPDATE SET period_start=excluded.period_start,period_end=excluded.period_end,body=excluded.body,status='pending',error=NULL`
  ).run(slotDate, briefing.periodStart, briefing.periodEnd, briefing.body);
  try {
    if (!await sendTelegramToOwner(briefing.body)) throw new Error("Telegram is not configured");
    db.prepare(`UPDATE daily_briefings SET status='sent',sent_at=datetime('now') WHERE slot_date=?`).run(slotDate);
    return true;
  } catch (error) {
    db.prepare(`UPDATE daily_briefings SET status='error',error=? WHERE slot_date=?`).run(String((error as Error).message), slotDate);
    throw error;
  }
}

export function startDailyBriefing(log: (message: string) => void = console.log) {
  const expression = env.TELEGRAM_BRIEFING_SCHEDULE?.trim() || DEFAULT_SCHEDULE;
  let fields;
  try { fields = parseCron(expression); }
  catch (error) { log(`Daily briefing disabled: ${(error as Error).message}`); return; }
  const schedule = () => {
    const slot = nextMatch(fields, new Date());
    if (!slot) return;
    const wait = Math.min(slot.getTime() - Date.now(), MAX_TIMER_MS);
    setTimeout(async () => {
      if (wait < slot.getTime() - Date.now()) return schedule();
      try { await sendDailyBriefing(slot); log(`Daily briefing sent for ${localDate(slot)}`); }
      catch (error) { log(`Daily briefing failed: ${(error as Error).message}`); }
      schedule();
    }, Math.max(1000, wait));
    log(`Next daily briefing: ${slot.toLocaleString()}`);
  };
  schedule();
}
