/**
 * Anthropic <-> OpenAI translation.
 *
 * claude-free's canonical format is Anthropic Messages. Providers that speak
 * OpenAI Chat Completions (OpenRouter, and most others) translate here:
 *
 *   request:   AnthropicRequest        -> OpenAI ChatCompletionRequest
 *   response:  OpenAI SSE chunks        -> Anthropic SSE events
 *
 * This file is pure (no I/O) so it is exhaustively unit-testable.
 */

import type {
  AnthropicRequest,
  AnthropicMessage,
  AnthropicSSEEvent,
  ContentBlock,
  TextBlock,
  ToolDefinition,
} from "../core/anthropic.js";

// ── OpenAI shapes (subset) ──────────────────────────────────────────────────

export interface OpenAIToolCall {
  index?: number;
  id?: string;
  type?: "function";
  function: { name?: string; arguments?: string };
}

export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | Array<Record<string, unknown>>;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAITool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAIChatRequest {
  model: string;
  messages: OpenAIMessage[];
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  stream?: boolean;
  tools?: OpenAITool[];
  tool_choice?:
    | "auto"
    | "none"
    | "required"
    | { type: "function"; function: { name: string } };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function systemToString(system: AnthropicRequest["system"]): string | undefined {
  if (system === undefined) return undefined;
  if (typeof system === "string") return system;
  return system.map((b) => b.text).join("\n");
}

function blocksToText(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

// ── Request: Anthropic -> OpenAI ────────────────────────────────────────────

/**
 * Translate a canonical Anthropic request into an OpenAI Chat Completions
 * request. Handles system prompt hoisting, tool_use/tool_result mapping, and
 * tool_choice. Image blocks are mapped to OpenAI's image_url content parts.
 */
export function anthropicToOpenAIRequest(
  req: AnthropicRequest,
): OpenAIChatRequest {
  const messages: OpenAIMessage[] = [];

  const system = systemToString(req.system);
  if (system !== undefined && system.length > 0) {
    messages.push({ role: "system", content: system });
  }

  for (const msg of req.messages) {
    translateMessage(msg, messages);
  }

  const out: OpenAIChatRequest = {
    model: req.model,
    messages,
    max_tokens: req.max_tokens,
  };
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.top_p !== undefined) out.top_p = req.top_p;
  if (req.stop_sequences !== undefined) out.stop = req.stop_sequences;
  if (req.stream !== undefined) out.stream = req.stream;

  if (req.tools && req.tools.length > 0) {
    out.tools = req.tools.map(toolToOpenAI);
  }
  if (req.tool_choice) {
    out.tool_choice = toolChoiceToOpenAI(req.tool_choice);
  }
  return out;
}

function toolToOpenAI(t: ToolDefinition): OpenAITool {
  return {
    type: "function",
    function: {
      name: t.name,
      ...(t.description !== undefined ? { description: t.description } : {}),
      parameters: t.input_schema,
    },
  };
}

function toolChoiceToOpenAI(
  tc: NonNullable<AnthropicRequest["tool_choice"]>,
): OpenAIChatRequest["tool_choice"] {
  switch (tc.type) {
    case "auto":
      return "auto";
    case "any":
      return "required";
    case "none":
      return "none";
    case "tool":
      return { type: "function", function: { name: tc.name } };
  }
}

/**
 * One Anthropic message can expand into several OpenAI messages: assistant
 * tool_use blocks become an assistant message with tool_calls, and user
 * tool_result blocks become separate `tool` role messages.
 */
function translateMessage(msg: AnthropicMessage, out: OpenAIMessage[]): void {
  if (typeof msg.content === "string") {
    out.push({ role: msg.role, content: msg.content });
    return;
  }

  const textParts: string[] = [];
  const imageParts: Array<Record<string, unknown>> = [];
  const toolCalls: OpenAIToolCall[] = [];
  const toolResults: OpenAIMessage[] = [];

  for (const block of msg.content) {
    switch (block.type) {
      case "text":
        textParts.push(block.text);
        break;
      case "image":
        imageParts.push({
          type: "image_url",
          image_url: {
            url: `data:${block.source.media_type};base64,${block.source.data}`,
          },
        });
        break;
      case "tool_use":
        toolCalls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
        break;
      case "tool_result": {
        const content =
          typeof block.content === "string"
            ? block.content
            : blocksToText(block.content as ContentBlock[]);
        toolResults.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content,
        });
        break;
      }
      case "thinking":
        // Thinking blocks are not represented in OpenAI input; drop silently.
        break;
    }
  }

  if (msg.role === "assistant") {
    const assistant: OpenAIMessage = {
      role: "assistant",
      content: textParts.length > 0 ? textParts.join("") : null,
    };
    if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
    // Only push if it carries content or tool calls.
    if (assistant.content !== null || toolCalls.length > 0) out.push(assistant);
  } else {
    // user message: text + images as a content-part array (or plain string).
    if (imageParts.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (textParts.length > 0) {
        parts.push({ type: "text", text: textParts.join("") });
      }
      parts.push(...imageParts);
      out.push({ role: "user", content: parts });
    } else if (textParts.length > 0) {
      out.push({ role: "user", content: textParts.join("") });
    }
    // tool_result blocks follow as separate tool messages.
    out.push(...toolResults);
  }
}
