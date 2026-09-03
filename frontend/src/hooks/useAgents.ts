import { useCallback, useEffect, useRef, useState } from "react";
import { authenticatedWebSocketUrl, fetchAgents, type Agent, type AgentEvent } from "../api";

export function useAgents() {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [connected, setConnected] = useState(false);
  // Bumped on every (re)connect; consumers refetch anything they may have missed.
  const [wsEpoch, setWsEpoch] = useState(0);
  const listenersRef = useRef(new Set<(event: AgentEvent) => void>());

  const refresh = useCallback(() => {
    fetchAgents().then(setAgents).catch(console.error);
  }, []);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let retryDelay = 1000;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout>;

    function connect() {
      if (closed) return;
      ws = new WebSocket(authenticatedWebSocketUrl());

      ws.onopen = () => {
        retryDelay = 1000;
        setConnected(true);
        refresh();
        setWsEpoch((n) => n + 1);
      };

      ws.onmessage = (msg) => {
        const event = JSON.parse(msg.data) as AgentEvent;
        if (event.type === "status") {
          setAgents((prev) =>
            prev.map((a) => (a.id === event.agentId ? { ...a, status: event.status } : a))
          );
        }
        if (event.type === "backend") {
          setAgents((prev) =>
            prev.map((a) =>
              a.id === event.agentId
                ? { ...a, modelBackend: event.modelBackend, model: event.model }
                : a
            )
          );
        }
        // Roster edits can come from another tab or an agent registering a tool,
        // so refetch rather than trying to reconcile a partial diff.
        if (event.type === "roster") refresh();
        for (const listener of listenersRef.current) listener(event);
      };

      ws.onclose = () => {
        setConnected(false);
        if (closed) return;
        retryTimer = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 15000);
      };
      ws.onerror = () => ws?.close();
    }

    connect();

    return () => {
      closed = true;
      clearTimeout(retryTimer);
      ws?.close();
    };
  }, [refresh]);

  // Stable identity: effects that subscribe via onEvent must not re-run (and
  // cancel their timers) every render.
  const onEvent = useCallback((listener: (event: AgentEvent) => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  return { agents, onEvent, wsEpoch, connected, refresh };
}
