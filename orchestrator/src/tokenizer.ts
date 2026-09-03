// Token budgeting and context window management for different models.
// Accounts for model-specific context windows and estimates token usage.

export interface ModelContextConfig {
  name: string;
  contextWindow: number; // Total tokens available
  estimatedTokensPerWord: number; // Rough approximation
}

// Model context window configurations (conservative estimates)
const MODEL_CONFIGS: Record<string, ModelContextConfig> = {
  "qwen3:8b": {
    name: "Qwen 3 (8B)",
    contextWindow: 16384, // OLLAMA_NUM_CTX setting
    estimatedTokensPerWord: 1.3,
  },
  "deepseek-v4-flash": {
    name: "DeepSeek V4 Flash",
    contextWindow: 64000,
    estimatedTokensPerWord: 1.3,
  },
  "deepseek-v4-pro": {
    name: "DeepSeek V4 Pro",
    contextWindow: 64000,
    estimatedTokensPerWord: 1.3,
  },
  "claude-code": {
    name: "Claude Code",
    contextWindow: 200000, // Very large; handled differently
    estimatedTokensPerWord: 1.0, // Claude is efficient
  },
  codex: {
    name: "Codex CLI",
    contextWindow: 200000,
    estimatedTokensPerWord: 1.0,
  },
  "opencode/big-pickle": {
    name: "Big Pickle (OpenCode)",
    contextWindow: 200000,
    estimatedTokensPerWord: 1.0,
  },
};

export function getModelConfig(model: string): ModelContextConfig {
  return (
    MODEL_CONFIGS[model] || {
      name: model,
      contextWindow: 16384, // Safe default for unknown models
      estimatedTokensPerWord: 1.3,
    }
  );
}

// Token budget allocation as percentages of context window
export interface TokenBudget {
  systemPrompt: number; // Fixed system prompt + instructions
  taskContext: number; // Current task description
  conversationHistory: number; // Recent messages
  retrievalResults: number; // Search/recall results
  toolSpecs: number; // Tool descriptions
  workingSpace: number; // Model reasoning space
}

export function allocateBudget(modelName: string): TokenBudget {
  const config = getModelConfig(modelName);
  const totalBudget = Math.floor(config.contextWindow * 0.85); // Leave 15% safety margin

  if (config.contextWindow > 100000) {
    // Large models (Claude, etc): generous allocation
    return {
      systemPrompt: Math.floor(totalBudget * 0.1),
      taskContext: Math.floor(totalBudget * 0.05),
      conversationHistory: Math.floor(totalBudget * 0.5),
      retrievalResults: Math.floor(totalBudget * 0.15),
      toolSpecs: Math.floor(totalBudget * 0.1),
      workingSpace: Math.floor(totalBudget * 0.1),
    };
  } else if (config.contextWindow > 32000) {
    // Medium models: balanced allocation
    return {
      systemPrompt: Math.floor(totalBudget * 0.12),
      taskContext: Math.floor(totalBudget * 0.08),
      conversationHistory: Math.floor(totalBudget * 0.4),
      retrievalResults: Math.floor(totalBudget * 0.15),
      toolSpecs: Math.floor(totalBudget * 0.12),
      workingSpace: Math.floor(totalBudget * 0.13),
    };
  } else {
    // Small models (8B): tight constraints, max efficiency
    return {
      systemPrompt: Math.floor(totalBudget * 0.15),
      taskContext: Math.floor(totalBudget * 0.1),
      conversationHistory: Math.floor(totalBudget * 0.35),
      retrievalResults: Math.floor(totalBudget * 0.15),
      toolSpecs: Math.floor(totalBudget * 0.15),
      workingSpace: Math.floor(totalBudget * 0.1),
    };
  }
}

/**
 * Rough token count. Word count alone badly under-reads dense text — JSON, code
 * and tool output pack far more tokens per word than prose does — so take the
 * larger of the word estimate and a characters-per-token floor. Under-reading is
 * the dangerous direction: it overfills the window rather than wasting it.
 */
const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string, modelName: string = "qwen3:8b"): number {
  if (!text) return 0;
  const config = getModelConfig(modelName);
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(
    Math.ceil(words * config.estimatedTokensPerWord),
    Math.ceil(text.length / CHARS_PER_TOKEN)
  );
}

/** Appended wherever text was cut, so a model can tell truncation from an ending. */
export const TRUNCATION_MARKER = "\n…[trimmed]";

/**
 * Trim text to fit a token budget. Cuts on characters rather than rejoining
 * words: tool output and code are mostly newlines and indentation, and a
 * word-split rejoin silently flattens them into one line.
 */
export function trimToTokenBudget(
  text: string,
  maxTokens: number,
  modelName: string = "qwen3:8b",
  marker: string = TRUNCATION_MARKER
): string {
  if (!text) return "";
  if (maxTokens <= 0) return "";
  if (estimateTokens(text, modelName) <= maxTokens) return text;

  const markerCost = estimateTokens(marker, modelName);
  const target = Math.max(1, maxTokens - markerCost);

  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid), modelName) <= target) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low).trimEnd() + marker;
}

// Message tier classification for compression strategy
export enum MessageTier {
  Recent = "recent", // Last 5 turns - keep verbatim
  Medium = "medium", // 5-20 turns old - compress to decisions
  Old = "old", // 20+ turns old - keep only outcomes
  Archived = "archived", // Move to FTS5 only
}

export function classifyMessageAge(
  messageIndex: number,
  totalMessages: number
): MessageTier {
  const age = totalMessages - messageIndex;

  if (age <= 5) return MessageTier.Recent;
  if (age <= 20) return MessageTier.Medium;
  if (age <= 50) return MessageTier.Old;
  return MessageTier.Archived;
}

// Suggest compression action based on message tier
export function getCompressionStrategy(tier: MessageTier): string {
  switch (tier) {
    case MessageTier.Recent:
      return "keep_verbatim";
    case MessageTier.Medium:
      return "compress_to_decisions";
    case MessageTier.Old:
      return "keep_outcomes_only";
    case MessageTier.Archived:
      return "move_to_archive";
  }
}

/**
 * Applies a tier's strategy to one message. Caps scale with the history budget
 * rather than being fixed, so a 200k model isn't clipped to the same few hundred
 * tokens a local 8B model needs. Returns null for archived text, which stays
 * reachable through the rolling summary and FTS5 recall.
 *
 * The point of grading is that the alternative is binary: without it a message
 * one turn past the budget line is dropped whole, however important it was.
 */
export function compressToTier(
  content: string,
  tier: MessageTier,
  historyBudget: number,
  modelName: string = "qwen3:8b"
): string | null {
  switch (getCompressionStrategy(tier)) {
    case "keep_verbatim":
      return content;
    case "compress_to_decisions":
      return trimToTokenBudget(content, tierCap(tier, historyBudget), modelName);
    case "keep_outcomes_only":
      return trimToTokenBudget(content, tierCap(tier, historyBudget), modelName);
    default:
      return null;
  }
}

/** Per-message ceiling for a tier, as a share of the conversation history budget. */
export function tierCap(tier: MessageTier, historyBudget: number): number {
  switch (tier) {
    case MessageTier.Recent:
      return Number.POSITIVE_INFINITY;
    case MessageTier.Medium:
      return Math.max(150, Math.floor(historyBudget * 0.05));
    case MessageTier.Old:
      return Math.max(60, Math.floor(historyBudget * 0.02));
    default:
      return 0;
  }
}
