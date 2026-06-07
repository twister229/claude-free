import { test, expect, describe } from "bun:test";
import { ModelResolver } from "../src/router/model-resolver.js";
import type { ModelInfo, ProviderAdapter } from "../src/core/adapter.js";

const m = (ids: string[]): ModelInfo[] =>
  ids.map((id) => ({ id, provider: "p" }));

describe("ModelResolver.resolveFor", () => {
  test("exact id match", () => {
    const r = new ModelResolver();
    expect(r.resolveFor("gpt-4o", m(["gpt-4o", "x"]))).toBe("gpt-4o");
  });

  test("namespaced suffix match: Claude Code id -> OpenRouter id", () => {
    const r = new ModelResolver();
    // Claude Code asks for claude-3.5-sonnet; OpenRouter lists anthropic/claude-3.5-sonnet
    expect(
      r.resolveFor("claude-3.5-sonnet", m(["anthropic/claude-3.5-sonnet"])),
    ).toBe("anthropic/claude-3.5-sonnet");
  });

  test("last-segment match across namespaces", () => {
    const r = new ModelResolver();
    expect(r.resolveFor("llama-3.1-70b", m(["meta-llama/llama-3.1-70b"]))).toBe(
      "meta-llama/llama-3.1-70b",
    );
  });

  test("explicit alias wins when present in catalog", () => {
    const r = new ModelResolver({
      aliases: { "claude-sonnet-4-6": "anthropic/claude-3.5-sonnet" },
    });
    expect(
      r.resolveFor("claude-sonnet-4-6", m(["anthropic/claude-3.5-sonnet", "x"])),
    ).toBe("anthropic/claude-3.5-sonnet");
  });

  test("returns null when no match", () => {
    const r = new ModelResolver();
    expect(r.resolveFor("nonexistent", m(["a/b", "c/d"]))).toBeNull();
  });

  test("empty catalog: alias passes through, else null", () => {
    const r = new ModelResolver({ aliases: { foo: "bar/foo" } });
    expect(r.resolveFor("foo", [])).toBe("bar/foo");
    expect(r.resolveFor("other", [])).toBeNull();
  });
});

describe("ModelResolver.catalog cache", () => {
  test("caches and only refetches after TTL", async () => {
    let calls = 0;
    const adapter = {
      id: "p",
      listModels: async () => {
        calls++;
        return m(["a"]);
      },
    } as unknown as ProviderAdapter;

    const r = new ModelResolver({ ttlMs: 50 });
    await r.catalog(adapter);
    await r.catalog(adapter);
    expect(calls).toBe(1); // second hit served from cache

    r.invalidate("p");
    await r.catalog(adapter);
    expect(calls).toBe(2); // invalidation forces refetch
  });

  test("listModels failure caches empty briefly (no throw)", async () => {
    const adapter = {
      id: "p",
      listModels: async () => {
        throw new Error("network");
      },
    } as unknown as ProviderAdapter;
    const r = new ModelResolver();
    expect(await r.catalog(adapter)).toEqual([]);
  });
});
