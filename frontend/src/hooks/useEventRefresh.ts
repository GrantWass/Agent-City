import { useEffect } from "react";
import type { AgentEvent } from "../api";

export type EventSubscriber = (
  listener: (event: AgentEvent) => void,
) => () => void;

/** Refresh server-backed UI when one of its domain events arrives. */
export function useEventRefresh(
  subscribe: EventSubscriber,
  refresh: () => void,
  ...eventTypes: AgentEvent["type"][]
) {
  const eventKey = eventTypes.join(":");

  useEffect(() => subscribe((event) => {
    if (eventKey.split(":").includes(event.type)) refresh();
  }), [eventKey, refresh, subscribe]);
}
