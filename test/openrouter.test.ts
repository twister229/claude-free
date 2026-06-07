import { test, expect, describe } from "bun:test";
import { OpenRouterAdapter } from "../src/adapters/openrouter/adapter.js";
import { OpenRouterAuthError, AdapterError } from "../src/core/errors.js";
import { simpleRequest } from "./helpers/mock-adapter.js";
import type { AnthropicSSEEvent } from "../src/core/anthropic.js";

async function drain(it: AsyncIterable<AnthropicSSEEvent>): Promise<AnthropicSSEEvent[]> {
  const out: AnthropicSSEEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

function sseResponse(lines: string[], status = 200): Response {
  return new Response(lines.join(""), {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("OpenRouterAdapter", () => {
  test("reports down without a key, healthy with one", () => {
    expect(new OpenRouterAdapter().health().status).toBe("down");
    expect(new OpenRouterAdapter({ apiKey: "k" }).health().status).toBe("healthy");
  });

  test("auth status reflects key presence; setCredential updates it", () => {
    const a = new OpenRouterAdapter();
    expect(a.auth.status()).toEqual({ authenticated: false, needs: "api_key" });
    a.auth.setCredential!("abc");
    expect(a.auth.status()).toEqual({ authenticated: true });
  });

  test("chatStream without key throws OpenRouterAuthError", async () => {
    const a = new OpenRouterAdapter();
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(OpenRouterAuthError);
  });

  test("401 from upstream becomes OpenRouterAuthError", async () => {
    const fetchImpl = (async () =>
      new Response("nope", { status: 401 })) as unknown as typeof fetch;
    const a = new OpenRouterAdapter({ apiKey: "bad", fetchImpl });
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(OpenRouterAuthError);
  });

  test("429 sets rate_limited health and throws AdapterError", async () => {
    const fetchImpl = (async () =>
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "12" },
      })) as unknown as typeof fetch;
    const a = new OpenRouterAdapter({ apiKey: "k", fetchImpl });
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AdapterError);
    const h = a.health();
    expect(h.status).toBe("rate_limited");
  });

  test("translates an OpenAI SSE stream into Anthropic events", async () => {
    const fetchImpl = (async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ])) as unknown as typeof fetch;
    const a = new OpenRouterAdapter({ apiKey: "k", fetchImpl });
    const events = await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    expect(events[0]?.type).toBe("message_start");
    const text = events
      .filter((e) => e.type === "content_block_delta")
      .map((e) => (e.type === "content_block_delta" && e.delta.type === "text_delta" ? e.delta.text : ""))
      .join("");
    expect(text).toBe("Hello");
    expect(events[events.length - 1]?.type).toBe("message_stop");
  });

  test("listModels maps OpenRouter catalog", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ data: [{ id: "x/y" }, { id: "a/b" }] }), {
        status: 200,
      })) as unknown as typeof fetch;
    const a = new OpenRouterAdapter({ apiKey: "k", fetchImpl });
    const models = await a.listModels();
    expect(models.map((m) => m.id)).toEqual(["x/y", "a/b"]);
    expect(models[0]?.provider).toBe("openrouter");
  });
});
