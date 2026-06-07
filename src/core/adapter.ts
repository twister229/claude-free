import type {
  AnthropicRequest,
  AnthropicSSEEvent,
} from "./anthropic.js";

/**
 * The ProviderAdapter contract — the load-bearing interface of claude-free.
 *
 * Per the eng review: this contract IS the product. Adding provider #3 means
 * implementing this interface and passing the conformance suite. The gateway
 * and router know nothing about any specific provider.
 *
 * Translation direction: adapters translate provider <-> canonical Anthropic.
 * `chatStream` consumes a canonical AnthropicRequest and yields canonical
 * Anthropic SSE events. The gateway never re-translates an adapter's output.
 */

export interface ModelInfo {
  /** Model id as the client requests it, e.g. "claude-sonnet-4.6". */
  id: string;
  /** Adapter that serves this model. */
  provider: string;
  /** Human label for the dashboard. */
  displayName?: string;
  /**
   * Tool-call reliability hint surfaced in the dashboard. Free models vary
   * wildly (WindsurfAPI documents Claude-family stable, GPT/GLM flaky).
   */
  toolReliability?: "stable" | "degraded" | "unknown";
}

export type HealthStatus =
  | "healthy"
  | "degraded"
  | "down"
  | "rate_limited";

export interface HealthState {
  status: HealthStatus;
  /** When rate_limited: epoch ms when the provider is expected to recover. */
  rateLimitedUntil?: number;
  /** Human-readable reason for degraded/down, shown in the dashboard. */
  detail?: string;
}

export type AuthKind = "api_key" | "browser_login" | "token";

export interface AuthStatus {
  /** Is the adapter currently authenticated and usable? */
  authenticated: boolean;
  /** What does the dashboard need to prompt for? */
  needs?: "api_key" | "login" | "reauth";
  detail?: string;
}

/**
 * Auth hooks the dashboard drives. Each adapter exposes the kind of auth it
 * needs and the operations the dashboard can invoke.
 */
export interface AuthHooks {
  kind: AuthKind;
  status(): Promise<AuthStatus> | AuthStatus;
  /** Apply a credential the user supplied (api key, or token). */
  setCredential?(value: string): Promise<void> | void;
  /**
   * Begin an interactive (browser) login. Returns a URL the dashboard opens,
   * or void if the adapter drives the browser itself.
   */
  beginLogin?(): Promise<{ url?: string } | void>;
}

export interface AdapterCapabilities {
  tools: boolean;
  streaming: boolean;
  thinking: boolean;
}

export interface ProviderAdapter {
  /** Stable id, e.g. "openrouter" | "windsurf". */
  readonly id: string;

  /** Models this adapter can serve right now (post-auth). */
  listModels(): Promise<ModelInfo[]>;

  /** Current health — drives the router's failover filter and the dashboard. */
  health(): Promise<HealthState> | HealthState;

  /** Auth surface for the dashboard. */
  readonly auth: AuthHooks;

  readonly capabilities: AdapterCapabilities;

  /**
   * Stream a canonical Anthropic response.
   *
   * Contract:
   *  - MUST yield canonical Anthropic SSE events (message_start, deltas, ...).
   *  - If the upstream fails BEFORE the first yielded event, MUST throw an
   *    error (AdapterError or a failover-eligible subclass). The router will
   *    try the next provider.
   *  - Once the first event has been yielded, the stream is COMMITTED. Later
   *    failures MUST be thrown too, but the gateway converts them into a
   *    surfaced SSE `error` event rather than failing over.
   *  - MUST stop promptly when `signal` aborts.
   */
  chatStream(
    req: AnthropicRequest,
    signal: AbortSignal,
  ): AsyncIterable<AnthropicSSEEvent>;
}
