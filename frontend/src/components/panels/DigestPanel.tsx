import { useCallback, useEffect, useState } from "react";
import { fetchDigest, type Agent, type Digest } from "../../api";
import { useEventRefresh, type EventSubscriber } from "../../hooks/useEventRefresh";

interface Props {
  agents: Agent[];
  onEvent: EventSubscriber;
}

const RANGES = [
  { label: "12h", hours: 12 },
  { label: "24h", hours: 24 },
  { label: "7d", hours: 24 * 7 },
];

function formatCost(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return "<$0.01";
  return `$${n.toFixed(2)}`;
}

/** SQLite hands back UTC without a zone marker; say so before parsing. */
function timeOf(stamp: string | null): string {
  if (!stamp) return "";
  const iso = stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return stamp;
  return date.toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function DigestPanel({ agents, onEvent }: Props) {
  const [hours, setHours] = useState(24);
  const [digest, setDigest] = useState<Digest | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    fetchDigest(hours)
      .then((d) => {
        setDigest(d);
        setError("");
      })
      .catch((err) => setError((err as Error).message));
  }, [hours]);

  useEffect(refresh, [refresh]);

  useEventRefresh(onEvent, refresh, "routines", "todos", "usage");

  if (error) return <p className="error">{error}</p>;
  if (!digest) return <p className="muted small">Loading…</p>;

  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  return (
    <div className="digest">
      <div className="usage-range">
        {RANGES.map((r) => (
          <button
            key={r.hours}
            className={`ghost small ${hours === r.hours ? "active" : ""}`}
            onClick={() => setHours(r.hours)}
          >
            {r.label}
          </button>
        ))}
      </div>

      {digest.quiet ? (
        <p className="muted small">Nothing ran in this window.</p>
      ) : (
        <div className="usage-totals">
          <div className="stat">
            <span className="stat-value">{digest.tasks.done}</span>
            <span className="stat-label">done</span>
          </div>
          <div className="stat">
            <span className={`stat-value ${digest.tasks.failed ? "danger" : ""}`}>
              {digest.tasks.failed}
            </span>
            <span className="stat-label">failed</span>
          </div>
          <div className="stat">
            <span className="stat-value">{formatCost(digest.cost.costUsd)}</span>
            <span className="stat-label">spend</span>
          </div>
        </div>
      )}

      {digest.routines.length > 0 && (
        <section>
          <h3 className="section-title">Routines</h3>
          {digest.routines.map((r) => (
            <div key={r.id} className="digest-item">
              <div className="digest-head">
                <span className={`run-dot run-${r.last_status ?? "unknown"}`} />
                <span className="digest-title">{r.title}</span>
                <span className="muted small">{timeOf(r.last_run_at)}</span>
              </div>
              <p className="digest-body">{r.last_result || "No output recorded."}</p>
              <span className="muted small">{name(r.agent_id)}</span>
            </div>
          ))}
        </section>
      )}

      {digest.failures.length > 0 && (
        <section>
          <h3 className="section-title">Failures</h3>
          {digest.failures.map((f) => (
            <div key={f.id} className="digest-item">
              <div className="digest-head">
                <span className="digest-title">{name(f.agent_id)}</span>
                <span className="muted small">{timeOf(f.created_at)}</span>
              </div>
              <p className="digest-body clamp">{f.text}</p>
              <p className="error small">{f.error}</p>
            </div>
          ))}
        </section>
      )}

      {digest.blocked.length > 0 && (
        <section>
          <h3 className="section-title">Blocked on approval</h3>
          {digest.blocked.map((b) => (
            <div key={b.id} className="digest-item">
              <div className="digest-head">
                <span className="digest-title">{b.tool_name}</span>
                <span className="muted small">{timeOf(b.created_at)}</span>
              </div>
              <p className="digest-body">
                {b.reason || "Waiting for approval"} — {name(b.agent_id)}
              </p>
              <span className={`tag ${b.status === "denied" ? "danger" : ""}`}>
                {b.status === "timed_out"
                  ? "expired unanswered"
                  : b.status === "denied"
                    ? "you denied it"
                    : "still waiting"}
              </span>
            </div>
          ))}
        </section>
      )}

      {digest.prs.length > 0 && (
        <section>
          <h3 className="section-title">Open pull requests</h3>
          {digest.prs.map((pr) => (
            <div key={`${pr.repo}-${pr.number}`} className="digest-line">
              <span className="digest-mark">{pr.is_draft ? "◌" : "#"}</span>
              <span>
                <a href={pr.url} target="_blank" rel="noreferrer">
                  {pr.repo}#{pr.number}
                </a>{" "}
                {pr.title}
                {pr.review_decision && pr.review_decision !== "REVIEW_REQUIRED" && (
                  <span className="muted small"> · {pr.review_decision.toLowerCase().replace(/_/g, " ")}</span>
                )}
              </span>
            </div>
          ))}
        </section>
      )}

      {(digest.todos.added.length > 0 || digest.todos.completed.length > 0) && (
        <section>
          <h3 className="section-title">Backlog</h3>
          {digest.todos.completed.map((t) => (
            <div key={`done-${t.id}`} className="digest-line">
              <span className="digest-mark done">✓</span>
              <span>{t.text}</span>
            </div>
          ))}
          {digest.todos.added.map((t) => (
            <div key={`new-${t.id}`} className="digest-line">
              <span className="digest-mark">+</span>
              <span>{t.text}</span>
              {t.assigned_agent_id && (
                <span className="muted small">@{name(t.assigned_agent_id)}</span>
              )}
            </div>
          ))}
          <p className="muted small">{digest.todos.openCount} still open.</p>
        </section>
      )}
    </div>
  );
}
