import "dotenv/config";
import { env } from "./env.js";
import { db } from "./db.js";
import { restoreToolRegistrations, startTaskWorker } from "./agents.js";
import { stopTaskWorker } from "./jobs.js";
import { closeAllServers } from "./mcp.js";
import { seedDefaults, listAgents } from "./roster.js";
import { syncProjectsFromAgents } from "./projects.js";
import { startRoutines } from "./routines.js";
import { startWorkflowWorker } from "./workflows.js";
import { startGithubSync } from "./github.js";
import { startTelegram } from "./telegram.js";
import { startDailyBriefing } from "./briefing.js";
import { listModels } from "./models.js";
import { runMaintenance, startMaintenance } from "./maintenance.js";
import { createApp } from "./app.js";
import { recoverPendingApprovals } from "./approvals.js";

seedDefaults();
recoverPendingApprovals();
syncProjectsFromAgents();
restoreToolRegistrations();
startTaskWorker();

// Warn about agents whose configured model may be stale.
void (async () => {
  try {
    const models = await listModels();
    const available = new Set(models.map((m) => m.model));
    for (const agent of listAgents()) {
      if (agent.modelBackend === "claude-code" || agent.modelBackend === "codex-cli") continue;
      if (!available.has(agent.model)) {
        console.warn(
          `[model-health] Agent "${agent.id}" uses ${agent.model} which is not in the available model list. ` +
          `Update it in the UI or via PATCH /agents/${agent.id}.`
        );
      }
    }
  } catch {
    // Model listing is best-effort; don't block startup.
  }
})();

const app = await createApp();

if (!env.ROUTINES_DISABLED) {
  startRoutines((msg) => app.log.info(msg));
}
startWorkflowWorker();
startGithubSync();
startTelegram((message) => app.log.info(message));
startDailyBriefing((message) => app.log.info(message));
runMaintenance();
startMaintenance();

// Conversations from routines that open a fresh thread would silt up the list
// forever; keep the last two weeks.
function pruneOldRoutineConversations(days = 14) {
  const ids = db
    .prepare(
      `SELECT c.id FROM conversations c
       JOIN routines r ON r.agent_id = c.agent_id AND c.title LIKE '[' || r.title || ']%'
       WHERE r.fresh_conversation = 1 AND c.created_at < datetime('now', ?)`
    )
    .all(`-${days} days`) as { id: number }[];
  for (const { id } of ids) {
    db.prepare(`DELETE FROM messages_fts WHERE conversation_id = ?`).run(id);
    db.prepare(`DELETE FROM conversations WHERE id = ?`).run(id);
  }
}
setInterval(() => pruneOldRoutineConversations(), 24 * 60 * 60 * 1000);
pruneOldRoutineConversations();

const port = env.PORT;
app.listen({ port, host: env.HOST }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "graceful shutdown started");
  await app.close();
  await stopTaskWorker();
  await closeAllServers();
  db.close();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdown(signal).then(() => process.exit(0), (error) => {
      app.log.error(error);
      process.exit(1);
    });
  });
}
