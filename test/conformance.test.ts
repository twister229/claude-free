import { test, expect, describe } from "bun:test";
import type { ProviderAdapter } from "../src/core/adapter.js";
import { OpenRouterAdapter } from "../src/adapters/openrouter/adapter.js";
import type { AnthropicSSEEvent } from "../src/core/anthropic.js";
import { simpleRequest } from "./helpers/mock-adapter.js";

/**
 * Adapter conformance suite — the executable contract.
 *
 * Per the eng review, this IS the contract. Any ProviderAdapter must pass
 * these checks. Adding provider #3 = make it pass `runConformance(...)`.
 *
 * The suite drives each adapter with an injected fetch/mocks so it never
 * touches the network.
 */
export function runConformance(
  name: string,
  makeAdapter: () => ProviderAdapter | Promise<ProviderAdapter>,
): void {
  describe(`conformance: ${name}`, () => {
    test("has a stable string id", async () => {
      const a = await makeAdapter();
      expect(typeof a.id).toBe("string");
      expect(a.id.length).toBeGreaterThan(0);
    });

    test("declares capabilities", async () => {
      const a = await makeAdapter();
      expect(typeof a.capabilities.tools).toBe("boolean");
      expect(typeof a.capabilities.streaming).toBe("boolean");
      expect(typeof a.capabilities.thinking).toBe("boolean");
    });

    test("health() returns a valid status", async () => {
      const a = await makeAdapter();
      const h = await a.health();
      expect(["healthy", "degraded", "down", "rate_limited"]).toContain(h.status);
    });

    test("listModels() returns tagged ModelInfo[]", async () => {
      const a = await makeAdapter();
      const models = await a.listModels();
      expect(Array.isArray(models)).toBe(true);
      for (const m of models) {
        expect(typeof m.id).toBe("string");
        expect(m.provider).toBe(a.id);
      }
    });

    test("exposes auth hooks", async () => {
      const a = await makeAdapter();
      expect(["api_key", "browser_login", "token"]).toContain(a.auth.kind);
      const status = await a.auth.status();
      expect(typeof status.authenticated).toBe("boolean");
    });

    test("chatStream first event is message_start when it can stream", async () => {
      const a = await makeAdapter();
      const h = await a.health();
      if (h.status === "down" || h.status === "rate_limited") return; // not expected to stream
      const gen = a.chatStream(simpleRequest(), new AbortController().signal)[
        Symbol.asyncIterator
      ]();
      const first = await gen.next();
      const ev = first.value as AnthropicSSEEvent | undefined;
      expect(ev?.type).toBe("message_start");
      await gen.return?.(undefined);
    });
  });
}

// ── A mock-backed fetch that streams an OpenAI SSE body ─────────────────────

function mockOpenAIFetch(): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "test-model" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // chat/completions: stream two chunks + DONE
    const body = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}

runConformance("openrouter", () =>
  new OpenRouterAdapter({ apiKey: "test-key", fetchImpl: mockOpenAIFetch() }),
);
