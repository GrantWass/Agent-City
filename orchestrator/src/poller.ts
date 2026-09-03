export function startPoller(run: () => void, intervalMs: number, initialDelayMs = intervalMs) {
  const first = setTimeout(run, initialDelayMs);
  const interval = setInterval(run, intervalMs);
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
