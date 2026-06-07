import { test, expect, describe } from "bun:test";
import { Router } from "../src/router/router.js";
import {
  MockAdapter,
  textStream,
  simpleRequest,
} from "./helpers/mock-adapter.js";
import type { AnthropicSSEEvent } from "../src/core/anthropic.js";
import {
  AdapterError,
  AllProvidersRateLimited,
  MidStreamProviderDeath,
  NoAdapterForModel,
  OpenRouterAuthError,
} from "../src/core/errors.js";

async function drain(
  gen: AsyncGenerator<AnthropicSSEEvent>,
): Promise<AnthropicSSEEvent[]> {
  const out: AnthropicSSEEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe("Router failover", () => {
  test("pre-stream failure on A fails over to B with no client error", async () => {
    const a = new MockAdapter({
      id: "a",
      throwBeforeFirst: new AdapterError("a", "boom"),
    });
    const b = new MockAdapter({ id: "b", events: textStream("from B") });
    const router = new Router({ adapters: [a, b], providerOrder: ["a", "b"] });

    const events = await drain(router.route(simpleRequest(), new AbortController().signal));

    expect(a.calls).toBe(1);
    expect(b.calls).toBe(1);
    const text = events
      .filter((e) => e.type === "content_block_delta")
      .map((e) => (e.type === "content_block_delta" && e.delta.type === "text_delta" ? e.delta.text : ""))
      .join("");
    expect(text).toBe("from B");
  });

  test("mid-stream death is NOT failed over — throws MidStreamProviderDeath", async () => {
    const a = new MockAdapter({
      id: "a",
      events: textStream("partial").slice(0, 3), // start + block_start + delta
      throwAfterEvents: new Error("connection reset"),
    });
    const b = new MockAdapter({ id: "b", events: textStream("from B") });
    const router = new Router({ adapters: [a, b], providerOrder: ["a", "b"] });

    const gen = router.route(simpleRequest(), new AbortController().signal);
    const seen: AnthropicSSEEvent[] = [];
    let thrown: unknown;
    try {
      for await (const e of gen) seen.push(e);
    } catch (e) {
      thrown = e;
    }

    // A committed (emitted message_start), so B must NOT be tried.
    expect(a.calls).toBe(1);
    expect(b.calls).toBe(0);
    expect(seen[0]?.type).toBe("message_start");
    expect(thrown).toBeInstanceOf(MidStreamProviderDeath);
  });

  test("non-failover-eligible error (auth) propagates, no failover", async () => {
    const a = new MockAdapter({
      id: "a",
      throwBeforeFirst: new OpenRouterAuthError("bad key"),
    });
    const b = new MockAdapter({ id: "b", events: textStream("from B") });
    const router = new Router({ adapters: [a, b], providerOrder: ["a", "b"] });

    let thrown: unknown;
    try {
      await drain(router.route(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(OpenRouterAuthError);
    expect(b.calls).toBe(0);
  });

  test("all rate-limited -> AllProvidersRateLimited with names + retry", async () => {
    const until = Date.now() + 42_000;
    const a = new MockAdapter({
      id: "a",
      health: { status: "rate_limited", rateLimitedUntil: until },
    });
    const b = new MockAdapter({
      id: "b",
      health: { status: "rate_limited", rateLimitedUntil: until + 10_000 },
    });
    const router = new Router({ adapters: [a, b], providerOrder: ["a", "b"] });

    let thrown: unknown;
    try {
      await drain(router.route(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(AllProvidersRateLimited);
    const e = thrown as AllProvidersRateLimited;
    expect(e.providers.sort()).toEqual(["a", "b"]);
    expect(e.retryAfterSeconds).toBeGreaterThan(0);
    expect(e.retryAfterSeconds).toBeLessThanOrEqual(43);
  });

  test("unknown model -> NoAdapterForModel listing available models", async () => {
    const a = new MockAdapter({ id: "a", models: ["only-this"] });
    const router = new Router({ adapters: [a], providerOrder: ["a"] });

    let thrown: unknown;
    try {
      await drain(router.route(simpleRequest("missing"), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NoAdapterForModel);
    expect((thrown as NoAdapterForModel).availableModels).toEqual(["only-this"]);
  });

  test("down provider is skipped, healthy one serves", async () => {
    const a = new MockAdapter({ id: "a", health: { status: "down" } });
    const b = new MockAdapter({ id: "b", events: textStream("ok") });
    const router = new Router({ adapters: [a, b], providerOrder: ["a", "b"] });
    const events = await drain(router.route(simpleRequest(), new AbortController().signal));
    expect(a.calls).toBe(0);
    expect(b.calls).toBe(1);
    expect(events[0]?.type).toBe("message_start");
  });

  test("merged model catalog spans all adapters", async () => {
    const a = new MockAdapter({ id: "a", models: ["m1", "m2"] });
    const b = new MockAdapter({ id: "b", models: ["m3"] });
    const router = new Router({ adapters: [a, b], providerOrder: ["a", "b"] });
    const models = await router.listModels();
    expect(models.map((m) => m.id).sort()).toEqual(["m1", "m2", "m3"]);
  });

  test("P1: Claude Code model id routes to a namespaced provider id", async () => {
    // OpenRouter-style: lists anthropic/claude-3.5-sonnet; client asks claude-3.5-sonnet.
    const a = new MockAdapter({
      id: "openrouter",
      models: ["anthropic/claude-3.5-sonnet"],
      events: textStream("ok"),
    });
    const router = new Router({ adapters: [a], providerOrder: ["openrouter"] });
    const events = await drain(
      router.route(simpleRequest("claude-3.5-sonnet"), new AbortController().signal),
    );
    expect(a.calls).toBe(1);
    expect(events[0]?.type).toBe("message_start");
  });

  test("explicit alias maps a request to a provider-native id", async () => {
    const a = new MockAdapter({
      id: "openrouter",
      models: ["anthropic/claude-3.5-sonnet"],
      events: textStream("ok"),
    });
    const router = new Router({
      adapters: [a],
      providerOrder: ["openrouter"],
      modelAliases: { "claude-sonnet-4-6": "anthropic/claude-3.5-sonnet" },
    });
    const events = await drain(
      router.route(simpleRequest("claude-sonnet-4-6"), new AbortController().signal),
    );
    expect(a.calls).toBe(1);
    expect(events[0]?.type).toBe("message_start");
  });
});
