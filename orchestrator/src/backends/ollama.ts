import type { ChatMessage, ChatResult, ModelBackend, ToolCall, ToolSpec } from "./types.js";

const OLLAMA_HOST = process.env.OLLAMA_HOST ?? "http://localhost:11434";
// Ollama defaults to a 4k context, which agent workloads (tool specs + history)
// overflow quickly. ~2GB extra KV cache at 16k for an 8B model.
const OLLAMA_NUM_CTX = Number(process.env.OLLAMA_NUM_CTX ?? 16384);

function toOllamaTools(tools: ToolSpec[]) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function toOllamaMessages(messages: ChatMessage[], system: string) {
  const out: Record<string, unknown>[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({ role: "tool", content: m.content });
    } else if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: m.content,
        tool_calls: m.toolCalls.map((tc) => ({
          function: { name: tc.name, arguments: tc.arguments },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

export const ollamaBackend: ModelBackend = {
  async chat(
    messages: ChatMessage[],
    system: string,
    model: string,
    tools?: ToolSpec[],
    request?: { signal?: AbortSignal; maxOutputTokens?: number; thinking?: boolean }
  ): Promise<ChatResult> {
    const res = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: toOllamaMessages(messages, system),
        tools: tools?.length ? toOllamaTools(tools) : undefined,
        stream: false,
        think: request?.thinking,
        options: {
          num_ctx: OLLAMA_NUM_CTX,
          num_predict: request?.maxOutputTokens,
        },
      }),
      signal: request?.signal,
    });

    if (!res.ok) {
      throw new Error(`Ollama request failed: ${res.status} ${await res.text()}`);
    }

    const data = (await res.json()) as {
      message: {
        content: string;
        tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
      };
      prompt_eval_count?: number;
      eval_count?: number;
    };

    const toolCalls: ToolCall[] = (data.message.tool_calls ?? []).map((tc, i) => ({
      id: `${tc.function.name}-${i}`,
      name: tc.function.name,
      arguments: tc.function.arguments,
    }));

    return {
      content: data.message.content || null,
      toolCalls,
      usage: {
        inputTokens: data.prompt_eval_count ?? 0,
        outputTokens: data.eval_count ?? 0,
      },
    };
  },
};
