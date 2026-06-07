/**
 * Streaming translation: OpenAI Chat Completions SSE -> Anthropic SSE events.
 *
 * OpenAI streams `chat.completion.chunk` objects with `choices[].delta`. We
 * accumulate those deltas and emit a well-formed Anthropic event sequence:
 *
 *   message_start
 *   content_block_start (text)        ┐ only if text is produced
 *   content_block_delta (text_delta)  │
 *   content_block_stop                ┘
 *   content_block_start (tool_use)    ┐ one group per tool call
 *   content_block_delta (input_json)  │
 *   content_block_stop                ┘
 *   message_delta (stop_reason, usage)
 *   message_stop
 *
 * The consumer drives this with an async iterable of parsed OpenAI chunks.
 * Keeping it a generator over already-parsed objects (not raw bytes) makes it
 * unit-testable without a socket.
 */

import type {
  AnthropicSSEEvent,
  StopReason,
} from "../core/anthropic.js";

export interface OpenAIStreamChunk {
  id?: string;
  model?: string;
  choices?: Array<{
    delta?: {
      role?: string;
      content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

function mapFinishReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "stop_sequence";
    default:
      return reason ? "end_turn" : null;
  }
}

interface ToolCallAccumulator {
  blockIndex: number; // index within the Anthropic content array
  id: string;
  name: string;
  started: boolean;
}

/**
 * Translate a stream of OpenAI chunks to Anthropic SSE events.
 *
 * @param chunks   async iterable of parsed OpenAI stream chunks
 * @param model    model id to stamp into message_start
 * @param messageId  id to stamp into message_start (defaults to generated)
 */
export async function* openAIStreamToAnthropic(
  chunks: AsyncIterable<OpenAIStreamChunk>,
  model: string,
  messageId: string = `msg_${Date.now().toString(36)}`,
): AsyncGenerator<AnthropicSSEEvent> {
  yield {
    type: "message_start",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };

  let nextBlockIndex = 0;
  let textBlockIndex: number | null = null;
  let textStarted = false;
  // tool call index (from OpenAI) -> accumulator
  const toolCalls = new Map<number, ToolCallAccumulator>();
  let stopReason: StopReason = null;
  let outputTokens = 0;

  for await (const chunk of chunks) {
    const choice = chunk.choices?.[0];
    if (!choice) {
      if (chunk.usage?.completion_tokens !== undefined) {
        outputTokens = chunk.usage.completion_tokens;
      }
      continue;
    }
    const delta = choice.delta ?? {};

    // ── text delta ──────────────────────────────────────────────────────
    if (typeof delta.content === "string" && delta.content.length > 0) {
      if (!textStarted) {
        textBlockIndex = nextBlockIndex++;
        textStarted = true;
        yield {
          type: "content_block_start",
          index: textBlockIndex,
          content_block: { type: "text", text: "" },
        };
      }
      yield {
        type: "content_block_delta",
        index: textBlockIndex as number,
        delta: { type: "text_delta", text: delta.content },
      };
    }

    // ── tool call deltas ────────────────────────────────────────────────
    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        let acc = toolCalls.get(tc.index);
        if (!acc) {
          acc = {
            blockIndex: nextBlockIndex++,
            id: tc.id ?? `toolu_${tc.index}_${Date.now().toString(36)}`,
            name: tc.function?.name ?? "",
            started: false,
          };
          toolCalls.set(tc.index, acc);
        }
        // The name can arrive across chunks; capture the first non-empty.
        if (tc.function?.name && acc.name.length === 0) {
          acc.name = tc.function.name;
        }
        if (!acc.started && acc.name.length > 0) {
          acc.started = true;
          yield {
            type: "content_block_start",
            index: acc.blockIndex,
            content_block: {
              type: "tool_use",
              id: acc.id,
              name: acc.name,
              input: {},
            },
          };
        }
        const argFragment = tc.function?.arguments;
        if (acc.started && argFragment) {
          yield {
            type: "content_block_delta",
            index: acc.blockIndex,
            delta: { type: "input_json_delta", partial_json: argFragment },
          };
        }
      }
    }

    if (choice.finish_reason) {
      stopReason = mapFinishReason(choice.finish_reason);
    }
    if (chunk.usage?.completion_tokens !== undefined) {
      outputTokens = chunk.usage.completion_tokens;
    }
  }

  // ── close open blocks ─────────────────────────────────────────────────
  if (textStarted && textBlockIndex !== null) {
    yield { type: "content_block_stop", index: textBlockIndex };
  }
  for (const acc of toolCalls.values()) {
    if (acc.started) {
      yield { type: "content_block_stop", index: acc.blockIndex };
    }
  }

  // If any tool call was emitted, the canonical stop reason is tool_use.
  if (stopReason === null && toolCalls.size > 0) stopReason = "tool_use";
  if (stopReason === null) stopReason = "end_turn";

  yield {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  };
  yield { type: "message_stop" };
}
