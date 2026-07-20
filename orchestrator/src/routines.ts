import { db } from "./db.js";
import {
  DAILY_IMPROVEMENT_MARKER,
  dailyImprovementPrompt,
  getAgent,
  setAgentBackend,
  submitTask,
} from "./agents.js";
import { createConversation, getA2AConversationId } from "./conversations.js";
import { notify } from "./notify.js";

export interface Routine {
  id: string;
  agentId: string;
  /** First line of the task text; used to detect "already ran today". */
  marker: string;
  /** Earliest local hour to run (0 = as soon as the orchestrator is awake). */
  earliestHour: number;
  prompt: () => string;
  /** Builder rounds get a fresh conversation; others use their a2a side-channel. */
  freshConversation?: boolean;
}

export const ROUTINES: Routine[] = [
  {
    id: "builder-round",
    agentId: "builder",
    marker: DAILY_IMPROVEMENT_MARKER,
    earliestHour: 0,
    prompt: dailyImprovementPrompt,
    freshConversation: true,
  },
  {
    id: "mayor-checkin",
    agentId: "mayor",
    marker: "[Morning check-in]",
    earliestHour: 8,
    prompt: () =>
      "[Morning check-in]\n" +
      "Do the morning rounds: ask the scribe, the librarian, and the artisan (one " +
      "ask_agent each) whether anything needs the user's attention today. Then reply " +
      "with a short summary of anything actionable — or 'All quiet in Agent City.' if " +
      "there is nothing. Keep it under 120 words.",
  },
  {
    id: "librarian-sweep",
    agentId: "librarian",
    marker: "[Daily assignment sweep]",
    earliestHour: 7,
    prompt: () =>
      "[Daily assignment sweep]\n" +
      "Check get_upcoming_assignments and get_missing_submissions. Summarize anything " +
      "due in the next two weeks or missing, with dates and points. If both are empty, " +
      "reply 'Nothing due.' If Canvas errors (e.g. an expired token), say plainly that " +
      "the Canvas token needs regenerating.",
  },
];

function ranToday(marker: string, agentId: string): boolean {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM tasks
       WHERE agent_id = ? AND text LIKE ? AND date(created_at, 'localtime') = date('now', 'localtime')`
    )
    .get(agentId, `${marker}%`) as { n: number };
  return row.n > 0;
}

const RETRY_DELAY_MS = 10 * 60 * 1000;
const retriedToday = new Set<string>();

export function runRoutine(routine: Routine, retryContext?: string): number {
  // The Builder's rounds must run on Claude Code even if its dropdown was switched.
  if (routine.agentId === "builder") {
    const builder = getAgent("builder");
    if (builder && builder.modelBackend !== "claude-code") {
      setAgentBackend("builder", "claude-code", "claude-code");
    }
  }

  const conversationId = routine.freshConversation
    ? createConversation(routine.agentId).id
    : getA2AConversationId(routine.agentId);

  const agentName = getAgent(routine.agentId)?.name ?? routine.agentId;
  const text = retryContext
    ? `${routine.prompt()}\n\n[Note: today's earlier attempt failed with: ${retryContext}. Diagnose if relevant.]`
    : routine.prompt();

  return submitTask(routine.agentId, text, {
    conversationId,
    onDone: (result) => {
      notify(agentName, result);
    },
    onError: (err) => {
      notify(agentName, `Routine failed: ${err.message}`, { priority: "high", tags: "warning" });
      // One-shot retry per routine per day, as proposed by the Builder.
      const key = `${routine.id}:${new Date().toDateString()}`;
      if (!retriedToday.has(key)) {
        retriedToday.add(key);
        setTimeout(() => runRoutine(routine, err.message), RETRY_DELAY_MS);
      }
    },
  });
}

export function getRoutine(id: string): Routine | undefined {
  return ROUTINES.find((r) => r.id === id);
}

/** Checks every 30 minutes; each routine runs once per local day, at or after its hour. */
export function startRoutines(log: (msg: string) => void) {
  const tick = () => {
    const hour = new Date().getHours();
    for (const routine of ROUTINES) {
      if (hour >= routine.earliestHour && !ranToday(routine.marker, routine.agentId)) {
        log(`starting routine ${routine.id}`);
        runRoutine(routine);
      }
    }
  };
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 30 * 60 * 1000);
}
