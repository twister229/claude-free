import { test, expect, describe } from "bun:test";
import {
  openAIStreamToAnthropic,
  type OpenAIStreamChunk,
} from "../src/translate/stream-openai-anthropic.js";
import type { AnthropicSSEEvent } from "../src/core/anthropic.js";

async function* fromArray(chunks: OpenAIStreamChunk[]): AsyncGenerator<OpenAIStreamChunk> {
  for (const c of chunks) yield c;
}

async function collect(
  gen: AsyncGenerator<AnthropicSSEEvent>,
): Promise<AnthropicSSEEvent[]> {
  const out: AnthropicSSEEvent[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe("openAIStreamToAnthropic", () => {
  test("text stream produces a well-formed event sequence", async () => {
    const chunks: OpenAIStreamChunk[] = [
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 2 } },
    ];
    const events = await collect(openAIStreamToAnthropic(fromArray(chunks), "m", "msg_1"));
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ]);
    // message_start is first (the committing event)
    expect(events[0]).toMatchObject({ type: "message_start", message: { model: "m", id: "msg_1" } });
    // text deltas carry the content
    expect(events[2]).toMatchObject({ delta: { type: "text_delta", text: "Hel" } });
    expect(events[3]).toMatchObject({ delta: { type: "text_delta", text: "lo" } });
    // stop reason mapped
    expect(events[5]).toMatchObject({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } });
  });

  test("tool call stream emits tool_use block with input_json deltas", async () => {
    const chunks: OpenAIStreamChunk[] = [
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "call_1", function: { name: "get_weather" } }],
            },
          },
        ],
      },
      {
        choices: [
          { delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } },
        ],
      },
      {
        choices: [
          { delta: { tool_calls: [{ index: 0, function: { arguments: '"NYC"}' } }] } },
        ],
      },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ];
    const events = await collect(openAIStreamToAnthropic(fromArray(chunks), "m"));
    const start = events.find((e) => e.type === "content_block_start");
    expect(start).toMatchObject({
      type: "content_block_start",
      content_block: { type: "tool_use", id: "call_1", name: "get_weather" },
    });
    const deltas = events.filter(
      (e) => e.type === "content_block_delta",
    ) as Extract<AnthropicSSEEvent, { type: "content_block_delta" }>[];
    const json = deltas
      .map((d) => (d.delta.type === "input_json_delta" ? d.delta.partial_json : ""))
      .join("");
    expect(json).toBe('{"city":"NYC"}');
    const md = events.find((e) => e.type === "message_delta");
    expect(md).toMatchObject({ delta: { stop_reason: "tool_use" } });
  });

  test("maps length finish_reason to max_tokens", async () => {
    const chunks: OpenAIStreamChunk[] = [
      { choices: [{ delta: { content: "x" } }] },
      { choices: [{ delta: {}, finish_reason: "length" }] },
    ];
    const events = await collect(openAIStreamToAnthropic(fromArray(chunks), "m"));
    const md = events.find((e) => e.type === "message_delta");
    expect(md).toMatchObject({ delta: { stop_reason: "max_tokens" } });
  });

  test("empty stream still emits start + delta + stop", async () => {
    const events = await collect(openAIStreamToAnthropic(fromArray([]), "m"));
    expect(events.map((e) => e.type)).toEqual([
      "message_start",
      "message_delta",
      "message_stop",
    ]);
  });
});
