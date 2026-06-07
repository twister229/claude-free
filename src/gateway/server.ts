import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Router } from "../router/router.js";
import type { AnthropicRequest } from "../core/anthropic.js";
import {
  AllProvidersRateLimited,
  ClaudeFreeError,
  InvalidRequestError,
  MidStreamProviderDeath,
} from "../core/errors.js";
import { serializeAnthropicSSE } from "../translate/sse.js";
import { AnthropicToOpenAIStreamTranslator } from "../translate/anthropic-openai-response.js";

/**
 * HTTP gateway. Exposes:
 *   POST /v1/messages            Anthropic-compatible (primary, Claude Code)
 *   POST /v1/chat/completions    OpenAI-compatible (Cline/Cursor/Aider)
 *   GET  /v1/models              merged catalog
 *
 * Plus dashboard/config routes mounted by the caller via `extraRoutes`.
 *
 * Security (eng review): bind 127.0.0.1 by default (caller passes host).
 */

export interface GatewayDeps {
  router: Router;
  /** Optional extra route handler (dashboard, config). Returns true if handled. */
  extraRoutes?: (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ) => Promise<boolean> | boolean;
}

export function createGateway(deps: GatewayDeps) {
  const server = createServer((req, res) => {
    handle(req, res, deps).catch((err) => {
      if (!res.headersSent) {
        sendError(res, 500, "internal_error", (err as Error).message);
      } else {
        res.end();
      }
    });
  });

  return {
    server,
    listen(port: number, host: string): Promise<number> {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address() as AddressInfo;
          resolve(addr.port);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    },
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: GatewayDeps,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "POST" && url.pathname === "/v1/messages") {
    return handleMessages(req, res, deps, "anthropic");
  }
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    return handleMessages(req, res, deps, "openai");
  }
  if (req.method === "GET" && url.pathname === "/v1/models") {
    return handleModels(res, deps);
  }
  if (req.method === "GET" && url.pathname === "/health") {
    sendJSON(res, 200, { status: "ok" });
    return;
  }

  if (deps.extraRoutes && (await deps.extraRoutes(req, res, url))) return;

  sendError(res, 404, "not_found", `No route for ${req.method} ${url.pathname}`);
}

async function handleModels(res: ServerResponse, deps: GatewayDeps): Promise<void> {
  const models = await deps.router.listModels();
  // Anthropic /v1/models shape: { data: [{ id, type, display_name }] }
  sendJSON(res, 200, {
    data: models.map((m) => ({
      id: m.id,
      type: "model",
      display_name: m.displayName ?? m.id,
      provider: m.provider,
      tool_reliability: m.toolReliability ?? "unknown",
    })),
  });
}

/**
 * Shared handler for both endpoints. `wire` controls how the response is
 * serialized back: native Anthropic SSE, or translated to OpenAI SSE.
 */
