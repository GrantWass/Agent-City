import { useEffect, useState } from "react";
import {
  cancelTask,
  fetchTasks,
  fetchTaskTraces,
  retryTask,
  type Agent,
  type AgentEvent,
  type DurableTask,
  type TaskTrace,
} from "../../api";
import { useResource } from "../../hooks/useResource";

export function JobsPanel({
  agents,
  onEvent,
}: {
  agents: Agent[];
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}) {
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [traces, setTraces] = useState<TaskTrace[]>([]);
  const resource = useResource<DurableTask[]>(
    () => fetchTasks(filter || undefined), [filter]
  );
  const tasks = resource.data ?? [];
  const { error, refresh } = resource;
  useEffect(() => onEvent((event) => {
    if (event.type === "tasks" || event.type === "trace") refresh();
    if (event.type === "trace" && event.taskId === open) {
      fetchTaskTraces(event.taskId).then(setTraces).catch(() => {});
    }
  }), [onEvent, refresh, open]);

  async function toggle(taskId: number) {
    if (open === taskId) {
      setOpen(null);
      return;
    }
    setOpen(taskId);
    setTraces(await fetchTaskTraces(taskId));
  }

  return <div className="jobs-panel">
    <div className="row between">
      <h3>Durable jobs</h3>
      <select value={filter} onChange={(event) => setFilter(event.target.value)}>
        <option value="">All agents</option>
        {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
      </select>
    </div>
    <p className="muted small">Queued work survives restarts. Open a job to inspect its execution trace.</p>
    {error && <p className="error">{error}</p>}
    {!tasks.length && <p className="muted small">No jobs yet.</p>}
    {tasks.map((task) => <article className="job-card" key={task.id}>
      <button className="job-summary" onClick={() => toggle(task.id)}>
        <strong>#{task.id} · {task.agent_id}</strong>
        <span className={`tag ${task.status === "error" ? "danger" : task.status}`}>{task.status}</span>
        <span className="muted small">attempt {task.attempt}/{task.max_attempts}</span>
      </button>
      <p>{task.text.length > 180 ? `${task.text.slice(0, 180)}…` : task.text}</p>
      {["queued", "starting", "running", "waiting_for_approval"].includes(task.status) &&
        <button className="ghost danger small" onClick={() => cancelTask(task.id).then(refresh)}>Cancel</button>}
      {["done", "error", "cancelled", "blocked", "needs_input"].includes(task.status) &&
        <button className="ghost small" onClick={() => retryTask(task.id).then(refresh)}>Retry</button>}
      {open === task.id && <div className="job-detail">
        {(() => {
          try {
            const warnings = JSON.parse(task.warnings || "[]") as string[];
            return warnings.map((warning) => <p className="job-warning" key={warning}>⚠ {warning}</p>);
          } catch { return null; }
        })()}
        {task.error && <p className="error">{task.error}</p>}
        {task.result && <pre>{task.result}</pre>}
        <h4>Trace</h4>
        {traces.map((trace) => <div className="trace-line" key={trace.id}>
          <span>{trace.event_type}</span>
          <span className="muted small">{new Date(`${trace.created_at}Z`).toLocaleTimeString()}</span>
        </div>)}
      </div>}
    </article>)}
  </div>;
}
