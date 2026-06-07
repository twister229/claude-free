import type {
  AdapterCapabilities,
  AuthHooks,
  AuthStatus,
  HealthState,
  ModelInfo,
  ProviderAdapter,
} from "../../core/adapter.js";
import type { AnthropicRequest, AnthropicSSEEvent } from "../../core/anthropic.js";
import { AdapterError, WindsurfAuthExpired, LSDownloadConsentRequired } from "../../core/errors.js";
import { parseSSE } from "../../translate/sse.js";
import {
  startWindsurfProcess,
  lsBinaryPresent,
  resolveLsBinaryPath,
  type WindsurfProcessHandle,
  type WindsurfProcessOptions,
} from "./process.js";

/**
 * Windsurf adapter — the reverse-engineered free-tier wedge.
 *
 * The vendored WindsurfAPI server (src/adapters/windsurf/vendor) speaks the
 * Anthropic Messages API natively on /v1/messages, so this adapter does NO
 * translation: it forwards the canonical request and re-yields the server's
 * Anthropic SSE events verbatim. All the gRPC/Language-Server complexity lives
 * behind process.ts (the vendor boundary).
 *
 * Testability: inject `baseUrl` + `fetchImpl` to talk to a mock and skip the
 * real process spawn entirely. In production, the process is started lazily on
 * first use.
 */

export interface WindsurfAdapterOptions {
  /** Internal API key shared with the vendored server. */
  internalApiKey?: string;
  /** Path to the Windsurf Language Server binary. */
  lsBinaryPath?: string;
  /** Data dir for the vendored server. */
  dataDir?: string;
  /**
   * Pre-resolved base URL of an already-running server. When set, the adapter
   * does NOT spawn a process (used by tests and external orchestration).
   */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Auth token the user pasted (windsurf.com/show-auth-token). */
  token?: string;
  onCredential?: (value: string) => void;
  /**
   * First-run gate: the vendored server auto-downloads the Language Server
   * binary if missing. We refuse to spawn until this returns true, so the
   * download never happens without explicit consent. Defaults to deny.
   * The dashboard flips this once the user approves.
   */
  lsDownloadConsent?: () => boolean | Promise<boolean>;
}

export class WindsurfAdapter implements ProviderAdapter {
  readonly id = "windsurf";
  readonly capabilities: AdapterCapabilities = {
    tools: true,
    streaming: true,
    thinking: true,
  };

  private readonly fetchImpl: typeof fetch;
  private readonly internalApiKey: string;
  private readonly procOpts: WindsurfProcessOptions;
  private readonly onCredential: ((value: string) => void) | undefined;
  private readonly lsDownloadConsent: (() => boolean | Promise<boolean>) | undefined;
  private readonly explicitLsBinaryPath: string | undefined;

  private token: string | undefined;
  private externalBaseUrl: string | undefined;
  private proc: WindsurfProcessHandle | undefined;
  private starting: Promise<WindsurfProcessHandle> | undefined;
  private lastError: string | undefined;

  constructor(opts: WindsurfAdapterOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.internalApiKey = opts.internalApiKey ?? `cf-${Math.random().toString(36).slice(2)}`;
    this.externalBaseUrl = opts.baseUrl;
    this.token = opts.token;
    this.onCredential = opts.onCredential;
    this.lsDownloadConsent = opts.lsDownloadConsent;
    this.explicitLsBinaryPath = opts.lsBinaryPath;
    this.procOpts = {
      internalApiKey: this.internalApiKey,
      ...(opts.lsBinaryPath ? { lsBinaryPath: opts.lsBinaryPath } : {}),
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    };
  }

  readonly auth: AuthHooks = {
    kind: "token",
    status: (): AuthStatus =>
      this.token && this.token.length > 0
        ? { authenticated: true }
        : {
            authenticated: false,
            needs: "login",
            detail: "paste a Windsurf token from windsurf.com/show-auth-token",
          },
    setCredential: (value: string): void => {
      this.token = value;
      this.onCredential?.(value);
      // A new token may need pushing to a running server; do it best-effort.
      void this.registerToken(value);
    },
  };

