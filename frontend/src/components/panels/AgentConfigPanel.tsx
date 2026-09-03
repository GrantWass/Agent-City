import { useEffect, useRef, useState } from "react";
import {
  deleteAgent,
  fetchCapabilities,
  fetchCategories,
  fetchDefaultAgentIds,
  fetchModels,
  fetchToolServers,
  resetAgentPrompt,
  testMcpServer,
  testPath,
  updateAgent,
  type Agent,
  type McpServerSpec,
  type ModelChoice,
  type ToolServerOption,
  type PathCheck,
  type ServerCheck,
} from "../../api";

interface Props {
  agent: Agent | null;
  agents: Agent[];
  onSaved: () => void;
  onDeleted: () => void;
}

const BUILT_IN_TOOLS: Record<string, { label: string; help: string }> = {
  todos: { label: "Read & add todos", help: "See the shared list and put items on it" },
  "todos-owner": {
    label: "Manage todos",
    help: "Complete and assign items — best kept on a single agent",
  },
  toolsmith: { label: "Build new tools", help: "Write tool servers and attach them to other agents" },
  actions: {
    label: "Apply structured actions",
    help: "Validate and apply proposed todos and tool registrations from structured results",
  },
  unattended: {
    label: "Run unattended (opens a PR)",
    help: "Skips permission prompts so scheduled runs don't stall — work happens in a throwaway git worktree and lands on a branch, never your checkout",
  },
};

type Check = { state: "idle" | "testing" | "done"; ok?: boolean; message?: string };

