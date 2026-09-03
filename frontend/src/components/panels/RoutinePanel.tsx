import { useEffect, useState } from "react";
import {
  createRoutine,
  deleteRoutine,
  describeCron,
  fetchCronPresets,
  fetchRoutines,
  runRoutine,
  updateRoutine,
  type Agent,
  type AgentEvent,
  type CronPreset,
  type Routine,
} from "../../api";
import { useEventRefresh } from "../../hooks/useEventRefresh";
import { useResource } from "../../hooks/useResource";

interface Props {
  agents: Agent[];
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

function relativeTime(iso: string | null): string {
  if (!iso) return "never run";
  const then = new Date(iso.includes("T") ? iso : `${iso}Z`).getTime();
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function RoutinePanel({ agents, onEvent }: Props) {
  const resource = useResource(fetchRoutines);
  const routines = resource.data ?? [];
  const { refresh } = resource;
  const [editing, setEditing] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");

  useEventRefresh(onEvent, refresh, "routines");

  async function save(id: string, patch: Parameters<typeof updateRoutine>[1]) {
    setError("");
    try {
      await updateRoutine(id, patch);
      refresh();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="routines">
      {routines.length === 0 && !creating && (
        <p className="muted small">No routines. Add one to run an agent on a daily schedule.</p>
      )}

      {routines.map((routine) => {
        const isEditing = editing === routine.id;
        return (
          <div key={routine.id} className="routine">
            <div className="routine-head">
              <label className="check inline">
                <input
                  type="checkbox"
                  checked={!!routine.enabled}
                  onChange={(e) => save(routine.id, { enabled: e.target.checked })}
                />
                <span className="routine-title">{routine.title}</span>
              </label>
              <span className={`tag ${routine.last_status === "error" ? "danger" : ""}`}>
                {routine.last_status === "error"
                  ? "failed"
                  : routine.last_status === "running"
                    ? "running…"
                    : relativeTime(routine.last_run_at)}
              </span>
            </div>

            <div className="routine-sub muted small">
              {agents.find((a) => a.id === routine.agent_id)?.name ?? routine.agent_id} ·{" "}
              {routine.scheduleText}
            </div>

            {isEditing ? (
              <RoutineForm
                agents={agents}
                initial={routine}
                onCancel={() => setEditing(null)}
                onSubmit={async (values) => {
                  await save(routine.id, values);
                  setEditing(null);
                }}
              />
            ) : (
              <div className="row routine-actions">
                <button
                  className="ghost small"
                  onClick={() => runRoutine(routine.id).catch((e) => setError(e.message))}
                >
                  Run now
                </button>
                <button className="ghost small" onClick={() => setEditing(routine.id)}>
                  Edit
                </button>
                <button
                  className="ghost danger small"
                  onClick={async () => {
                    if (!window.confirm(`Delete routine "${routine.title}"?`)) return;
                    await deleteRoutine(routine.id);
                    refresh();
                  }}
                >
                  Delete
                </button>
              </div>
            )}

            {routine.last_result && !isEditing && (
              <details className="routine-result">
                <summary>Last result</summary>
                <pre>{routine.last_result}</pre>
              </details>
            )}
          </div>
        );
      })}

      {error && <p className="error">{error}</p>}

      {creating ? (
        <div className="routine">
          <RoutineForm
            agents={agents}
            requireId
            onCancel={() => setCreating(false)}
            onSubmit={async (values) => {
              setError("");
              try {
                await createRoutine(values);
                setCreating(false);
                refresh();
              } catch (err) {
                setError((err as Error).message);
              }
            }}
          />
        </div>
      ) : (
        <button className="ghost full" onClick={() => setCreating(true)} disabled={!agents.length}>
          + New routine
        </button>
      )}
    </div>
  );
}

interface FormProps {
  agents: Agent[];
  initial?: Routine;
  requireId?: boolean;
  onCancel: () => void;
  onSubmit: (values: {
    id?: string;
    agentId: string;
    title: string;
    prompt: string;
    schedule: string;
    freshConversation: boolean;
    workflow: "standard" | "investigate";
    implementerAgentId: string | null;
    autoDispatch: boolean;
    notify: boolean;
  }) => void;
}

function RoutineForm({ agents, initial, requireId, onCancel, onSubmit }: FormProps) {
  const [title, setTitle] = useState(initial?.title ?? "");
  const [agentId, setAgentId] = useState(initial?.agent_id ?? agents[0]?.id ?? "");
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [schedule, setSchedule] = useState(initial?.schedule ?? "0 8 * * *");
  const [fresh, setFresh] = useState(!!initial?.fresh_conversation);
  const [workflow, setWorkflow] = useState<"standard" | "investigate">(
    initial?.workflow ?? "standard"
  );
  const [implementerId, setImplementerId] = useState(initial?.implementer_agent_id ?? "");
  const [autoDispatch, setAutoDispatch] = useState(!!initial?.auto_dispatch);
  const [notify, setNotify] = useState(!!initial?.notify);
  const [presets, setPresets] = useState<CronPreset[]>([]);
  const [cronInfo, setCronInfo] = useState<{ valid: boolean; description: string } | null>(null);

  useEffect(() => {
    fetchCronPresets().then(setPresets).catch(console.error);
  }, []);

  // The server owns cron semantics, so ask it rather than reimplementing them here.
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      describeCron(schedule)
        .then((info) => !cancelled && setCronInfo(info))
        .catch(() => !cancelled && setCronInfo(null));
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [schedule]);

  const investigator = agents.find((a) => a.id === agentId);
  const valid =
    title.trim() &&
    prompt.trim() &&
    agentId &&
    cronInfo?.valid !== false &&
    (workflow !== "investigate" ||
      (investigator?.modelBackend === "claude-code" &&
        investigator.capabilities.includes("unattended")));

  return (
    <form
      className="routine-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        onSubmit({
          // New routines derive a slug id from the title; existing ones keep theirs.
          ...(requireId
            ? { id: title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") }
            : {}),
          agentId,
          title: title.trim(),
          prompt: prompt.trim(),
          schedule: schedule.trim(),
          freshConversation: fresh,
          workflow,
          implementerAgentId: implementerId || null,
          autoDispatch,
          notify,
        });
      }}
    >
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="row">
        <label className="grow">
          Agent
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)}>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label>
        Schedule
        <div className="row">
          <select
            className="grow"
            value={presets.some((p) => p.value === schedule) ? schedule : ""}
            onChange={(e) => e.target.value && setSchedule(e.target.value)}
          >
            <option value="">Custom…</option>
            {presets.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
          <input
            className="grow mono"
            value={schedule}
            onChange={(e) => setSchedule(e.target.value)}
            placeholder="0 8 * * *"
            spellCheck={false}
          />
        </div>
        {cronInfo && (
          <span className={`check-result ${cronInfo.valid ? "ok" : "bad"}`}>
            {cronInfo.valid ? "✓" : "✕"} {cronInfo.description}
          </span>
        )}
      </label>
      <label>
        Prompt
        <textarea rows={5} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </label>
      <label>
        Workflow
        <select value={workflow} onChange={(e) => setWorkflow(e.target.value as typeof workflow)}>
          <option value="standard">Standard agent run</option>
          <option value="investigate">Claude investigation → Codex handoff</option>
        </select>
      </label>
      {workflow === "investigate" && (
        <>
          <label>
            Codex implementer
            <select value={implementerId} onChange={(e) => setImplementerId(e.target.value)}>
              <option value="">Record findings only</option>
              {agents
                .filter(
                  (a) => a.modelBackend === "codex-cli" && a.capabilities.includes("unattended")
                )
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={autoDispatch}
              disabled={!implementerId}
              onChange={(e) => setAutoDispatch(e.target.checked)}
            />
            <span>
              Automatically implement safe findings
              <small>Only reproducible bugs or maintenance findings at ≥80% confidence</small>
            </span>
          </label>
          {investigator?.modelBackend !== "claude-code" ||
          !investigator.capabilities.includes("unattended") ? (
            <p className="error small">
              Investigation requires a Claude Code agent with Run unattended enabled.
            </p>
          ) : null}
        </>
      )}
      <label className="check">
        <input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} />
        <span>
          Fresh conversation each run
          <small>Otherwise it reuses the agent's side-channel thread</small>
        </span>
      </label>
      {workflow === "standard" && (
        <label className="check">
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
          <span>
            Send me the result
            <small>Pushes a finished run to Telegram, or your phone via ntfy</small>
          </span>
        </label>
      )}
      <div className="row">
        <button type="submit" disabled={!valid}>
          Save
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
