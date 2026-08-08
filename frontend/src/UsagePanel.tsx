import { useCallback, useEffect, useState } from "react";
import { fetchUsage, type Agent, type AgentEvent, type UsageSummary } from "./api";

interface Props {
  agents: Agent[];
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

const RANGES = [
  { label: "7d", days: 7 },
  { label: "30d", days: 30 },
  { label: "90d", days: 90 },
];

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatCost(n: number): string {
  if (n === 0) return "$0";
  // Sub-cent totals are common with local models mixed in; don't round them to $0.00.
  if (n < 0.01) return `<$0.01`;
  return `$${n.toFixed(2)}`;
}

export function UsagePanel({ agents, onEvent }: Props) {
  const [days, setDays] = useState(30);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(() => {
    fetchUsage(days)
      .then(setUsage)
      .catch((err) => setError((err as Error).message));
  }, [days]);

  useEffect(refresh, [refresh]);

  // Usage accrues while agents work; follow the server rather than polling.
  useEffect(() => {
    return onEvent((event) => {
      if (event.type === "usage") refresh();
    });
  }, [onEvent, refresh]);

  if (error) return <p className="error">{error}</p>;
  if (!usage) return <p className="muted small">Loading…</p>;

  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const maxCost = Math.max(...usage.byAgent.map((r) => r.cost_usd), 0);
  const maxTokens = Math.max(...usage.byAgent.map((r) => r.input_tokens + r.output_tokens), 1);
  const peakDay = Math.max(...usage.daily.map((d) => d.tokens), 1);

  return (
    <div className="usage">
      <div className="usage-range">
        {RANGES.map((r) => (
          <button
            key={r.days}
            className={`ghost small ${days === r.days ? "active" : ""}`}
            onClick={() => setDays(r.days)}
          >
            {r.label}
          </button>
        ))}
      </div>

      <div className="usage-totals">
        <div className="stat">
          <span className="stat-value">{formatCost(usage.totals.costUsd)}</span>
          <span className="stat-label">spend</span>
        </div>
        <div className="stat">
          <span className="stat-value">
            {formatTokens(usage.totals.inputTokens + usage.totals.outputTokens)}
          </span>
          <span className="stat-label">tokens</span>
        </div>
        <div className="stat">
          <span className="stat-value">{usage.totals.calls}</span>
          <span className="stat-label">calls</span>
        </div>
      </div>

      {usage.totals.calls === 0 && (
        <p className="muted small">No model calls recorded in this window.</p>
      )}

      {usage.daily.length > 1 && (
        <section>
          <h3 className="section-title">Daily tokens</h3>
          <div className="spark">
            {usage.daily.map((d) => (
              <span
                key={d.day}
                className="spark-bar"
                style={{ height: `${Math.max(4, (d.tokens / peakDay) * 100)}%` }}
                title={`${d.day}: ${formatTokens(d.tokens)} tokens · ${formatCost(d.cost_usd)}`}
              />
            ))}
          </div>
        </section>
      )}

      {usage.byAgent.length > 0 && (
        <section>
          <h3 className="section-title">By agent</h3>
          {usage.byAgent.map((row) => {
            const tokens = row.input_tokens + row.output_tokens;
            return (
              <div key={row.agent_id} className="usage-row">
                <div className="usage-row-head">
                  <span>{name(row.agent_id)}</span>
                  <span className="muted small">
                    {formatTokens(tokens)}
                    {maxCost > 0 && ` · ${formatCost(row.cost_usd)}`}
                  </span>
                </div>
                <span className="usage-bar">
                  <span className="usage-fill" style={{ width: `${(tokens / maxTokens) * 100}%` }} />
                </span>
              </div>
            );
          })}
        </section>
      )}

      {usage.byModel.length > 0 && (
        <section>
          <h3 className="section-title">By model</h3>
          <table className="usage-table">
            <tbody>
              {usage.byModel.map((m) => (
                <tr key={`${m.backend}-${m.model}`}>
                  <td>{m.model}</td>
                  <td className="muted">{m.calls}</td>
                  <td className="muted">{formatTokens(m.tokens)}</td>
                  <td>{formatCost(m.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            Local models are free; cloud spend is reported by the backend where available.
          </p>
        </section>
      )}
    </div>
  );
}
