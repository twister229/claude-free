import { test, expect, describe, afterEach } from "bun:test";
import { createGateway } from "../src/gateway/server.js";
import { Router } from "../src/router/router.js";
import { MockAdapter, textStream } from "./helpers/mock-adapter.js";
import { AdapterError } from "../src/core/errors.js";

let close: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (close) await close();
  close = null;
});

async function startGateway(router: Router): Promise<string> {
  const gw = createGateway({ router });
  const port = await gw.listen(0, "127.0.0.1");
  close = () => gw.close();
  return `http://127.0.0.1:${port}`;
}

async function readSSE(res: Response): Promise<string[]> {
  const text = await res.text();
  return text
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim());
}

describe("Gateway /v1/messages", () => {
  test("streams Anthropic SSE for a healthy provider", async () => {
    const a = new MockAdapter({ id: "a", events: textStream("hello") });
    const base = await startGateway(new Router({ adapters: [a], providerOrder: ["a"] }));

    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        max_tokens: 50,
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: message_start");
    expect(text).toContain("text_delta");
    expect(text).toContain("event: message_stop");
  });

  test("pre-stream failover produces a clean 200 from the second provider", async () => {
    const a = new MockAdapter({ id: "a", throwBeforeFirst: new AdapterError("a", "down") });
    const b = new MockAdapter({ id: "b", events: textStream("from B") });
    const base = await startGateway(
      new Router({ adapters: [a, b], providerOrder: ["a", "b"] }),
    );
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        max_tokens: 50,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("from B");
  });

  test("all rate-limited returns 429 with Retry-After and provider names", async () => {
    const until = Date.now() + 30_000;
    const a = new MockAdapter({ id: "a", health: { status: "rate_limited", rateLimitedUntil: until } });
    const base = await startGateway(new Router({ adapters: [a], providerOrder: ["a"] }));
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        max_tokens: 50,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    const body = (await res.json()) as { error: { type: string; providers: string[] } };
    expect(body.error.type).toBe("all_providers_rate_limited");
    expect(body.error.providers).toContain("a");
  });

  test("mid-stream death surfaces as an SSE error event (status already 200)", async () => {
    const a = new MockAdapter({
      id: "a",
      events: textStream("partial").slice(0, 3),
      throwAfterEvents: new Error("reset"),
    });
    const base = await startGateway(new Router({ adapters: [a], providerOrder: ["a"] }));
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        max_tokens: 50,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(200); // already committed
    const text = await res.text();
    expect(text).toContain("event: error");
    expect(text).toContain("died mid-stream");
  });

  test("unknown model returns 400 with available models", async () => {
    const a = new MockAdapter({ id: "a", models: ["only-this"] });
    const base = await startGateway(new Router({ adapters: [a], providerOrder: ["a"] }));
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "nope",
        max_tokens: 50,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("no_adapter_for_model");
  });
});

describe("Gateway /v1/models and /v1/chat/completions", () => {
  test("/v1/models returns merged catalog", async () => {
    const a = new MockAdapter({ id: "a", models: ["m1", "m2"] });
    const base = await startGateway(new Router({ adapters: [a], providerOrder: ["a"] }));
    const res = await fetch(`${base}/v1/models`);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((m) => m.id).sort()).toEqual(["m1", "m2"]);
  });

  test("/v1/chat/completions translates to OpenAI chunks", async () => {
    const a = new MockAdapter({ id: "a", events: textStream("hey") });
    const base = await startGateway(new Router({ adapters: [a], providerOrder: ["a"] }));
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "test-model",
        messages: [{ role: "user", content: "hi" }],
        stream: true,
      }),
    });
    expect(res.status).toBe(200);
    const datas = await readSSE(res);
    expect(datas[datas.length - 1]).toBe("[DONE]");
    const chunkWithText = datas
      .filter((d) => d !== "[DONE]")
      .map((d) => JSON.parse(d) as { object?: string; choices: Array<{ delta: { content?: string } }> })
      .find((c) => c.choices[0]?.delta.content === "hey");
    expect(chunkWithText).toBeTruthy();
    expect(chunkWithText!.object).toBe("chat.completion.chunk");
  });
});
