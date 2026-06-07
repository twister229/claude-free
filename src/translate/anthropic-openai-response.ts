/**
 * Response translation: canonical Anthropic SSE events -> OpenAI Chat
 * Completions stream chunks.
 *
 * This powers the OpenAI-compatible endpoint (/v1/chat/completions) used by
 * Cline/Cursor/Aider. The gateway routes through the canonical Anthropic
 * stream, then translates each event to zero-or-more OpenAI chunks here.
 *
 * Pure function: one Anthropic event -> array of OpenAI chunks (or empty).
 */

import type { AnthropicSSEEvent } from "../core/anthropic.js";

export interface OpenAIChunkOut {
  id: string;
  object: "chat.completion.chunk";
  model: string;
  choices: Array<{
    index: 0;
    delta: {
      role?: "assistant";
      content?: string;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
}

// Module-scoped per-stream state is wrong (concurrent requests). Instead the
// gateway holds a translator instance per request.
export class AnthropicToOpenAIStreamTranslator {
  private readonly model: string;
  private readonly id: string;
  // Maps Anthropic content block index -> OpenAI tool_call index.
  private toolBlockToIndex = new Map<number, number>();
  private nextToolIndex = 0;
  private roleSent = false;

  constructor(model: string, id = `chatcmpl_${Date.now().toString(36)}`) {
    this.model = model;
    this.id = id;
  }

  translate(event: AnthropicSSEEvent): OpenAIChunkOut[] {
    switch (event.type) {
      case "message_start": {
        this.roleSent = true;
        return [this.chunk({ role: "assistant", content: "" }, null)];
      }
      case "content_block_start": {
        if (event.content_block.type === "tool_use") {
          const idx = this.nextToolIndex++;
          this.toolBlockToIndex.set(event.index, idx);
          return [
            this.chunk(
              {
                tool_calls: [
                  {
                    index: idx,
                    id: event.content_block.id,
                    type: "function",
                    function: { name: event.content_block.name, arguments: "" },
                  },
                ],
              },
              null,
            ),
          ];
        }
        return [];
      }
      case "content_block_delta": {
        if (event.delta.type === "text_delta") {
          return [this.chunk({ content: event.delta.text }, null)];
        }
        if (event.delta.type === "input_json_delta") {
          const idx = this.toolBlockToIndex.get(event.index) ?? 0;
          return [
            this.chunk(
              {
                tool_calls: [
                  { index: idx, function: { arguments: event.delta.partial_json } },
                ],
              },
              null,
            ),
          ];
        }
        return [];
      }
      case "message_delta": {
        const finish = mapStopReason(event.delta.stop_reason);
        return [this.chunk({}, finish)];
      }
      case "message_stop":
      case "content_block_stop":
      case "ping":
        return [];
      case "error":
        // Surfaced separately by the gateway; nothing to translate here.
        return [];
    }
  }

  private chunk(
    delta: OpenAIChunkOut["choices"][0]["delta"],
    finish_reason: string | null,
  ): OpenAIChunkOut {
    return {
      id: this.id,
      object: "chat.completion.chunk",
      model: this.model,
      choices: [{ index: 0, delta, finish_reason }],
    };
  }
}

function mapStopReason(reason: string | null): string {
  switch (reason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "stop_sequence":
      return "stop";
    default:
      return "stop";
  }
}
