# claude-free

A local, Anthropic-compatible proxy that unifies free LLM providers behind one
endpoint Claude Code can talk to — with automatic failover when a provider
rate-limits.

Run one command, log into a provider, and Claude Code is talking to free models.
No config-file editing.

## Status

v0 in progress. Working today:

- Gateway with `/v1/messages` (Anthropic), `/v1/chat/completions` (OpenAI), `/v1/models`
- **OpenRouter** adapter (API key)
- **Windsurf** adapter (reverse-engineered free tier) — vendored from
  [WindsurfAPI](https://github.com/dwgx/WindsurfAPI) (MIT) via `git subtree` and
  managed as a loopback child process behind a typed adapter boundary
- Pre-stream failover across providers (the router tries the next provider only
  before the first token; once streaming starts it never silently retries)
- Minimal local dashboard (provider health, key/token entry)
- `claude-free run` launcher + opt-in auto-configure

The Windsurf adapter downloads and runs the Windsurf Language Server binary on
first use (inherited from the vendored upstream). It needs a Windsurf token from
`windsurf.com/show-auth-token`. The first-run binary download is gated behind an
explicit consent step in the dashboard ("Allow download") — until you approve,
the adapter refuses to spawn and the gateway fails over to another provider. The
reverse-engineered path is not verified end to end in CI (no LS binary / account
in the test env); it is covered by adapter tests against a mock of the vendored
server.

## Quick start

```bash
npx claude-free            # start the gateway + dashboard on 127.0.0.1:4000
```

Open the dashboard at `http://127.0.0.1:4000/dashboard`, paste an OpenRouter API
key, then either:

```bash
claude-free run            # launches Claude Code wired to the gateway (recommended)
```

or point any Anthropic-compatible client at it yourself:

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:4000
export ANTHROPIC_API_KEY=claude-free   # any non-empty value
claude
```

`claude-free configure` writes those into Claude Code's settings for you (it
backs up the existing file first; undo with `claude-free unconfigure`).

## Commands

| Command | What it does |
|---|---|
| `claude-free` / `claude-free serve` | Start the gateway + dashboard |
| `claude-free run [-- args]` | Start the gateway, then launch Claude Code wired to it |
| `claude-free configure` | Write Claude Code settings to use the gateway (backs up first) |
| `claude-free unconfigure` | Restore the settings backup |
| `claude-free help` | Show help |

## How it works

```
Claude Code ──ANTHROPIC_BASE_URL──▶ claude-free gateway (127.0.0.1)
                                         │  POST /v1/messages (Anthropic)
                                   ┌─────▼─────┐  model → provider chain
                                   │  Router   │  health-filtered, pre-stream failover
                                   └─────┬─────┘
                          ┌──────────────┴──────────────┐
                          ▼                              ▼
                   OpenRouter adapter            Windsurf adapter (coming soon)
                   (Anthropic↔OpenAI)            (vendored, gRPC LS)
```

The canonical internal format is Anthropic Messages. Each adapter translates
provider ↔ Anthropic; the OpenAI-compatible endpoint translates at the edge.

### Adding a provider

Implement `ProviderAdapter` (`src/core/adapter.ts`) and make it pass the
conformance suite (`test/conformance.test.ts`). That suite *is* the contract.

## Clients

Works with any client that honors a custom Anthropic base URL: **Claude Code**,
Cline, Cursor, Aider. The consumer **Claude / Cowork desktop app is not
supported** — it hardcodes `api.anthropic.com` with account auth and has no
base-URL override.

## Security

- Config lives at `~/.config/claude-free/config.json`, written `0600`. Secrets
  are never logged and are redacted in dashboard responses.
- The gateway binds `127.0.0.1` by default. Do not expose it to a LAN with
  provider credentials loaded.
- `configure` backs up your Claude Code settings before writing.

## Development

```bash
bun install
bun test          # unit + integration + conformance
bun run typecheck
bun run build     # tsc -> dist/
bun run dev       # run the CLI from source
```

## Legal

This is a tool, not a hosted service — you bring your own provider accounts. The
Windsurf adapter aggregates a reverse-engineered free tier (provider ToS gray
area) and is an opt-in adapter; it credits and preserves the MIT license of the
upstream WindsurfAPI project.

## License

MIT
