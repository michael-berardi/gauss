# Privacy Policy — Gauss

Gauss is a local, open-source coding-agent harness by Pareto Cybernetics. It is built to leave minimal footprint and send zero telemetry.

## Data sent over the network

1. **Your configured model provider**: Prompts, workspace metadata headers (unless `--no-snapshot` is passed), and tool outputs are sent exclusively to the provider endpoint or local CLI shim (`claude` or `agy`) that you select.
2. **Optional update check**: Interactive TTY sessions perform at most one anonymous `GET` request per 24 hours to the public GitHub Releases API (`/repos/michael-berardi/gauss/releases/latest`) with a fixed `User-Agent: gauss-update-check`. No user ID, machine ID, version string, or usage data is sent. This check is automatically disabled in non-TTY, CI, headless (`-p`), and JSON output modes, or when `GAUSS_NO_UPDATE_CHECK=1` is set.

When the configured base URL is on `opencode.ai`, requests carry the two headers that host asks of every client: `x-opencode-client: gauss` and `x-opencode-session`, the local session id (a timestamp and a random number), which keeps a conversation on one backend. Set either header yourself to replace it. No other host receives them.

No other outbound network connections are made by Gauss.

## Credentials

- Direct API providers read only the environment variable you configure (for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `--api-key-env`).
- The `claude-code` and `agy` compatibility shims delegate authentication to the official `claude` and `agy` CLIs and **never read, copy, or store** their credential files.

## Local files and retention

All local state stays inside standard user directories with restrictive permissions (`0700` dirs, `0600` files):

| Path | Purpose | Cleanup / bound |
|---|---|---|
| `~/.config/gauss/config.json` | User settings (`provider`, `model`, `updates`) | User-managed; remove to reset |
| `~/.config/gauss/trusted.json` | Directories trusted for `AGENTS.md` / `CLAUDE.md` | User-managed |
| `~/.local/share/gauss/sessions/<id>/` | Editable `transcript.json`, command spillover logs, git undo snapshots | Skipped with `--no-session`; safe to delete anytime |
| `~/.cache/gauss/update-check.json` | Single small JSON file caching last release check timestamp | Overwritten atomically |
| `~/.cache/gauss/context-windows.json` | Provider-reported model context windows (model ID + token count only; no prompts or credentials) | Bounded to 256 most recent entries; written only when changed |
| `~/.cache/gauss/update.log` | Background update log (only when auto-update is enabled) | Capped at 256 KB; deleted by `gauss update --auto off` |
| `~/.local/share/gauss/app.previous` | Single rollback copy after an update | Automatically removed after 7 days |
| `$ULTRATERM_UI_TRANSCRIPT_FILE` (only when a host such as UltraTerm provides it) | Conversation copy for the host's UI Mode (0600) | Owned and deleted by the host |

When a local account router is present, Gauss passes it the model id and each turn's official Claude rate-limit reading (no prompts, no credentials). It never reads Claude credentials.

Temporary directories created for loopback shims (`claude-code` inert MCP / `agy` ephemeral bridge agent), and for command output and undo snapshots under `--no-session`, are deleted automatically when each session closes.

Keys and tokens a provider quotes in an error are removed before the error is shown or stored.
