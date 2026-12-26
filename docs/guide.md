# Guide

What the README leaves out. It describes the native program, which runs on Macs with Apple silicon. Everywhere else you get the Node.js version: most of this holds there too, and [its differences](#nodejs-version) are listed below.

- [Quick start](#quick-start)
- [Sign-ins and limits](#sign-ins-and-limits)
- [In a session](#in-a-session)
- [Sessions](#sessions)
- [Commands the model runs](#commands-the-model-runs)
- [Helpers](#helpers)
- [To-do list and finish guard](#to-do-list-and-finish-guard)
- [Blocked models](#blocked-models)
- [Scripts](#scripts)
- [How Gauss keeps the prompt small](#how-gauss-keeps-the-prompt-small)
- [Node.js version](#nodejs-version)
- [Node.js package](#nodejs-package)
- [Build from source](#build-from-source)

More pages: [benchmarks](benchmarks.md), [compatibility with Claude Code and Antigravity](compatibility.md), [updates](updates.md).

## Quick start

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

`gauss doctor` shows which of them are ready. `--effort` sets how long the model thinks. A direct API request that fails with a server or network error is sent up to twice more; `GAUSS_MAX_RETRIES` changes that.

## Sign-ins and limits

With `claude-code` and `agy`, Gauss starts the official program and never reads its credentials. The names `gauss-claude` and `gauss-agy` are short for these two providers and accept the flags of those programs. [Compatibility](compatibility.md) has the details.

With more than one Claude sign-in, give the folders as a list, `--config-dir ~/.claude,~/.claude-work`, or let a local account router choose. When one is at its limit or signed out, Gauss goes on with the next one in the middle of the task and says so in one line.

When a plan is used up, Claude Code can go on with paid usage credits. Gauss stops such a run instead, unless `GAUSS_CLAUDE_CODE_ALLOW_USAGE_CREDITS=1` is set.

With `claude-code`, Claude Code also loads your own `CLAUDE.md`, memory, plugins and hooks. They can add their tokens to every run. A hook that is meant only for Claude Code's own terminal can check for `GAUSS_CLAUDE_CODE_RUN=1`.

## In a session

`/help` lists the commands, among them `/new`, `/resume`, `/model`, `/thinking`, `/context`, `/compact`, `/copy`, `/export`, `/update` and `/clear`. Escape stops the work; what was done so far stays in the conversation.

You can write while Gauss works. The model gets your message with the next result, so a command that is running ends first. A wait for helpers ends at once.

On a light background set `GAUSS_THEME=light`. Gauss finds that out by itself where the terminal sets `COLORFGBG`.

## Sessions

Every conversation is saved under `~/.local/share/gauss/sessions/`. `gauss --continue` opens the last one, `gauss --resume <id>` a certain one, and `gauss sessions` lists them. `--no-persist` saves nothing.

Gauss also writes each step as it happens. After a crash or a power cut, `--resume` brings those steps back and says which command was still running.

A conversation is one JSON file, and the model may shorten it itself. `gauss ctx stat`, `gauss ctx prune` and `gauss ctx compact` do that from the shell. When a conversation outgrows the model's window, Gauss shortens old command output without asking a model.

## Commands the model runs

Commands start in the working folder with your permissions. Several in one step run side by side; with `claude-code`, Claude Code sends them one at a time.

A command may take 120 seconds unless the model asks for more: up to 600, or 170 with `agy`, which gives up on longer calls. Longer work runs in the background, and the model looks at its log.

`--tool-gate /path/to/program` lets a program of yours refuse a command before it runs. It reads the command's text, so it is a check, not a sandbox.

Gauss does not load a project's `AGENTS.md` or `CLAUDE.md` itself. With `claude-code`, Claude Code loads its own.

## Helpers

The model starts helpers with `usap_subagents`, up to 32 in one call, and watches them with `usap_hub`. It is told to do so when a task has two or more independent parts of real size, and to do small or strictly sequential work itself. Up to 8 work at once (`--max-workers`); the rest wait their turn. A worker ends when its work or its turns end, and at the latest after six hours on one model (`GAUSS_WORKER_LIMIT_MS`).

A helper that edits should get its own `ownedPaths`. Gauss refuses a run whose paths overlap those of a run in progress and tells each helper to stay inside its own. That is guidance to the helper, not a sandbox. `dependsOn` puts helpers in order. `background: true` returns a run id at once, and `usap_hub({action: "wait", runId})` waits until the run ends or you write.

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

The first route does the work. When it cannot, because its limit is used up, its sign-in or key is missing or refused, it does not offer the model or it is overloaded (HTTP 401, 402, 403, 404, 429, 503 and 529), the next one takes over and the run says what was tried. A task that fails for another reason fails. A model the task names itself is used as named; if it stands in one of your lists, the routes after it take over the same way. A task that names only a provider gets the first route of that provider in your lists. Blocked models are left out.

## To-do list and finish guard

The model keeps its plan with `todo`. A turn that would end while items are open gets another step, as long as the turn limit (`--max-turns`) allows; after three such steps in which the unfinished list did not change (carried across turns of the session in native Gauss), the turn ends. A task marked blocked may wait when its reason names something only you can give (a sign-in, an approval, a payment) or a limit with the time it ends. Hosts of the Node.js package can tune this: `GaussAgent` takes `finishGuard` and, for a host's own task list, `getTodos`.

## Blocked models

`config.json` can list routes Gauss must not use:

```json
{ "blockedModels": [ { "match": "acme/*-mini", "reason": "No plan left; use model-y" } ] }
```

`match` ignores case, `*` matches any run of characters, and it is tried on `provider/model` and on `model` alone (`acme/*` blocks a whole provider). `reason` is optional. A blocked route is refused at start and resume, on `/model` and for every helper, with the reason and the file's path. A list of the wrong shape stops Gauss from starting. With `claude-code` or `agy` and no model given, that program picks one, so only a ban on the whole provider applies. The check covers both command lines, not hosts that build their own `GaussAgent`. It guards against mistakes, not against a command that edits the file.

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

## Node.js version

It runs on Linux, Windows and Macs without Apple silicon, and needs Node.js 22 or later. It differs in this:

- `gauss config` prints the settings, and `gauss config path` the path of the file.
- One JSON result is `--output-format json`, and `--no-session` saves nothing. `--config-dir`, `--tool-gate`, `--max-workers` and `--rpc` do not exist.
- A model must be named, also with `claude-code` and `agy`.
- `openai` also works with a ChatGPT sign-in when no key is set.
- The to-do list and helpers exist only in a session at a terminal. A run with `-p` has only `bash`.
- It goes on with another Claude sign-in only before the first words of an answer. It turns Claude Code's hooks off and does not load your `CLAUDE.md`.
- It saves a conversation after each step too, but after a crash it does not say which command was still running.
- It loads a project's `AGENTS.md`, `CLAUDE.md` and skills when you trust the folder with `gauss trust`.
- Helpers work four at a time unless the model asks for more, up to 12, and one call may start any number of them. They have no `dependsOn`, and overlapping `ownedPaths` are not refused. A wait for helpers takes two minutes at most and does not end when you write.
- A command may take as long as the model asks for, up to a day, or 170 seconds with `agy`.
- `gauss models` and `gauss usage` show the models and the quota of an Antigravity sign-in.

## Node.js package

`gauss-harness` in `src/` is the same agent as a library for Node.js 22 or later, without dependencies: your own tools, parallel tool calls, hooks (`beforeToolCall`, `afterToolResult`, `transformContext`, `resolveTurn`), shortening of long conversations, and replay of a provider's reasoning blocks. [Carl](https://github.com/michael-berardi/carl) is built on it. On systems without a native build it is also the command line.

## Build from source

The Node.js version runs from a checkout:

```sh
git clone https://github.com/michael-berardi/gauss.git
cd gauss
./bin/gauss --version
npm test
```

The native program needs [Clack](https://github.com/michael-berardi/clack) 0.10.0 or later:

```sh
clack verify .
clack test .
clack build --release -o clack/build/gauss .
./clack/build/gauss doctor --json
python3 clack/tests/e2e_v2.py --bin clack/build/gauss
```
