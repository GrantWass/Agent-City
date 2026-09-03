import { db } from "../db.js";
import { getSummaryState, setSummaryState, pruneA2AMessages } from "../conversations.js";
import type { ChatMessage } from "../backends/index.js";
import {
  allocateBudget,
  classifyMessageAge,
  compressToTier,
  estimateTokens,
  trimToTokenBudget,
} from "../tokenizer.js";

interface HistoryRow {
  id: number;
  role: "user" | "assistant";
  content: string;
}

function getHistory(conversationId: number): HistoryRow[] {
  return db.prepare(
    `SELECT id,role,content FROM messages WHERE conversation_id=? ORDER BY id ASC`
  ).all(conversationId) as HistoryRow[];
}

export async function buildContext(
  conversationId: number,
  modelName: string,
  chat: (messages: ChatMessage[], system: string) => Promise<{ content: string | null }>
): Promise<{ history: ChatMessage[]; summary: string; used: number; budget: number }> {
  // Trim A2A conversations that have grown past the cap before loading history.
  const conv = db.prepare(`SELECT agent_id, kind FROM conversations WHERE id=?`).get(conversationId) as
    { agent_id: string; kind: string } | undefined;
  if (conv?.kind === "a2a") pruneA2AMessages(conv.agent_id);

  const rows = getHistory(conversationId);
  const budget = allocateBudget(modelName).conversationHistory;
  const history: ChatMessage[] = [];
  let used = 0;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    const content = compressToTier(
      row.content,
      classifyMessageAge(index, rows.length),
      budget,
      modelName
    );
    if (content === null) break;
    const tokens = estimateTokens(content, modelName);
    if (used + tokens > budget && history.length) break;
    history.unshift({ role: row.role, content });
    used += tokens;
  }

  const state = getSummaryState(conversationId);
  const startIndex = rows.length - history.length;
  const unsummarized = startIndex > 0
    ? rows.slice(0, startIndex).filter((row) => row.id > state.summarizedThrough)
    : [];
  let summary = state.summary;
  if (unsummarized.length) {
    const transcript = unsummarized.map((row) =>
      `${row.role}: ${row.content.length > 500 ? `${row.content.slice(0, 500)}…` : row.content}`
    ).join("\n");
    try {
      const result = await chat([{
        role: "user",
        content: `Running summary of the conversation so far:\n${summary || "(none yet)"}\n\nNew messages to fold in:\n${transcript}\n\nRewrite the running summary to include the new messages. Keep every concrete fact, name, decision, and open question; stay under 250 words. Reply with only the summary text.`,
      }], "You maintain concise, factual conversation summaries.");
      if (result.content) {
        summary = result.content;
        setSummaryState(conversationId, summary, rows[startIndex - 1]?.id ?? 0);
      }
    } catch {
      // Summary refresh is best-effort; existing state remains valid.
    }
  }
  return { history, summary, used, budget };
}

export const MAX_TOOL_ROUNDS = 12;
const VERBATIM_TOOL_ROUNDS = 2;

function oversizeNote(original: string, kept: string): string {
  const lines = (value: string) => value ? value.split("\n").length : 0;
  const total = lines(original);
  const shown = lines(kept);
  const suggestion = Math.min(total, Math.max(shown * 3, shown + 200));
  return `\n…[showing the first ${shown} of ${total} lines; the rest did not fit. This is INCOMPLETE — do not describe this file's length, ending, or anything you have not seen. If what you need is not above, call the same tool again with a range: head: ${suggestion} reads further from the top, and tail: ${suggestion} reads from the bottom.]`;
}

export function capToolResult(output: string, cap: number, modelName: string): string {
  const kept = trimToTokenBudget(output, Math.max(100, cap - 100), modelName, "");
  return kept === output ? output : kept + oversizeNote(output, kept);
}

const STALE_MARKER =
  "\n…[this earlier tool result was shortened to make room. If your answer depends on its full contents, call the tool again rather than relying on what is left here.]";

export interface PruneOptions {
  ceiling: number;
  cap: number;
  modelName: string;
}

export function pruneToolResults(
  conversation: ChatMessage[],
  roundOf: Map<number, number>,
  currentRound: number,
  { ceiling, cap, modelName }: PruneOptions
): ChatMessage[] {
  let total = conversation.reduce((sum, message) => sum + estimateTokens(message.content, modelName), 0);
  if (total <= ceiling) return conversation;
  const stale = [...roundOf.entries()]
    .filter(([, round]) => currentRound - round >= VERBATIM_TOOL_ROUNDS)
    .sort((left, right) => left[1] - right[1]);
  if (!stale.length) return conversation;
  const pruned = [...conversation];
  let changed = false;
  for (const [index] of stale) {
    if (total <= ceiling) break;
    const message = pruned[index];
    if (!message) continue;
    const content = trimToTokenBudget(message.content, cap, modelName, STALE_MARKER);
    if (content === message.content) continue;
    total -= estimateTokens(message.content, modelName) - estimateTokens(content, modelName);
    pruned[index] = { ...message, content };
    changed = true;
  }
  return changed ? pruned : conversation;
}
