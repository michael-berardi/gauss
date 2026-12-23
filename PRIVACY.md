# Privacy Policy — Gauss

Gauss is a local, open-source coding-agent harness by Pareto Cybernetics. It is built to leave minimal footprint and send zero telemetry.

## Data sent over the network

1. **Your configured model provider**: Prompts, workspace metadata headers (unless `--no-snapshot` is passed), and tool outputs are sent exclusively to the provider endpoint or local CLI shim (`claude` or `agy`) that you select.
2. **Optional update check**: Interactive TTY sessions perform at most one anonymous `GET` request per 24 hours to the public GitHub Releases API (`/repos/michael-berardi/gauss/releases/latest`) with a fixed `User-Agent: gauss-update-check`. No user ID, machine ID, version string, or usage data is sent. This check is automatically disabled in non-TTY, CI, headless (`-p`), and JSON output modes, or when `GAUSS_NO_UPDATE_CHECK=1` is set.

3. **Installing updates**: Explicit update checks fetch current release information. A direct install, requested explicitly or enabled by opting in to automatic updates, fetches the release archive and `SHA256SUMS` from GitHub. Package-manager upgrades use that manager's own network settings.

When the configured base URL is on `opencode.ai`, requests carry the two headers that host asks of every client: `x-opencode-client: gauss` and `x-opencode-session`, the local session id (a timestamp and a random number), which keeps a conversation on one backend. Set either header yourself to replace it. No other host receives them.

For `https://api.openai.com/v1/responses`, Gauss sends a SHA-256 hash of the conversation ID as `session_id` when one is supplied. It is stable across turns, so the provider can associate requests from that conversation. A caller-supplied header takes precedence.

ChatGPT sign-in opens an OpenAI authorization page and uses a local callback. Gauss contacts OpenAI to exchange or renew tokens and list models for your account.

## Credentials

- Direct API providers can use the environment variable you configure (for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `--api-key-env`).
- Without an API key, OpenAI Responses can use the ChatGPT sign-in shared with Steak Pi. The `openai` entry in `~/.pi/agent/auth.json` (or `PI_CODING_AGENT_DIR`) holds the tokens. Removing that entry signs both tools out. Gauss can store a device identifier in `~/.config/gauss/device.json` until you remove it.
- With neither an API key nor that sign-in, OpenAI Responses requests to the default endpoint use the Codex sign-in Steak Pi keeps (the `openai-codex` entry of the same `auth.json`, or of the agent folder a local provider-account router names for `codex`) and go to the ChatGPT Codex backend (`chatgpt.com/backend-api/codex/responses`). A token about to expire is renewed under Steak Pi's lock and the rotated tokens are written back to that file. The token is never sent to a custom `--base-url`.
- The `claude-code` and `agy` compatibility shims delegate authentication to the official `claude` and `agy` CLIs and **never read, copy, or store** their credential files.

## Local files and retention

All local state stays inside standard user directories with restrictive permissions (`0700` dirs, `0600` files):

| Path | Purpose | Cleanup / bound |
|---|---|---|
| `~/.config/gauss/config.json` | User settings (`provider`, `model`, `updates`) | User-managed; remove to reset |
| `~/.config/gauss/trusted.json` | Directories trusted for `AGENTS.md` / `CLAUDE.md` | User-managed |
| `~/.local/share/gauss/sessions/<id>/` | Editable `transcript.json`, the steps of the answer in progress (`steps.jsonl`, native program), command spillover logs, git undo snapshots | Skipped with `--no-session`; safe to delete anytime |
| `~/.cache/gauss/update-check.json` | Single small JSON file caching last release check timestamp | Overwritten atomically |
| `~/.cache/gauss/context-windows.json` | Provider-reported model context windows (model ID + token count only; no prompts or credentials) | Bounded to 256 most recent entries; written only when changed |
| `~/.cache/gauss/update.log` | Automatic updates and local cleanup errors | Capped at 256 KB; deleted by `gauss update --auto off` |
| `~/.local/bin/gauss.previous` | The version before the last update of the native binary, for `gauss update --rollback` | One copy; replaced by the next update |
| `~/.local/share/gauss/app.previous` | Single rollback copy after a direct update | Retired after the next successful agent session or at session startup after seven days |
| `~/.local/share/gauss/app.retired-*` | Private local cleanup directory with file paths and filesystem identifiers | Removed after cleanup; interrupted deletions retried on subsequent sessions or updates. Unrecognized files and recovery copies are preserved. |
| `app.session-*`, `app.updating-*`, `app.pruning-*` beside the direct installation | Empty lock files named with the process ID, start times and a random suffix | Removed on close. Later runs clean up confirmed stale locks; uncertain owners still block conflicting operations. |
| `$ULTRATERM_UI_TRANSCRIPT_FILE` (only when a host such as UltraTerm provides it) | Conversation copy for the host's UI Mode (0600) | Owned and deleted by the host |

When a local account router is present, Gauss passes it the model id and each turn's official Claude rate-limit reading (no prompts, no credentials). It never reads Claude credentials.

Temporary directories created for loopback shims (`claude-code` inert MCP / `agy` ephemeral bridge agent), and for command output and undo snapshots under `--no-session`, are deleted automatically when each session closes.

Keys and tokens a provider quotes in an error are removed before the error is shown or stored.
