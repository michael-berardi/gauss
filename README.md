# Gauss

Same model. Smaller bill. Gauss is an open-source coding agent for your terminal that works with the AI model and the login you already have.

[Website](https://paretocybernetics.com/projects/gauss/) · [Guide](docs/guide.md) · [Benchmarks](docs/benchmarks.md) · [Releases](https://github.com/michael-berardi/gauss/releases) · [Changelog](CHANGELOG.md)

Before you type a word, a coding agent sends the model its own instructions and tools, and it carries them through every step. You pay for that. Gauss sends the least of the eight agents we measured:

| | Tokens sent before your first word |
|---|---:|
| **Gauss** | **1,289** |
| Pi | 1,467 |
| OpenCode | 6,958 |
| Oh My Pi | 9,307 |
| Codex | 10,234 |
| Hermes Agent | 10,949 |
| Crush | 12,240 |
| Claude Code | 12,330 |

[How we measured](docs/first-request.md). Less does not mean worse: on 20 small coding tasks with the same model, Gauss and Claude Code both got every one right, and Gauss cost 53% less. [See the numbers](#what-it-costs)

## Install

On Macs with Apple silicon (macOS 14 or newer) and on Linux (arm64 and x86_64):

```sh
curl -fsSL https://github.com/michael-berardi/gauss/releases/latest/download/install.sh | sh
```

You get `gauss` with [Clack](https://github.com/michael-berardi/clack) bundled alongside it in `~/.local/bin` (zero runtime dependencies). Gauss is Clack-first out of the box and [uses Clackium by default](docs/guide.md#clack-and-clackium-defaults) when installed.

## First use

Run `gauss` to open a fresh chat with the provider, model and effort you last used in the terminal. Run `/model` in the TUI to pick from your configured and loaded models (↑↓ select, ←→ cycle effort, type to filter), or pass `/model <provider>/<model>[@effort]` directly.

Gauss never picks a provider or a model for you. If you have Claude Code installed and signed in, open a project and run this with the name of a Claude model in place of MODEL:

```sh
gauss --provider claude-code --model MODEL
```

You can also use an API key from Anthropic, OpenAI or Google, your ChatGPT plan, Google's Antigravity, or a model running on your own computer. The [guide](docs/guide.md#quick-start) has the command for each one.

## What it does

- **Runs commands side by side.** When the model asks for several at once, Gauss starts them together. With a Claude Code login they run one at a time.
- **Goes on when a plan runs out.** With several Claude logins, the next one takes over in the middle of the work.
- **Keeps long sessions going.** Old command output is shortened on your computer when space runs out, without another model call.
- **Shares work between helpers.** By default, up to eight can run at once. You can give each one its own files, but nothing locks them in.
- **Finishes the list.** If the agent stops with open tasks, Gauss reminds it to finish them.
- **Fits your scripts.** It can return one JSON result, or stand in for the Claude Code or Antigravity command.

`gauss mcp` gives other agent programs the same [subagents over MCP](docs/guide.md#gauss-mcp).

## What it costs

We gave three agents the same 20 small coding tasks, three times each, on Claude Sonnet 5.6. All three solved every task.

- **Gauss 2.1.32** cost $0.0120 per task, 53% less than Claude Code.
- **Steak Pi 0.54.9** cost $0.0168, 34% less.
- **Claude Code 2.1.357** cost $0.0256.

Measured on December 23, 2026 with [ParetoBench](https://github.com/michael-berardi/paretobench). Costs are list prices for the tokens used, not a bill. The tasks are short, so this does not tell you how the agents compare on a large project. [All results](https://github.com/michael-berardi/paretobench/blob/main/docs/RESULTS.md)

## Before you use it

Gauss runs commands with your permissions and has no sandbox. Use a container or a virtual machine for code you do not trust. [Security](SECURITY.md)

## Privacy

- Gauss collects nothing about you or your work.
- Your prompts, files and command output go only to the model provider you choose.
- When you start a session, Gauss asks GitHub at most once a day whether a new version exists. Set `GAUSS_NO_UPDATE_CHECK=1` to stop it.
- [PRIVACY.md](PRIVACY.md) lists everything that is sent or stored.

## License

[MIT](LICENSE). Gauss is part of [Pareto Cybernetics](https://paretocybernetics.com/projects/gauss/).
