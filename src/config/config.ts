import { homedir } from "node:os";
import { join } from "node:path";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

/**
 * Local config. Holds provider secrets, so the file is written with 0600
 * permissions and lives under the user's config dir (never the repo).
 *
 *   ~/.config/claude-free/config.json
 *
 * Security (eng review): secrets never logged; 0600 perms; gateway binds
 * 127.0.0.1 unless `bindAddress` is explicitly widened.
 */

export interface ProviderConfig {
  /** Adapter id, e.g. "openrouter" | "windsurf". */
  id: string;
  enabled: boolean;
  /** Opaque per-adapter secret material (api key, token). Never logged. */
  credential?: string;
  /** Adapter-specific settings (e.g. windsurf LS binary path). */
  options?: Record<string, unknown>;
}

export interface Config {
  /** Port the gateway listens on. */
  port: number;
  /** Bind address. Defaults to loopback; widen only with explicit intent. */
  bindAddress: string;
  /**
   * Failover order. Models are matched against each provider in turn; the
   * first enabled, healthy provider that serves the model wins.
   */
  providerOrder: string[];
  providers: ProviderConfig[];
  /**
   * Optional explicit model aliases: requested id -> provider-native id.
   * Lets a user pin e.g. "claude-sonnet-4-6" to "anthropic/claude-3.5-sonnet"
   * without editing code. The resolver also does suffix matching automatically.
   */
  modelAliases?: Record<string, string>;
}

export const DEFAULT_CONFIG: Config = {
  port: 4000,
  bindAddress: "127.0.0.1",
  providerOrder: ["windsurf", "openrouter"],
  providers: [
    { id: "windsurf", enabled: false },
    { id: "openrouter", enabled: false },
  ],
};

export function configDir(): string {
  // Respect XDG_CONFIG_HOME when set, else ~/.config.
  const xdg = process.env["XDG_CONFIG_HOME"];
  const base = xdg && xdg.trim().length > 0 ? xdg : join(homedir(), ".config");
  return join(base, "claude-free");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

/**
 * Merge a partial parsed config over defaults so a stale or partial file never
 * crashes startup. Unknown keys are preserved on providers via `options`.
 */
function mergeWithDefaults(parsed: unknown): Config {
  if (typeof parsed !== "object" || parsed === null) return { ...DEFAULT_CONFIG };
  const p = parsed as Partial<Config>;
  const providers =
    Array.isArray(p.providers) && p.providers.length > 0
      ? p.providers.map((pc) => ({
          id: String(pc.id),
          enabled: Boolean(pc.enabled),
          ...(pc.credential !== undefined ? { credential: pc.credential } : {}),
          ...(pc.options !== undefined ? { options: pc.options } : {}),
        }))
      : DEFAULT_CONFIG.providers.map((x) => ({ ...x }));
  return {
    port: typeof p.port === "number" ? p.port : DEFAULT_CONFIG.port,
    bindAddress:
      typeof p.bindAddress === "string" && p.bindAddress.length > 0
        ? p.bindAddress
        : DEFAULT_CONFIG.bindAddress,
    providerOrder:
      Array.isArray(p.providerOrder) && p.providerOrder.length > 0
        ? p.providerOrder.map(String)
        : [...DEFAULT_CONFIG.providerOrder],
    providers,
    ...(p.modelAliases && typeof p.modelAliases === "object"
      ? { modelAliases: p.modelAliases }
      : {}),
  };
}

export function loadConfig(): Config {
  const path = configPath();
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  try {
    const raw = readFileSync(path, "utf8");
    return mergeWithDefaults(JSON.parse(raw));
  } catch {
    // Corrupt file: fall back to defaults rather than crash. The dashboard
    // can rewrite a clean file on next save.
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: Config): void {
  const dir = configDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = configPath();
  writeFileSync(path, JSON.stringify(config, null, 2), { mode: 0o600 });
  // Enforce perms even if the file pre-existed with looser bits.
  chmodSync(path, 0o600);
}

/** Look up a provider's config block, or undefined. */
export function getProvider(config: Config, id: string): ProviderConfig | undefined {
  return config.providers.find((p) => p.id === id);
}

/**
 * Redact secrets for any surface that leaves the process (dashboard JSON,
 * logs). Replaces credentials with a presence indicator.
 */
export function redactConfig(config: Config): Config {
  return {
    ...config,
    providers: config.providers.map((p) => ({
      ...p,
      ...(p.credential !== undefined
        ? { credential: p.credential.length > 0 ? "***set***" : "" }
        : {}),
    })),
  };
}