async function handleMessages(
  req: IncomingMessage,
  res: ServerResponse,
  deps: GatewayDeps,
  wire: "anthropic" | "openai",
): Promise<void> {
  let body: AnthropicRequest;
  try {
    const raw = await readBody(req);
    body =
      wire === "anthropic"
        ? parseAnthropicBody(raw)
        : parseOpenAIBodyAsAnthropic(raw);
  } catch (e) {
    const err =
      e instanceof ClaudeFreeError
        ? e
        : new InvalidRequestError((e as Error).message);
    sendError(res, err.httpStatus, err.code, err.message);
    return;
  }

  const ac = new AbortController();
  req.on("close", () => ac.abort());

  // Start streaming. The first event commits the response; before it, errors
  // become HTTP errors. After it, errors become SSE error events.
  const iterator = deps.router.route(body, ac.signal)[Symbol.asyncIterator]();
  const openaiTranslator =
    wire === "openai" ? new AnthropicToOpenAIStreamTranslator(body.model) : null;

  let committed = false;
  try {
    for (;;) {
      const { value, done } = await iterator.next();
      if (done) break;
      if (!committed) {
        committed = true;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
      }
      if (wire === "anthropic") {
        res.write(serializeAnthropicSSE(value));
      } else {
        for (const ev of openaiTranslator!.translate(value)) {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
      }
    }
    if (wire === "openai" && committed) res.write("data: [DONE]\n\n");
    res.end();
  } catch (err) {
    if (!committed) {
      // Pre-stream failure: clean HTTP error.
      const e =
        err instanceof ClaudeFreeError
          ? err
          : new InvalidRequestError((err as Error).message);
      const headers: Record<string, string> = {};
      if (e instanceof AllProvidersRateLimited && e.retryAfterSeconds !== null) {
        headers["Retry-After"] = String(e.retryAfterSeconds);
      }
      sendError(res, e.httpStatus, e.code, e.message, headers, errorExtra(e));
      return;
    }
    // Committed: surface as an SSE error event, never failover.
    const message =
      err instanceof MidStreamProviderDeath
        ? err.message
        : `stream error: ${(err as Error).message}`;
    if (wire === "anthropic") {
      res.write(
        serializeAnthropicSSE({
          type: "error",
          // @ts-expect-error error event carries an `error` field
          error: { type: "overloaded_error", message },
        }),
      );
    } else {
      res.write(
        `data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
    }
    res.end();
  }
}

function errorExtra(e: ClaudeFreeError): Record<string, unknown> | undefined {
  if (e instanceof AllProvidersRateLimited) {
    return { providers: e.providers, retry_after_seconds: e.retryAfterSeconds };
  }
  return undefined;
}

// ── body parsing ────────────────────────────────────────────────────────────

function parseAnthropicBody(raw: string): AnthropicRequest {
  const obj = JSON.parse(raw) as Partial<AnthropicRequest>;
  if (!obj.model || typeof obj.model !== "string") {
    throw new InvalidRequestError("missing 'model'");
  }
  if (!Array.isArray(obj.messages)) {
    throw new InvalidRequestError("missing 'messages'");
  }
  if (typeof obj.max_tokens !== "number") {
    // Anthropic requires max_tokens; default rather than reject for resilience.
    obj.max_tokens = 4096;
  }
  return obj as AnthropicRequest;
}

/** Accept an OpenAI-style body and adapt the few fields we route on. */
function parseOpenAIBodyAsAnthropic(raw: string): AnthropicRequest {
  const obj = JSON.parse(raw) as {
    model?: string;
    messages?: Array<{ role: string; content: unknown }>;
    max_tokens?: number;
    temperature?: number;
    stream?: boolean;
    tools?: Array<{ function: { name: string; description?: string; parameters: Record<string, unknown> } }>;
  };
  if (!obj.model) throw new InvalidRequestError("missing 'model'");
  if (!Array.isArray(obj.messages)) throw new InvalidRequestError("missing 'messages'");

  // Pull system messages out; pass user/assistant text through.
  const systemParts: string[] = [];
  const messages: AnthropicRequest["messages"] = [];
  for (const m of obj.messages) {
    const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    if (m.role === "system") systemParts.push(text);
    else if (m.role === "user" || m.role === "assistant") {
      messages.push({ role: m.role, content: text });
    }
  }
  const out: AnthropicRequest = {
    model: obj.model,
    messages,
    max_tokens: obj.max_tokens ?? 4096,
  };
  if (systemParts.length > 0) out.system = systemParts.join("\n");
  if (obj.temperature !== undefined) out.temperature = obj.temperature;
  if (obj.tools) {
    out.tools = obj.tools.map((t) => ({
      name: t.function.name,
      ...(t.function.description !== undefined
        ? { description: t.function.description }
        : {}),
      input_schema: t.function.parameters,
    }));
  }
  return out;
}

// ── low-level IO ─────────────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const MAX = 50 * 1024 * 1024; // 50MB guard
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX) {
        reject(new InvalidRequestError("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJSON(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function sendError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
  extra?: Record<string, unknown>,
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(
    JSON.stringify({
      type: "error",
      error: { type: code, message, ...(extra ?? {}) },
    }),
  );
}
