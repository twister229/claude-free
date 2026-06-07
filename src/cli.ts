import { startServer } from "./app/server.js";
import { loadConfig } from "./config/config.js";
import {
  launchClaude,
  autoConfigure,
  undoAutoConfigure,
} from "./launcher/launcher.js";

/**
 * claude-free CLI.
 *
 *   claude-free                 start the gateway + dashboard (default)
 *   claude-free serve           same as above
 *   claude-free run [-- args]   start gateway, then launch Claude Code wired to it
 *   claude-free configure       opt-in: write Claude Code settings (with backup)
 *   claude-free unconfigure     restore the settings backup
 *   claude-free --help
 */

function parseArgs(argv: string[]): { cmd: string; rest: string[] } {
  const [, , maybeCmd, ...rest] = argv;
  const known = ["serve", "run", "configure", "unconfigure", "help", "--help", "-h"];
  if (!maybeCmd || maybeCmd.startsWith("-") && !known.includes(maybeCmd)) {
    return { cmd: "serve", rest: maybeCmd ? [maybeCmd, ...rest] : rest };
  }
  if (!known.includes(maybeCmd)) return { cmd: "serve", rest: [maybeCmd, ...rest] };
  return { cmd: maybeCmd, rest };
}

function printHelp(): void {
  process.stdout.write(
    `claude-free — local proxy unifying free LLM providers for Claude Code\n\n` +
      `Usage:\n` +
      `  claude-free [serve]        Start the gateway + dashboard\n` +
      `  claude-free run [-- ...]   Start the gateway, then launch Claude Code wired to it\n` +
      `  claude-free configure      Write Claude Code settings to use the gateway (backs up first)\n` +
      `  claude-free unconfigure    Restore the settings backup\n` +
      `  claude-free help           Show this help\n\n` +
      `Config: ~/.config/claude-free/config.json (0600)\n`,
  );
}

async function cmdServe(): Promise<void> {
  const server = await startServer();
  process.stdout.write(
    `claude-free listening on ${server.endpoint}\n` +
      `Dashboard: ${server.endpoint}/dashboard\n` +
      `Point Claude Code here: ANTHROPIC_BASE_URL=${server.endpoint}\n`,
  );
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdRun(rest: string[]): Promise<void> {
  const server = await startServer();
  process.stdout.write(`claude-free gateway on ${server.endpoint}\n`);
  // Strip a leading "--" separator if present.
  const args = rest[0] === "--" ? rest.slice(1) : rest;
  const apiKey = firstProviderCredential();
  try {
    const code = await launchClaude({
      endpoint: server.endpoint,
      ...(apiKey ? { apiKey } : {}),
      args,
    });
    await server.close();
    process.exit(code);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    await server.close();
    process.exit(1);
  }
}

function firstProviderCredential(): string | undefined {
  const cfg = loadConfig();
  // The gateway accepts any ANTHROPIC_API_KEY; we just pass something non-empty.
  return cfg.providers.find((p) => p.credential)?.credential;
}

function cmdConfigure(): void {
  const cfg = loadConfig();
  const endpoint = `http://${cfg.bindAddress}:${cfg.port}`;
  const result = autoConfigure(endpoint);
  process.stdout.write(
    `Wrote ${result.settingsPath} to use ${endpoint}.\n` +
      (result.backupPath
        ? `Backup saved to ${result.backupPath}. Undo with: claude-free unconfigure\n`
        : `No prior settings; undo with: claude-free unconfigure\n`),
  );
}

function cmdUnconfigure(): void {
  const r = undoAutoConfigure();
  process.stdout.write(
    r.restored
      ? `Restored ${r.path} from backup.\n`
      : `No backup found for ${r.path}; nothing to restore.\n`,
  );
}

export async function main(argv: string[] = process.argv): Promise<void> {
  const { cmd, rest } = parseArgs(argv);
  switch (cmd) {
    case "serve":
      await cmdServe();
      break;
    case "run":
      await cmdRun(rest);
      break;
    case "configure":
      cmdConfigure();
      break;
    case "unconfigure":
      cmdUnconfigure();
      break;
    default:
      printHelp();
  }
}
