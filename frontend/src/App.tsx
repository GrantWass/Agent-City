import { useEffect, useRef, useState } from "react";
import { ActivityLog } from "./ActivityLog";
import { ApprovalTray } from "./ApprovalTray";
import { CityScene } from "./scene/CityScene";
import { TaskPanel } from "./TaskPanel";
import { useAgents } from "./useAgents";
import "./App.css";

function App() {
  const { agents, onEvent, wsEpoch } = useAgents();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [currentTool, setCurrentTool] = useState<Record<string, string>>({});
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;

  useEffect(() => {
    return onEvent((event) => {
      // A reply from an agent whose panel isn't open counts as unread.
      if (
        event.type === "message" &&
        event.role === "assistant" &&
        event.content &&
        event.agentId !== selectedRef.current
      ) {
        setUnread((prev) => ({ ...prev, [event.agentId]: (prev[event.agentId] ?? 0) + 1 }));
      }
      // Track what tool each agent is currently using, cleared when it stops working.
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

  return (
    <div id="root-app">
      <CityScene
        agents={agents}
        selectedId={selectedId}
        unread={unread}
        currentTool={currentTool}
        onSelect={handleSelect}
        onEvent={onEvent}
      />
      <TaskPanel
        agents={agents}
        selectedId={selectedId}
        unread={unread}
        wsEpoch={wsEpoch}
        onSelect={handleSelect}
        onEvent={onEvent}
      />
      <ActivityLog agents={agents} onEvent={onEvent} />
      <ApprovalTray onEvent={onEvent} />
    </div>
  );
}

export default App;
