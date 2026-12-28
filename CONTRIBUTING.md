# Contributing to Gauss

Thank you for contributing to Gauss.

## Principles

1. **Stay minimal on the model-facing side**: Do not add preset workflow rules, tool bloat, or mandatory tool-parameter descriptions.
2. **One native program**: Gauss is written in [Clack](https://github.com/michael-berardi/clack) 0.10.10. No Node.js, JavaScript or Rust.
3. **Strict provider neutrality**: Never add built-in default models, fallbacks, provider preferences, paid grants, or personal/client names. `clack/tests/test_neutrality.py` checks the names.
4. **Evidence over claims**: Benchmark harness changes on identical fresh fixtures before keeping them.

## Running tests

```sh
cd clack
clack verify --strict .
clack build --release --strict .
clack test
python3 tests/e2e_v2.py --bin .clack-out/gauss
python3 tests/test_v217_dag_ultraplan.py
python3 tests/test_neutrality.py
python3 tests/test_mcp.py
```
