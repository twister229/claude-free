import type { ProviderAdapter } from "../core/adapter.js";
import { OpenRouterAdapter } from "../adapters/openrouter/adapter.js";
import { WindsurfAdapter } from "../adapters/windsurf/adapter.js";
import {
  loadConfig,
  saveConfig,
  getProvider,
  type Config,
} from "../config/config.js";

/**
 * Builds live adapter instances from config and persists credential changes
 * back to the config file. This is the single place that knows how to map a
 * provider id -> adapter constructor, so adding provider #3 touches only here
 * plus the adapter itself.
 *
 * The Windsurf adapter is intentionally NOT wired yet — it lands as a vendored
 * subsystem (git subtree) behind its own typed adapter. Until then the
 * registry simply skips an enabled "windsurf" entry with a clear note.
 */

export interface BuiltRegistry {
  config: Config;
  adapters: ProviderAdapter[];
  /** ids present in config but not yet implemented (e.g. windsurf in v0 WIP). */
  unimplemented: string[];
}

export function buildRegistry(config: Config = loadConfig()): BuiltRegistry {
  const adapters: ProviderAdapter[] = [];
  const unimplemented: string[] = [];

  for (const pc of config.providers) {
    if (!pc.enabled) continue;
    switch (pc.id) {
      case "openrouter": {
        adapters.push(
          new OpenRouterAdapter({
            ...(pc.credential !== undefined ? { apiKey: pc.credential } : {}),
            onCredential: (value: string) => {
              persistCredential(config, "openrouter", value);
            },
          }),
        );
        break;
      }
      case "windsurf": {
        adapters.push(
          new WindsurfAdapter({
            ...(pc.credential !== undefined ? { token: pc.credential } : {}),
            ...(typeof pc.options?.["lsBinaryPath"] === "string"
              ? { lsBinaryPath: pc.options["lsBinaryPath"] as string }
              : {}),
            ...(typeof pc.options?.["dataDir"] === "string"
              ? { dataDir: pc.options["dataDir"] as string }
              : {}),
            ...(typeof pc.options?.["baseUrl"] === "string"
              ? { baseUrl: pc.options["baseUrl"] as string }
              : {}),
            // Consent persists in provider options; flipped by the dashboard.
            lsDownloadConsent: () => {
              const fresh = getProvider(config, "windsurf");
              return fresh?.options?.["lsDownloadConsent"] === true;
            },
            onCredential: (value: string) => {
              persistCredential(config, "windsurf", value);
            },
          }),
        );
        break;
      }
      default:
        unimplemented.push(pc.id);
    }
  }

  return { config, adapters, unimplemented };
}

/** Persist a credential into the config file (0600), keeping memory in sync. */
export function persistCredential(
  config: Config,
  providerId: string,
  value: string,
): void {
  const pc = getProvider(config, providerId);
  if (pc) {
    pc.credential = value;
    pc.enabled = value.length > 0 ? true : pc.enabled;
  } else {
    config.providers.push({ id: providerId, enabled: true, credential: value });
  }
  saveConfig(config);
}

/** Enable/disable a provider and persist. */
export function setProviderEnabled(
  config: Config,
  providerId: string,
  enabled: boolean,
): void {
  const pc = getProvider(config, providerId);
  if (pc) pc.enabled = enabled;
  else config.providers.push({ id: providerId, enabled });
  saveConfig(config);
}

/** Set a single provider option key and persist (0600). */
export function setProviderOption(
  config: Config,
  providerId: string,
  key: string,
  value: unknown,
): void {
  let pc = getProvider(config, providerId);
  if (!pc) {
    pc = { id: providerId, enabled: false };
    config.providers.push(pc);
  }
  pc.options = { ...(pc.options ?? {}), [key]: value };
  saveConfig(config);
}
