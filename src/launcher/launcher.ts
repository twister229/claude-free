import { spawn } from "node:child_process";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  mkdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

/**
 * "Connect Claude" — two mechanisms (eng review):
 *
 *  1. Wrapper launcher (primary): spawn `claude` with ANTHROPIC_BASE_URL and
 *     ANTHROPIC_API_KEY pre-set in its env. Touches nothing on disk, fully
 *     reversible — when the wrapper exits, the env is gone.
 *
 *  2. Opt-in auto-configure: write Claude Code's settings so plain `claude`
 *     works. Mandatory backup + one-command undo before any write.
 *
 * Cowork / the consumer Claude app cannot be redirected (no base-URL setting);
 * out of scope. Any client that honors ANTHROPIC_BASE_URL works here.
 */

export interface LaunchOptions {
  endpoint: string;
  /** API key the user set for the gateway; gateway accepts any value if unset. */
  apiKey?: string;
  /** Command to launch (default: "claude"). */
  command?: string;
  /** Extra args passed through to the launched command. */
  args?: string[];
}

/** Spawn Claude Code wired to the gateway. Returns the child's exit code. */
export function launchClaude(opts: LaunchOptions): Promise<number> {
  const command = opts.command ?? "claude";
  const env = {
    ...process.env,
    ANTHROPIC_BASE_URL: opts.endpoint,
    ANTHROPIC_API_KEY: opts.apiKey && opts.apiKey.length > 0 ? opts.apiKey : "claude-free",
  };
  return new Promise((resolve, reject) => {
    const child = spawn(command, opts.args ?? [], { stdio: "inherit", env });
    child.on("error", (e) => {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        reject(
          new Error(
            `Could not find '${command}'. Install Claude Code, or pass --command.`,
          ),
        );
      } else reject(e);
    });
    child.on("exit", (code) => resolve(code ?? 0));
  });
}

// ── Opt-in auto-configure ────────────────────────────────────────────────────

/** Claude Code's user settings path. */
export function claudeSettingsPath(): string {
  return join(homedir(), ".claude", "settings.json");
}

export interface AutoConfigureResult {
  settingsPath: string;
  backupPath: string | null;
}

/**
 * Write ANTHROPIC_BASE_URL/API_KEY into Claude Code's settings.env, backing up
 * any existing file first. Returns the backup path so the caller can tell the
 * user how to undo.
 */
export function autoConfigure(endpoint: string, apiKey?: string): AutoConfigureResult {
  const path = claudeSettingsPath();
  mkdirSync(dirname(path), { recursive: true });

  let settings: Record<string, unknown> = {};
  let backupPath: string | null = null;

  if (existsSync(path)) {
    backupPath = `${path}.claude-free.bak`;
    copyFileSync(path, backupPath);
    try {
      settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      settings = {};
    }
  }

  const env =
    typeof settings["env"] === "object" && settings["env"] !== null
      ? (settings["env"] as Record<string, string>)
      : {};
  env["ANTHROPIC_BASE_URL"] = endpoint;
  env["ANTHROPIC_API_KEY"] = apiKey && apiKey.length > 0 ? apiKey : "claude-free";
  settings["env"] = env;

  writeFileSync(path, JSON.stringify(settings, null, 2), { mode: 0o600 });
  return { settingsPath: path, backupPath };
}

/** Restore the backup created by autoConfigure, if present. */
export function undoAutoConfigure(): { restored: boolean; path: string } {
  const path = claudeSettingsPath();
  const backupPath = `${path}.claude-free.bak`;
  if (existsSync(backupPath)) {
    copyFileSync(backupPath, path);
    return { restored: true, path };
  }
  return { restored: false, path };
}
