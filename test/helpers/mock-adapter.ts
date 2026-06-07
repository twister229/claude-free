import type {
  AdapterCapabilities,
  AuthHooks,
  HealthState,
  ModelInfo,
  ProviderAdapter,
} from "../src/core/adapter.js";
import type { AnthropicRequest, AnthropicSSEEvent } from "../src/core/anthropic.js";

/**
 * A scriptable in-memory adapter for router/gateway tests. It can:
 *  - advertise a fixed model list
 *  - report a fixed health state
 *  - emit a scripted sequence of events, or throw before/after first event
 */
export interface MockAdapterScript {
  id: string;
  models?: string[];
  health?: HealthState;
  /** Events to emit before completing. */
  events?: AnthropicSSEEvent[];
  /** Throw this before the first event (failover-eligible path). */
  throwBeforeFirst?: Error;
  /** Throw this after emitting `events` (committed path). */
  throwAfterEvents?: Error;
  capabilities?: AdapterCapabilities;
}

export class MockAdapter implements ProviderAdapter {
  readonly id: string;
  readonly capabilities: AdapterCapabilities;
  /** Records each time chatStream is invoked, for assertions. */
  calls = 0;

  constructor(private readonly script: MockAdapterScript) {
    this.id = script.id;
    this.capabilities = script.capabilities ?? {
      tools: true,
      streaming: true,
      thinking: false,
    };
  }

  readonly auth: AuthHooks = {
    kind: "api_key",
    status: () => ({ authenticated: true }),
  };

  health(): HealthState {
    return this.script.health ?? { status: "healthy" };
  }

  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve(
      (this.script.models ?? ["test-model"]).map((id) => ({
        id,
        provider: this.id,
      })),
    );
  }

  async *chatStream(
    _req: AnthropicRequest,
    _signal: AbortSignal,
  ): AsyncIterable<AnthropicSSEEvent> {
    this.calls++;
    if (this.script.throwBeforeFirst) throw this.script.throwBeforeFirst;
    for (const ev of this.script.events ?? []) {
      yield ev;
    }
    if (this.script.throwAfterEvents) throw this.script.throwAfterEvents;
  }
}

export function textStream(text: string): AnthropicSSEEvent[] {
  return [
    {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
}

export function simpleRequest(model = "test-model"): AnthropicRequest {
  return {
    model,
    max_tokens: 100,
    messages: [{ role: "user", content: "hi" }],
  };
}
