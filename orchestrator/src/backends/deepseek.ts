import type { ChatMessage, ChatResult, ModelBackend, ToolCall, ToolSpec } from "./types.js";

const DEEPSEEK_BASE_URL = process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com";

function toOpenAiTools(tools: ToolSpec[]) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function toOpenAiMessages(messages: ChatMessage[], system: string) {
  const out: Record<string, unknown>[] = [{ role: "system", content: system }];
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
    } else if (m.role === "assistant" && m.toolCalls?.length) {
      out.push({
        role: "assistant",
        content: m.content,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

export const deepseekBackend: ModelBackend = {
  async chat(
    messages: ChatMessage[],
    system: string,
    model: string,
    tools?: ToolSpec[],
    request?: { signal?: AbortSignal; maxOutputTokens?: number; thinking?: boolean }
  ): Promise<ChatResult> {
    if (process.env.NODE_ENV === "test" || process.env.AGENT_TEST_BACKEND === "ollama") {
      throw new Error("DeepSeek is disabled in tests; use the Ollama backend");
    }
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new Error("DEEPSEEK_API_KEY is not set");

    const res = await fetch(`${DEEPSEEK_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: toOpenAiMessages(messages, system),
        tools: tools?.length ? toOpenAiTools(tools) : undefined,
        max_tokens: request?.maxOutputTokens,
      }),
      signal: request?.signal,
    });

    if (!res.ok) {
      throw new Error(`DeepSeek request failed: ${res.status} ${await res.text()}`);
    }

    const data = (await res.json()) as {
      choices: {
        message: {
          content: string | null;
          tool_calls?: { id: string; function: { name: string; arguments: string } }[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const message = data.choices[0].message;
    const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments: JSON.parse(tc.function.arguments || "{}"),
    }));

    return {
      content: message.content,
      toolCalls,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      },
    };
  },
};
