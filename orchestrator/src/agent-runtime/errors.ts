export function isNetworkError(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|network|timed out|socket hang up/i.test(
    message
  );
}

/** Cloud configuration and connectivity failures can fall back to a local model. */
export function isFallbackWorthy(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return isNetworkError(error) || /API_KEY is not set/i.test(message);
}

/** Agentic CLI runs depend on their shell/filesystem context, which Ollama cannot resume. */
export function canFallbackToLocal(backend: string, error: unknown): boolean {
  return !["codex-cli", "claude-code", "opencode"].includes(backend) && isFallbackWorthy(error);
}

export function isRetryableTaskError(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return isNetworkError(error) || /rate.?limit|quota|temporar|provider.*busy|overloaded/i.test(message);
}
