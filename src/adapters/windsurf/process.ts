import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/**
 * Vendor boundary: spawn and supervise the vendored WindsurfAPI server.
 *
 * This is the churn-prone part the eng review warned about — the Windsurf
 * Language Server + gRPC subsystem. It lives entirely behind this file so the
 * rest of claude-free never imports vendor/ directly. Upstream fixes arrive via
 * `git subtree pull`; only this file cares how the server boots.
 *
 * The vendored server (src/adapters/windsurf/vendor) is zero-dep Node and is
 * configured by env. We boot it bound to loopback on an ephemeral port and
 * proxy to its native Anthropic `/v1/messages`.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface WindsurfProcessOptions {
  /** Loopback port for the vendored server. 0 picks an ephemeral port. */
  port?: number;
  /** Internal API key the proxy and adapter share (never the user's secret). */
  internalApiKey?: string;
  /** Path to the Windsurf Language Server binary (LS_BINARY_PATH). */
  lsBinaryPath?: string;
  /** Data dir for the vendored server's state (accounts, logs). */
  dataDir?: string;
  /** Override node executable (defaults to process.execPath). */
  nodePath?: string;
  /** Readiness poll timeout (ms). */
  readyTimeoutMs?: number;
}

export interface WindsurfProcessHandle {
  baseUrl: string;
  stop(): Promise<void>;
  readonly pid: number | undefined;
}

/** Resolve the vendored server entrypoint, tolerant of src vs dist layout. */
export function vendorEntrypoint(): string | null {
  const candidates = [
    join(__dirname, "vendor", "src", "index.js"),
    join(__dirname, "..", "..", "..", "src", "adapters", "windsurf", "vendor", "src", "index.js"),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

/**
 * Spawn the vendored server and wait until it answers. Throws if the
 * entrypoint is missing or the server never becomes ready.
 */
export async function startWindsurfProcess(
  opts: WindsurfProcessOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<WindsurfProcessHandle> {
  const entry = vendorEntrypoint();
  if (!entry) {
    throw new Error(
      "Windsurf vendor entrypoint not found (src/adapters/windsurf/vendor/src/index.js). " +
        "Run: git subtree pull --prefix src/adapters/windsurf/vendor <windsurfapi> master --squash",
    );
  }

  const port = opts.port ?? (await freePort());
  const internalApiKey = opts.internalApiKey ?? `cf-${Math.random().toString(36).slice(2)}`;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    BIND_HOST: "127.0.0.1",
    HOST: "127.0.0.1",
    API_KEY: internalApiKey,
    LOG_LEVEL: process.env["WINDSURF_LOG_LEVEL"] ?? "warn",
  };
  if (opts.lsBinaryPath) env["LS_BINARY_PATH"] = opts.lsBinaryPath;
  if (opts.dataDir) env["DATA_DIR"] = opts.dataDir;

  const child = spawn(opts.nodePath ?? process.execPath, [entry], {
    env,
    stdio: "ignore",
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const handle: WindsurfProcessHandle = {
    baseUrl,
    pid: child.pid,
    stop: () => stopChild(child),
  };

  child.on("error", () => {
    /* surfaced via readiness timeout below */
  });

  await waitForReady(baseUrl, internalApiKey, opts.readyTimeoutMs ?? 20_000, fetchImpl);
  return { ...handle, pid: child.pid };
}

async function waitForReady(
  baseUrl: string,
  apiKey: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(`${baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (res.ok || res.status === 401) return; // server is answering
      lastErr = `status ${res.status}`;
    } catch (e) {
      lastErr = (e as Error).message;
    }
    await sleep(250);
  }
  throw new Error(`Windsurf server did not become ready in ${timeoutMs}ms (${lastErr})`);
}

function stopChild(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Find a free loopback TCP port. */
async function freePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}
