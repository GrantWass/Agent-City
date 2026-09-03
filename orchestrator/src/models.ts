import { BACKENDS } from "./backends/index.js";
import type { BackendChoice } from "./roster.js";
import { env } from "./env.js";

export interface ModelChoice {
  /** Stable identifier the UI round-trips: "<backend>::<model>". */
  id: string;
  backend: string;
  model: string;
  label: string;
  /** Optgroup heading. */
  group: string;
  detail?: string;
}

const OLLAMA_HOST = env.OLLAMA_HOST;

// Used when Ollama isn't reachable, so the picker is never empty.
const OLLAMA_FALLBACK = ["qwen3:8b", "qwen2.5-coder:7b"];

const DEEPSEEK_MODELS = [
  { model: "deepseek-v4-flash", detail: "general purpose" },
  { model: "deepseek-v4-pro", detail: "slower, better at hard reasoning" },
];

function bytes(n: number): string {
  if (!n) return "";
  const gb = n / 1_000_000_000;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(n / 1_000_000)} MB`;
}

/** Models actually pulled locally, so the picker reflects reality rather than a guess. */
async function ollamaModels(): Promise<ModelChoice[]> {
  try {
    const res = await fetch(`${OLLAMA_HOST}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) throw new Error(String(res.status));
    const data = (await res.json()) as { models?: { name: string; size?: number }[] };
    const models = (data.models ?? []).filter((m) => m.name);
    if (!models.length) throw new Error("none installed");
    return models.map((m) => ({
      id: `ollama::${m.name}`,
      backend: "ollama",
      model: m.name,
      label: m.name,
      group: "Ollama (local)",
      detail: bytes(m.size ?? 0),
    }));
  } catch {
    return OLLAMA_FALLBACK.map((name) => ({
      id: `ollama::${name}`,
      backend: "ollama",
      model: name,
      label: name,
      group: "Ollama (local)",
      detail: "not installed",
    }));
  }
}

/**
 * One flat list of concrete choices. The backend is an implementation detail of
 * the model you pick, so the UI shouldn't ask for both.
 */
export async function listModels(): Promise<ModelChoice[]> {
  const choices: ModelChoice[] = [
    {
      id: "codex-cli::codex",
      backend: "codex-cli",
      model: "codex",
      label: "Codex CLI",
      group: "OpenAI",
      detail: "agentic CLI: configured model, files, shell, web",
    },
    {
      id: "claude-code::claude-code",
      backend: "claude-code",
      model: "claude-code",
      label: "Claude Code",
      group: "Anthropic",
      detail: "agentic CLI: files, bash, web",
    },
    {
      id: "opencode::opencode/big-pickle",
      backend: "opencode",
      model: "opencode/big-pickle",
      label: "Big Pickle",
      group: "OpenCode",
      detail: "agentic CLI: free tier coding model",
    },
  ];

  if (BACKENDS.deepseek) {
    for (const { model, detail } of DEEPSEEK_MODELS) {
      choices.push({
        id: `deepseek::${model}`,
        backend: "deepseek",
        model,
        label: model,
        group: "DeepSeek (cloud)",
        detail: env.DEEPSEEK_API_KEY ? detail : "needs DEEPSEEK_API_KEY",
      });
    }
  }

  choices.push(...(await ollamaModels()));
  return choices;
}

/**
 * Splits a "<backend>::<model>" choice id back into its parts. Returns null for
 * anything that doesn't name a known backend, so a caller can fall back to the
 * agent's configured model instead of guessing.
 */
export function resolveModelChoice(id: string): { backend: BackendChoice; model: string } | null {
  const sep = id.indexOf("::");
  if (sep <= 0) return null;
  const backend = id.slice(0, sep) as BackendChoice;
  const model = id.slice(sep + 2);
  const KNOWN: readonly string[] = ["ollama", "deepseek", "claude-code", "codex-cli", "opencode"];
  if (!model || !KNOWN.includes(backend)) return null;
  return { backend, model };
}

const FALLBACK_MODEL: Record<string, { model: string; backend: BackendChoice }> = {
  opencode: { model: "opencode/big-pickle", backend: "opencode" },
  deepseek: { model: "deepseek-v4-flash", backend: "deepseek" },
  ollama: { model: "qwen3:8b", backend: "ollama" },
  "claude-code": { model: "claude-code", backend: "claude-code" },
  "codex-cli": { model: "codex", backend: "codex-cli" },
};

/**
 * Check if a model identifier looks valid for its backend. Returns a fallback
 * model if the configured one is likely stale, or the original if it passes.
 */
export function validateOrFallback(
  backend: BackendChoice,
  model: string,
  availableModels: Set<string>
): { model: string; backend: BackendChoice; changed: boolean } {
  // CLI backends (claude-code, codex-cli) use a fixed binary, not a model id.
  if (backend === "claude-code" || backend === "codex-cli") {
    return { model, backend, changed: false };
  }
  if (availableModels.has(model)) return { model, backend, changed: false };
  const fb = FALLBACK_MODEL[backend];
  if (fb) return { model: fb.model, backend: fb.backend, changed: true };
  return { model, backend, changed: false };
}
