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
  "deepseek-chat": {
    name: "DeepSeek Chat",
    contextWindow: 64000,
    estimatedTokensPerWord: 1.3,
  },
  "deepseek-reasoner": {
    name: "DeepSeek Reasoner",
    contextWindow: 64000,
    estimatedTokensPerWord: 1.3,
  },
  "claude-code": {
    name: "Claude Code",
    contextWindow: 200000, // Very large; handled differently
    estimatedTokensPerWord: 1.0, // Claude is efficient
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

// Estimate tokens for a string (rough, word-count based)
export function estimateTokens(text: string, modelName: string = "qwen3:8b"): number {
  if (!text) return 0;
  const config = getModelConfig(modelName);
  const words = text.split(/\s+/).length;
  return Math.ceil(words * config.estimatedTokensPerWord);
}

// Trim text to fit within a token budget
export function trimToTokenBudget(
  text: string,
  maxTokens: number,
  modelName: string = "qwen3:8b"
): string {
  if (!text) return "";
  const tokens = estimateTokens(text, modelName);
  if (tokens <= maxTokens) return text;

  // Binary search for the right length
  const config = getModelConfig(modelName);
  const targetWords = Math.floor((maxTokens / config.estimatedTokensPerWord) * 0.95); // 5% safety
  const words = text.split(/\s+/);
  return words.slice(0, Math.max(1, targetWords)).join(" ");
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
