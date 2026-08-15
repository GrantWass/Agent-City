export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Only set by backends that report real spend; local models are free. */
  costUsd?: number;
}

export interface ChatResult {
  content: string | null;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
}

export interface ModelBackend {
  chat(
    messages: ChatMessage[],
    system: string,
    model: string,
    tools?: ToolSpec[],
    options?: { signal?: AbortSignal; maxOutputTokens?: number; thinking?: boolean }
  ): Promise<ChatResult>;
}
