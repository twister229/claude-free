import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { ProviderAdapter } from "../core/adapter.js";
import type { Config } from "../config/config.js";
import { persistCredential, setProviderOption } from "../app/registry.js";

/**
 * Dashboard + config endpoints. Mounted by the gateway via `extraRoutes`.
 *
 *   GET  /                        -> redirect to /dashboard
 *   GET  /dashboard               -> static HTML
 *   GET  /dashboard/api/status    -> provider health + auth + endpoint (redacted)
 *   POST /dashboard/api/credential-> set a provider credential (persisted 0600)
 *   POST /dashboard/api/login     -> begin interactive login (browser adapters)
 *
 * Secrets are never returned by /status — only presence/auth flags.
 */

export interface DashboardDeps {
  config: Config;
  adapters: ProviderAdapter[];
  unimplemented: string[];
  /** Mutable holder: the bound endpoint is known only after listen(). */
  endpointRef: { value: string };
  /** Called after a credential change so cached catalogs refresh. */
  onCredentialChange?: (providerId: string) => void;
}

const __dirname = dirname(fileURLToPath(import.meta.url));

function publicFile(name: string): string | null {
  // Works both from src (dev via bun) and dist (built). Try a few roots.
  const candidates = [
    join(__dirname, "public", name),
    join(__dirname, "..", "..", "src", "dashboard", "public", name),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return readFileSync(c, "utf8");
  }
  return null;
}

export function makeDashboardRoutes(deps: DashboardDeps) {
  return async function dashboardRoutes(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/dashboard")) {
      const html = publicFile("index.html");
      if (html === null) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("dashboard asset missing");
        return true;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return true;
    }

    if (req.method === "GET" && url.pathname === "/dashboard/api/status") {
      const providers = await Promise.all(
        deps.adapters.map(async (a) => {
          const pc = deps.config.providers.find((p) => p.id === a.id);
          return {
            id: a.id,
            health: await a.health(),
            auth: await a.auth.status(),
            capabilities: a.capabilities,
            unimplemented: false,
            // Surface the Windsurf LS-download consent state for the UI.
            lsDownloadConsent:
              a.id === "windsurf"
                ? pc?.options?.["lsDownloadConsent"] === true
                : undefined,
          };
        }),
      );
      for (const id of deps.unimplemented) {
        providers.push({
          id,
          health: { status: "down", detail: "not yet wired" },
          auth: { authenticated: false },
          capabilities: { tools: false, streaming: false, thinking: false },
          unimplemented: true,
          lsDownloadConsent: undefined,
        });
      }
      sendJSON(res, 200, { endpoint: deps.endpointRef.value, providers });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/dashboard/api/credential") {
      try {
        const body = await readJSON(req);
        const provider = String(body.provider ?? "");
        const credential = String(body.credential ?? "");
        const adapter = deps.adapters.find((a) => a.id === provider);
        if (adapter?.auth.setCredential) {
          await adapter.auth.setCredential(credential);
        } else {
          // Persist even if adapter not live yet (e.g. pre-enable).
          persistCredential(deps.config, provider, credential);
        }
        deps.onCredentialChange?.(provider);
        sendJSON(res, 200, { ok: true });
      } catch (e) {
        sendJSON(res, 400, { error: { message: (e as Error).message } });
      }
      return true;
    }

    if (req.method === "POST" && url.pathname === "/dashboard/api/login") {
      try {
        const body = await readJSON(req);
        const provider = String(body.provider ?? "");
        const adapter = deps.adapters.find((a) => a.id === provider);
        if (!adapter?.auth.beginLogin) {
          sendJSON(res, 400, { error: { message: "provider has no login flow" } });
          return true;
        }
        const result = await adapter.auth.beginLogin();
        sendJSON(res, 200, { ok: true, url: result?.url });
      } catch (e) {
        sendJSON(res, 400, { error: { message: (e as Error).message } });
      }
      return true;
    }

    // First-run consent to let the Windsurf adapter download the Language
    // Server binary. Persisted in provider options; the adapter reads it live.
    if (req.method === "POST" && url.pathname === "/dashboard/api/ls-consent") {
      try {
        const body = await readJSON(req);
        const provider = String(body.provider ?? "windsurf");
        const approved = body.approved === true;
        setProviderOption(deps.config, provider, "lsDownloadConsent", approved);
        sendJSON(res, 200, { ok: true, approved });
      } catch (e) {
        sendJSON(res, 400, { error: { message: (e as Error).message } });
      }
      return true;
    }

    return false;
  };
}

function readJSON(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function sendJSON(res: ServerResponse, status: number, obj: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}
