# Contributing to Gauss

Thank you for contributing to Gauss.

## Principles

1. **Stay minimal on the model-facing side**: Do not add preset workflow rules, tool bloat, or mandatory tool-parameter descriptions.
2. **Zero runtime dependencies**: Gauss runs on Node.js >= 22 built-in modules only.
3. **Strict provider neutrality**: Never add built-in default models, fallbacks, provider preferences, paid grants, or personal/client names. `test/neutrality.test.mjs` enforces this.
4. **Evidence over claims**: Benchmark harness changes with `scripts/bench-vs-pi.mjs` on identical fresh fixtures before keeping them.

## Downstream dependency: Carl

**Gauss (`gauss-harness`) is the runtime engine dependency of [Carl](https://github.com/michael-berardi/carl).** Changes to `src/index.js`, `GaussAgent` hooks/steering/abort, provider adapters, transcript handling, or deterministic compaction must preserve Carl compatibility.

## Running tests

```sh
npm test               # includes test/carl-contract.test.mjs
npm run verify:carl    # runs Carl's verification suite when ../carl is present, or CARL_DIR=<path>
```
