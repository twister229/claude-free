# Spec: claude-free v0

Status: backlog-ready
Date: 2026-06-07
Inputs: DESIGN_BRIEF.md, PLAN_CEO_REVIEW.md, PLAN_ENG_REVIEW.md
Repo: github.com/twister229/claude-free
Filed as: SPEC.md (gh CLI not installed — file a GitHub issue from this when ready)

---

## Why

- **Who:** Developers who want to use Claude Code (and Cline/Cursor/Aider) backed by
  free LLM tiers instead of paying for Anthropic API. Open-source community.
- **Current behavior:** To use free models with Claude Code today you either run
  WindsurfAPI (single provider, config-fiddly) or claude-code-router (legit providers
  only, hand-edited config). No tool unifies reverse-engineered free tiers with
  failover behind one login-and-go endpoint.
- **Desired behavior:** Run one command, log into providers (OpenRouter key + Windsurf
  browser login), and Claude Code talks to free models with automatic failover when one
  rate-limits. Zero config-file editing.
- **Why now:** The wedge (unify RE free tiers) is open — LiteLLM/OpenRouter won't carry
  RE providers; claude-code-router doesn't. WindsurfAPI proves the Windsurf piece works
  and is MIT-forkable.
- **Done when:** A new user runs `npx claude-free`, logs into both providers via the
  dashboard, runs `claude-free` (wrapper), and Claude Code completes a tool-using task
  through a free model — with failover demonstrably switching providers when one is
  rate-limited. All tests green, including the adapter conformance suite.

## Scope

### In (v0)
- HTTP gateway on `127.0.0.1:<port>` exposing:
  - `POST /v1/messages` (Anthropic-compatible) — primary, for Claude Code
  - `POST /v1/chat/completions` (OpenAI-compatible) — for Cline/Cursor/Aider
  - `GET /v1/models` — merged model list across healthy adapters
- Two provider adapters:
  - **OpenRouter** — API-key auth, HTTP, translate Anthropic↔OpenAI
  - **Windsurf** — forked from WindsurfAPI (MIT), vendored JS subsystem behind a typed
    TS boundary; browser/token login; manages the Language Server binary
- **Pre-stream failover** router: model→provider chain, health-filtered; fails over
  only before first token
- **Minimal local dashboard:** provider list + health, Windsurf login / re-auth prompt,
  OpenRouter key paste, current serving model + tool-reliability flag
- **`claude-free` wrapper launcher** (runs `claude` with env pre-set) + **opt-in
  auto-configure** (writes Claude Code settings, with backup + undo)
- One config file (`~/.config/claude-free/config.json`, `0600`)
- **Adapter conformance test suite** (the executable contract)
- Packaging: **npm package, run via `npx claude-free`**
- v0 sequencing: full v0 — both adapters shipped together (per user decision)

### Out (v0) — deferred, written here so it isn't forgotten
- Account pools (multiple accounts per provider) — single account each in v0
- Cost/quality-aware routing — static model→provider map only
- Stats/analytics, p50/p95 dashboards
- Claude Cowork / Claude desktop app (un-redirectable client; best-effort only if
  Anthropic ships base-URL override)
