import { test, expect, describe } from "bun:test";
import { WindsurfAdapter } from "../src/adapters/windsurf/adapter.js";
import { WindsurfAuthExpired, AdapterError, LSDownloadConsentRequired } from "../src/core/errors.js";
import { simpleRequest } from "./helpers/mock-adapter.js";
import { runConformance } from "./conformance.test.js";
import { lsBinaryPresent } from "../src/adapters/windsurf/process.js";
import type { AnthropicSSEEvent } from "../src/core/anthropic.js";

async function drain(it: AsyncIterable<AnthropicSSEEvent>): Promise<AnthropicSSEEvent[]> {
  const out: AnthropicSSEEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/**
 * A mock of the vendored WindsurfAPI server. Because the real adapter takes a
 * `baseUrl`, we never spawn a process — we point it at this fetch mock that
 * emits native Anthropic SSE (which the server does).
 */
function mockWindsurfFetch(opts: { authOk?: boolean } = {}): typeof fetch {
  const authOk = opts.authOk ?? true;
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: "claude-opus-4.6" }, { id: "glm-4.7" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (u.endsWith("/auth/login")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.endsWith("/v1/messages")) {
      if (!authOk) return new Response("unauthorized", { status: 401 });
      // Native Anthropic SSE, as the vendored server emits.
      const body = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_ws", type: "message", role: "assistant", model: "claude-opus-4.6", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi from windsurf" } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join("");
      void init;
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("WindsurfAdapter", () => {
  test("down without a token, healthy with one", () => {
    expect(new WindsurfAdapter().health().status).toBe("down");
    expect(
      new WindsurfAdapter({ token: "t", baseUrl: "http://x" }).health().status,
    ).toBe("healthy");
  });

  test("auth is token-kind and reflects token presence", () => {
    const a = new WindsurfAdapter();
    expect(a.auth.kind).toBe("token");
    expect(a.auth.status()).toMatchObject({ authenticated: false, needs: "login" });
    a.auth.setCredential!("tok");
    expect(a.auth.status()).toEqual({ authenticated: true });
  });

  test("chatStream without token throws WindsurfAuthExpired (failover-eligible)", async () => {
    const a = new WindsurfAdapter();
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(WindsurfAuthExpired);
    expect((thrown as WindsurfAuthExpired).failoverEligible).toBe(true);
  });

  test("re-yields the vendored server's native Anthropic SSE verbatim", async () => {
    const a = new WindsurfAdapter({
      token: "t",
      baseUrl: "http://ws.local",
      fetchImpl: mockWindsurfFetch(),
    });
    const events = await drain(a.chatStream(simpleRequest("claude-opus-4.6"), new AbortController().signal));
    expect(events[0]?.type).toBe("message_start");
    const text = events
      .filter((e) => e.type === "content_block_delta")
      .map((e) => (e.type === "content_block_delta" && e.delta.type === "text_delta" ? e.delta.text : ""))
      .join("");
    expect(text).toBe("hi from windsurf");
    expect(events[events.length - 1]?.type).toBe("message_stop");
  });

  test("401 from server becomes WindsurfAuthExpired", async () => {
    const a = new WindsurfAdapter({
      token: "bad",
      baseUrl: "http://ws.local",
      fetchImpl: mockWindsurfFetch({ authOk: false }),
    });
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(WindsurfAuthExpired);
  });

  test("listModels tags Claude family as stable, others degraded", async () => {
    const a = new WindsurfAdapter({
      token: "t",
      baseUrl: "http://ws.local",
      fetchImpl: mockWindsurfFetch(),
    });
    const models = await a.listModels();
    const claude = models.find((m) => m.id === "claude-opus-4.6");
    const glm = models.find((m) => m.id === "glm-4.7");
    expect(claude?.toolReliability).toBe("stable");
    expect(glm?.toolReliability).toBe("degraded");
  });
});

// The adapter must satisfy the same contract as every other provider.
runConformance("windsurf", () =>
  new WindsurfAdapter({ token: "t", baseUrl: "http://ws.local", fetchImpl: mockWindsurfFetch() }),
);

describe("WindsurfAdapter LS-download consent gate", () => {
  // These tests only exercise the gate when the binary is genuinely absent on
  // this machine. If a real LS binary happens to be installed, the gate is a
  // no-op and we skip (the gate's job is only to guard the download).
  const binaryHere = lsBinaryPresent();

  test("denies spawn by default when binary missing (no silent download)", async () => {
    if (binaryHere) return; // gate is a no-op when binary already present
    // No baseUrl -> would spawn; no consent callback -> default deny.
    const a = new WindsurfAdapter({ token: "t" });
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(LSDownloadConsentRequired);
    expect((thrown as LSDownloadConsentRequired).failoverEligible).toBe(true);
  });

  test("consent error names the expected binary path", async () => {
    if (binaryHere) return;
    const a = new WindsurfAdapter({ token: "t", lsDownloadConsent: () => false });
    let thrown: unknown;
    try {
      await drain(a.chatStream(simpleRequest(), new AbortController().signal));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(LSDownloadConsentRequired);
    expect((thrown as LSDownloadConsentRequired).binaryPath.length).toBeGreaterThan(0);
  });

  test("external baseUrl bypasses the gate (no local binary needed)", async () => {
    // When pointed at an already-running server, no spawn -> no gate.
    const a = new WindsurfAdapter({
      token: "t",
      baseUrl: "http://ws.local",
      fetchImpl: mockWindsurfFetch(),
    });
    const events = await drain(
      a.chatStream(simpleRequest("claude-opus-4.6"), new AbortController().signal),
    );
    expect(events[0]?.type).toBe("message_start");
  });
});
