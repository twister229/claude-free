# Eng Review: claude-free architecture

Date: 2026-06-07
Reviewer posture: lock the execution plan. Boring by default. Isolate what churns.
Inputs: DESIGN_BRIEF.md, PLAN_CEO_REVIEW.md

---

## Locked decisions (from this review)

1. **Canonical format = Anthropic Messages.** Claude Code's native format is the spine.
   Adapters translate provider↔Anthropic. OpenAI-compatible endpoint translates at the
   edge. No invented neutral format. [Layer 1 — boring, correct.]
2. **Runtime = TypeScript.** Typed adapter contract is the moat for contributors.
3. **Windsurf adapter = fork WindsurfAPI's LS code**, BUT isolated as a vendored JS
   subsystem behind a typed boundary (see Architecture §3). Do NOT port it to TS.
4. **v0 ships OpenRouter + Windsurf with pre-stream failover** (CEO decision held).

---

## Architecture

### 1. Request flow (happy path)

```
Claude Code ──ANTHROPIC_BASE_URL──▶ claude-free gateway (localhost:PORT)
                                         │
                              POST /v1/messages (Anthropic JSON)
                                         │
                                   ┌─────▼─────┐
                                   │  Router   │  model → provider chain
                                   └─────┬─────┘  + health filter
                          ┌──────────────┴──────────────┐
                          ▼                              ▼
                 ┌─────────────────┐          ┌────────────────────┐
                 │ OpenRouter      │          │ Windsurf adapter    │
                 │ adapter (TS,    │          │ (typed TS wrapper)  │
                 │ ~HTTP+key)      │          │        │            │
                 │ translate       │          │  vendored JS LS     │
                 │ Anthropic↔OAI   │          │  subsystem (gRPC,   │
                 └────────┬────────┘          │  protobuf, LS pool) │
                          │                   └─────────┬──────────┘
                          ▼                             ▼
                  api.openrouter.ai          local Language Server ──▶ Windsurf cloud
                          │                             │
                          └──────────► Anthropic SSE ◄──┘
                                         │
                                   stream to Claude Code
```

### 2. Adapter contract (the load-bearing interface)

```typescript
interface ProviderAdapter {
  id: string;                          // "openrouter" | "windsurf"
  listModels(): Promise<ModelInfo[]>;  // for /v1/models + dashboard
  health(): Promise<HealthState>;      // healthy | degraded | down | rate_limited(until)
  auth: AuthHooks;                     // key paste | browser login | token
  // Translate canonical Anthropic request -> provider, stream back as canonical
  // Anthropic SSE events. Throws AdapterError before first token = failover-eligible.
  chatStream(req: AnthropicRequest, signal: AbortSignal): AsyncIterable<AnthropicSSEEvent>;
  capabilities: { tools: boolean; streaming: boolean; thinking: boolean };
}
```

