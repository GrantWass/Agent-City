import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * The orchestrator's console: read/write access to Agent City's own state over
 * its HTTP API. Attached to the orchestrator only — todo writes here include
 * assign_todo semantics, which dispatch work to other agents.
 *
 * This exists because coding-CLI backends never see the chat loop's built-in
 * tools; MCP servers are the one tool channel that reaches every backend.
 *
 * Everything is a rendered summary, not raw JSON — same reasoning as
 * integrations/aws-cost.js: the consumer is a model with a finite window.
 */

const API = `http://127.0.0.1:${process.env.PORT || 3001}`;

function text(s) {
  return { content: [{ type: "text", text: String(s) }] };
}

async function api(path, init) {
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new Error(`Agent City API unreachable at ${API} — is the orchestrator running?`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${res.status} ${res.statusText}`);
  return body;
}

function clip(s, n = 200) {
  return String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
}

async function requireEnabledAgent(agentId) {
  const agents = await api("/agents");
  const agent = agents.find((candidate) => candidate.id === agentId);
  if (!agent) throw new Error(`Unknown agent '${agentId}'. Check the agent roster before assigning.`);
  if (!agent.enabled) throw new Error(`Agent '${agentId}' is disabled and cannot accept work.`);
}

function assignmentSummary(todo, agentId) {
  return todo.status === "in_progress" && todo.task_id
    ? `#${todo.id} dispatched to ${agentId} as task #${todo.task_id}.`
    : `#${todo.id} was recorded and assigned to ${agentId}, but dispatch did not start; it remains open.`;
}

const server = new McpServer({ name: "console", version: "0.1.0" });

server.tool(
  "todo_list",
  "The shared backlog you own. See what is outstanding before deciding what to dispatch.",
  {
    status: z.enum(["open", "in_progress", "done"]).optional().describe("Filter by status (default: all open work)"),
  },
  async ({ status }) => {
    const todos = await api(`/todos${status ? `?status=${status}` : ""}`);
    if (!todos.length) return text("Backlog is empty.");
    const lines = todos.map((t) => {
      const bits = [`#${t.id}`, `[${t.priority}]`, t.text];
      if (t.status !== "open") bits.push(`(${t.status})`);
      if (t.assigned_agent_id) bits.push(`→ ${t.assigned_agent_id}`);
      return bits.join(" ");
    });
    return text(lines.join("\n"));
  }
);

server.tool(
  "todo_add",
  "Record work on the shared backlog. Assigning it to an agent immediately dispatches the item to them.",
  {
    text: z.string().describe("What needs doing"),
    notes: z.string().optional().describe("Context the doer will need"),
    priority: z.number().int().min(1).max(3).optional().describe("1 high, 2 normal, 3 low"),
    assignedTo: z.string().optional().describe("Agent id — assignment starts the work now"),
  },
  async ({ text: value, notes, priority, assignedTo }) => {
    if (assignedTo) await requireEnabledAgent(assignedTo);
    const todo = await api("/todos", {
      method: "POST",
      body: JSON.stringify({
        text: value,
        notes: notes ?? "",
        priority,
        createdBy: "orchestrator",
        assignedAgentId: assignedTo || undefined,
      }),
    });
    return text(assignedTo ? assignmentSummary(todo, assignedTo) : `Recorded as #${todo.id}.`);
  }
);

server.tool(
  "todo_assign",
  "Assign an existing backlog item to an enabled agent. Assignment immediately dispatches the item.",
  {
    id: z.number().int().positive().describe("Todo id"),
    agentId: z.string().min(1).describe("Agent id from the roster"),
    priority: z.number().int().min(1).max(3).optional().describe("Optional new priority"),
  },
  async ({ id, agentId, priority }) => {
    await requireEnabledAgent(agentId);
    const todo = await api(`/todos/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ assignedAgentId: agentId, priority }),
    });
    return text(assignmentSummary(todo, agentId));
  }
);

server.tool(
  "todo_complete",
  "Mark a backlog item done once its outcome is confirmed.",
  { id: z.number() },
  async ({ id }) => {
    await api(`/todos/${id}`, { method: "PATCH", body: JSON.stringify({ status: "done" }) });
    return text(`#${id} done.`);
  }
);

server.tool(
  "daily_digest",
  "What happened recently in one summary: routines, failures, approvals waiting, backlog churn, open PRs, provider issues, spend. Use this before answering 'what's going on' questions.",
  { hours: z.number().optional().describe("Look-back window, default 24") },
  async ({ hours }) => {
    const [d, providers] = await Promise.all([
      api(`/digest?hours=${Math.min(Math.max(Number(hours) || 24, 1), 720)}`),
      api("/provider-health"),
    ]);
    const lines = [];
    lines.push(
      `Tasks: ${d.tasks.done} done, ${d.tasks.failed} failed, ${d.tasks.running} running · ` +
        `Spend: $${Number(d.cost.costUsd).toFixed(2)} (${d.cost.calls} calls)`
    );
    for (const r of d.routines.slice(0, 8)) {
      lines.push(`Routine ${r.title}: ${r.last_status ?? "?"} — ${clip(r.last_result, 300)}`);
    }
    for (const f of d.failures.slice(0, 5)) lines.push(`FAILED #${f.id}: ${clip(f.text)} — ${clip(f.error, 120)}`);
    for (const b of d.blocked.slice(0, 5)) lines.push(`Blocked (${b.status}): ${b.tool_name} by ${b.agent_id} — ${clip(b.reason)}`);
    if (d.prs.length) lines.push(`Open PRs: ${d.prs.map((p) => `${p.repo}#${p.number}`).join(", ")}`);
    lines.push(`Backlog: ${d.todos.openCount} open`);
    const degraded = providers.filter((p) => p.status !== "available");
    if (degraded.length) {
      lines.push(`Provider issues:`);
      for (const p of degraded) {
        const until = p.unavailable_until ? ` until ${p.unavailable_until}` : "";
        lines.push(`  ${p.provider}: ${p.status}${until} — ${clip(p.failure_reason, 120)}`);
      }
    }
    return text(lines.join("\n") || "Quiet window.");
  }
);

server.tool(
  "activity_query",
  "Query raw records of what agents and workflows did. Scopes: tasks, workflows, workflow_steps, routines, findings, incidents, usage, github.",
  {
    scope: z.enum(["tasks", "workflows", "workflow_steps", "routines", "findings", "incidents", "usage", "github"]),
    agentId: z.string().optional(),
    failuresOnly: z.boolean().optional(),
    limit: z.number().optional().describe("Max records, 1-100"),
  },
  async ({ scope, agentId, failuresOnly, limit }) => {
    const params = new URLSearchParams({ scope });
    if (agentId) params.set("agentId", agentId);
    if (failuresOnly) params.set("failuresOnly", "true");
    if (limit) params.set("limit", String(limit));
    const rows = await api(`/activity?${params}`);
    if (!rows.length) return text("No matching records.");
    return text(rows.slice(0, 40).map((r) => JSON.stringify(r)).join("\n"));
  }
);

server.tool(
  "provider_health",
  "Which model providers are available or cooling down after failures/quota hits. Check before delegating to a specific backend.",
  {},
  async () => {
    const states = await api("/provider-health");
    if (!states.length) return text("All providers at default availability (no recorded failures).");
    return text(
      states
        .map((s) =>
          `${s.provider}: ${s.status}` +
          (s.status === "unavailable" && s.unavailable_until ? ` until ${s.unavailable_until}` : "") +
          (s.failure_reason ? ` — ${clip(s.failure_reason, 120)}` : "")
        )
        .join("\n")
    );
  }
);

server.tool(
  "notify_user",
  "Send the user a message right now (Telegram, or their phone via ntfy). Use when something genuinely needs human attention — not for routine reports.",
  {
    title: z.string().describe("Short subject line"),
    message: z.string().describe("What they need to know"),
  },
  async ({ title, message }) => {
    if (!message.trim()) return text("Refused: empty message.");
    const out = await api("/notify", {
      method: "POST",
      body: JSON.stringify({ title: clip(title, 80), message }),
    });
    return text(
      out.sent ? `Delivered via ${out.channel}.` : "Not delivered: no notification channel is configured."
    );
  }
);

server.tool(
  "list_agent_prompts",
  "Read every agent's id, role, and full system prompt. Use this to audit how agents communicate and identify improvements.",
  {},
  async () => {
    const agents = await api("/agents");
    const lines = agents.map((a) =>
      `--- ${a.id} (${a.name}) [${a.modelBackend}::${a.model}] ---\n` +
      `Role: ${a.role}\n` +
      `Capabilities: ${(a.capabilities || []).join(", ")}\n` +
      `Prompt:\n${a.systemPrompt}`
    );
    return text(lines.join("\n\n"));
  }
);

server.tool(
  "update_agent_prompt",
  "Update an agent's system prompt or role. Use this to improve agent communication based on observed patterns.",
  {
    agentId: z.string().describe("Agent id to update"),
    systemPrompt: z.string().optional().describe("New system prompt (full replacement)"),
    role: z.string().optional().describe("New role description"),
  },
  async ({ agentId, systemPrompt, role }) => {
    const body = {};
    if (systemPrompt) body.systemPrompt = systemPrompt;
    if (role) body.role = role;
    if (!Object.keys(body).length) return text("Nothing to update.");
    const result = await api(`/agents/${agentId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
    return text(`Updated ${agentId}. Prompt warnings: ${(result.promptWarnings || []).join("; ") || "none"}`);
  }
);

server.tool(
  "list_conversation_messages",
  "Read messages from an agent's conversation. Use agentId and optionally a conversationId; defaults to the active conversation.",
  {
    agentId: z.string().describe("Agent id"),
    conversationId: z.number().optional().describe("Conversation id (default: active)"),
    limit: z.number().optional().describe("Max messages to return (default 50)"),
  },
  async ({ agentId, conversationId, limit }) => {
    const cid = conversationId || (await api(`/agents/${agentId}/conversations`)).active;
    if (!cid) return text("No active conversation for this agent.");
    const msgs = await api(`/agents/${agentId}/conversations/${cid}/messages`);
    const sliced = msgs.slice(-(limit || 50));
    return text(sliced.map((m) => `[${m.role}] ${m.content.slice(0, 500)}`).join("\n---\n"));
  }
);

server.tool(
  "list_task_results",
  "Read recent task results and errors across agents. Use this to spot patterns in failures or communication breakdowns.",
  {
    agentId: z.string().optional().describe("Filter by agent"),
    limit: z.number().optional().describe("Max tasks (default 20)"),
  },
  async ({ agentId, limit }) => {
    const tasks = await api(`/tasks?limit=${limit || 20}${agentId ? `&agentId=${agentId}` : ""}`);
    if (!tasks.length) return text("No tasks found.");
    const lines = tasks.map((t) => {
      const bits = [`#${t.id} ${t.agent_id} [${t.status}]`];
      if (t.error) bits.push(`ERROR: ${t.error.slice(0, 200)}`);
      if (t.result) bits.push(`RESULT: ${t.result.slice(0, 300)}`);
      return bits.join("\n  ");
    });
    return text(lines.join("\n\n"));
  }
);

server.tool(
  "db_tables",
  "List every table the fleet can query read-only, with its columns. Use with query_db to reach anything the curated views (fleet_state, activity_query, etc.) don't cover. Credential tables (telegram_state) are not listed.",
  {},
  async () => {
    const schema = await api("/read/tables");
    const lines = Object.entries(schema).map(([t, cols]) => `${t}: ${cols.join(", ")}`);
    return text(lines.join("\n") || "No readable tables.");
  }
);

server.tool(
  "query_db",
  "Read rows from an allowlisted table, newest-first. Point at any table returned by db_tables to see exactly what is stored. Read-only; never modifies anything.",
  {
    table: z.string().describe("Table name from db_tables (read-only allowlist)"),
    limit: z.number().int().min(1).max(200).optional().describe("Max rows, default 40"),
    id: z.number().optional().describe("Fetch a single row by primary key, if the table has an integer id"),
  },
  async ({ table, limit, id }) => {
    const params = new URLSearchParams({ table, limit: String(Math.min(Math.max(Number(limit) || 40, 1), 200)) });
    if (id) params.set("id", String(id));
    const out = await api(`/read/rows?${params}`);
    if (!out.records.length) return text(`No rows in ${table}.`);
    const tidy = (value) =>
      typeof value === "string" && value.length > 300 ? `${value.slice(0, 300)}…` : value;
    return text(out.records.map((r) => JSON.stringify(r, (_k, v) => tidy(v))).join("\n"));
  }
);

server.tool(
  "fleet_state",
  "The whole world in one snapshot: agents and their models, provider availability, projects, " +
    "routine schedules with last status, open todos, open findings and active decisions and themes, " +
    "pending approvals, open incidents, running tasks, open PRs, and 7-day spend. Call this instead " +
    "of guessing when asked about the current state of anything.",
  {},
  async () => {
    const [agents, providers, projects, routines, todos, findings, decisions, themes, approvals, incidents, tasks, usage] =
      await Promise.all([
        api("/agents"),
        api("/provider-health"),
        api("/projects"),
        api("/routines"),
        api("/todos"),
        api("/findings"),
        api("/decisions"),
        api("/themes"),
        api("/approvals"),
        api("/incidents"),
        api("/tasks?limit=100"),
        api("/usage?days=7"),
      ]);
    const openStatus = new Set(["queued", "starting", "running", "waiting_for_approval"]);
    const running = (tasks || []).filter((t) => openStatus.has(t.status)).slice(0, 10);
    const openTodos = (todos || []).filter((t) => t.status !== "done");
    const lines = [];

    const agentLine = (a) =>
      `  ${a.id} (${a.name}) [${a.modelBackend}::${a.model}]${a.enabled ? "" : " · DISABLED"}`;
    lines.push("AGENTS");
    lines.push(...(agents || []).map(agentLine));

    lines.push("PROVIDERS");
    if (providers && providers.length) {
      for (const p of providers) {
        lines.push(
          `  ${p.provider}: ${p.status}${p.unavailable_until ? ` until ${p.unavailable_until}` : ""}${p.failure_reason ? ` — ${clip(p.failure_reason, 100)}` : ""}`
        );
      }
    } else {
      lines.push("  all available");
    }

    const projectLine = (p) => `  ${p.id}: ${p.github_repo ? `${p.github_repo} (${p.default_branch})` : "(no github repo)"}`;
    lines.push("PROJECTS");
    lines.push(...(projects || []).map(projectLine));

    lines.push("ROUTINES (schedule · last status)");
    if (routines && routines.length) {
      for (const r of routines.slice(0, 12)) {
        lines.push(
          `  ${r.id}: ${r.schedule ? r.schedule : r.scheduleText || r.title} · ${r.last_status ?? "never"}` +
            (r.last_status === "error" ? ` — ${clip(r.last_result || r.last_error, 120)}` : "")
        );
      }
    } else {
      lines.push("  none");
    }

    lines.push(`TODOS OPEN (${openTodos.length})`);
    for (const t of openTodos.slice(0, 15)) {
      lines.push(`  #${t.id} [${t.priority}] ${t.text}${t.assigned_agent_id ? ` → ${t.assigned_agent_id}` : ""}`);
    }

    const openFindings = (findings || []).filter((f) => !["done", "rejected", "failed"].includes(f.status));
    const activeDecisions = (decisions || []).filter((d) => d.status === "active");
    lines.push(`FINDINGS (${openFindings.length}) · DECISIONS ACTIVE (${activeDecisions.length}) · THEMES (${(themes || []).length})`);
    for (const f of openFindings.slice(0, 8)) {
      lines.push(`  finding #${f.id} [${f.status}] ${f.title}${f.pr_url ? ` ${f.pr_url}` : ""}`);
    }
    for (const d of activeDecisions.slice(0, 6)) {
      lines.push(`  decision #${d.id}: ${d.title} — ${clip(d.decision, 90)}`);
    }
    for (const th of (themes || []).slice(0, 6)) {
      lines.push(`  theme: ${th.title} (${th.occurrence_count}x${th.status === "established" ? ", established" : ""})`);
    }

    lines.push(`APPROVALS PENDING (${(approvals || []).length})`);
    for (const ap of (approvals || []).slice(0, 8)) {
      lines.push(`  #${ap.id} ${ap.tool_name} by ${ap.agent_id}${ap.reason ? ` — ${clip(ap.reason, 90)}` : ""}`);
    }

    lines.push(`INCIDENTS OPEN (${(incidents || []).length})`);
    if (incidents && incidents.length) {
      for (const inc of incidents.slice(0, 5)) {
        lines.push(`  ${inc.incident_key}: ${inc.severity} — ${clip(inc.title, 80)}${inc.occurrence_count > 1 ? ` (x${inc.occurrence_count})` : ""}${inc.message ? ` · ${clip(inc.message, 90)}` : ""}`);
      }
    } else {
      lines.push("  none");
    }

    lines.push(`RUNNING TASKS (${running.length})`);
    for (const t of running) {
      lines.push(`  #${t.id} ${t.agent_id} [${t.status}] ${clip(t.text, 80)}`);
    }

    const totals = usage?.totals || { calls: 0, costUsd: 0 };
    lines.push(
      `SPEND (7d): $${Number(totals.costUsd).toFixed(2)} · ${totals.calls} calls` +
        (usage?.byAgent?.length ? ` across ${usage.byAgent.length} agents` : "")
    );

    return text(lines.join("\n"));
  }
);

await server.connect(new StdioServerTransport());
