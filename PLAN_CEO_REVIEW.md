# CEO Review: claude-free (multi-provider free-LLM proxy)

Date: 2026-06-07
Mode: SCOPE REDUCTION → resolved to SIMPLE-UX MULTI-PROVIDER
Reviewer posture: rigorous, hold the wedge, cut everything that isn't the moat
Source design: DESIGN_BRIEF.md, office-hours session

---

## The product (locked)

A local, Anthropic-compatible proxy that unifies free LLM providers (Windsurf RE
free tier + OpenRouter) behind one endpoint, whose **differentiator is login-and-go
UX**: existing tools (WindsurfAPI, claude-code-router) make you hand-edit config
files; claude-free does not.

Value proposition in one line: *"Run one command, log in, and Claude Code is talking
to free models — no config editing, with automatic failover when one provider
rate-limits."*

## The premise challenge (why this isn't a clone)

"Simple single-provider local proxy for Claude" already exists twice (WindsurfAPI for
Windsurf, claude-code-router for OpenRouter et al). Rebuilding that adds nothing.
claude-free only earns its existence on TWO axes, and must deliver both:

1. **Multi-provider + failover** — the office-hours wedge. Value appears at provider #2.
2. **Login-and-go UX** — rivals are config-file fiddly. This is the moat. If "connect
   Claude" is fiddly, the project has no reason to exist.

Decision: both axes are in v0. This is the one expansion held against the "simplest
possible" instinct, because cutting either one collapses the product back into an
existing tool.

## Client compatibility reality (load-bearing finding)

A proxy serves any client that lets you override the API endpoint. It cannot serve
clients that hardcode `api.anthropic.com` + account auth, short of TLS interception
(rejected: fragile, breaks on updates, security-flagging, unsupportable in OSS).

- **Claude Code** — supported. `ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY`. First-class.
- **Cline / Cursor / Aider** — supported (OpenAI-compatible base URL). Free bonus.
- **Claude Cowork / Claude desktop+web** — NOT supported in v0. No base-URL override;
  account-auth to Anthropic's servers. Best-effort only if Anthropic ever ships a
  base-URL setting. Architecture must NOT bend around this client.

CEO call: build a standard Anthropic-compatible `/v1/messages` endpoint. Every
redirectable client works for free. Cowork is explicitly out of v0.

## "Connect Claude" mechanism (the moat, decided)

Since Cowork can't be auto-wired regardless, optimize for redirectable clients with a
two-part delivery:

1. **`claude-free` wrapper launcher (primary)** — wraps Claude Code with env pre-set.
   User runs `claude-free` instead of `claude`. Zero config touched, fully reversible,
   strongest "go" without mutating the user's setup.
2. **Optional auto-configure (opt-in)** — writes Claude Code settings so plain `claude`
   works. Must back up existing config and offer one-command undo. Opt-in, never default.

## v0 scope (the cut line)

IN:
- Anthropic-compatible `/v1/messages` (+ OpenAI-compatible `/v1/chat/completions` —
  near-free, unlocks Cline/Cursor/Aider).
- Two adapters: OpenRouter (paste API key) + Windsurf (browser/OAuth login, RE).
- Failover between the two when one rate-limits / errors.
- Minimal dashboard — REQUIRED, not optional: Windsurf's login is browser-based, so a
  local web page for login + provider status + which model is serving is the natural
  home for it. Kept minimal: login, status, nothing else.
- `claude-free` wrapper launcher + opt-in auto-configure.
- One config file.

OUT of v0 (write down, defer — see TODOS):
- Account pools (multiple accounts per provider). Single account each in v0.
- Cost/quality-aware routing. Static model→provider map only.
- Stats/analytics, p50/p95 dashboards.
- Claude Cowork / desktop app support (best-effort, gated on Anthropic shipping
  base-URL override).
- Additional RE providers beyond Windsurf. The adapter contract makes #3 cheap later.

## The risk you're signing up for (named, not hidden)

The wedge's strength is its liability. Windsurf is reverse-engineered: gRPC protocol,
account auth, breaks when upstream changes. WindsurfAPI has 500 commits / 119 releases
mostly chasing this. Mitigations baked into the plan:

1. **Fork, don't rebuild.** WindsurfAPI is MIT. Wrap its Windsurf gRPC + protobuf logic
   as your first adapter. Reverse-engineering Windsurf again is wasted weeks.
2. **Adapter isolation.** A broken adapter is marked unhealthy and dropped from the
   failover chain — it never takes down the gateway. This is what makes "free providers
   break constantly" survivable.
3. **OpenRouter as the stable floor.** When the RE provider breaks, failover to a
   stable paid-but-cheap provider keeps the user working. This is why shipping both in
   v0 (not Windsurf alone) is correct: it's the reliability story, not just the demo.

## Failure modes to design for (eng-review will detail)

- Windsurf login expires mid-session → visible re-auth prompt in dashboard, not a
  silent 401 the user can't diagnose.
- Both providers rate-limited → return a clear `429 + Retry-After` with which providers
  are cooling down, not a generic error.
- Adapter throws / protocol drift → circuit-break that adapter, log loudly, keep others live.
- Tool-call passthrough varies by model (Claude family stable, GPT/GLM shaky per
  WindsurfAPI's own notes) → surface model tool-reliability in the dashboard so users
  pick a working model instead of hitting silent empty responses.
- Auto-configure corrupts user's Claude config → mandatory backup + undo before any write.

---

## GSTACK REVIEW REPORT

**Mode:** Scope reduction requested → resolved to Simple-UX Multi-Provider (held the
wedge, cut the internals).

**Verdict:** Plan is coherent and has a defensible reason to exist. Proceed to
`/plan-eng-review` to lock the adapter contract and the canonical message format.

**Scope decisions made:**
- Kept (held against "simplest"): multi-provider + failover; login-and-go UX. Cutting
  either collapses into an existing tool.
- Added to v0: minimal dashboard (forced by Windsurf browser login); OpenAI-compatible
  endpoint (near-free, unlocks more clients).
- Cut from v0: account pools, cost/quality routing, stats, extra RE providers, Cowork.
- Resolved: Claude Cowork is out of v0 (un-redirectable client; do not architect for it).
- Resolved: "connect Claude" = wrapper launcher (primary) + opt-in auto-configure.

**Biggest risk:** RE adapter maintenance treadmill. Mitigated by forking WindsurfAPI's
MIT Windsurf adapter, adapter isolation/circuit-breaking, and OpenRouter as a stable
failover floor.

**Open question for eng-review:** Runtime (zero-dep Node like WindsurfAPI for easy
adapter PRs, vs TypeScript for contract safety) — recommend TS. Adapter contract +
canonical message format is the load-bearing design and must be settled before code.

**Next:** `/plan-eng-review` on this report + DESIGN_BRIEF.md.
