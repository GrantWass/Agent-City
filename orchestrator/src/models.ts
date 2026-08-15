import { BACKENDS } from "./backends/index.js";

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

const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://localhost:11434";

// Used when Ollama isn't reachable, so the picker is never empty.
const OLLAMA_FALLBACK = ["qwen3:8b", "qwen2.5-coder:7b"];

const DEEPSEEK_MODELS = [
  { model: "deepseek-chat", detail: "general purpose" },
  { model: "deepseek-reasoner", detail: "slower, better at hard reasoning" },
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
  ];

  if (BACKENDS.deepseek) {
    for (const { model, detail } of DEEPSEEK_MODELS) {
      choices.push({
        id: `deepseek::${model}`,
        backend: "deepseek",
        model,
        label: model,
        group: "DeepSeek (cloud)",
        detail: process.env.DEEPSEEK_API_KEY ? detail : "needs DEEPSEEK_API_KEY",
      });
    }
  }

  choices.push(...(await ollamaModels()));
  return choices;
}
