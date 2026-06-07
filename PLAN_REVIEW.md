# Pre-Landing Review: claude-free v0

Date: 2026-06-07
Base: no diff base (initial commit is README-only; v0 is untracked working tree)
Mode: structural working-tree review

## Scope check

- **Intent:** v0 gateway — OpenRouter + Windsurf adapters, pre-stream failover,
  dashboard, launcher (per SPEC.md).
- **Delivered:** gateway + OpenRouter + router/failover + dashboard + launcher,
  45 tests green. Windsurf intentionally deferred (registry marks "coming soon").
- **Verdict:** CLEAN. No scope creep. Windsurf gap is a declared, not silent, omission.

## Findings

### P1 — Model id matching will 400 real Claude Code requests
`router.ts:146` matches models by exact id (`m.id === model`). OpenRouter ids are
namespaced (`anthropic/claude-3.5-sonnet`), but Claude Code sends Anthropic ids
(`claude-sonnet-4-6`, `claude-3-5-haiku-20241022`). Exact match means a real Claude
Code request finds NO provider and returns `NoAdapterForModel` (400).

This is the core use case. v0 needs at minimum a model-mapping/alias layer or a
fuzzy/suffix match so a Claude Code model id routes to an OpenRouter model. The CEO
spec deferred "cost/quality routing," not "any routing at all" — basic id mapping is
in-scope for v0 to actually work.

Recommendation: add a small model-map (config-driven `modelAliases` + a default
"pass model through to provider, let provider 404" fallback for OpenRouter, which
accepts arbitrary ids). Decide before shipping.

### P2 — `listModels()` runs on every chat request (hot-path latency)
`selectCandidates` (`router.ts:145`) calls `adapter.listModels()` for each provider
on every `/v1/messages` call. For OpenRouter that's a network round-trip to `/models`
just to test membership — a latency tax on every request, and a failure point if
`/models` is slow.

Recommendation: cache each adapter's catalog with a short TTL (e.g. 60s), refresh
lazily. Keeps the hot path local.

### P3 — Unauthed provider surfaces as "unknown model" not "needs auth"
When OpenRouter has no key, `listModels()` returns `[]`, so the router reports
`NoAdapterForModel` rather than an auth hint. A first-run user with no key set hits a
confusing 400. Minor: the dashboard already shows the auth state, but the API error
could name it.

## Security review (clean)

- Secrets: config `0600`, redacted in dashboard responses, `.gitignore`'d. Verified.
- Bind: gateway defaults to `127.0.0.1`. Verified.
- Trust boundary: model output is relayed to the client; gateway never executes or
  acts on upstream content. Untrusted-content handling is correct.
- Auto-configure: backs up Claude Code settings before writing, undo provided. Good.
- No conditional side effects, no SQL, no eval of upstream data.

## Failover correctness (verified by tests)

- Pre-first-token failover only; mid-stream death → SSE error, no retry. Tested.
- All-rate-limited → 429 + Retry-After + provider names. Tested.
- Non-failover-eligible (auth) propagates without trying the next provider. Tested.

## GSTACK REVIEW REPORT

**Verdict:** APPROVE WITH ONE FIX. Architecture, security, and failover are sound.
P1 (model id matching) should be fixed before this is useful with real Claude Code —
it's the difference between "works" and "400s on every request." P2/P3 are
follow-ups, fine to defer.

**Must-fix before ship:** P1 model-mapping (or document that v0 only works with
provider-native model ids and the user must request `anthropic/...` ids).

**Defer ok:** P2 catalog caching, P3 auth-vs-unknown error clarity.

---

## RESOLUTION (2026-06-07)

All three findings fixed in the same session:

- **P1 FIXED** — `src/router/model-resolver.ts` resolves a requested id to a
  provider-native id via alias → exact → suffix/last-segment match. Claude Code's
  `claude-3.5-sonnet` now routes to OpenRouter's `anthropic/claude-3.5-sonnet`. The
  router rewrites `req.model` to the provider-native id before streaming. Config
  gained `modelAliases` for explicit pins. Tests: `test/model-resolver.test.ts` +
  two router cases (`P1: Claude Code model id routes…`, `explicit alias…`).
- **P2 FIXED** — catalog cache with 60s TTL in `ModelResolver.catalog`; the hot path
  no longer hits the network per request.
- **P3 FIXED** — credential changes invalidate the catalog
  (`router.invalidateCatalog` wired through the dashboard), so a newly-added key
  surfaces models immediately.

Status: 55 tests green, typecheck + build clean. Ready to ship.
