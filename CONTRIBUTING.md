# Contributing to Viewport Context

This repo holds two packages that implement one spec: `ts/` (npm `@viewportai/context`) and `python/` (PyPI
`viewport-context`). A behavior change lands in both languages, with a conformance vector in `spec/conformance` that
proves they agree.

## Setup

Requirements: Node 22.18 or later (the build uses tsup 9, and the examples run with
`--experimental-strip-types`) with corepack, which provides the pinned pnpm; Python 3.11 or newer; and
[uv](https://docs.astral.sh/uv/).

Until `@viewportai/core` is published, this repo builds against a checkout of the `core` repo next to it:

```sh
git clone https://github.com/viewportai/core.git
git clone https://github.com/viewportai/context.git
cd core && corepack pnpm install && corepack pnpm --dir ts run build && cd ..   # context links core's TS build
cd context
make setup    # pnpm install (TypeScript) and uv sync --all-extras (Python)
make build    # the examples and the docs check use the built TypeScript package
make check    # lint, types, tests, conformance, build, examples, docs
```

`make check` is what CI runs. Each part has its own target: `make lint`, `make types`, `make test`, `make conformance`,
`make build`, `make examples`, `make docs` (and the `-ts` / `-py` variants, for example `make test-py`).

Timing targets (DESIGN.md section 10: 1,000 skills load in under 500 ms, `prompt()` under 1 ms p50) are not part of
`make check`, because a shared machine's load says nothing about the code. `make perf` runs them and warns on a miss;
`VIEWPORT_PERF_ENFORCE=1 make perf` makes a miss fail, on a quiet machine.

## Examples

Every example runs with no API keys, in both languages:

```sh
make examples                                   # all of them
node scripts/run-examples.mjs quickstart        # one, both languages
cd examples/ts/quickstart && node --experimental-strip-types main.ts
cd examples/python/quickstart && uv run --project ../../../python --all-extras python main.py
```

The docs in `docs/` include code only from example regions (`// #region name` in TypeScript, `# region name` in
Python), and `make docs` fails on copied code, a missing region, an invalid frontmatter or a broken link. The README's
code blocks must match an example line for line.

## Conformance vectors

TypeScript is the reference. After an intended behavior change, regenerate the expectations and review the diff:

```sh
cd ts && UPDATE_CONFORMANCE=1 corepack pnpm exec vitest run test/conformance.test.ts
```

Then make the Python side pass the same vectors (`make conformance` runs both).

## Rules

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `build:`, `ci:`, `chore:`), one logical change
  per commit.
- Every behavior change has a test in both languages, and a conformance vector when it is observable across them.
- Strict types (TypeScript `strict`, pyright strict and mypy strict), lint clean, coverage of the engine above 90%.
- Examples and docs snippets run with no API keys and make no network calls.
- Writing style: direct and specific, no em dashes.
- Security issues go through SECURITY.md, never a public issue.
