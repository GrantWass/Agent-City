import { useState } from "react";
import { createAgent, restoreDefaultAgents, type Agent } from "./api";

interface Props {
  agents: Agent[];
  selectedId: string | null;
  unread: Record<string, number>;
  currentTool: Record<string, string>;
  connected: boolean;
  onSelect: (agentId: string) => void;
  onRosterChange: () => void;
}

export function AgentSidebar({
  agents,
  selectedId,
  unread,
  currentTool,
  connected,
  onSelect,
  onRosterChange,
}: Props) {
  const [adding, setAdding] = useState(false);
  const [newId, setNewId] = useState("");
  const [error, setError] = useState("");

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const id = newId.trim().toLowerCase().replace(/\s+/g, "-");
    if (!id) return;
    try {
      const agent = await createAgent({
        id,
        name: newId.trim(),
        role: "New agent",
        systemPrompt: "You are a helpful assistant.",
        modelBackend: "ollama",
        model: "qwen3:8b",
      });
      setNewId("");
      setAdding(false);
      setError("");
      onRosterChange();
      onSelect(agent.id);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <aside className="sidebar">
      <header className="sidebar-header">
        <h1>Agents</h1>
        <span
          className={`conn-dot ${connected ? "on" : "off"}`}
          title={connected ? "Connected to orchestrator" : "Disconnected — retrying"}
        />
      </header>

      <div className="agent-list">
        {agents.length === 0 && <p className="muted small">No agents yet. Add one below.</p>}
        {agents.map((agent) => (
          <button
            key={agent.id}
            className={`agent-row ${agent.id === selectedId ? "selected" : ""} ${
              agent.enabled ? "" : "disabled"
            }`}
            onClick={() => onSelect(agent.id)}
          >
            <span className={`status-dot status-${agent.status}`} />
            <span className="agent-row-text">
              <span className="agent-row-name">
                {agent.name}
                {!agent.enabled && <span className="tag">off</span>}
              </span>
              <span className="agent-row-sub">
                {currentTool[agent.id] ? `⚙ ${currentTool[agent.id]}` : agent.role || agent.id}
              </span>
            </span>
            {(unread[agent.id] ?? 0) > 0 && (
              <span className="unread-badge">{unread[agent.id]}</span>
            )}
          </button>
        ))}
      </div>

      <footer className="sidebar-footer">
        {adding ? (
          <form onSubmit={handleAdd} className="add-agent-form">
            <input
              autoFocus
              value={newId}
              onChange={(e) => setNewId(e.target.value)}
              placeholder="Agent name"
            />
            {error && <p className="error small">{error}</p>}
            <div className="row">
              <button type="submit" disabled={!newId.trim()}>
                Create
              </button>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setAdding(false);
                  setError("");
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="sidebar-actions">
            <button className="ghost full" onClick={() => setAdding(true)}>
              + New agent
            </button>
            <button
              className="ghost full small"
              title="Recreate any of the shipped default agents you've deleted"
              onClick={async () => {
                const { restored } = await restoreDefaultAgents();
                onRosterChange();
                if (!restored.length) window.alert("All default agents are already present.");
              }}
            >
              Restore defaults
            </button>
          </div>
        )}
      </footer>
    </aside>
  );
}
