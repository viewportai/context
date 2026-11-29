# One task interface. `make check` runs everything in order.
# Node 25 and later ship without corepack: fall back to a pnpm on PATH (npm install -g pnpm@10, or corepack).
PNPM := $(shell command -v corepack >/dev/null 2>&1 && echo "corepack pnpm" || echo pnpm)
UV := uv
.PHONY: setup setup-ts setup-py fix lint lint-ts lint-py types types-ts types-py test test-ts test-py \
        conformance build build-ts build-py examples docs bench bench-update perf perf-ts perf-py check

setup: setup-ts setup-py
setup-ts:
	$(PNPM) install
setup-py:
	cd python && $(UV) sync --all-extras

fix:
	$(PNPM) exec biome check --write .
	cd python && $(UV) run ruff format . && $(UV) run ruff check --fix .

lint: lint-ts lint-py
lint-ts:
	$(PNPM) exec biome check .
lint-py:
	cd python && $(UV) run ruff check . && $(UV) run ruff format --check .

types: types-ts types-py
types-ts:
	cd ts && $(PNPM) exec tsc --noEmit
types-py:
	cd python && $(UV) run pyright && $(UV) run mypy --strict src/viewportai/context

test: test-ts test-py
test-ts:
	cd ts && $(PNPM) exec vitest run --coverage --exclude test/perf.test.ts $(VITEST_FLAGS)
test-py:
	cd python && $(UV) run pytest --cov --cov-report=term-missing:skip-covered

# Timing targets (DESIGN 10: 1,000 skills load in under 500 ms, prompt() under 1 ms p50), run alone so nothing else
# competes for the CPU. They print the measured times and warn on a miss; on a quiet machine,
# `VIEWPORT_PERF_ENFORCE=1 make perf` makes a miss fail. Not part of `make check`: shared machines and hosted CI
# runners are too noisy for a hard gate.
perf: perf-ts perf-py
perf-ts:
	cd ts && $(PNPM) exec vitest run test/perf.test.ts --reporter=verbose
perf-py:
	cd python && $(UV) run pytest -m perf -q --no-cov -s

conformance:
	node scripts/conformance.mjs

build: build-ts build-py
build-ts:
	cd ts && $(PNPM) exec tsup && $(PNPM) exec publint --pack npm && $(PNPM) exec attw --pack . --profile esm-only
build-py:
	cd python && $(UV) build

examples:
	node scripts/run-examples.mjs

docs:
	node scripts/check-docs.mjs

# `bench` writes to bench/out/ (untracked); `bench-update` refreshes the committed reports in bench/.
bench:
	node --experimental-strip-types --disable-warning=ExperimentalWarning bench/run.ts
	node --expose-gc --experimental-strip-types --disable-warning=ExperimentalWarning bench/tenants.ts 50000
bench-update:
	node --experimental-strip-types --disable-warning=ExperimentalWarning bench/run.ts --update
	node --expose-gc --experimental-strip-types --disable-warning=ExperimentalWarning bench/tenants.ts 50000 --update

check: lint types test conformance build examples docs
