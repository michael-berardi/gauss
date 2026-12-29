# Gauss (Clack Native Implementation)

`gauss` compiles directly from the root `clack.toml` (`entry = "clack/src/main.cl"`) with Clack 0.10.12 or later:

```sh
clack verify .
clack test .
clack build --release -o clack/build/gauss .
./clack/build/gauss --version
./clack/build/gauss doctor --json
python3 clack/tests/e2e_v2.py --bin clack/build/gauss
python3 clack/tests/bench_v2.py --bin clack/build/gauss
```

Provides all 7 providers (`anthropic`, `openai`, `openai-chat`, `gemini`, `openai-codex`, `claude-code`, `agy`), parallel `bash`, `todo` + finish guard, `usap_subagents` / `usap_hub`, raw-mode TUI, `ultracompress` compaction hook, `ctx stat|prune|compact`, `doctor`, and `--rpc`.
