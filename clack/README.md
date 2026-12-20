# Gauss Clack 1.1.0

Independent Clack 0.3.0 CLI. The executable uses the native Clack runtime, system libcurl and `/bin/bash`; it does not start Node or Python. From the Gauss checkout:

```sh
mkdir -p clack/build
~/.local/bin/clack build --release -o clack/build/gauss-clack clack
clack/build/gauss-clack --help
clack/build/gauss-clack --provider anthropic --model "$MODEL" --session clack/build/demo/transcript.json -p 'Describe this project'
clack/build/gauss-clack ctx stat clack/build/demo/transcript.json
```

**Use only trusted providers and workspaces.** The agent runs model-generated commands with your permissions and environment, without prompting or sandboxing. Prefer provider environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`) over command-line secrets. `openai` selects Responses and `openai-chat` selects Chat Completions. API base overrides include the version segment for OpenAI and Gemini. No default model or provider is selected; `GAUSS_PROVIDER`, `GAUSS_MODEL`, `GAUSS_BASE_URL` can supply defaults. `--json` emits one final result per prompt; otherwise text is streamed as received. Omit `-p` for line-oriented input; `/exit`, `/quit` or EOF ends the session.

`--session` overrides `GAUSS_TRANSCRIPT`, otherwise a new session is created under `~/.local/share/gauss/sessions/` when neither is set. Use a dedicated session directory per transcript; do not share with an active writer. `--no-persist` ignores any inherited transcript and does not create output files. `ctx prune` and `ctx compact` **rewrite** the specified file atomically. Pruning replaces older long tool outputs with previews. Compaction additionally drops middle messages while preserving system messages, the first task and recent history with complete tool groups. Automatic compaction uses `GAUSS_CONTEXT_WINDOW` (default 128000) minus 4096 tokens, estimated at four bytes per token; `ctx stat` reports a character-based estimate. This is a heuristic, not a guarantee that a single oversized prompt fits.

`bash clack/tests/test_gauss_clack.sh` builds, tests, verifies contracts (including strict mode), exercises four local API formats with Python 3 and benchmarks against the Node CLI. The benchmark measures executable files only, not linked libraries. No live API credentials are needed.
