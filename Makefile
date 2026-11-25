# One task interface (FOUNDATIONS 10.2). `make check` runs everything in order.
PNPM := corepack pnpm
UV := uv
.PHONY: setup setup-ts setup-py fix lint lint-ts lint-py types types-ts types-py test test-ts test-py \
        conformance build build-ts build-py examples docs bench check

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
	cd ts && $(PNPM) exec vitest run --coverage --exclude test/perf.test.ts
	# Timing targets (DESIGN 10) run alone, so the rest of the suite does not compete for the CPU.
	cd ts && $(PNPM) exec vitest run test/perf.test.ts
test-py:
	cd python && $(UV) run pytest
	# Timing targets (DESIGN 10) run alone, so the rest of the suite does not compete for the CPU.
	cd python && $(UV) run pytest -m perf -q --no-cov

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

bench:
	node --experimental-strip-types --disable-warning=ExperimentalWarning bench/run.ts
	node --expose-gc --experimental-strip-types --disable-warning=ExperimentalWarning bench/tenants.ts 50000

check: lint types test conformance build examples docs
