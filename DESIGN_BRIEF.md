# Design Brief: FreeLLM Router (working name)

Date: 2026-06-07
Mode: Office Hours — Builder (open source for a community)
Status: Draft for approval

## One-liner

An Anthropic- and OpenAI-compatible proxy that unifies **reverse-engineered free
LLM tiers** (Windsurf, and others) behind one endpoint Claude Code and Cline can
talk to — with an adapter framework that makes adding/fixing a provider cheap.

## The wedge

Route Claude Code (and any OpenAI/Anthropic client) to the LLM providers that
LiteLLM and OpenRouter structurally cannot carry: reverse-engineered free tiers.

Why this is defensible whitespace:
- **LiteLLM / OpenRouter** are real businesses. They will not ship ToS-violating
  RE adapters. They carry paid, legitimate provider APIs.
- **claude-code-router** routes Claude Code to legit providers (OpenRouter,
  DeepSeek, Gemini, Ollama). Same constraint.
- **WindsurfAPI** does exactly the RE part, but for a *single* provider. No
  multi-provider routing, no failover across providers, no adapter framework.

The gap: nobody offers **multi-provider routing + failover across RE free tiers**
under one Claude-Code-ready endpoint. That's this project.

## The honest risk (name it now, design around it)

The wedge's strength is its liability:
1. **Maintenance treadmill.** RE adapters break when upstreams change protocol or
   rotate auth. WindsurfAPI: 500 commits / 119 releases — mostly keeping up. N
   providers = N upstreams to chase forever.
2. **Legal / ToS.** Aggregating RE free tiers violates provider ToS. Open-sourcing
   the *tool* (not hosting accounts) is the safer posture, but it's still gray.
3. **Reliability.** Free tiers rate-limit hard and rotate. The product only feels
   good if failover is excellent.

Design consequence: **the product is the adapter framework, not the proxy.** Make
adapters cheap to write, isolated so one broken provider can't sink the rest, and
fast to fix. That's the moat — community contributors maintain adapters because
the framework makes it a small job.

## Architecture (high level)

```
Claude Code / Cline / Cursor / OpenAI SDK
        │  /v1/messages (Anthropic)  |  /v1/chat/completions (OpenAI)
        ▼
┌─────────────────────────────────────────────┐
│  Core Gateway                                 │
│   - protocol layer: Anthropic <-> OpenAI <-> internal canonical msg │
│   - Router: model -> provider, with failover chain                  │
│   - Account/credential pool (per provider)                          │
│   - Rate-limit isolation, cooldown tracking, circuit breaker        │
│   - Dashboard + logs + stats                                        │
└─────────────────────────────────────────────┘
        │ adapter interface (stable contract)
        ▼
┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐
│ Windsurf │ │OpenRouter│ │  (next)  │ │  (next)  │
│ adapter  │ │ adapter  │ │ adapter  │ │ adapter  │
└──────────┘ └──────────┘ └──────────┘ └──────────┘
```

Key design decisions to lock in eng review:
- **Canonical internal message format.** Adapters translate provider<->canonical,
  not provider<->Anthropic<->OpenAI directly. One translation per adapter, not N².
- **Adapter contract is the API.** A provider adapter implements: list models,
  auth/account-pool hooks, `chatStream(canonicalRequest) -> canonicalStream`,
  health check, capability flags (tools? streaming? thinking?).
- **Failure isolation.** A throwing/broken adapter is marked unhealthy and removed
  from the router chain; it never takes down the gateway.
- **Tool-call passthrough.** Claude Code does local file ops; the proxy only relays
  `tool_use`/`tool_result`. Adapters must faithfully pass tools through (this is
  where free models vary wildly — Claude family stable, GLM/GPT shaky per
  WindsurfAPI's own notes).

## What to reuse vs build (Search Before Building)

- **Reuse from WindsurfAPI:** the Windsurf gRPC adapter logic and protobuf handling
  (it's MIT). Don't reverse-engineer Windsurf again — wrap their work as your first
  adapter. Credit + license-comply.
- **Reuse the Anthropic<->OpenAI translation patterns** that already exist in
  claude-code-router / WindsurfAPI rather than inventing.
- **Build new:** the canonical message format, the multi-provider router + failover,
  the adapter contract, cross-provider account pooling.

## Smallest useful version (v0)

Claude Code -> your gateway -> **two** adapters (Windsurf + OpenRouter) with
model-based routing and basic failover. If Windsurf rate-limits, fall back to an
OpenRouter free model. One config file. `/v1/messages` working end-to-end with
Claude Code, tools included.

That alone is more than any single existing tool does for the RE-free-tier use case.

## Open questions for next phase

1. **Runtime/stack.** WindsurfAPI is zero-dep Node. Match it (easy adapter PRs,
   no toolchain) or go TypeScript (safer adapter contracts)? Lean toward TS for an
   open-source framework where contract clarity matters.
2. **Adapter packaging.** In-repo adapters vs a plugin/package model so the community
   can ship adapters without merging to core.
3. **Routing policy.** Static model->provider map for v0; cost/quality-aware routing
   is a later layer (and is where claude-code-router already plays — don't lead with it).
4. **Legal stance.** README disclaimer + "tool, not a service" framing. Decide whether
   to carry RE adapters in-core or keep them as separate opt-in plugins to reduce
   project liability.
5. **Naming.** "FreeLLM Router" is a placeholder. Avoid trademarked provider names.

## Recommended next steps

1. `/plan-ceo-review` — pressure-test scope and the open-source positioning.
2. `/plan-eng-review` — lock the adapter contract and canonical message format
   (this is the load-bearing decision).
3. Then clone WindsurfAPI as reference and write the spec for v0.
```
