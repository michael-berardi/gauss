# Privacy Policy — Gauss

Gauss is a local, open-source coding-agent harness by Pareto Cybernetics. It is built to leave minimal footprint and send zero telemetry.

## Data sent over the network

1. **Your configured model provider**: Prompts, the working folder's path, and tool outputs are sent exclusively to the provider endpoint or local CLI shim (`claude` or `agy`) that you select.
2. **Optional update check**: Interactive TTY sessions perform at most one anonymous `GET` request per 24 hours to the public GitHub Releases API (`/repos/michael-berardi/gauss/releases/latest`) with a fixed `User-Agent: gauss-update-check`. No user ID, machine ID, version string, or usage data is sent. This check is automatically disabled in non-TTY, CI, headless (`-p`), and JSON output modes, or when `GAUSS_NO_UPDATE_CHECK=1` is set.

3. **Installing updates**: Explicit update checks fetch current release information. A direct install, requested explicitly or enabled by opting in to automatic updates, fetches the release archive and `SHA256SUMS` from GitHub.

Interactive sessions keep a private `<transcript>.screen.json` file with recent displayed text, tool summaries, errors and panel state for visual resume. This file stays local, is not model input, and is not created with `--no-persist`. Delete it together with its transcript.

## Credentials

- Direct API providers can use the environment variable you configure (for example `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `--api-key-env`).
- The `openai-codex` provider reads the access token of the Codex CLI's sign-in (`$CODEX_HOME/auth.json`, by default `~/.codex`) and sends it to the ChatGPT Codex backend. Codex owns login and refresh. Gauss sends a random per-conversation UUID as a prompt-cache routing hint, saved with the conversation for resume. It is not the transcript path or an account identifier.
- The `claude-code` and `agy` compatibility shims delegate authentication to the official `claude` and `agy` CLIs and **never read, copy, or store** their credential files.

## Local files and retention

All local state stays inside standard user directories with restrictive permissions (`0700` dirs, `0600` files):

| Path | Purpose | Cleanup / bound |
|---|---|---|
| `~/.config/gauss/last-route.json` | Last interactive provider, model, effort and whether a gateway or custom key variable is required. No secrets or URLs. | Skipped with `--no-persist`; replace with `{}` to reset |
| `~/.config/gauss/config.json` | User settings (`provider`, `model`, `updates`) | User-managed; remove to reset |
| `~/.local/share/gauss/sessions/<id>/` | Editable `transcript.json`, the steps of the answer in progress (`steps.jsonl`), command spillover logs | Skipped with `--no-persist`; safe to delete anytime |
| `~/.cache/gauss/update-check.json` | Single small JSON file caching last release check timestamp | Overwritten atomically |
| `~/.cache/gauss/update.log` | Automatic updates and local cleanup errors | Capped at 256 KB; deleted by `gauss update --auto off` |
| `~/.local/bin/gauss.previous` | The version before the last update of the program, for `gauss update --rollback` | One copy; replaced by the next update |
| `$ULTRATERM_UI_TRANSCRIPT_FILE` (only when a host such as UltraTerm provides it) | Conversation copy for the host's UI Mode (0600) | Owned and deleted by the host |

When a local account router is present, Gauss passes it the model id and each turn's official Claude rate-limit reading (no prompts, no credentials). It never reads Claude credentials.

Temporary directories created for loopback shims (`claude-code` inert MCP / `agy` ephemeral bridge agent), and for command output under `--no-persist`, are deleted automatically when each session closes.

Keys and tokens a provider quotes in an error are removed before the error is shown or stored.
