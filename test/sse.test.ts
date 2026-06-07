import { test, expect, describe } from "bun:test";
import { parseSSE, serializeAnthropicSSE } from "../src/translate/sse.js";

function streamFromString(s: string): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode(s));
      controller.close();
    },
  });
}

/** Stream that emits the payload split across arbitrary byte boundaries. */
function streamFromChunks(parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(enc.encode(p));
      controller.close();
    },
  });
}

async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const d of gen) out.push(d);
  return out;
}

describe("parseSSE", () => {
  test("parses simple data events", async () => {
    const s = "data: {\"a\":1}\n\ndata: {\"b\":2}\n\n";
    const out = await collect(parseSSE(streamFromString(s)));
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("handles CRLF separators", async () => {
    const s = "data: one\r\n\r\ndata: two\r\n\r\n";
    const out = await collect(parseSSE(streamFromString(s)));
    expect(out).toEqual(["one", "two"]);
  });

  test("skips comment-only and event-name lines", async () => {
    const s = ": keep-alive\n\nevent: ping\ndata: {}\n\n";
    const out = await collect(parseSSE(streamFromString(s)));
    expect(out).toEqual(["{}"]);
  });

  test("reassembles events split across byte chunks", async () => {
    const out = await collect(
      parseSSE(streamFromChunks(["data: {\"x\":", "42}\n", "\ndata: done\n\n"])),
    );
    expect(out).toEqual(['{"x":42}', "done"]);
  });

  test("flushes a trailing event without terminating blank line", async () => {
    const out = await collect(parseSSE(streamFromString("data: tail")));
    expect(out).toEqual(["tail"]);
  });

  test("joins multi-line data fields", async () => {
    const out = await collect(parseSSE(streamFromString("data: a\ndata: b\n\n")));
    expect(out).toEqual(["a\nb"]);
  });
});

describe("serializeAnthropicSSE", () => {
  test("emits event + data lines", () => {
    const wire = serializeAnthropicSSE({ type: "message_stop" });
    expect(wire).toBe('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
});