export function AgentConfigPanel({ agent, agents, onSaved, onDeleted }: Props) {
  const [draft, setDraft] = useState<Agent | null>(agent);
  // The reset effect keys on the selected id only; the ref carries the latest
  // roster entry so a refresh doesn't clobber in-progress edits.
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const [models, setModels] = useState<ModelChoice[]>([]);
  const [toolServers, setToolServers] = useState<ToolServerOption[]>([]);
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [defaultIds, setDefaultIds] = useState<string[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [serverChecks, setServerChecks] = useState<Record<number, Check>>({});
  const [workspaceCheck, setWorkspaceCheck] = useState<Check>({ state: "idle" });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [savedAt, setSavedAt] = useState(0);

  useEffect(() => {
    fetchModels().then(setModels).catch(console.error);
    fetchToolServers().then(setToolServers).catch(console.error);
    fetchCapabilities().then(setCapabilities).catch(console.error);
    fetchDefaultAgentIds().then(setDefaultIds).catch(console.error);
  }, []);

  // Refresh suggestions when the roster changes, so a new category shows up.
  useEffect(() => {
    fetchCategories().then(setCategories).catch(console.error);
  }, [agents]);

  // Reset the form whenever a different agent is selected. Comparing by id (not
  // object identity) keeps in-progress edits alive across roster refreshes.
  useEffect(() => {
    setDraft(agentRef.current);
    setError("");
    setServerChecks({});
    setWorkspaceCheck({ state: "idle" });
  }, [agent?.id]);

  if (!agent || !draft) return <p className="muted">Select an agent to configure it.</p>;

  const dirty = JSON.stringify(draft) !== JSON.stringify(agent);
  const hasDefault = defaultIds.includes(draft.id);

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
    set(
      "mcpServerSpecs",
      draft.mcpServerSpecs.map((s, i) => (i === index ? ({ ...s, ...patch } as McpServerSpec) : s))
    );
    // The spec changed, so any previous verdict is stale.
    setServerChecks((prev) => ({ ...prev, [index]: { state: "idle" } }));
  }

  function addServer(optionId: string) {
    if (!draft || !optionId) return;
    const option = toolServers.find((o) => o.id === optionId);
    if (!option) return;
    // Keep ids unique if the same server is attached twice.
    let spec = { ...option.spec };
    let n = 2;
    while (draft.mcpServerSpecs.some((s) => s.id === spec.id)) {
      spec = { ...option.spec, id: `${option.spec.id}-${n++}` };
    }
    set("mcpServerSpecs", [...draft.mcpServerSpecs, spec]);
  }

  /** Servers picked from the list render as a name, not an editable path. */
  function labelFor(spec: McpServerSpec): ToolServerOption | undefined {
    return toolServers.find(
      (o) =>
        o.spec.kind === spec.kind &&
        ("script" in o.spec && "script" in spec
          ? o.spec.script === spec.script
          : o.spec.kind === "browser")
    );
  }

  async function runServerTest(index: number) {
    if (!draft) return;
    setServerChecks((prev) => ({ ...prev, [index]: { state: "testing" } }));
    try {
      const result: ServerCheck = await testMcpServer(draft.mcpServerSpecs[index]);
      setServerChecks((prev) => ({
        ...prev,
        [index]: { state: "done", ok: result.ok, message: result.message },
      }));
    } catch (err) {
      setServerChecks((prev) => ({
        ...prev,
        [index]: { state: "done", ok: false, message: (err as Error).message },
      }));
    }
  }

  async function runWorkspaceTest() {
    if (!draft?.workspaceDir) return;
    setWorkspaceCheck({ state: "testing" });
    try {
      const result: PathCheck = await testPath(draft.workspaceDir, "dir");
      setWorkspaceCheck({ state: "done", ok: result.ok, message: result.message });
    } catch (err) {
      setWorkspaceCheck({ state: "done", ok: false, message: (err as Error).message });
    }
  }

  async function handleSave() {
    if (!draft) return;
    setSaving(true);
    setError("");
    setWarnings([]);
    try {
      const saved = await updateAgent(draft.id, {
        name: draft.name,
        role: draft.role,
        systemPrompt: draft.systemPrompt,
        modelBackend: draft.modelBackend,
        model: draft.model,
        workspaceDir: draft.workspaceDir,
        mcpServerSpecs: draft.mcpServerSpecs,
        capabilities: draft.capabilities,
        autoApprove: draft.autoApprove,
        category: draft.category,
        enabled: draft.enabled,
      });
      onSaved();
      setSavedAt(Date.now());
      if (saved.promptWarnings?.length) {
        setWarnings(saved.promptWarnings);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function handleResetPrompt() {
    if (!draft) return;
    if (!window.confirm("Restore the shipped system prompt and role for this agent?")) return;
    try {
      const restored = await resetAgentPrompt(draft.id);
      setDraft(restored);
      onSaved();
    } catch (err) {
      setError((err as Error).message);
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

  const currentModelId = `${draft.modelBackend}::${draft.model}`;
  const modelGroups = [...new Map(models.map((m) => [m.group, [] as ModelChoice[]])).entries()].map(
    ([group]) => [group, models.filter((m) => m.group === group)] as const
  );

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
        Category
        <input
          list="config-categories"
          value={draft.category}
          onChange={(e) => set("category", e.target.value)}
          placeholder="Groups this agent in the sidebar"
        />
        <datalist id="config-categories">
          {categories.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </label>

      <div className="field">
        <div className="label-row">
          <label htmlFor={`prompt-${draft.id}`}>System prompt</label>
          {hasDefault && (
            <button className="ghost small" onClick={handleResetPrompt} type="button">
              Reset to default
            </button>
          )}
        </div>
        <textarea
          id={`prompt-${draft.id}`}
          rows={10}
          value={draft.systemPrompt}
          onChange={(e) => set("systemPrompt", e.target.value)}
        />
      </div>

      <label>
        Model
        <select
          value={currentModelId}
          onChange={(e) => {
            const choice = models.find((m) => m.id === e.target.value);
            if (!choice) return;
            setDraft((prev) =>
              prev ? { ...prev, modelBackend: choice.backend, model: choice.model } : prev
            );
          }}
        >
          {/* An agent may point at a model that is no longer installed; keep it
              selectable rather than silently snapping to something else. */}
          {!models.some((m) => m.id === currentModelId) && (
            <option value={currentModelId}>{draft.model || draft.modelBackend} (not available)</option>
          )}
          {modelGroups.map(([group, choices]) => (
            <optgroup key={group} label={group}>
              {choices.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                  {m.detail ? ` — ${m.detail}` : ""}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>

      <div className="field">
        <div className="label-row">
          <label htmlFor={`workspace-${draft.id}`}>Workspace directory</label>
          {draft.workspaceDir && (
            <button className="ghost small" onClick={runWorkspaceTest} type="button">
              {workspaceCheck.state === "testing" ? "Checking…" : "Check"}
            </button>
          )}
        </div>
        <input
          id={`workspace-${draft.id}`}
          value={draft.workspaceDir ?? ""}
          onChange={(e) => {
            set("workspaceDir", e.target.value || null);
            setWorkspaceCheck({ state: "idle" });
          }}
          placeholder="Blank = a private sandbox for this agent"
        />
        <small className="muted">
          Gives the agent read and write access to this directory. Writes still ask
          for approval.
        </small>
        {workspaceCheck.state === "done" && (
          <span className={`check-result ${workspaceCheck.ok ? "ok" : "bad"}`}>
            {workspaceCheck.ok ? "✓" : "✕"} {workspaceCheck.message}
          </span>
        )}
      </div>

      <fieldset>
        <legend>Tools</legend>
        {capabilities.map((cap) => {
          const meta = BUILT_IN_TOOLS[cap] ?? { label: cap, help: "" };
          return (
            <label key={cap} className="check">
              <input
                type="checkbox"
                checked={draft.capabilities.includes(cap)}
                onChange={() => toggleCapability(cap)}
              />
              <span>
                {meta.label}
                <small>{meta.help}</small>
              </span>
            </label>
          );
        })}

        <div className="tools-divider">
          Connected tools
          <small>External tool servers this agent can call</small>
        </div>

        {draft.mcpServerSpecs.length === 0 && <p className="muted small">None connected.</p>}
        {draft.mcpServerSpecs.map((spec, i) => {
          const check = serverChecks[i] ?? { state: "idle" };
          const known = labelFor(spec);
          return (
            <div key={i} className="server-row">
              <div className="row">
                <span className="server-name grow">
                  {known?.label ?? spec.id}
                  {known && <small>{known.description}</small>}
                </span>
                <button
                  className="ghost danger"
                  type="button"
                  onClick={() => {
                    set(
                      "mcpServerSpecs",
                      draft.mcpServerSpecs.filter((_, j) => j !== i)
                    );
                    setServerChecks({});
                  }}
                  title="Remove"
                >
                  ×
                </button>
              </div>

              {/* Only servers that aren't from the pick-list need fields. */}
              {!known && spec.kind === "node" && (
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
                  placeholder="Directory the agent may read and write"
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
              {spec.kind === "browser" && known?.note && (
                <small className="check-result bad">{known.note}</small>
              )}

              <div className="row">
                <button
                  className="ghost small"
                  type="button"
                  onClick={() => runServerTest(i)}
                  disabled={check.state === "testing"}
                >
                  {check.state === "testing" ? "Starting…" : "Test connection"}
                </button>
                {check.state === "done" && (
                  <span className={`check-result ${check.ok ? "ok" : "bad"}`}>
                    {check.ok ? "\u2713" : "\u2715"} {check.message}
                  </span>
                )}
              </div>
            </div>
          );
        })}

        <select
          className="add-server"
          value=""
          onChange={(e) => {
            addServer(e.target.value);
            e.target.value = "";
          }}
        >
          <option value="">+ Connect a tool…</option>
          {[...new Set(toolServers.map((o) => o.group))].map((group) => (
            <optgroup key={group} label={group}>
              {toolServers
                .filter((o) => o.group === group)
                .map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                    {o.ready ? "" : " — needs setup"}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </fieldset>

      <fieldset>
        <legend>Auto-approved tools</legend>
        {draft.autoApprove.length === 0 ? (
          <p className="muted small">
            None. Destructive tools will ask each time; use “Always allow” on an approval to add one.
          </p>
        ) : (
          <div className="chips">
            {draft.autoApprove.map((tool) => (
              <span key={tool} className="chip">
                <code>{tool}</code>
                <button
                  className="chip-x"
                  type="button"
                  title="Remove"
                  onClick={() =>
                    set(
                      "autoApprove",
                      draft.autoApprove.filter((t) => t !== tool)
                    )
                  }
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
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
      {warnings.length > 0 && (
        <div className="config-warnings">
          {warnings.map((w) => (
            <p key={w} className="muted small">
              ⚠ {w}
            </p>
          ))}
        </div>
      )}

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
