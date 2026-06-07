import type { ModelInfo, ProviderAdapter } from "../core/adapter.js";

/**
 * Model resolution + catalog cache.
 *
 * Why this exists (review P1): Claude Code requests Anthropic model ids like
 * `claude-sonnet-4-6`, but providers advertise their own ids — OpenRouter
 * namespaces them as `anthropic/claude-3.5-sonnet`. Exact-id matching would
 * 400 every real Claude Code request. The resolver maps a requested id to a
 * provider's native id via, in priority order:
 *
 *   1. explicit alias  (config `modelAliases`: requested -> provider-native)
 *   2. exact id match
 *   3. suffix/segment match (provider id ends with `/<requested>` or equals it
 *      after stripping a namespace) — handles `anthropic/<x>` vs `<x>`
 *
 * Why caching (review P2): selection used to call listModels() (a network
 * round-trip for OpenRouter) on every chat request. The cache holds each
 * adapter's catalog for a short TTL so the hot path stays local.
 */

export interface ResolvedModel {
  adapter: ProviderAdapter;
  /** The provider-native model id to send downstream. */
  providerModelId: string;
}

const DEFAULT_TTL_MS = 60_000;

export class ModelResolver {
  private readonly aliases: Record<string, string>;
  private readonly ttlMs: number;
  private cache = new Map<string, { at: number; models: ModelInfo[] }>();

  constructor(opts: { aliases?: Record<string, string>; ttlMs?: number } = {}) {
    this.aliases = opts.aliases ?? {};
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  }

  /** Catalog for one adapter, cached with TTL. Failures cache as empty briefly. */
  async catalog(adapter: ProviderAdapter): Promise<ModelInfo[]> {
    const hit = this.cache.get(adapter.id);
    const now = Date.now();
    if (hit && now - hit.at < this.ttlMs) return hit.models;
    let models: ModelInfo[] = [];
    try {
      models = await adapter.listModels();
    } catch {
      models = [];
    }
    this.cache.set(adapter.id, { at: now, models });
    return models;
  }

  /** Drop cached catalogs (e.g. after a credential change enables more models). */
  invalidate(adapterId?: string): void {
    if (adapterId) this.cache.delete(adapterId);
    else this.cache.clear();
  }

  /**
   * Resolve a requested model id against one adapter's catalog. Returns the
   * provider-native id to send, or null if this adapter can't serve it.
   */
  resolveFor(requested: string, models: ModelInfo[]): string | null {
    if (models.length === 0) {
      // Adapter advertises nothing (e.g. catalog fetch failed or open-ended
      // provider). If an alias points somewhere, honor it; otherwise we can't
      // claim this adapter serves the model.
      return this.aliases[requested] ?? null;
    }

    const ids = models.map((m) => m.id);

    // 1. explicit alias
    const alias = this.aliases[requested];
    if (alias && ids.includes(alias)) return alias;

    // 2. exact match
    if (ids.includes(requested)) return requested;

    // 3. suffix/segment match: provider id "vendor/<requested>" or a provider
    //    id whose last path segment equals the requested id.
    const reqLast = lastSegment(requested);
    for (const id of ids) {
      if (id === requested) return id;
      if (id.endsWith(`/${requested}`)) return id;
      if (lastSegment(id) === reqLast) return id;
    }
    return null;
  }
}

function lastSegment(id: string): string {
  const i = id.lastIndexOf("/");
  return i === -1 ? id : id.slice(i + 1);
}
