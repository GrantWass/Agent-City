import { ollamaBackend } from "./ollama.js";
import { deepseekBackend } from "./deepseek.js";
import type { ModelBackend } from "./types.js";

export type BackendId = "ollama" | "deepseek";

export const BACKENDS: Record<BackendId, ModelBackend> = {
  ollama: ollamaBackend,
  deepseek: deepseekBackend,
};

export function getBackend(id: BackendId): ModelBackend {
  const backend = BACKENDS[id];
  if (!backend) throw new Error(`Unknown model backend: ${id}`);
  return backend;
}

export type { ChatMessage, ChatResult, ModelBackend, TokenUsage } from "./types.js";
