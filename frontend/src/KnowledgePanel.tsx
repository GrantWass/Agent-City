import { useCallback, useEffect, useState } from "react";
import {
  fetchDecisions,
  fetchFindings,
  fetchThemes,
  updateFindingRecord,
  type AgentEvent,
  type Decision,
  type Finding,
  type Theme,
} from "./api";

interface Props {
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

export function KnowledgePanel({ onEvent }: Props) {
  const [findings, setFindings] = useState<Finding[]>([]);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [themes, setThemes] = useState<Theme[]>([]);

  const refresh = useCallback(() => {
    Promise.all([fetchFindings(), fetchDecisions(), fetchThemes()])
      .then(([f, d, t]) => {
        setFindings(f);
        setDecisions(d);
        setThemes(t);
      })
      .catch(console.error);
  }, []);

  useEffect(refresh, [refresh]);
  useEffect(() => onEvent((event) => event.type === "knowledge" && refresh()), [onEvent, refresh]);

  return (
    <div className="knowledge">
      <section>
        <h3>Findings</h3>
        {!findings.length && <p className="muted small">No investigation findings yet.</p>}
        {findings.map((finding) => (
          <article className="knowledge-card" key={finding.id}>
            <div className="row between">
              <strong>#{finding.id} {finding.title}</strong>
              <span className="tag">{finding.status}</span>
            </div>
            <p>{finding.summary}</p>
            <p className="muted small">
              {finding.kind} · {Math.round(finding.confidence * 100)}% confidence · by {finding.investigator_agent_id}
            </p>
            <details><summary>Evidence and acceptance criteria</summary>
              <p>{finding.evidence}</p><p><strong>Done when:</strong> {finding.acceptance_criteria}</p>
            </details>
            {finding.pr_url && <a href={finding.pr_url} target="_blank" rel="noreferrer">Open proposed change</a>}
            {finding.status === "proposed" && (
              <div className="row">
                <button className="ghost small" onClick={() => updateFindingRecord(finding.id, { status: "accepted" }).then(refresh)}>Accept</button>
                <button className="ghost danger small" onClick={() => updateFindingRecord(finding.id, { status: "rejected" }).then(refresh)}>Reject</button>
              </div>
            )}
          </article>
        ))}
      </section>
      <section><h3>Themes</h3>
        {!themes.length && <p className="muted small">Themes appear when findings are linked repeatedly.</p>}
        {themes.map((theme) => <article className="knowledge-card" key={theme.id}><strong>{theme.title}</strong><p>{theme.summary}</p><span className="muted small">{theme.occurrence_count} linked findings</span></article>)}
      </section>
      <section><h3>Decisions</h3>
        {!decisions.length && <p className="muted small">No durable decisions recorded yet.</p>}
        {decisions.map((decision) => <article className="knowledge-card" key={decision.id}><strong>{decision.title}</strong><p>{decision.decision}</p><details><summary>Context and rationale</summary><p>{decision.context}</p><p>{decision.rationale}</p></details></article>)}
      </section>
    </div>
  );
}
