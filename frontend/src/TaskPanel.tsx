import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import type { AgentEvent, AgentMessage, AgentRecord, ConversationRecord } from "./api";
import {
  BACKEND_MODELS,
  activateConversation,
  createConversation,
  deleteConversation,
  fetchConversationMessages,
  fetchConversations,
  sendTask,
  setAgentBackend,
} from "./api";

interface TaskPanelProps {
  agents: AgentRecord[];
  selectedId: string | null;
  unread: Record<string, number>;
  wsEpoch: number;
  onSelect: (agentId: string) => void;
  onEvent: (listener: (event: AgentEvent) => void) => () => void;
}

export function TaskPanel({
  agents,
  selectedId,
  unread,
  wsEpoch,
  onSelect,
  onEvent,
}: TaskPanelProps) {
  const [conversations, setConversations] = useState<ConversationRecord[]>([]);
  const [conversationId, setConversationId] = useState<number | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const selected = agents.find((a) => a.id === selectedId) ?? null;

  useEffect(() => {
    if (!selectedId) return;
    fetchConversations(selectedId)
      .then(({ active, conversations }) => {
        setConversations(conversations);
        setConversationId(active);
      })
      .catch(console.error);
  }, [selectedId]);

  // wsEpoch bumps on every WebSocket (re)connect, so a phone that slept and
  // reconnected refetches anything it missed.
  useEffect(() => {
    if (!selectedId || conversationId === null) return;
    fetchConversationMessages(selectedId, conversationId).then(setMessages).catch(console.error);
  }, [selectedId, conversationId, wsEpoch]);

  useEffect(() => {
    return onEvent((event) => {
      if (
        event.type === "message" &&
        event.agentId === selectedId &&
        event.conversationId === conversationId
      ) {
        setMessages((prev) => [
          ...prev,
          { role: event.role, content: event.content, created_at: new Date().toISOString() },
        ]);
      }
    });
  }, [onEvent, selectedId, conversationId]);

  async function handleSend() {
    if (!selectedId || !draft.trim()) return;
    setSending(true);
    try {
      await sendTask(selectedId, draft);
      setDraft("");
    } catch (err) {
      console.error(err);
    } finally {
      setSending(false);
    }
  }

  function handleBackendChange(value: string) {
    if (!selectedId) return;
    const [modelBackend, model] = value.split("::");
    setAgentBackend(selectedId, modelBackend, model).catch(console.error);
  }

  async function handleNewConversation() {
    if (!selectedId) return;
    const conversation = await createConversation(selectedId);
    setConversations((prev) => [conversation, ...prev]);
    setConversationId(conversation.id);
  }

  async function handleConversationChange(cid: number) {
    if (!selectedId) return;
    await activateConversation(selectedId, cid);
    setConversationId(cid);
  }

  async function handleDeleteConversation() {
    if (!selectedId || conversationId === null) return;
    if (!window.confirm("Delete this conversation? The agent will no longer remember it.")) return;
    await deleteConversation(selectedId, conversationId);
    const { active, conversations } = await fetchConversations(selectedId);
    setConversations(conversations);
    setConversationId(active);
  }

  return (
    <div className="task-panel">
      <div className="agent-list">
        {agents.map((agent) => (
          <button
            key={agent.id}
            className={`agent-chip status-${agent.status} ${agent.id === selectedId ? "selected" : ""}`}
            onClick={() => onSelect(agent.id)}
          >
            {agent.name}
            {(unread[agent.id] ?? 0) > 0 && (
              <span className="unread-badge">{unread[agent.id]}</span>
            )}
          </button>
        ))}
      </div>

      {selected && (
        <div className="chat-pane">
          <div className="chat-header">
            <div className="chat-header-info">
              <div className="chat-header-name">
                <span className={`status-dot status-${selected.status}`} />
                {selected.name}
              </div>
              <div className="chat-header-role">{selected.role}</div>
            </div>
            <span className={`status-pill status-${selected.status}`}>{selected.status}</span>
          </div>

          <div className="chat-toolbar">
            <select
              className="backend-select"
              value={`${selected.model_backend}::${selected.model}`}
              onChange={(e) => handleBackendChange(e.target.value)}
              title="Model backend"
            >
              {Object.entries(BACKEND_MODELS).map(([backend, models]) => (
                <optgroup key={backend} label={backend}>
                  {models.map((model) => (
                    <option key={model} value={`${backend}::${model}`}>
                      {model}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <select
              className="conversation-select"
              value={conversationId ?? ""}
              onChange={(e) => handleConversationChange(Number(e.target.value))}
              title="Conversation"
            >
              {conversations.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.title}
                </option>
              ))}
            </select>
            <button
              className="icon-button"
              onClick={handleNewConversation}
              title="Start a fresh conversation"
            >
              +
            </button>
            <button
              className="icon-button danger"
              onClick={handleDeleteConversation}
              title="Delete this conversation permanently"
            >
              🗑
            </button>
          </div>

          <div className="chat-history">
            {messages.length === 0 && (
              <div className="chat-empty">No messages yet — give {selected.name} a task.</div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`chat-msg chat-msg-${m.role}`}>
                <div className="chat-msg-content">
                  {m.role === "assistant" ? (
                    <ReactMarkdown>{m.content}</ReactMarkdown>
                  ) : (
                    m.content
                  )}
                </div>
                <div className="chat-msg-time">
                  {new Date(
                    m.created_at.includes("T") ? m.created_at : `${m.created_at}Z`
                  ).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </div>
              </div>
            ))}
          </div>

          <div className="chat-input-row">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleSend()}
              placeholder={`Send a task to ${selected.name}…`}
              disabled={sending}
            />
            <button onClick={handleSend} disabled={sending || !draft.trim()}>
              {sending ? "…" : "Send"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
