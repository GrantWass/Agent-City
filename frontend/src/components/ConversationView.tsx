import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import {
  activateConversation,
  createConversation,
  deleteConversation,
  fetchConversationMessages,
  fetchConversations,
  fetchTask,
  cancelTask,
  sendTask,
  type Agent,
  type AgentEvent,
  type AgentMessage,
  type Conversation,
  type DurableTask,
} from "../api";

interface Props {
  agent: Agent | null;
  wsEpoch: number;
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

export function ConversationView({ agent, wsEpoch, onEvent }: Props) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [context, setContext] = useState<{ used: number; budget: number } | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [showTaskDetails, setShowTaskDetails] = useState(false);
  const [constraints, setConstraints] = useState("");
  const [acceptanceCriteria, setAcceptanceCriteria] = useState("");
  const [activeTask, setActiveTask] = useState<DurableTask | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);

  const agentId = agent?.id ?? null;

  useEffect(() => {
    if (!agentId) {
      setConversations([]);
      setConversationId(null);
      return;
    }
    fetchConversations(agentId)
      .then(({ active, conversations }) => {
        setConversations(conversations);
        setConversationId(active);
      })
      .catch(console.error);
  }, [agentId]);

  // wsEpoch bumps on every WebSocket (re)connect, so a client that slept and
  // reconnected refetches anything it missed.
  useEffect(() => {
    if (!agentId || conversationId === null) return;
    setContext(null);
    fetchConversationMessages(agentId, conversationId).then(setMessages).catch(console.error);
  }, [agentId, conversationId, wsEpoch]);

  useEffect(() => {
    return onEvent((event) => {
      if (
        event.type === "message" &&
        event.agentId === agentId &&
        event.conversationId === conversationId
      ) {
        setMessages((prev) => [
          ...prev,
          { role: event.role, content: event.content, created_at: new Date().toISOString() },
        ]);
      }
      if (
        event.type === "context" &&
        event.agentId === agentId &&
        event.conversationId === conversationId
      ) {
        setContext({ used: event.used, budget: event.budget });
      }
      if ((event.type === "tasks" || event.type === "trace") && activeTask &&
          (event.type !== "trace" || event.taskId === activeTask.id)) {
        fetchTask(activeTask.id).then((task) => {
          setActiveTask(["done", "error", "cancelled", "blocked", "needs_input"].includes(task.status) ? null : task);
        }).catch(() => setActiveTask(null));
      }
    });
  }, [onEvent, agentId, conversationId, activeTask]);

  // Keep the newest message in view as replies stream in.
  useEffect(() => {
    historyRef.current?.scrollTo({ top: historyRef.current.scrollHeight });
  }, [messages]);

  async function handleSend() {
    if (!agentId || !draft.trim()) return;
    setSending(true);
    setError("");
    try {
      const taskId = await sendTask(agentId, draft, showTaskDetails ? {
        version: 1,
        objective: draft.trim(),
        context: [],
        constraints: constraints.split("\n").map((line) => line.trim()).filter(Boolean),
        acceptanceCriteria: acceptanceCriteria.split("\n").map((line) => line.trim()).filter(Boolean),
        allowedActions: [],
        expectedArtifacts: [],
        projectId: agent?.projectId,
      } : undefined);
      setActiveTask(await fetchTask(taskId));
      setDraft("");
      setConstraints("");
      setAcceptanceCriteria("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function handleNewConversation() {
    if (!agentId) return;
    const conversation = await createConversation(agentId);
    setConversations((prev) => [conversation, ...prev]);
    setConversationId(conversation.id);
  }

  async function handleConversationChange(cid: number) {
    if (!agentId) return;
    await activateConversation(agentId, cid);
    setConversationId(cid);
  }

  async function handleDeleteConversation() {
    if (!agentId || conversationId === null) return;
    if (!window.confirm("Delete this conversation? The agent will no longer remember it.")) return;
    await deleteConversation(agentId, conversationId);
    const { active, conversations } = await fetchConversations(agentId);
    setConversations(conversations);
    setConversationId(active);
  }

  if (!agent) {
    return (
      <main className="chat">
        <div className="chat-empty">Select an agent to start.</div>
      </main>
    );
  }

  const pct = context ? Math.min(100, Math.round((context.used / context.budget) * 100)) : 0;

  return (
    <main className="chat">
      <header className="chat-header">
        <div>
          <div className="chat-title">
            <span className={`status-dot status-${agent.status}`} />
            {agent.name}
          </div>
          <div className="chat-sub">
            {agent.role} · {agent.modelBackend}
            {agent.model && agent.model !== agent.modelBackend ? ` / ${agent.model}` : ""}
          </div>
        </div>
        <span className={`status-pill status-${agent.status}`}>{agent.status}</span>
      </header>

      <div className="chat-toolbar">
        <select
          value={conversationId ?? ""}
          onChange={(e) => handleConversationChange(Number(e.target.value))}
          title="Conversation"
        >
          {conversations.map((c) => (
            <option key={c.id} value={c.id}>
              {c.kind === "a2a" ? "↔ " : ""}
              {c.title}
            </option>
          ))}
        </select>
        <button className="ghost" onClick={handleNewConversation} title="Start a fresh conversation">
          + New
        </button>
        <button
          className="ghost danger"
          onClick={handleDeleteConversation}
          title="Delete this conversation permanently"
        >
          Delete
        </button>
        {context && (
          <span
            className="context-meter"
            title={`${context.used} of ~${context.budget} history tokens used. Start a new conversation to reset.`}
          >
            <span className="context-bar">
              <span
                className={`context-fill ${pct > 85 ? "hot" : pct > 60 ? "warm" : ""}`}
                style={{ width: `${pct}%` }}
              />
            </span>
            {pct}% context
          </span>
        )}
      </div>

      <div className="chat-history" ref={historyRef}>
        {messages.length === 0 && (
          <div className="chat-empty">No messages yet — give {agent.name} a task.</div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`msg msg-${m.role}`}>
            <div className="msg-body">
              {m.role === "assistant" ? <ReactMarkdown>{m.content}</ReactMarkdown> : m.content}
            </div>
            <div className="msg-time">
              {new Date(
                m.created_at.includes("T") ? m.created_at : `${m.created_at}Z`
              ).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </div>
          </div>
        ))}
      </div>

      {error && <p className="error chat-error">{error}</p>}

      {activeTask && <div className="chat-job-status">
        <span>Job #{activeTask.id}</span>
        <span className={`tag ${activeTask.status}`}>{activeTask.status}</span>
        <span className="muted small">attempt {activeTask.attempt}/{activeTask.max_attempts}</span>
        <button className="ghost danger small" onClick={() => cancelTask(activeTask.id)}>Cancel</button>
      </div>}

      <div className="chat-input">
        <button className="ghost task-details-toggle" onClick={() => setShowTaskDetails((value) => !value)}>
          {showTaskDetails ? "Hide task details" : "Add success criteria"}
        </button>
        {showTaskDetails && <div className="task-details">
          <textarea value={acceptanceCriteria} onChange={(event) => setAcceptanceCriteria(event.target.value)}
            placeholder="Acceptance criteria — one per line" rows={2} />
          <textarea value={constraints} onChange={(event) => setConstraints(event.target.value)}
            placeholder="Constraints — one per line" rows={2} />
        </div>}
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; Shift+Enter keeps the newline for multi-line prompts.
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              handleSend();
            }
          }}
          placeholder={`Send a task to ${agent.name}…`}
          rows={2}
          disabled={sending || !agent.enabled}
        />
        <button onClick={handleSend} disabled={sending || !draft.trim() || !agent.enabled}>
          {sending ? "…" : "Send"}
        </button>
      </div>
    </main>
  );
}