  health(): HealthState {
    if (!this.token || this.token.length === 0) {
      return { status: "down", detail: "no Windsurf token" };
    }
    if (this.lastError) {
      return { status: "degraded", detail: this.lastError };
    }
    return { status: "healthy" };
  }

  async listModels(): Promise<ModelInfo[]> {
    if (!this.token) return [];
    let base: string;
    try {
      base = await this.ensureServer();
    } catch {
      return [];
    }
    try {
      const res = await this.fetchImpl(`${base}/v1/models`, {
        headers: { Authorization: `Bearer ${this.internalApiKey}` },
      });
      if (!res.ok) return [];
      const body = (await res.json()) as { data?: Array<{ id: string }> };
      return (body.data ?? []).map((m) => ({
        id: m.id,
        provider: this.id,
        // Claude family is the reliable tool-calling path on Windsurf.
        toolReliability: m.id.includes("claude")
          ? ("stable" as const)
          : ("degraded" as const),
      }));
    } catch {
      return [];
    }
  }

  async *chatStream(
    req: AnthropicRequest,
    signal: AbortSignal,
  ): AsyncIterable<AnthropicSSEEvent> {
    if (!this.token || this.token.length === 0) {
      throw new WindsurfAuthExpired("no Windsurf token configured");
    }
    const base = await this.ensureServer();

    let res: Response;
    try {
      res = await this.fetchImpl(`${base}/v1/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.internalApiKey}`,
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ ...req, stream: true }),
        signal,
      });
    } catch (e) {
      throw new AdapterError(this.id, `request failed: ${(e as Error).message}`);
    }

    if (res.status === 401 || res.status === 403) {
      this.lastError = "auth rejected";
      throw new WindsurfAuthExpired(`Windsurf rejected the token (${res.status})`);
    }
    if (!res.ok || !res.body) {
      const text = await safeText(res);
      throw new AdapterError(this.id, `upstream ${res.status}: ${text.slice(0, 200)}`);
    }

    this.lastError = undefined;
    // The vendored server already emits Anthropic SSE — parse and re-yield.
    for await (const data of parseSSE(res.body)) {
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data) as AnthropicSSEEvent;
      } catch {
        // skip malformed lines rather than abort the stream
      }
    }
  }

  /** Stop the managed process, if we started one. */
  async dispose(): Promise<void> {
    if (this.proc) {
      await this.proc.stop();
      this.proc = undefined;
    }
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async ensureServer(): Promise<string> {
    if (this.externalBaseUrl) return this.externalBaseUrl;
    if (this.proc) return this.proc.baseUrl;

    // First-run consent gate: the vendored server auto-downloads the Language
    // Server binary if missing. Refuse to spawn until the user approves, so a
    // network download never happens silently.
    if (!lsBinaryPresent(this.explicitLsBinaryPath)) {
      const approved = this.lsDownloadConsent
        ? await this.lsDownloadConsent()
        : false;
      if (!approved) {
        throw new LSDownloadConsentRequired(
          resolveLsBinaryPath(this.explicitLsBinaryPath),
        );
      }
    }

    if (!this.starting) {
      this.starting = startWindsurfProcess(this.procOpts, this.fetchImpl)
        .then(async (handle) => {
          this.proc = handle;
          if (this.token) await this.registerToken(this.token);
          return handle;
        })
        .catch((e) => {
          this.starting = undefined;
          this.lastError = (e as Error).message;
          throw new AdapterError(this.id, `failed to start Windsurf server: ${(e as Error).message}`);
        });
    }
    const handle = await this.starting;
    return handle.baseUrl;
  }

  /** Push a token into a running vendored server's account pool. */
  private async registerToken(token: string): Promise<void> {
    const base = this.externalBaseUrl ?? this.proc?.baseUrl;
    if (!base) return;
    try {
      await this.fetchImpl(`${base}/auth/login`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.internalApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      });
    } catch {
      // best-effort; chatStream surfaces real auth failures
    }
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