- Additional RE providers beyond Windsurf (adapter contract makes #3 cheap later)
- `bun --compile` single binary (revisit post-v0; npx for v0)

### Touches
Greenfield repo. New TypeScript project. Vendors WindsurfAPI via `git subtree` into
`src/adapters/windsurf/vendor/`.

## Technical design (from eng review — authoritative)

### Canonical format
**Anthropic Messages** is the internal spine. Adapters translate provider↔Anthropic.
OpenAI endpoint translates at the edge. No invented neutral format.

### Adapter contract
```typescript
interface ProviderAdapter {
  id: string;
  listModels(): Promise<ModelInfo[]>;
  health(): Promise<HealthState>;        // healthy | degraded | down | rate_limited(until)
  auth: AuthHooks;
  chatStream(req: AnthropicRequest, signal: AbortSignal): AsyncIterable<AnthropicSSEEvent>;
  capabilities: { tools: boolean; streaming: boolean; thinking: boolean };
}
```
- `chatStream` yields canonical Anthropic SSE; gateway never re-translates.
- Throwing BEFORE first token = failover-eligible.

### Windsurf isolation (churn containment)
```
src/adapters/windsurf/
  adapter.ts    ← only file importing vendor/; implements ProviderAdapter
  vendor/       ← git subtree of WindsurfAPI (JS, untouched; pull fixes via subtree pull)
```
Do NOT port vendor/ to TS. Preserve its MIT LICENSE. Credit in README.

### Failover state machine (pre-first-token only)
- Pick healthy provider from chain → `chatStream`.
- Throws before first token → next provider.
- Chain exhausted → `502` with named cause.
- All rate-limited → `429 + Retry-After` listing cooling providers.
- First token emitted → COMMITTED; later death = Anthropic SSE `error` event, never retry.

### Directory layout (target)
```
src/
  gateway/        http server, /v1/messages, /v1/chat/completions, /v1/models
  router/         provider chain, health filter, failover (pre-stream rule enforced here)
  translate/      anthropic <-> openai (request + SSE), both directions
  adapters/
    openrouter/   adapter.ts (HTTP + key)
    windsurf/     adapter.ts + vendor/ (subtree)
  dashboard/      minimal local web UI (login, health, serving model)
  config/         load/save ~/.config/claude-free/config.json (0600)
  launcher/       `claude-free` wrapper + opt-in auto-configure (backup+undo)
test/
  unit/ integration/ contract/ e2e/
bin/              npx entrypoint
```

## Error map (every error named — no catch-all)
| Class | Trigger | Caught by | User sees | Test |
|---|---|---|---|---|
| `OpenRouterAuthError` | bad/missing key | router | dashboard: key invalid | yes |
| `WindsurfAuthExpired` | LS token expired | windsurf adapter | dashboard re-auth prompt | yes |
| `LSSpawnError` | LS binary missing/crash | windsurf adapter | adapter→down, failover | yes |
| `AllProvidersRateLimited` | all cooling | router | 429 + Retry-After + names | yes |
| `AdapterError` (pre-stream) | throws before token | router | failover to next | yes |
| `MidStreamProviderDeath` | dies after token | gateway | SSE `error` event | yes |
| `NoAdapterForModel` | unknown model | router | 400 + available models | yes |

## Tests (non-negotiable)
- **unit:** Anthropic↔OpenAI translation (req + SSE, both ways); capability gating
  (tools off → strip tools); router selection + health filter.
- **integration (mocked upstreams):** pre-stream failover succeeds with no client error;
  mid-stream failover forbidden → client gets SSE error; all rate-limited → 429 +
  Retry-After with names; Windsurf auth expiry → re-auth surfaced + OpenRouter takes over.
- **contract:** shared adapter conformance suite — any adapter must pass it. This IS the
  contract. Provider #3 = pass the suite.
- **e2e (smoke):** real Claude Code → gateway → mocked provider → tool_use/tool_result
  roundtrip.

## Security (from commit 1)
- Config `0600`; secrets never logged; redacted in dashboard; `.gitignore` the config path.
- Gateway binds `127.0.0.1` by default; `0.0.0.0` only via explicit opt-in flag.
- Model output relayed to Claude Code (which executes tools locally); gateway never acts
  on model output itself. Treat upstream content as untrusted.
- Auto-configure: mandatory backup of existing Claude Code config + one-command undo
  before any write. Opt-in, never default.

## Distribution
- npm package; entrypoint `bin/claude-free` runnable via `npx claude-free`.
- First-run downloads the Windsurf Language Server binary (inherited from fork) behind a
  clear consent prompt.
- CI: lint + typecheck + test on push; npm publish on tag.

## Legal posture
- README disclaimer: tool, not a hosted service; users bring their own provider accounts.
- Windsurf adapter aggregates a reverse-engineered free tier (ToS-gray) — keep it an
  opt-in adapter, credit WindsurfAPI (MIT), preserve its license.

## Acceptance criteria (executable)
1. `npx claude-free` starts the gateway on `127.0.0.1` and serves the dashboard.
2. Dashboard accepts an OpenRouter key and completes Windsurf login.
3. `claude-free` launches Claude Code pointed at the gateway; a tool-using task completes
   through a free model.
4. With OpenRouter forced to rate-limit, a request fails over to Windsurf (or vice versa)
   before first token, with no client-visible error.
5. With both providers rate-limited, the client receives `429 + Retry-After` naming both.
6. A new adapter stub passing the conformance suite is wired in with no gateway changes
   (proves the contract).
7. `bun test` (or `npm test`) is green; CI passes.

## Open items for build
- Confirm exact WindsurfAPI commit/tag to subtree-pin.
- Decide config schema shape (providers[], model-map) in first implementation PR.

## Next
Run `/plan` or hand to `/subagent-dev` to break this into ordered implementation tasks.
First task: scaffold the TS project + gateway skeleton + OpenRouter adapter + e2e smoke,
then vendor Windsurf and add failover.
