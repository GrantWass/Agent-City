import { useState } from "react";
import { createAgent, fetchToolServers, restoreDefaultAgents, type Agent } from "./api";

interface Props {
  agents: Agent[];
  selectedId: string | null;
  unread: Record<string, number>;
  currentTool: Record<string, string>;
  connected: boolean;
  onSelect: (agentId: string) => void;
  onRosterChange: () => void;
}

const UNGROUPED = "Ungrouped";
const COLLAPSE_KEY = "sidebar-collapsed-categories";

function loadCollapsed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "[]"));
  } catch {
    return new Set();
  }
}

/** Groups agents by category, preserving roster order and sinking Ungrouped last. */
function groupByCategory(agents: Agent[]): [string, Agent[]][] {
  const groups = new Map<string, Agent[]>();
  for (const agent of agents) {
    const key = agent.category.trim() || UNGROUPED;
    const list = groups.get(key);
    if (list) list.push(agent);
    else groups.set(key, [agent]);
  }
  return [...groups.entries()].sort(([a], [b]) => {
    if (a === UNGROUPED) return 1;
    if (b === UNGROUPED) return -1;
    return a.localeCompare(b);
  });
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
  const [newCategory, setNewCategory] = useState("");
  const [error, setError] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);

  const groups = groupByCategory(agents);
  const categories = [...new Set(agents.map((a) => a.category).filter(Boolean))];

  function toggleGroup(category: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...next]));
      return next;
    });
  }

  async function handleAdd(e: React.FormEvent) {
    e.preventDefault();
    const id = newId.trim().toLowerCase().replace(/\s+/g, "-");
    if (!id) return;
    try {
      // Start with web access and todo visibility; an agent with no tools at all
      // can only chat, which is rarely what someone wants on creation.
      const web = (await fetchToolServers().catch(() => [])).find((o) => o.id === "web");
      const agent = await createAgent({
        id,
        name: newId.trim(),
        role: "New agent",
        systemPrompt: "You are a helpful assistant.",
        modelBackend: "ollama",
        model: "qwen3:8b",
        category: newCategory.trim(),
        capabilities: ["todos"],
        mcpServerSpecs: web ? [web.spec] : [],
      });
      setNewId("");
      setNewCategory("");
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

        {groups.map(([category, members]) => {
          const isCollapsed = collapsed.has(category);
          const working = members.filter((a) => a.status === "working").length;
          const groupUnread = members.reduce((n, a) => n + (unread[a.id] ?? 0), 0);

          return (
            <section key={category} className="agent-group">
              {/* Groups only earn a header when there's more than one. */}
              {groups.length > 1 && (
                <button
                  className="group-header"
                  onClick={() => toggleGroup(category)}
                  title={isCollapsed ? "Expand" : "Collapse"}
                >
                  <span className={`caret ${isCollapsed ? "closed" : ""}`}>▾</span>
                  <span className="group-name">{category}</span>
                  <span className="group-meta">
                    {working > 0 && <span className="group-working" title={`${working} working`} />}
                    {isCollapsed && groupUnread > 0 && (
                      <span className="unread-badge">{groupUnread}</span>
                    )}
                    <span className="muted small">{members.length}</span>
                  </span>
                </button>
              )}

              {!isCollapsed &&
                members.map((agent) => (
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
            </section>
          );
        })}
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
            <input
              list="sidebar-categories"
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              placeholder="Category (optional)"
            />
            <datalist id="sidebar-categories">
              {categories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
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
