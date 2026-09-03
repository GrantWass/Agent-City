import { useEffect, useRef, useState } from "react";
import { AgentSidebar } from "./components/AgentSidebar";
import { ApprovalTray } from "./components/ApprovalTray";
import { ConversationView } from "./components/ConversationView";
import { ActivityLog } from "./components/panels/ActivityLog";
import { AgentConfigPanel } from "./components/panels/AgentConfigPanel";
import { ControlPanel } from "./components/panels/ControlPanel";
import { DigestPanel } from "./components/panels/DigestPanel";
import { JobsPanel } from "./components/panels/JobsPanel";
import { KnowledgePanel } from "./components/panels/KnowledgePanel";
import { RoutinePanel } from "./components/panels/RoutinePanel";
import { TodoPanel } from "./components/panels/TodoPanel";
import { UsagePanel } from "./components/panels/UsagePanel";
import { useAgents } from "./hooks/useAgents";
import "./App.css";

type Tab = "digest" | "jobs" | "control" | "config" | "todos" | "knowledge" | "routines" | "usage" | "activity";

const TABS: { id: Tab; label: string }[] = [
  { id: "digest", label: "Digest" },
  { id: "jobs", label: "Jobs" },
  { id: "control", label: "Control" },
  { id: "config", label: "Config" },
  { id: "todos", label: "Todos" },
  { id: "knowledge", label: "Knowledge" },
  { id: "routines", label: "Routines" },
  { id: "usage", label: "Usage" },
  { id: "activity", label: "Activity" },
];

function App() {
  const { agents, onEvent, wsEpoch, connected, refresh } = useAgents();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Opens on the digest: the first question each morning is what happened overnight.
  const [tab, setTab] = useState<Tab>("digest");
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [currentTool, setCurrentTool] = useState<Record<string, string>>({});
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  // Select the first agent once the roster arrives, so the app is never blank.
  useEffect(() => {
    if (!selectedId && agents.length) setSelectedId(agents[0].id);
  }, [agents, selectedId]);

  useEffect(() => {
    return onEvent((event) => {
      // A reply from an agent whose thread isn't open counts as unread.
      if (
        event.type === "message" &&
        event.role === "assistant" &&
        event.content &&
        event.agentId !== selectedRef.current
      ) {
        setUnread((prev) => ({ ...prev, [event.agentId]: (prev[event.agentId] ?? 0) + 1 }));
      }
      // Track what tool each agent is running, cleared when it stops working.
      if (event.type === "tool_call") {
        setCurrentTool((prev) => ({ ...prev, [event.agentId]: event.tool }));
      }
      if (event.type === "status" && event.status !== "working") {
        setCurrentTool((prev) => {
          if (!prev[event.agentId]) return prev;
          const next = { ...prev };
          delete next[event.agentId];
          return next;
        });
      }
    });
  }, [onEvent]);

  function handleSelect(agentId: string) {
    setSelectedId(agentId);
    setUnread((prev) => {
      if (!prev[agentId]) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
  }

  const selected = agents.find((a) => a.id === selectedId) ?? null;

  return (
    <div className="app">
      <AgentSidebar
        agents={agents}
        selectedId={selectedId}
        unread={unread}
        currentTool={currentTool}
        connected={connected}
        onSelect={handleSelect}
        onRosterChange={refresh}
      />

      <ConversationView
        agent={selected}
        wsEpoch={wsEpoch}
        onEvent={onEvent}
      />

      <aside className="rail">
        <nav className="rail-tabs">
          {TABS.map((t) => (
            <button
              key={t.id}
              className={`rail-tab ${tab === t.id ? "active" : ""}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
        <div className="rail-body">
          {tab === "config" && (
            <AgentConfigPanel agent={selected} agents={agents} onSaved={refresh} onDeleted={() => {
              setSelectedId(null);
              refresh();
            }} />
          )}
          {tab === "digest" && <DigestPanel agents={agents} onEvent={onEvent} />}
          {tab === "control" && <ControlPanel onEvent={onEvent} />}
          {tab === "jobs" && <JobsPanel agents={agents} onEvent={onEvent} />}
          {tab === "todos" && <TodoPanel agents={agents} onEvent={onEvent} />}
          {tab === "knowledge" && <KnowledgePanel onEvent={onEvent} />}
          {tab === "routines" && <RoutinePanel agents={agents} onEvent={onEvent} />}
          {tab === "usage" && <UsagePanel agents={agents} onEvent={onEvent} />}
          {tab === "activity" && <ActivityLog agents={agents} onEvent={onEvent} />}
        </div>
      </aside>

      <ApprovalTray agents={agents} onEvent={onEvent} onRosterChange={refresh} />
    </div>
  );
}

export default App;
