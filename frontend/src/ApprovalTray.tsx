import { useEffect, useState } from "react";
import type { AgentEvent, PendingApproval } from "./api";
import { decideApproval, fetchApprovals } from "./api";

interface ApprovalTrayProps {
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

export function ApprovalTray({ onEvent }: ApprovalTrayProps) {
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);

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

  return (
    <div className="approval-tray">
      {approvals.map((a) => (
        <div key={a.id} className="approval-card">
          <div className="approval-title">
            {a.agent_id} wants to run <code>{a.tool_name}</code>
          </div>
          <div className="approval-args">{a.arguments}</div>
          <div className="approval-buttons">
            <button className="approve" onClick={() => decideApproval(a.id, true)}>
              Approve
            </button>
            <button className="deny" onClick={() => decideApproval(a.id, false)}>
              Deny
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
