# What an agent sends before your first word

Measured on December 23, 2026 (Gauss on December 24). Every agent carries its own instructions and the descriptions of its tools, and sends them with every request. This is the size of that load at the start of a session.

| Agent | Version | Tokens | Instructions | Tools | Other |
|---|---|---:|---:|---:|---:|
| Gauss | 2.1.34 | 1,289 | 241 | 1,047 | 1 |
| Pi | 1.11.0 | 1,467 | 601 | 865 | 1 |
| OpenCode | 1.19.6 | 6,958 | 1,917 | 5,040 | 1 |
| Oh My Pi | 19.8.12 | 9,307 | 3,286 | 5,965 | 56 |
| Codex | 0.180.0 | 10,234 | 5,006 | 5,083 | 145 |
| Hermes Agent | 1.1.0 | 10,949 | 2,672 | 8,276 | 1 |
| Crush | 1.1.0 | 12,240 | 4,953 | 7,209 | 78 |
| Claude Code | 2.1.357 | 12,330 | 4,204 | 7,642 | 484 |

## How

- Each agent is the release of that day with its default settings and an empty home folder: no `AGENTS.md` or `CLAUDE.md`, no plugins, skills or MCP servers added. Only the address, a made-up key and the model were set.
- The project held one Python file with one line. The prompt was `hi`, and that word is in the count.
- [`server.mjs`](../scripts/first-request/server.mjs) stands in for the model and writes down the request. [`count.py`](../scripts/first-request/count.py) counts it with one tokenizer, `o200k_base`, for all. Models count differently, so read the numbers as a comparison, not as a bill.
- When an agent sends a small request first, for a title for example, only its main request counts.
- The model was Claude Sonnet 5.6 over the Anthropic interface. Codex used GPT-6.3 Astra over the Responses interface, and Hermes its interface for OpenAI-compatible services.

## What it does not show

- A smaller load is not a better answer. For the same work on the same model, see the [benchmarks](benchmarks.md).
- Providers charge less for text they have in their cache, so nine times the tokens is not nine times the price.
- With `--provider claude-code`, Gauss works through the Claude Code program, which adds a little of its own. These numbers are for an API key.
- Agents that send more also offer more ready-made tools. Gauss leaves that work to the shell.
