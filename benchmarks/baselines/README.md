# Recorded latency baselines

Each file here is one full run of `benchmarks/performance.bench.ts`, kept so that a later
measurement has something to be compared against. Phase 0 deliverable 8 asks for a
published p50/p95/p99 latency baseline **for both SDKs**; this is the TypeScript half, and
the Python half lives under `benchmarks/baselines/` in the Python package.

Naming: `typescript-sdk-<version>-<platform>-<arch>-<runtime>.json`.

Note that `thresholds.json` in this directory belongs to the *security* benchmark harness
(`benchmarks/cli.ts`, the GuardBench/PINT/Garak/agent suites), which measures detection
quality, not latency. The two are unrelated.

## How to produce one

```
npx ts-node benchmarks/performance.bench.ts --json benchmarks/baselines/<name>.json
```

The suite records the SDK version, Node version, platform, architecture and CPU model in
every artifact, and cross-checks `PACKAGE_VERSION` against `package.json` so a file cannot
claim a build it did not measure. A baseline that names the wrong build is worse than no
baseline, because something will be compared against it later.

## Comparing against the Python baseline

The two suites measure the same eleven operations, with the same clock discipline
(monotonic clock, one timed call per sample) and the same percentile method (nearest-rank,
no interpolation), so the per-path figures can be put side by side.

One figure cannot. `PolicyTester.runTest()` here routes through `engine.test()` to
`engine.evaluate()`, the entry point that skips mode resolution; Python's
`PolicyTestRunner` calls `evaluate_with_mode()`, the governed path. The TypeScript
policy-test figure is therefore lower than a single evaluation while the Python one is
higher, and the gap is a difference in what executes rather than in speed.

## What these numbers are not

They are not a CI gate, and nothing compares against them automatically. They are
single-machine measurements, and a laptop under load produces different figures from the
same build. `--check` enforces the per-benchmark budgets written into the suite, which are
deliberately loose; it does not diff against a file here.

They also do not verify RFC #387's "< 5ms overhead" design principle. That figure is for
the whole governed path. Policy evaluation is one component of it, and what these runs
establish is that evaluation is not where a 5ms budget would be spent.

They are also not the engine's own `evaluation_time_ms`. That field is computed with
`Date.now()`, whose resolution is about a millisecond, for an operation that takes a few
microseconds — so it reports 0 for almost every decision. The numbers here are measured
from outside with `performance.now()` and never read that field. Fixing it is deliverable
9, tracked separately.
