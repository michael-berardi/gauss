# Guide

What the README leaves out.

- [Quick start](#quick-start)
- [Sign-ins and limits](#sign-ins-and-limits)
- [In a session](#in-a-session)
- [Sessions](#sessions)
- [Commands the model runs](#commands-the-model-runs)
- [Helpers](#helpers)
- [To-do list and finish guard](#to-do-list-and-finish-guard)
- [Blocked models](#blocked-models)
- [Clack and Clackium defaults](#clack-and-clackium-defaults)
- [Instructions and bash hints](#instructions-and-bash-hints)
- [Scripts](#scripts)
- [How Gauss keeps the prompt small](#how-gauss-keeps-the-prompt-small)
- [Build from source](#build-from-source)

More pages: [benchmarks](benchmarks.md), [compatibility with Claude Code and Antigravity](compatibility.md), [updates](updates.md).

## Quick start

Run `gauss` by itself for a fresh chat. It remembers your last interactive provider, model and effort, including changes made with `/model` and `/thinking`. Environment overrides still apply. Run `/model` in the TUI to open an interactive, filterable model selector (↑↓ to select, ←→ or Tab to cycle effort, type to filter, Ctrl-R to refresh, Enter to apply, Esc to cancel), or switch directly with `/model <provider>/<model>[@effort]`. Run `gauss models [--json] [--refresh]` from the shell to inspect discovered models. If upgrading without a configured default, Gauss can recover the selection from the latest saved interactive session. It never resumes messages automatically. Configure custom gateways and credentials separately. Scripts and `--no-persist` sessions do not change the remembered selection.

Gauss sets no default provider and no default model. Name them with flags, with `GAUSS_PROVIDER` and `GAUSS_MODEL`, or in `config.json` (`gauss config` prints its path):

```json
{ "provider": "claude-code", "model": "<model-id>" }
```

| Provider | What it uses |
|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `openai-codex` | your ChatGPT plan, through the sign-in the Codex CLI keeps |
| `openai-chat` | any endpoint that speaks OpenAI's chat format: OpenRouter, llama.cpp, vLLM, Ollama, LiteLLM |
| `gemini` | `GEMINI_API_KEY` |
| `claude-code` | the sign-in of the `claude` program on this computer |
| `agy` | the sign-in of the `agy` program (Antigravity) |

```sh
OPENAI_API_KEY=... gauss --provider openai --model <model-id> -p "Fix failing tests"
gauss --provider openai-chat --base-url http://127.0.0.1:8080/v1 --model <model-id>
gauss --provider openai-codex --model <model-id>
```

`gauss doctor` shows which of them are ready. `--effort` sets how long the model thinks. A direct API request that fails with a server error is sent up to twice more. Without a connection it is sent up to three times more within 22 seconds, and by a helper up to six times within three minutes, so a short outage does not end its work. `GAUSS_MAX_RETRIES` sets the number for both.

## Sign-ins and limits

With `claude-code` and `agy`, Gauss starts the official program and never reads its credentials. The names `gauss-claude` and `gauss-agy` are short for these two providers and accept the flags of those programs. [Compatibility](compatibility.md) has the details.

With more than one Claude sign-in, give the folders as a list, `--config-dir ~/.claude,~/.claude-work`, or let a local account router choose. When one is at its limit or signed out, Gauss goes on with the next one in the middle of the task and says so in one line.

When a plan is used up, Claude Code can go on with paid usage credits. Gauss stops such a run instead, unless `GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1` is set.

With `claude-code`, Claude Code also loads your own `CLAUDE.md`, memory, plugins and hooks. They can add their tokens to every run. A hook that is meant only for Claude Code's own terminal can check for `GAUSS_CLAUDE_CODE_RUN=1`.

## In a session

`/help` lists the commands, among them `/new`, `/resume`, `/continue`, `/reload`, `/model`, `/thinking`, `/context`, `/compact`, `/copy`, `/export`, `/login`, `/update` and `/clear`. Ctrl-L redraws the screen without dropping a draft or stopping a running command. Escape stops the work; what was done so far stays in the conversation.

You can write while Gauss works. The model gets your message with the next result, so a command that is running ends first. A wait for helpers ends at once. With `agy`, a message that is too long to go with a result reaches the model as a private temporary file.

Name an image file in your message, or drop it into the terminal, and the model sees it. It opens images it makes or finds, such as a screenshot, with `view_image`: PNG, JPEG, GIF or WebP up to 3.75 MB and 8000 pixels on a side (larger images are automatically shrunk into a viewable JPEG copy), at most 500 in one turn (each request carries up to the 20 newest). If the provider refuses a request with such an image, Gauss sends it once more without the opened images and tells the model.

On a light background set `GAUSS_THEME=light`. Gauss finds that out by itself where the terminal sets `COLORFGBG`.

## Sessions

Every conversation is saved under `~/.local/share/gauss/sessions/`. `gauss --continue` opens the last one, `gauss --resume <id>` a certain one, and `gauss sessions` lists them. `--no-persist` saves nothing.

**Old sessions are cleaned up.** At most once a day, an interactive or `--rpc` session looks through the saved ones in the background:

- After 14 days without use, a session loses its long command outputs (`out/`). The conversation stays.
- While all sessions together take more than 500 MB, the oldest unused ones are deleted whole. If the sessions you still use exceed that by themselves, none are deleted.
- Sessions that are open, belong to a running Gauss, or were used in the last 14 days are never removed, so the total can be above the limit.
- Turns and helper runs that a crashed Gauss left marked as running are closed, in every session.
- Temporary folders of a Gauss that was killed are deleted after a day, and so is what the Node.js releases up to 2.0.1 installed, once nothing uses it.

`GAUSS_SESSION_TTL_DAYS` sets the days (`0` turns cleanup off), `GAUSS_SESSION_MAX_MB` the size.

**Closing the terminal ends the turn.** When its terminal closes (SIGHUP) or a program asks it to end (SIGTERM), Gauss stops the running command and its helpers, saves what was done and marks the turn as aborted, with the reason in `meta.json` (`abortReason`). Started with `nohup`, it ignores a closed terminal. `gauss sessions` also closes turns and helper runs that a crashed Gauss left marked as running.

**Reload without leaving the terminal.** Press **Ctrl-R** or enter `/reload` to pick up the installed binary. Gauss keeps the same process ID, working folder, session, model, effort and editor. A running command finishes first. Direct API sessions can continue between tool batches, without repeating the command or adding a prompt. For Claude Code and Antigravity, which own the live provider stream, Gauss waits for the turn to end. It also waits for background helpers. No reload runs for `--no-persist` sessions.

**Return to what you were looking at.** `/resume <id>` and `--resume <id>` restore the visible exchange and steps, not a message count. `/continue` opens the most recent other conversation. A private screen snapshot beside the transcript keeps the latest 600 entries within 512 KiB, including step timings and expanded panels. It never enters the model's context. Older sessions are redrawn from saved messages and tool summaries, without timings that were never recorded.

Gauss also writes each step as it happens. After a crash or a power cut, `--resume` brings those steps back and says which command was still running. When a stopped turn with `claude-code` or `agy` made more calls than the conversation can hold, the model gets the newest ones, a list of older commands that may have changed something, and the file in `out/` that has every call.

A conversation is one JSON file, and the model may shorten it itself. `gauss ctx stat`, `gauss ctx prune` and `gauss ctx compact` do that from the shell. When a conversation outgrows the model's window, Gauss shortens old command output without asking a model. It keeps recent follow-up requests in order, without replaying old attachments. This uses at most 64 KiB and less in small windows; long pastes can be shortened and older requests dropped.

## Commands the model runs

Commands start in the working folder with your permissions, without access to the controlling terminal through `/dev/tty`. This is not a sandbox. Several in one step run side by side; with `claude-code`, Claude Code sends them one at a time.

A command may take 120 seconds unless the model asks for more: up to 600, or 170 with `agy`, which gives up on longer calls. Longer work runs in the background, and the model looks at its log.

`--tool-gate /path/to/program` lets a program of yours refuse a command before it runs. It reads the command's text, so it is a check, not a sandbox.

Gauss does not load a project's `AGENTS.md` or `CLAUDE.md` itself. With `claude-code`, Claude Code loads its own.

## Helpers

The model starts helpers with `usap_subagents`, up to 32 in one call, and watches them with `usap_hub`. It is told to do so when a task has two or more independent parts of real size, and to do small or strictly sequential work itself. Up to 8 work at once per usage provider (`--max-workers`, cap 32 per provider), within a shared process ceiling of `max(64, 4 × --max-workers)` capped at 128; while global capacity remains, queuing on one provider does not block helpers on another. A worker ends when its work or its turns end, and at the latest after six hours on one model (`GAUSS_WORKER_LIMIT_MS`).

A helper that edits should get its own `ownedPaths`. Gauss refuses a run whose paths overlap those of a run in progress and tells each helper to stay inside its own. That is guidance to the helper, not a sandbox. `dependsOn` puts helpers in order. `background: true` returns a run id at once, and `usap_hub({action: "wait", runId})` waits until the run ends or you write. Without `runId` it watches every run in progress and ends when a helper in any of them finishes, or at once when a finished helper's result has not been read.

`images: ["shot.png"]` on a task shows a helper those files from the start. Gauss checks each file first and starts nobody when one is missing. `imagesDelivered` in the run says how many images a helper got, those it opened itself included.

A run marks what the state `completed` alone would hide, in `verdict`:

- `FAIL`, `REJECT`, `REQUEST_CHANGES`, `BLOCKED` and the like, when a helper's reply opens with one.
- `NO_WORK`, when a helper had `ownedPaths`, called no tool and none of those files changed. Helpers that depend on it are held back.
- `declined`, when the provider refused the task under its own policy. Gauss does not send such a task to the next model; that is your decision.

A helper that is stopped or fails keeps its last words (`said`) and its last tool call.

When the model wants to end its turn while helpers still work or their results are unread, it is reminded: once while a run works and once when it has finished, and with `-p`, where the helpers would end with the turn, up to three times. When you stop a turn, helpers go on, and your next message tells the model about them. A run shows for each helper which model did the work, its tokens and its cost where the provider names one, including what an earlier model spent before the helper moved on. A helper cannot start helpers of its own.

### Which model a helper gets

Without a setting, a helper runs on the model of the conversation. To choose others, put lists of routes into `~/.config/gauss/config.json`:

```json
{
  "workers": {
    "default": ["claude-code/<model-id>@medium", "agy/<model-id>"],
    "review": ["claude-code/<model-id>@high"]
  }
}
```

A route is `provider/model`, with `@effort` if you want one, or an object with `provider`, `model`, `effort`, `baseUrl` and `configDir`. The names of the lists are yours. The model sees them with their first route and picks one with `kind`; a task without `kind` gets `default`, or the model of the conversation if there is no such list. The model reads the names when a conversation starts; the routes are read for each helper.

The first route does the work. When it cannot, because its limit is used up, its sign-in or key is missing or refused, it does not offer the model or it is overloaded (HTTP 401, 402, 403, 404, 429, 503 and 529), the next one takes over and the run says what was tried. The same holds for a provider that cannot be reached. A model whose limit is used up is tried last by all helpers until the limit resets, or for ten minutes when no time was given; `putLast` in the run names it. The times are in `~/.cache/gauss/route-cooldowns.json`; a `--no-persist` session adds none. A task that fails for another reason fails. A model the task names itself is used as named and tried first even when its limit is used up; if it stands in one of your lists, the routes after it take over the same way. A task that names only a provider gets the first route of that provider in your lists. Blocked models are left out.

## gauss mcp

`gauss mcp` lets another agent program hand work to Gauss workers. It speaks the Model Context Protocol (2024-11-05 and newer) on stdin and stdout and offers only `usap_subagents` and `usap_hub`, as in a session: [worker kinds](#helpers), provider and model overrides, `configDir`, background runs, `dependsOn`, `ownedPaths`, blocked models and the same errors. Register it as a stdio server with the command `gauss` and the argument `mcp`.

| Option | Effect |
|---|---|
| `--session <id>` | Keeps runs under this id; a restarted server with the same id sees them. Without it each start gets a new id. |
| `--data <dir>` | Where runs are kept. Default: `mcp/` beside the sessions folder. |
| `--events <file>` | Appends `{"at","runId","runIds","state","text"}` as one line when a run that was still working at its reply has finished and was not read with `usap_hub`. |
| `-C <dir>` | Working directory of the workers. |

Workers without a `kind` use the `default` kind, else `provider` and `model` from `config.json`. One call waits for at most 600 seconds. Cancelling a foreground dispatch cancels its run. When the client closes stdin, the server stops its workers and marks their runs `interrupted`; if the server is killed, its workers stop by themselves and the next start with the same id marks the runs.

## To-do list and finish guard

The model keeps its plan with `todo`. A turn that would end while items are open gets another step, as long as the turn limit (`--max-turns`) allows; after three such steps in which the unfinished list did not change (carried across turns of the session), the turn ends. A task marked blocked may wait when its reason names something only you can give (a sign-in, an approval, a payment) or a limit with the time it ends.

## Blocked models

`config.json` can list routes Gauss must not use:

```json
{ "blockedModels": [ { "match": "acme/*-mini", "reason": "No plan left; use model-y" } ] }
```

`match` ignores case, `*` matches any run of characters, and it is tried on `provider/model` and on `model` alone (`acme/*` blocks a whole provider). `reason` is optional. A blocked route is refused at start and resume, on `/model` and for every helper, with the reason and the file's path. A list of the wrong shape stops Gauss from starting. With `claude-code` or `agy` and no model given, that program picks one, so only a ban on the whole provider applies. It guards against mistakes, not against a command that edits the file.

## Clack and Clackium defaults

Gauss is built in Clack and ships with `clack` bundled right beside `gauss` in every release archive (macOS Apple Silicon, Linux arm64, and Linux x86_64). Unpacking a release archive or running `scripts/install.sh` / `gauss update` installs both binaries together with zero extra downloads. At startup, Gauss discovers `clack` on `PATH`, beside the running `gauss` binary, or in `$GAUSS_BIN_DIR` (`~/.local/bin`), and adds its directory to `PATH` for `bash` tool calls when needed—without executing probes. `clackium` is detected on `PATH`. `gauss doctor` shows which preferences are active.

- With `clack`, Gauss defaults to Clack (`clack -e` or `clack run file.cl`) over inline Python, Node, Perl, or Ruby for JSON, file edits, directory scans, scripts, and new CLI tools, and attaches a non-blocking `[hint]` to inline non-Clack `bash` calls.
- With `clackium`, Gauss defaults to headless web QA, screenshots, accessibility audits and extraction through Clackium.

These are preferences, not restrictions. An existing project can still use its own tools. An absent tool adds nothing, and there are no extra tool schemas.

To opt out of either preference, set its key to `false` in `config.json` and start a new Gauss process:

```json
{ "clackFirst": false, "clackiumFirst": false }
```

## Instructions and bash hints

`config.json` can append standing instructions to Gauss's system prompt (loaded once per session, cache-stable across turns and helpers) and attach non-blocking `[hint]` lines to matching `bash` tool results:

```json
{
  "instructions": "Prefer tool-x for inline scripts.",
  "bashHints": [
    { "match": ["*old-tool -c*", "*old-tool <<*"], "unless": "*--keep-old*", "hint": "Use tool-x instead." }
  ]
}
```

`match` and optional `unless` accept a string or array of case-insensitive `*` globs. These match the original command, not the wrapper Gauss uses to run it. Custom instructions and hints add nothing when omitted.

## Scripts

```sh
# One JSON result, nothing saved
gauss --provider claude-code --model <model-id> --json --no-persist -p "Fix tests"

# With the flags of Claude Code or Antigravity
gauss-claude -p "Fix the parser bug" --model <model-id> --effort medium --output-format json
gauss-agy -p "Summarize repo architecture" --model <model-id> --output-format json
```

`gauss --rpc` speaks JSON-RPC, one message per line, for programs that hold a session open.

## How Gauss keeps the prompt small

- The instructions are under 200 words, and there are four tools: `bash`, `todo`, `usap_subagents` and `usap_hub`.
- The instructions stay the same byte for byte during a conversation, so the provider's cache keeps working.
- The working folder is named in them, which saves the first look around.
- Long command output is cut in the middle and saved whole beside the conversation.
- `bash` asks for a command and nothing else. Microsoft's FreeHand, whose idea of one shell tool inspired Gauss, also wants a description with every call.

## Build from source

Gauss needs [Clack](https://github.com/michael-berardi/clack) 0.10.12 or later:

```sh
git clone https://github.com/michael-berardi/gauss.git
cd gauss
clack verify .
clack test .
clack build --release -o clack/build/gauss .
./clack/build/gauss doctor --json
python3 clack/tests/e2e_v2.py --bin clack/build/gauss
```
