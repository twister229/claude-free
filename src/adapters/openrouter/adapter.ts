import type {
  AdapterCapabilities,
  AuthHooks,
  AuthStatus,
  HealthState,
  ModelInfo,
  ProviderAdapter,
} from "../../core/adapter.js";
import type { AnthropicRequest, AnthropicSSEEvent } from "../../core/anthropic.js";
import { AdapterError, OpenRouterAuthError } from "../../core/errors.js";
import { anthropicToOpenAIRequest } from "../../translate/anthropic-openai.js";
import { parseSSE } from "../../translate/sse.js";
import {
  openAIStreamToAnthropic,
  type OpenAIStreamChunk,
} from "../../translate/stream-openai-anthropic.js";

/**
 * OpenRouter adapter — the simple one. OpenRouter speaks OpenAI Chat
 * Completions, so this adapter is a thin translation shell: Anthropic in,
 * OpenAI out, OpenAI SSE back, Anthropic SSE out.
 *
 * `fetchImpl` is injectable so the conformance + integration suites drive it
 * with a mock instead of the network.
 */

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

export interface OpenRouterAdapterOptions {
  /** API key. When absent, the adapter reports unauthenticated. */
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Setter the dashboard calls to persist a new key (wired by the gateway). */
  onCredential?: (value: string) => void;
}

export class OpenRouterAdapter implements ProviderAdapter {
  readonly id = "openrouter";
  readonly capabilities: AdapterCapabilities = {
    tools: true,
    streaming: true,
    thinking: false,
  };

  private apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onCredential: ((value: string) => void) | undefined;
  private rateLimitedUntil = 0;

  constructor(opts: OpenRouterAdapterOptions = {}) {
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl ?? OPENROUTER_BASE;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onCredential = opts.onCredential;
  }

  readonly auth: AuthHooks = {
    kind: "api_key",
    status: (): AuthStatus =>
      this.apiKey && this.apiKey.length > 0
        ? { authenticated: true }
        : { authenticated: false, needs: "api_key" },
    setCredential: (value: string): void => {
      this.apiKey = value;
      this.onCredential?.(value);
    },
  };

  health(): HealthState {
    if (!this.apiKey || this.apiKey.length === 0) {
      return { status: "down", detail: "no API key" };
    }
    if (Date.now() < this.rateLimitedUntil) {
      return { status: "rate_limited", rateLimitedUntil: this.rateLimitedUntil };
    }
    return { status: "healthy" };
  }

  async listModels(): Promise<ModelInfo[]> {
    if (!this.apiKey) return [];
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (!res.ok) return [];
      const body = (await res.json()) as { data?: Array<{ id: string }> };
      return (body.data ?? []).map((m) => ({
        id: m.id,
        provider: this.id,
        toolReliability: "unknown" as const,
      }));
    } catch {
      return [];
    }
  }

  async *chatStream(
    req: AnthropicRequest,
    signal: AbortSignal,
  ): AsyncIterable<AnthropicSSEEvent> {
    if (!this.apiKey || this.apiKey.length === 0) {
      throw new OpenRouterAuthError("OpenRouter API key not configured");
    }

    const openaiReq = { ...anthropicToOpenAIRequest(req), stream: true };

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(openaiReq),
        signal,
      });
    } catch (e) {
      // Network failure before any token = failover-eligible.
      throw new AdapterError(this.id, `request failed: ${(e as Error).message}`);
    }

    if (res.status === 401 || res.status === 403) {
      throw new OpenRouterAuthError(`OpenRouter rejected the API key (${res.status})`);
    }
    if (res.status === 429) {
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
      this.rateLimitedUntil = Date.now() + retryAfter * 1000;
      throw new AdapterError(this.id, `rate limited (429), retry after ${retryAfter}s`);
    }
    if (!res.ok || !res.body) {
      const text = await safeText(res);
      throw new AdapterError(this.id, `upstream ${res.status}: ${text.slice(0, 200)}`);
    }

    // Translate the OpenAI SSE byte stream into Anthropic events.
    const chunks = parseOpenAIChunks(res.body);
    yield* openAIStreamToAnthropic(chunks, req.model);
  }
}

/** Parse an OpenAI SSE body into typed chunk objects, honoring `[DONE]`. */
async function* parseOpenAIChunks(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<OpenAIStreamChunk> {
  for await (const data of parseSSE(body)) {
    if (data === "[DONE]") return;
    try {
      yield JSON.parse(data) as OpenAIStreamChunk;
    } catch {
      // Skip malformed lines rather than abort the whole stream.
    }
  }
}

function parseRetryAfter(header: string | null): number {
  if (!header) return 30;
  const n = Number(header);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