Why this shape: `chatStream` yields canonical Anthropic SSE so the gateway never
re-translates. `capabilities` lets the dashboard warn (e.g. "this model's tool calls
are unreliable" — WindsurfAPI documents GPT/GLM tool flakiness). `health` drives the
router's failover filter.

### 3. Windsurf subsystem isolation (the churn-containment decision)

```
src/
  adapters/
    windsurf/
      adapter.ts          ← thin TYPED boundary (implements ProviderAdapter)
      vendor/             ← git subtree of WindsurfAPI's LS+gRPC code (JS, untouched)
```

- Vendored via `git subtree add --prefix src/adapters/windsurf/vendor <windsurfapi> master`.
- Upstream fixes: `git subtree pull` — no rewrite. This is why we DON'T port to TS.
- `adapter.ts` is the only file that imports from `vendor/`. If upstream's API shifts,
  one file changes, not the codebase.
- License: WindsurfAPI is MIT. Preserve LICENSE in vendor/, credit in README.

### 4. Failover state machine (pre-stream only)

```
        request
           │
           ▼
   ┌───────────────┐  healthy   ┌──────────────┐  first token sent
   │ pick provider │──────────▶ │ chatStream   │──────────────────▶ COMMITTED
   │ from chain    │            │ (try)        │   (no failover past here)
   └───────┬───────┘            └──────┬───────┘
           │ all down                  │ throws BEFORE first token
           ▼                           ▼
   429 + Retry-After            next provider in chain
   (which providers cooling)           │ exhausted
                                        ▼
                                 502 + named cause
```

**Hard rule:** failover is pre-first-token only. Once Anthropic SSE has emitted
`message_start`, a provider death becomes a surfaced `error` event, never a silent
retry (the client already saw a committed stream). This must be enforced in the gateway,
not left to adapters.

### 5. Minimal dashboard (required, kept minimal)

Local web page served by the gateway. v0 scope: (a) provider list + health, (b) trigger
Windsurf browser login / show re-auth needed, (c) paste OpenRouter key, (d) show which
model is serving + its tool-reliability flag. No stats, no graphs, no account pools.

## Error map (every error has a name)

| Error class | Trigger | Caught by | User sees | Tested |
|---|---|---|---|---|
| `OpenRouterAuthError` | bad/missing key | router | dashboard: "OpenRouter key invalid" | yes |
| `WindsurfAuthExpired` | LS token expired mid-session | windsurf adapter | dashboard re-auth prompt, not silent 401 | yes |
| `LSSpawnError` | LS binary missing/crash | windsurf adapter | adapter→down, failover to OpenRouter | yes |
| `AllProvidersRateLimited` | every adapter cooling | router | 429 + Retry-After + which providers | yes |
| `AdapterError` (pre-stream) | provider throws before token | router | failover to next | yes |
| `MidStreamProviderDeath` | provider dies after token | gateway | Anthropic SSE `error` event | yes |
| `NoAdapterForModel` | unknown model in request | router | 400 + available models list | yes |

No catch-all `catch (e)`. Each is a named class with a known surface.

## Tests (non-negotiable)

```
unit:
  - Anthropic↔OpenAI translation (req + SSE response), both directions
  - adapter capability gating (tools off → strip tools from request)
  - router chain selection + health filtering
integration (mocked upstreams):
  - failover: provider A throws pre-stream → B serves  ✓ no client error
  - failover forbidden mid-stream → client gets SSE error  ✓
  - all rate-limited → 429 + Retry-After with provider names  ✓
  - Windsurf auth expiry → re-auth surfaced, OpenRouter takes over  ✓
contract test:
  - any ProviderAdapter passes a shared conformance suite (the thing that makes
    adapter #3 cheap — write the test, implement to green)
e2e (smoke):
  - real Claude Code → gateway → mocked provider → tool_use/tool_result roundtrip
```

The **shared adapter conformance suite** is the highest-leverage test: it IS the
contract, executable. Provider #3 = pass the suite.

## Security notes

- OpenRouter key + Windsurf token are secrets. Store in local config file with `0600`
  perms, never log them, redact in dashboard. Flag the file in `.gitignore` from commit 1.
- Gateway binds `127.0.0.1` by default, NOT `0.0.0.0`. A local proxy with provider creds
  must not be exposed to the LAN unless the user explicitly opts in.
- Untrusted upstream content: model output is relayed to Claude Code which executes
  tools locally. The proxy must pass tool_use through faithfully but must not itself
  act on model output.
- Auto-configure (writing Claude Code settings): mandatory backup of existing config +
  one-command undo before any write. Opt-in, never default.

## Distribution (v0 must include)

A proxy nobody can install is useless. v0 needs: `npx claude-free` or a single binary
(bun/pkg compile), plus the `claude-free` wrapper launcher. Define this in the spec, not
post-launch. Windsurf LS binary download happens at first-run (inherited from fork),
gated behind a clear consent prompt.

---

## GSTACK REVIEW REPORT

**Verdict:** Architecture is sound and execution-ready. Proceed to `/spec` for v0.

**Locked decisions:**
- Canonical = Anthropic Messages; adapters translate provider↔Anthropic. [Layer 1]
- Runtime = TypeScript; Windsurf subsystem stays vendored JS behind a typed boundary
  (git subtree, no port — contains the churn).
- Failover is pre-first-token ONLY; mid-stream death = surfaced SSE error.
- Adapter conformance suite is the executable contract (makes provider #3 cheap).

**Biggest risks, mitigated:**
1. Windsurf LS treadmill → isolated vendor/ dir, `git subtree pull` for fixes, one typed
   boundary file. Never port to TS.
2. Streaming failover footgun → hard pre-stream-only rule enforced in gateway.
3. Secret handling → 0600 config, 127.0.0.1 bind, redaction, .gitignore from commit 1.

**Open question for /spec:**
- Packaging: `npx claude-free` vs compiled single binary (bun). Recommend bun compile for
  a true "download and run" story matching the simplicity moat — decide in spec.

**Scope confirmed (unchanged from CEO review):** v0 = OpenRouter + Windsurf, failover,
minimal dashboard, wrapper launcher + opt-in auto-configure, one config file. Out: account
pools, cost/quality routing, stats, Cowork, extra RE providers.

**Next:** `/spec` to turn this into a backlog-ready, buildable plan.
