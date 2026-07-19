import { useCallback, useEffect, useRef, useState } from "react";
import { ORCHESTRATOR_WS, fetchAgents, type AgentEvent, type AgentRecord } from "./api";

export function useAgents() {
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  // Bumped on every (re)connect; consumers refetch anything they may have missed.
  const [wsEpoch, setWsEpoch] = useState(0);
  const listenersRef = useRef(new Set<(event: AgentEvent) => void>());

  useEffect(() => {
    let ws: WebSocket | null = null;
    let retryDelay = 1000;
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout>;

    function connect() {
      if (closed) return;
      ws = new WebSocket(ORCHESTRATOR_WS);

      ws.onopen = () => {
        retryDelay = 1000;
        fetchAgents().then(setAgents).catch(console.error);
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
                ? { ...a, model_backend: event.modelBackend, model: event.model }
                : a
            )
          );
        }
        for (const listener of listenersRef.current) listener(event);
      };

      ws.onclose = () => {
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
  }, []);

  // Stable identity: effects that subscribe via onEvent must not re-run (and
  // cancel their timers) every render.
  const onEvent = useCallback((listener: (event: AgentEvent) => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  return { agents, onEvent, wsEpoch };
}
