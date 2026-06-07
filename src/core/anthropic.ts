/**
 * Canonical message format = Anthropic Messages.
 *
 * Per the eng review, the internal spine of claude-free is the Anthropic
 * Messages format. Every adapter translates provider <-> Anthropic. The
 * OpenAI-compatible endpoint translates at the edge. There is no invented
 * neutral format.
 *
 * These types model the subset of the Anthropic Messages API that v0 needs.
 * They are intentionally permissive (e.g. `content` accepts blocks we relay
 * verbatim) so we never drop fields a client sent.
 */

// ── Content blocks ──────────────────────────────────────────────────────────

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ImageBlock {
  type: "image";
  source: {
    type: "base64";
    media_type: string;
    data: string;
  };
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string | Array<TextBlock | ImageBlock>;
  is_error?: boolean;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export type ContentBlock =
  | TextBlock
  | ImageBlock
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock;

// ── Messages & requests ─────────────────────────────────────────────────────

export type Role = "user" | "assistant";

export interface AnthropicMessage {
  role: Role;
  /** Anthropic accepts a bare string or an array of content blocks. */
  content: string | ContentBlock[];
}

export interface ToolDefinition {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export type ToolChoice =
  | { type: "auto" }
  | { type: "any" }
  | { type: "tool"; name: string }
  | { type: "none" };

export interface AnthropicRequest {
  model: string;
  messages: AnthropicMessage[];
  /** Anthropic `system` is a top-level string or block array, not a message. */
  system?: string | TextBlock[];
  max_tokens: number;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  tools?: ToolDefinition[];
  tool_choice?: ToolChoice;
  /** Anything else the client sent that we don't model — relayed where safe. */
  metadata?: Record<string, unknown>;
}

// ── Non-streaming response ──────────────────────────────────────────────────

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "stop_sequence"
  | "tool_use"
  | null;

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface AnthropicResponse {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: ContentBlock[];
  stop_reason: StopReason;
  stop_sequence: string | null;
  usage: Usage;
}

// ── Streaming SSE events ────────────────────────────────────────────────────
//
// Anthropic streams these event types over SSE. We model them as a tagged
// union so the gateway can relay them verbatim and so the failover rule
// ("once message_start is emitted, the stream is COMMITTED") is enforceable
// by inspecting event.type.

export interface MessageStartEvent {
  type: "message_start";
  message: Omit<AnthropicResponse, "content" | "stop_reason" | "stop_sequence"> & {
    content: [];
    stop_reason: null;
    stop_sequence: null;
  };
}

export interface ContentBlockStartEvent {
  type: "content_block_start";
  index: number;
  content_block: ContentBlock;
}

export interface ContentBlockDeltaEvent {
  type: "content_block_delta";
  index: number;
  delta:
    | { type: "text_delta"; text: string }
    | { type: "input_json_delta"; partial_json: string }
    | { type: "thinking_delta"; thinking: string }
    | { type: "signature_delta"; signature: string };
}

export interface ContentBlockStopEvent {
  type: "content_block_stop";
  index: number;
}

export interface MessageDeltaEvent {
  type: "message_delta";
  delta: { stop_reason: StopReason; stop_sequence: string | null };
  usage: { output_tokens: number };
}

export interface MessageStopEvent {
  type: "message_stop";
}

export interface PingEvent {
  type: "ping";
}

/** Anthropic surfaces mid-stream failures as an `error` event. */
export interface ErrorEvent {
  type: "error";
  error: { type: string; message: string };
}

export type AnthropicSSEEvent =
  | MessageStartEvent
  | ContentBlockStartEvent
  | ContentBlockDeltaEvent
  | ContentBlockStopEvent
  | MessageDeltaEvent
  | MessageStopEvent
  | PingEvent
  | ErrorEvent;

/**
 * The set of event types that, once emitted, COMMIT the stream — after which
 * failover is forbidden (the client has already begun receiving a response).
 * The router/gateway uses this to enforce the pre-first-token-only rule.
 */
export const COMMITTING_EVENT_TYPES: ReadonlySet<AnthropicSSEEvent["type"]> =
  new Set(["message_start"]);
