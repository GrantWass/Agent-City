import { useEffect, useState } from "react";
import {
  BACKEND_MODELS,
  deleteAgent,
  fetchBackends,
  fetchCapabilities,
  updateAgent,
  type Agent,
  type McpServerSpec,
} from "./api";

interface Props {
  agent: Agent | null;
  agents: Agent[];
  onSaved: () => void;
  onDeleted: () => void;
}

const CAPABILITY_HELP: Record<string, string> = {
  todos: "Can read and write the shared todo list",
  toolsmith: "Can build and attach MCP tools to other agents",
  directives: "Honors REGISTER_TOOL:/TODO: lines in claude-code replies",
};

export function AgentConfigPanel({ agent, agents, onSaved, onDeleted }: Props) {
  const [draft, setDraft] = useState<Agent | null>(agent);
  const [backends, setBackends] = useState<string[]>([]);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedAt, setSavedAt] = useState(0);

  useEffect(() => {
    fetchBackends().then(setBackends).catch(console.error);
    fetchCapabilities().then(setCapabilities).catch(console.error);
  }, []);

  // Reset the form whenever a different agent is selected. Comparing by id (not
  // object identity) keeps in-progress edits alive across roster refreshes.
  useEffect(() => {
    setDraft(agent);
    setError("");
  }, [agent?.id]);

  if (!agent || !draft) return <p className="muted">Select an agent to configure it.</p>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(agent);

  function set<K extends keyof Agent>(key: K, value: Agent[K]) {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  }

  function toggleCapability(cap: string) {
    if (!draft) return;
    const has = draft.capabilities.includes(cap);
    set(
      "capabilities",
      has ? draft.capabilities.filter((c) => c !== cap) : [...draft.capabilities, cap]
    );
  }

  function updateServer(index: number, patch: Partial<McpServerSpec>) {
    if (!draft) return;
    const next = draft.mcpServerSpecs.map((s, i) =>
      i === index ? ({ ...s, ...patch } as McpServerSpec) : s
    );
    set("mcpServerSpecs", next);
  }

  function addServer() {
    if (!draft) return;
    set("mcpServerSpecs", [
      ...draft.mcpServerSpecs,
      { id: `server-${draft.mcpServerSpecs.length + 1}`, kind: "node", script: "" },
    ]);
  }

  async function handleSave() {
    if (!draft) return;
    setSaving(true);
    setError("");
    try {
      await updateAgent(draft.id, {
        name: draft.name,
        role: draft.role,
        systemPrompt: draft.systemPrompt,
        modelBackend: draft.modelBackend,
        model: draft.model,
        workspaceDir: draft.workspaceDir,
        mcpServerSpecs: draft.mcpServerSpecs,
        capabilities: draft.capabilities,
        enabled: draft.enabled,
      });
      onSaved();
      setSavedAt(Date.now());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!draft) return;
    if (!window.confirm(`Delete ${draft.name}? Its conversations and history go too.`)) return;
    try {
      await deleteAgent(draft.id);
      onDeleted();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const modelOptions = BACKEND_MODELS[draft.modelBackend] ?? [];

  return (
    <div className="config">
      <label>
        Name
        <input value={draft.name} onChange={(e) => set("name", e.target.value)} />
      </label>

      <label>
        Role
        <input
          value={draft.role}
          onChange={(e) => set("role", e.target.value)}
          placeholder="Shown to other agents in ask_agent"
        />
      </label>

      <label>
        System prompt
        <textarea
          rows={10}
          value={draft.systemPrompt}
          onChange={(e) => set("systemPrompt", e.target.value)}
        />
      </label>

      <div className="row">
        <label className="grow">
          Backend
          <select value={draft.modelBackend} onChange={(e) => set("modelBackend", e.target.value)}>
            {backends.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </select>
        </label>
        <label className="grow">
          Model
          <input
            list={`models-${draft.id}`}
            value={draft.model}
            onChange={(e) => set("model", e.target.value)}
          />
          <datalist id={`models-${draft.id}`}>
            {modelOptions.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
      </div>

      <label>
        Workspace directory
        <input
          value={draft.workspaceDir ?? ""}
          onChange={(e) => set("workspaceDir", e.target.value || null)}
          placeholder="Blank = private sandbox (claude-code only)"
        />
      </label>

      <fieldset>
        <legend>Capabilities</legend>
        {capabilities.map((cap) => (
          <label key={cap} className="check" title={CAPABILITY_HELP[cap]}>
            <input
              type="checkbox"
              checked={draft.capabilities.includes(cap)}
              onChange={() => toggleCapability(cap)}
            />
            <span>
              {cap}
              <small>{CAPABILITY_HELP[cap]}</small>
            </span>
          </label>
        ))}
      </fieldset>

      <fieldset>
        <legend>MCP servers</legend>
        {draft.mcpServerSpecs.length === 0 && <p className="muted small">None attached.</p>}
        {draft.mcpServerSpecs.map((spec, i) => (
          <div key={i} className="server-row">
            <div className="row">
              <input
                className="grow"
                value={spec.id}
                onChange={(e) => updateServer(i, { id: e.target.value })}
                placeholder="id"
              />
              <select
                value={spec.kind}
                onChange={(e) => updateServer(i, { kind: e.target.value } as Partial<McpServerSpec>)}
              >
                <option value="node">node</option>
                <option value="filesystem">filesystem</option>
                <option value="command">command</option>
              </select>
              <button
                className="ghost danger"
                onClick={() =>
                  set(
                    "mcpServerSpecs",
                    draft.mcpServerSpecs.filter((_, j) => j !== i)
                  )
                }
                title="Remove"
              >
                ×
              </button>
            </div>
            {spec.kind === "node" && (
              <input
                value={spec.script}
                onChange={(e) => updateServer(i, { script: e.target.value })}
                placeholder="Absolute path to the .js server"
              />
            )}
            {spec.kind === "filesystem" && (
              <input
                value={spec.dir}
                onChange={(e) => updateServer(i, { dir: e.target.value })}
                placeholder="Directory the agent may read/write"
              />
            )}
            {spec.kind === "command" && (
              <div className="row">
                <input
                  className="grow"
                  value={spec.command}
                  onChange={(e) => updateServer(i, { command: e.target.value })}
                  placeholder="command"
                />
                <input
                  className="grow"
                  value={(spec.args ?? []).join(" ")}
                  onChange={(e) =>
                    updateServer(i, { args: e.target.value.split(/\s+/).filter(Boolean) })
                  }
                  placeholder="args"
                />
              </div>
            )}
          </div>
        ))}
        <button className="ghost" onClick={addServer}>
          + Add server
        </button>
      </fieldset>

      <label className="check">
        <input
          type="checkbox"
          checked={draft.enabled}
          onChange={(e) => set("enabled", e.target.checked)}
        />
        <span>
          Enabled
          <small>Disabled agents are hidden from ask_agent and skip their routines</small>
        </span>
      </label>

      {error && <p className="error">{error}</p>}

      <div className="row config-actions">
        <button onClick={handleSave} disabled={saving || !dirty}>
          {saving ? "Saving…" : dirty ? "Save changes" : savedAt ? "Saved" : "No changes"}
        </button>
        <button className="ghost danger" onClick={handleDelete} disabled={agents.length <= 1}>
          Delete agent
        </button>
      </div>
    </div>
  );
}
