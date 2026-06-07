/**
 * Named errors. Per the eng review: every error has a name, no catch-all.
 *
 * The key distinction for the router is `failoverEligible`: an error thrown
 * by an adapter BEFORE the first SSE event means the router may try the next
 * provider. Once a stream is committed, adapter failures become surfaced SSE
 * `error` events instead (see gateway).
 */

export abstract class ClaudeFreeError extends Error {
  abstract readonly code: string;
  /** HTTP status to surface when this error reaches the gateway uncaught. */
  abstract readonly httpStatus: number;
  /** May the router try the next provider in the chain? */
  readonly failoverEligible: boolean = false;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** OpenRouter rejected the API key (401/403). Not failover-eligible by itself. */
export class OpenRouterAuthError extends ClaudeFreeError {
  readonly code = "openrouter_auth_error";
  readonly httpStatus = 401;
}

/** Windsurf Language Server token expired mid-session. Needs re-auth. */
export class WindsurfAuthExpired extends ClaudeFreeError {
  readonly code = "windsurf_auth_expired";
  readonly httpStatus = 401;
  override readonly failoverEligible = true;
}

/** The Windsurf Language Server binary is missing or crashed on spawn. */
export class LSSpawnError extends ClaudeFreeError {
  readonly code = "ls_spawn_error";
  readonly httpStatus = 503;
  override readonly failoverEligible = true;
}

/**
 * The Windsurf Language Server binary is not installed and downloading it
 * requires explicit user consent (first-run gate). Failover-eligible so the
 * gateway can still serve from another provider while the user decides.
 */
export class LSDownloadConsentRequired extends ClaudeFreeError {
  readonly code = "ls_download_consent_required";
  readonly httpStatus = 503;
  override readonly failoverEligible = true;
  /** Where the binary is expected, for the consent prompt. */
  readonly binaryPath: string;

  constructor(binaryPath: string) {
    super(
      `Windsurf Language Server not installed at ${binaryPath}. ` +
        `Downloading it requires consent (see the dashboard).`,
    );
    this.binaryPath = binaryPath;
  }
}

/** Every adapter in the chain is rate-limited. Carries the soonest reset. */
export class AllProvidersRateLimited extends ClaudeFreeError {
  readonly code = "all_providers_rate_limited";
  readonly httpStatus = 429;
  /** Seconds until the soonest provider is available again, if known. */
  readonly retryAfterSeconds: number | null;
  /** Provider ids currently cooling down. */
  readonly providers: string[];

  constructor(providers: string[], retryAfterSeconds: number | null) {
    super(
      `All providers rate-limited: ${providers.join(", ") || "(none healthy)"}`,
    );
    this.providers = providers;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Generic adapter failure thrown BEFORE the first token. Failover-eligible:
 * the router moves to the next provider. Use this (or a subclass) for any
 * upstream error an adapter hits before streaming begins.
 */
export class AdapterError extends ClaudeFreeError {
  readonly code = "adapter_error";
  readonly httpStatus = 502;
  override readonly failoverEligible = true;
  /** Adapter id that produced the error, for logging and the dashboard. */
  readonly adapterId: string;

  constructor(adapterId: string, message: string) {
    super(`[${adapterId}] ${message}`);
    this.adapterId = adapterId;
  }
}

/**
 * A provider died AFTER the stream was committed (first event emitted).
 * The gateway converts this into an Anthropic SSE `error` event; it is NEVER
 * a failover trigger because the client already saw a committed stream.
 */
export class MidStreamProviderDeath extends ClaudeFreeError {
  readonly code = "mid_stream_provider_death";
  readonly httpStatus = 502;
  readonly adapterId: string;

  constructor(adapterId: string, message: string) {
    super(`[${adapterId}] died mid-stream: ${message}`);
    this.adapterId = adapterId;
  }
}

/** No adapter advertises the requested model. */
export class NoAdapterForModel extends ClaudeFreeError {
  readonly code = "no_adapter_for_model";
  readonly httpStatus = 400;
  readonly requestedModel: string;
  readonly availableModels: string[];

  constructor(requestedModel: string, availableModels: string[]) {
    super(`No adapter serves model "${requestedModel}"`);
    this.requestedModel = requestedModel;
    this.availableModels = availableModels;
  }
}

/** Request body failed validation before it reached any adapter. */
export class InvalidRequestError extends ClaudeFreeError {
  readonly code = "invalid_request_error";
  readonly httpStatus = 400;
}
