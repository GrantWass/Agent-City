import { useEffect, useState } from "react";
import {
  addAutoApprove,
  decideApproval,
  fetchApprovals,
  type Agent,
  type AgentEvent,
  type PendingApproval,
} from "../api";

interface Props {
  agents: Agent[];
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
  onRosterChange: () => void;
}

function age(createdAt: string): string {
  const created = new Date(createdAt.includes("T") ? createdAt : `${createdAt}Z`);
  const seconds = Math.floor((Date.now() - created.getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

export function ApprovalTray({ agents, onEvent, onRosterChange }: Props) {
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [error, setError] = useState("");

  // Approve this call and stop asking about this tool for this agent.
  async function alwaysAllow(a: PendingApproval) {
    try {
      await addAutoApprove(a.agent_id, a.tool_name, a.id);
      setApprovals((prev) => prev.filter((x) => x.id !== a.id));
      onRosterChange();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  useEffect(() => {
    fetchApprovals().then(setApprovals).catch(console.error);

    return onEvent((event) => {
      if (event.type === "approval_requested") {
        setApprovals((prev) => [
          ...prev,
          {
            id: event.id,
            agent_id: event.agentId,
            tool_name: event.toolName,
            arguments: JSON.stringify(event.arguments),
            reason: event.reason ?? "",
            status: "pending",
            created_at: new Date().toISOString(),
          },
        ]);
      }
      if (event.type === "approval_decided") {
        setApprovals((prev) => prev.filter((a) => a.id !== event.id));
      }
    });
  }, [onEvent]);

  if (approvals.length === 0) return null;

  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;

  return (
    <div className="approval-tray">
      {error && <p className="error">{error}</p>}
      {approvals.map((a) => {
        let args: string;
        try {
          args = Object.entries(JSON.parse(a.arguments))
            .slice(0, 2)
            .map(([k, v]) => `${k}: ${String(v).slice(0, 40)}`)
            .join(" · ");
        } catch {
          args = a.arguments.slice(0, 80);
        }

        return (
          <div key={a.id} className="approval-card">
            <div className="approval-head">
              <strong>{name(a.agent_id)}</strong>
              <code>{a.tool_name}</code>
              <span className="muted small">{age(a.created_at)}</span>
            </div>
            {a.reason && <div className="approval-reason">{a.reason}</div>}
            {args && <div className="approval-args">{args}</div>}
            <div className="row">
              <button onClick={() => decideApproval(a.id, true)}>Approve</button>
              <button className="ghost danger" onClick={() => decideApproval(a.id, false)}>
                Deny
              </button>
              <button
                className="ghost small"
                onClick={() => alwaysAllow(a)}
                title={`Stop asking about ${a.tool_name} for this agent`}
              >
                Always allow
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
