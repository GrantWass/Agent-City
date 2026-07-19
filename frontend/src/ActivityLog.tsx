import { useEffect, useRef, useState } from "react";
import type { AgentEvent, AgentRecord } from "./api";

interface Entry {
  id: number;
  time: string;
  text: string;
  kind: "tool" | "talk" | "error" | "approval";
}

interface ActivityLogProps {
  agents: AgentRecord[];
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

const MAX_ENTRIES = 60;
let nextId = 1;

export function ActivityLog({ agents, onEvent }: ActivityLogProps) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [open, setOpen] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);
  const namesRef = useRef(new Map<string, string>());

  useEffect(() => {
    for (const a of agents) namesRef.current.set(a.id, a.name);
  }, [agents]);

  useEffect(() => {
    const name = (id: string) => namesRef.current.get(id) ?? id;
    const push = (text: string, kind: Entry["kind"]) => {
      const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      setEntries((prev) => [...prev.slice(-(MAX_ENTRIES - 1)), { id: nextId++, time, text, kind }]);
    };

    return onEvent((event) => {
      if (event.type === "tool_call") {
        push(
          `${name(event.agentId)} → ${event.tool}${event.detail ? ` (${event.detail})` : ""}`,
          "tool"
        );
      } else if (event.type === "interaction") {
        push(`${name(event.fromId)} 🗣 ${name(event.toId)}`, "talk");
      } else if (event.type === "status" && event.status === "error") {
        push(`${name(event.agentId)} hit an error`, "error");
      } else if (event.type === "approval_requested") {
        push(`${name(event.agentId)} awaiting approval: ${event.toolName}`, "approval");
      }
    });
  }, [onEvent]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [entries]);

  return (
    <div className={`activity-log ${open ? "" : "collapsed"}`}>
      <button className="activity-header" onClick={() => setOpen((o) => !o)}>
        Activity {open ? "▾" : "▸"}
      </button>
      {open && (
        <div className="activity-list" ref={listRef}>
          {entries.length === 0 && <div className="activity-empty">Quiet in town…</div>}
          {entries.map((e) => (
            <div key={e.id} className={`activity-entry activity-${e.kind}`}>
              <span className="activity-time">{e.time}</span>
              {e.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
