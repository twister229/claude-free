import type { ProviderAdapter, ModelInfo } from "../core/adapter.js";
import type { AnthropicRequest, AnthropicSSEEvent } from "../core/anthropic.js";
import {
  AdapterError,
  AllProvidersRateLimited,
  ClaudeFreeError,
  MidStreamProviderDeath,
  NoAdapterForModel,
} from "../core/errors.js";
import { ModelResolver } from "./model-resolver.js";

/**
 * Router with pre-first-token failover.
 *
 * Eng-review hard rule: failover happens ONLY before the first SSE event is
 * yielded. Once a provider emits its first event the stream is COMMITTED — a
 * later failure becomes a surfaced `error` event (MidStreamProviderDeath),
 * never a silent retry on another provider.
 *
 * Selection: walk `providerOrder`, skip providers that don't serve the model
 * or aren't healthy, and try each in turn until one yields a first event.
 */

export interface RouterOptions {
  adapters: ProviderAdapter[];
  /** Provider ids in failover priority order. */
  providerOrder: string[];
  /** Optional explicit model aliases: requested id -> provider-native id. */
  modelAliases?: Record<string, string>;
  /** Catalog cache TTL in ms (default 60s). */
  catalogTtlMs?: number;
}

interface Candidate {
  adapter: ProviderAdapter;
  /** Provider-native model id this adapter should be sent. */
  providerModelId: string;
}

export class Router {
  private readonly adapters: Map<string, ProviderAdapter>;
  private readonly order: string[];
  private readonly resolver: ModelResolver;

  constructor(opts: RouterOptions) {
    this.adapters = new Map(opts.adapters.map((a) => [a.id, a]));
    this.order = opts.providerOrder.filter((id) => this.adapters.has(id));
    // Append any adapters not named in the order so they remain reachable.
    for (const a of opts.adapters) {
      if (!this.order.includes(a.id)) this.order.push(a.id);
    }
    this.resolver = new ModelResolver({
      ...(opts.modelAliases ? { aliases: opts.modelAliases } : {}),
      ...(opts.catalogTtlMs !== undefined ? { ttlMs: opts.catalogTtlMs } : {}),
    });
  }

  /** Invalidate cached catalogs (e.g. after a credential change). */
  invalidateCatalog(adapterId?: string): void {
    this.resolver.invalidate(adapterId);
  }

  /** Merged model list across all adapters (for /v1/models + dashboard). */
  async listModels(): Promise<ModelInfo[]> {
    const all: ModelInfo[] = [];
    for (const id of this.order) {
      const adapter = this.adapters.get(id)!;
      all.push(...(await this.resolver.catalog(adapter)));
    }
    return all;
  }

  /**
   * Stream a response, failing over across providers before the first token.
   *
   * Throws (caller -> HTTP error) when no provider can even begin streaming.
   * If a provider dies AFTER committing, yields nothing further and throws
   * MidStreamProviderDeath so the gateway can emit an SSE `error` event.
   */
  async *route(
    req: AnthropicRequest,
    signal: AbortSignal,
  ): AsyncGenerator<AnthropicSSEEvent> {
    const candidates = await this.selectCandidates(req.model);

    if (candidates.eligible.length === 0) {
      // Distinguish "rate-limited" from "model genuinely unknown".
      if (candidates.rateLimited.length > 0) {
        throw new AllProvidersRateLimited(
          candidates.rateLimited,
          candidates.soonestRetrySeconds,
        );
      }
      throw new NoAdapterForModel(req.model, await this.knownModelIds());
    }

    const failures: string[] = [];

    for (const candidate of candidates.eligible) {
      const adapter = candidate.adapter;
      // Rewrite the request to the provider-native model id (review P1).
      const downstreamReq =
        candidate.providerModelId === req.model
          ? req
          : { ...req, model: candidate.providerModelId };
      const iterator = adapter
        .chatStream(downstreamReq, signal)
        [Symbol.asyncIterator]();

      let committed = false;
      try {
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) break;
          committed = true; // first yielded event commits the stream
          yield value;
        }
        return; // stream finished cleanly
      } catch (err) {
        if (committed) {
          // Past the point of no failover: surface as a mid-stream death.
          await safeReturn(iterator);
          throw new MidStreamProviderDeath(
            adapter.id,
            err instanceof Error ? err.message : String(err),
          );
        }
        // Pre-stream failure. Failover-eligible errors try the next provider;
        // a hard error (e.g. auth) for the only candidate propagates.
        await safeReturn(iterator);
        const eligible =
          err instanceof ClaudeFreeError ? err.failoverEligible : true;
        failures.push(
          `${adapter.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
        if (!eligible) {
          throw err;
        }
        // else: continue to the next provider
      }
    }

    // Every eligible provider failed pre-stream.
    throw new AdapterError(
      candidates.eligible.map((c) => c.adapter.id).join(","),
      `all providers failed before streaming: ${failures.join(" | ")}`,
    );
  }

  private async selectCandidates(model: string): Promise<{
    eligible: Candidate[];
    rateLimited: string[];
    soonestRetrySeconds: number | null;
  }> {
    const eligible: Candidate[] = [];
    const rateLimited: string[] = [];
    let soonestRetryMs: number | null = null;

    for (const id of this.order) {
      const adapter = this.adapters.get(id)!;
      const models = await this.resolver.catalog(adapter);
      const providerModelId = this.resolver.resolveFor(model, models);
      if (providerModelId === null) continue; // this adapter can't serve it

      const health = await adapter.health();
      if (health.status === "healthy" || health.status === "degraded") {
        eligible.push({ adapter, providerModelId });
      } else if (health.status === "rate_limited") {
        rateLimited.push(adapter.id);
        if (health.rateLimitedUntil !== undefined) {
          soonestRetryMs =
            soonestRetryMs === null
              ? health.rateLimitedUntil
              : Math.min(soonestRetryMs, health.rateLimitedUntil);
        }
      }
      // status "down" -> skip silently
    }

    const soonestRetrySeconds =
      soonestRetryMs === null
        ? null
        : Math.max(0, Math.ceil((soonestRetryMs - Date.now()) / 1000));

    return { eligible, rateLimited, soonestRetrySeconds };
  }

  private async knownModelIds(): Promise<string[]> {
    const ids = new Set<string>();
    for (const id of this.order) {
      for (const m of await this.resolver.catalog(this.adapters.get(id)!)) {
        ids.add(m.id);
      }
    }
    return [...ids];
  }
}

/** Best-effort close of a partially-consumed async iterator. */
async function safeReturn(it: AsyncIterator<unknown>): Promise<void> {
  try {
    await it.return?.(undefined);
  } catch {
    // ignore
  }
}
