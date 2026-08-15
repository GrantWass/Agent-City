import { afterEach, describe, expect, it, vi } from "vitest";
import { ollamaBackend } from "../src/backends/ollama.js";

afterEach(() => vi.unstubAllGlobals());

describe("HTTP backend cancellation", () => {
  it("passes the task AbortSignal to Ollama fetch", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      return new Response(JSON.stringify({ message: { content: "done" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await ollamaBackend.chat([], "test", "qwen3:8b", [], { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects an aborted Ollama request", async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
      return new Response();
    }));
    await expect(
      ollamaBackend.chat([], "test", "qwen3:8b", [], { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
