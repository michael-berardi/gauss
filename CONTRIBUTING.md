# Contributing to Gauss

Thank you for contributing to Gauss.

## Principles

1. **Stay minimal on the model-facing side**: Do not add preset workflow rules, tool bloat, or mandatory tool-parameter descriptions.
2. **Zero runtime dependencies**: Gauss runs on Node.js >= 22 built-in modules only.
3. **Strict provider neutrality**: Never add built-in default models, fallbacks, provider preferences, paid grants, or personal/client names. `test/neutrality.test.mjs` enforces this.
4. **Evidence over claims**: Benchmark harness changes with `scripts/bench-vs-pi.mjs` on identical fresh fixtures before keeping them.

## Running tests

```sh
npm test
```
