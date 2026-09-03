export interface AgentProgressEvent {
  phase: "started" | "completed" | "failed" | "error";
  itemType: "model" | "command" | "file_change" | "mcp_tool" | "web_search" | "plan" | "turn";
  itemId?: string;
  command?: string;
  tool?: string;
  status?: string;
  exitCode?: number;
  error?: string;
}

const PROGRESS_TEXT_LIMIT = 400;

/** Redacts common credential forms before operational text reaches durable traces. */
export function safeProgressText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value
    .replace(/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?))=([^\s]+)/gi, "$1=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .slice(0, PROGRESS_TEXT_LIMIT);
}
