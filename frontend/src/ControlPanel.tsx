import { useCallback, useEffect, useState } from "react";
import {
  fetchIncidents,
  fetchProjects,
  fetchProviderHealth,
  fetchWorkflowMetrics,
  fetchWorkflowRuns,
  syncGithub,
  updateProjectRecord,
  type AgentEvent,
  type Incident,
  type Project,
  type ProviderHealth,
  type WorkflowMetrics,
  type WorkflowRun,
} from "./api";

export function ControlPanel({ onEvent }: { onEvent: (listener: (event: AgentEvent) => void) => () => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [providers, setProviders] = useState<ProviderHealth[]>([]);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [metrics, setMetrics] = useState<WorkflowMetrics | null>(null);

  const refresh = useCallback(() => {
    Promise.all([fetchProjects(), fetchWorkflowRuns(), fetchProviderHealth(), fetchIncidents(), fetchWorkflowMetrics()])
      .then(([p, r, h, i, m]) => { setProjects(p); setRuns(r); setProviders(h); setIncidents(i); setMetrics(m); })
      .catch(console.error);
  }, []);
  useEffect(refresh, [refresh]);
  useEffect(() => onEvent((event) => event.type === "control" && refresh()), [onEvent, refresh]);

  return <div className="control-panel">
    <section><div className="row between"><h3>Provider health</h3><button className="ghost small" onClick={() => syncGithub().then(refresh)}>Sync GitHub</button></div>
      {!providers.length && <p className="muted small">All providers available; no failures recorded.</p>}
      {providers.map((p) => <div className="control-line" key={p.provider}><strong>{p.provider}</strong><span className={`tag ${p.status !== "available" ? "danger" : ""}`}>{p.status}</span>{p.unavailable_until && <span className="muted small">until {p.unavailable_until}</span>}</div>)}
    </section>
    {incidents.length > 0 && <section><h3>Open incidents</h3>{incidents.map((i) => <article className="knowledge-card" key={i.incident_key}><div className="row between"><strong>{i.title}</strong><span className="tag danger">×{i.occurrence_count}</span></div><p>{i.message}</p></article>)}</section>}
    <section><h3>Projects</h3>{projects.map((p) => <article className="knowledge-card" key={p.id}>
      <div className="row between"><strong>{p.name}</strong><span className="tag">{p.risk_level}</span></div>
      <p className="muted small">{p.github_repo ?? p.workspace_dir}</p>
      <div className="row"><label className="small">Daily budget $ <input type="number" min="0" step="1" defaultValue={p.daily_budget_usd} onBlur={(e) => updateProjectRecord(p.id, { dailyBudgetUsd: Number(e.target.value) }).then(refresh)} /></label>
      <label className="small">Concurrency <input type="number" min="1" max="10" defaultValue={p.max_concurrent_workflows} onBlur={(e) => updateProjectRecord(p.id, { maxConcurrentWorkflows: Number(e.target.value) }).then(refresh)} /></label></div>
    </article>)}</section>
    <section><h3>Recent workflows</h3>{!runs.length && <p className="muted small">No durable workflows yet.</p>}{runs.slice(0, 20).map((r) => <div className="control-line" key={r.id}><strong>#{r.id}</strong><span>{r.project_id ?? r.routine_id}</span><span className={`tag ${r.status === "failed" ? "danger" : ""}`}>{r.status}</span><span className="muted small">{r.current_step}</span></div>)}</section>
    {metrics && <section><h3>30-day quality</h3>{metrics.agents.map((a) => <div className="control-line" key={a.agent_id}><strong>{a.agent_id}</strong><span>{a.findings} findings</span><span className="muted small">{a.implemented} implemented · {a.rejected} rejected</span></div>)}</section>}
  </div>;
}
