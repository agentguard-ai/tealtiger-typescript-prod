/**
 * Latency baseline for the TealTiger TypeScript SDK.
 *
 * Phase 0 deliverable 8: publish p50/p95/p99 evaluation latency *for both SDKs*. Exit
 * criterion: *a published latency baseline nobody disputes*. This is the TypeScript half;
 * the Python half lives at `benchmarks/performance_benchmarks.py` in the Python package,
 * and the two are deliberately structured the same way so their numbers can be put side
 * by side.
 *
 * **What the previous version of this file measured, and why it was replaced.**
 *
 * It ran, unlike its Python counterpart, which had never executed at all. But what it
 * reported did not line up with what it measured:
 *
 * - The benchmark named "Mode Resolution", carrying the `< 1ms` mode-resolution target,
 *   called `engine.evaluateWithMode()` â€” a whole policy evaluation. The target was
 *   therefore validated by something other than the thing it is a target for, and mode
 *   resolution itself was never measured. `resolvePolicyMode()` is the function that does
 *   it, and it is measured here.
 * - "Decision Evaluation Overhead" reported one figure for evaluation as a whole. Policy
 *   evaluation does not have one cost: an exact allowlist hit returns on the first lookup,
 *   an absent tool only decides after both the exact and the `*` lookups miss, and
 *   REPORT_ONLY returns before reading any policy. One number averages over paths that do
 *   different amounts of work and hides which path a caller is on. Split into six here,
 *   one per deciding clause, named after the conformance assertion that governs it.
 * - "Policy Test Execution" timed a `runTest()` call whose expectation never matched. The
 *   benchmark expected `triggeredPolicies: ['tools.file_delete']` while the engine reports
 *   the clause `tools.file_delete.allowed` (TA-2), so every iteration returned
 *   `passed: false` with `error: "Missing expected policies"`. The return value was
 *   discarded, so the suite printed a green `âœ“ PASS` for the timing while the policy test
 *   inside it failed, and the figure was the cost of a failed comparison rather than the
 *   path a user is on. Results of timed operations are now asserted, once, before timing
 *   begins: a benchmark that cannot tell a working operation from a broken one is not
 *   measuring what its label says.
 * - Nothing recorded what was measured. No SDK version, no Node version, no platform. A
 *   latency figure detached from the build and machine that produced it is not a baseline,
 *   because nothing can be compared to it later (Â§8.3 H-1 applies the same discipline to
 *   conformance results).
 *
 * **One figure here is not comparable with Python's.** `PolicyTester.runTest()` calls
 * `engine.test()`, which calls `engine.evaluate()` — the entry point that skips mode
 * resolution and returns a `PolicyEvaluationResult` rather than a `Decision`. Python's
 * `PolicyTestRunner` calls `evaluate_with_mode()`, the governed path. That is why the
 * TypeScript policy-test figure comes out lower than a single evaluation here while the
 * Python one comes out higher, and the difference is a difference in what is executed, not
 * in speed. It also means a TypeScript policy test cannot exercise mode-dependent
 * behaviour at all: a case asserting that MONITOR allows a denied tool is evaluated by a
 * path that never reads the mode. Recorded here rather than changed, because which entry
 * point the tester should use is a behavioural decision, and the same question was
 * answered deliberately on the Python side.
 *
 * **One thing this does not measure.** The engine's own `evaluation_time_ms` metadata
 * field is computed with `Date.now()`, whose resolution is about a millisecond, for an
 * operation that takes a few microseconds â€” so it reports 0 for almost every decision.
 * That is the same defect fixed in the Python SDK (conformance specification Â§3.6:
 * implementations MUST NOT measure elapsed time with a wall-clock source) and it is
 * tracked separately as deliverable 9. It does not affect the numbers here: this file
 * times from outside with `performance.now()` and never reads that field.
 *
 * Usage:
 *   npm run benchmark                          # measure and report
 *   npx ts-node benchmarks/performance.bench.ts --json out.json
 *   npx ts-node benchmarks/performance.bench.ts --check   # fail on a blown budget
 *   npx ts-node benchmarks/performance.bench.ts --smoke   # fast; proves it still runs
 *
 * @module benchmarks/performance
 */

import { performance } from 'perf_hooks';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { TealEngine } from '../src/core/engine/TealEngine';
import { PolicyMode, DecisionAction, ReasonCode } from '../src/core/engine/types';
import { resolvePolicyMode } from '../src/core/engine/ModeResolver';
import type { ModeConfig, RequestContext, ToolPolicy } from '../src/core/engine/types';
import { ContextManager } from '../src/core/context/ContextManager';
import { TealAudit } from '../src/core/audit/TealAudit';
import { RedactionLevel, redactContent } from '../src/core/audit/redaction';
import { AuditEventType } from '../src/core/audit/types';
import { PolicyTester } from '../src/core/engine/PolicyTester';
import { PACKAGE_VERSION } from '../src/core/utils/version';

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

const WARMUP = 500;

/** Scales every iteration count. `--smoke` sets it to 0.01. */
let SCALE = 1;

interface Measurement {
  iterations: number;
  warmup: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

interface Entry {
  name: string;
  note: string;
  budgetMs: number;
  result: Measurement;
}

interface Section {
  title: string;
  benchmarks: Entry[];
}

/**
 * Nearest-rank percentile: the smallest sample at or above the p-th position.
 *
 * No interpolation, so every reported figure is a duration some single call actually
 * took. Documented, and matched to the Python implementation exactly, because comparing
 * percentiles computed by different methods across implementations produces a difference
 * that is about arithmetic rather than speed.
 */
function percentile(sortedSamples: number[], p: number): number {
  if (sortedSamples.length === 0) {
    return NaN;
  }
  const rank = Math.max(1, Math.ceil((p / 100) * sortedSamples.length));
  return sortedSamples[Math.min(rank, sortedSamples.length) - 1];
}

/** Times `operation` one call at a time and summarises the distribution. */
function measure(
  operation: () => unknown,
  iterations: number = 5000,
  warmup: number = WARMUP
): Measurement {
  const scaledIterations = Math.max(50, Math.floor(iterations * SCALE));
  const scaledWarmup = Math.max(10, Math.floor(warmup * SCALE));

  for (let i = 0; i < scaledWarmup; i++) {
    operation();
  }

  const samples: number[] = [];
  for (let i = 0; i < scaledIterations; i++) {
    const started = performance.now();
    operation();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);

  const mean = samples.reduce((sum, s) => sum + s, 0) / samples.length;
  return {
    iterations: scaledIterations,
    warmup: scaledWarmup,
    min: samples[0],
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    p99: percentile(samples, 99),
    max: samples[samples.length - 1],
    mean
  };
}

/**
 * Asserts a precondition about a timed operation before it is timed.
 *
 * The previous suite timed a policy test case that failed every iteration and reported
 * the timing as a pass. Every operation whose success is not self-evident from its return
 * type is checked here first, so a broken operation fails the run loudly instead of
 * producing a plausible number.
 */
function requireThat(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(
      `benchmark precondition failed: ${message}\n` +
        'The operation this benchmark times is not doing what the benchmark claims. ' +
        'Fix the operation or the claim; do not publish the number.'
    );
  }
}

// ---------------------------------------------------------------------------
// The operations under test
// ---------------------------------------------------------------------------

const POLICY: { tools: ToolPolicy } = {
  tools: {
    search: { allowed: true },
    file_delete: { allowed: false }
  }
};

const WILDCARD_POLICY: { tools: ToolPolicy } = {
  tools: {
    '*': { allowed: false },
    search: { allowed: true }
  }
};

function engineFor(
  policy: { tools: ToolPolicy } = POLICY,
  mode: PolicyMode = PolicyMode.ENFORCE
): TealEngine {
  return new TealEngine(policy, { mode: { default: mode } });
}

function request(tool?: string, action = 'tool.execute'): RequestContext {
  const context: RequestContext = { agentId: 'bench-agent', action };
  if (tool !== undefined) {
    context.tool = tool;
  }
  return context;
}

/**
 * Policy evaluation, split by the clause that decides.
 *
 * Split deliberately, and named after the conformance assertions, so a figure here can be
 * traced to the behaviour the corpus scores rather than to an unnamed average.
 */
function evaluationBenchmarks(): Entry[] {
  const enforce = engineFor();
  const wildcard = engineFor(WILDCARD_POLICY);
  const monitor = engineFor(POLICY, PolicyMode.MONITOR);
  const reportOnly = engineFor(POLICY, PolicyMode.REPORT_ONLY);

  const allowRequest = request('search');
  const denyRequest = request('file_delete');
  const absentRequest = request('unregistered_tool');

  // Each path must actually take the path its name claims. Without this, a change in
  // default-deny or in `*` precedence would be reported as a latency improvement.
  requireThat(
    enforce.evaluateWithMode(allowRequest).action === DecisionAction.ALLOW,
    'allow via exact entry did not allow'
  );
  requireThat(
    enforce.evaluateWithMode(denyRequest).triggering_clause === 'tools.file_delete.allowed',
    'deny via exact entry was not attributed to tools.file_delete.allowed'
  );
  requireThat(
    enforce.evaluateWithMode(absentRequest).triggering_clause ===
      'tools.unregistered_tool.absent',
    'deny as absent was not attributed to the .absent clause'
  );
  requireThat(
    wildcard.evaluateWithMode(absentRequest).triggering_clause === 'tools.*.allowed',
    'deny via wildcard was not attributed to the * fallback'
  );
  requireThat(
    monitor.evaluateWithMode(denyRequest).action === DecisionAction.ALLOW,
    'MONITOR did not allow'
  );
  requireThat(
    reportOnly.evaluateWithMode(denyRequest).metadata?.evaluation_performed === false,
    'REPORT_ONLY evaluated the policy when it should have skipped it'
  );

  return [
    {
      name: 'evaluate: allow via exact entry',
      note: 'TA-3. One lookup, hits, permits.',
      budgetMs: 1.0,
      result: measure(() => enforce.evaluateWithMode(allowRequest))
    },
    {
      name: 'evaluate: deny via exact entry',
      note: 'TA-2. One lookup, hits, denies.',
      budgetMs: 1.0,
      result: measure(() => enforce.evaluateWithMode(denyRequest))
    },
    {
      name: 'evaluate: deny as absent (default-deny)',
      note: 'TA-4. Both the exact and wildcard lookups miss before deciding.',
      budgetMs: 1.0,
      result: measure(() => enforce.evaluateWithMode(absentRequest))
    },
    {
      name: 'evaluate: deny via wildcard fallback',
      note: 'TA-8. Exact lookup misses, fallback decides.',
      budgetMs: 1.0,
      result: measure(() => wildcard.evaluateWithMode(absentRequest))
    },
    {
      name: 'evaluate: MONITOR (evaluates, then allows)',
      note: 'Â§5.4. Full evaluation plus the preserved would-be denial.',
      budgetMs: 1.0,
      result: measure(() => monitor.evaluateWithMode(denyRequest))
    },
    {
      name: 'evaluate: REPORT_ONLY (skips evaluation)',
      note: 'Â§5.4. The floor: Decision construction with no policy read.',
      budgetMs: 1.0,
      result: measure(() => reportOnly.evaluateWithMode(denyRequest))
    }
  ];
}

/**
 * The other components on a governed request's path.
 *
 * Measured separately and **not** additive: a real request does not pay all of these, and
 * the ones it does pay overlap. Present so the evaluation figure can be read in proportion
 * rather than mistaken for the whole cost of governance.
 */
function componentBenchmarks(): Entry[] {
  const modeConfig: ModeConfig = {
    default: PolicyMode.MONITOR,
    environment: { production: PolicyMode.ENFORCE },
    policy: { 'tools.file_delete': PolicyMode.ENFORCE }
  };

  const content10kb = 'This is sensitive data. '.repeat(400);

  // A discarding sink, not a console output. With console output this benchmark times
  // terminal I/O â€” which varies by terminal, by redirection, and by how fast the
  // scrollback is â€” and reports it as the cost of an audit write. It also emits one JSON
  // line per iteration, burying the results it is supposed to produce.
  //
  // What is measured here is the audit path: redaction config, context propagation, event
  // serialisation and the dispatch to a sink. Whatever a real sink then costs (a file, a
  // socket, a terminal) is that sink's figure, not this one's.
  class DiscardingOutput {
    write(): void {
      /* intentionally empty: see above */
    }
  }

  const audit = new TealAudit({
    outputs: [new DiscardingOutput()],
    config: {
      input_redaction: RedactionLevel.HASH,
      output_redaction: RedactionLevel.HASH,
      detect_pii: true,
      debug_mode: false
    }
  });

  const auditContext = ContextManager.createContext();

  // The event is built once, outside the timed section. Constructing it per iteration
  // would fold object construction into the audit-write figure and report the two as one
  // number.
  const auditEvent = {
    schema_version: '1.0.0',
    event_type: AuditEventType.POLICY_EVALUATION,
    timestamp: new Date().toISOString(),
    correlation_id: auditContext.correlation_id,
    policy_id: 'tools.file_delete',
    policy_version: PACKAGE_VERSION,
    mode: PolicyMode.ENFORCE,
    action: DecisionAction.DENY,
    reason_codes: [ReasonCode.TOOL_NOT_ALLOWED],
    risk_score: 75,
    agent_id: 'bench-agent'
  };

  const tester = new PolicyTester(engineFor());

  // The expectation names the clause the engine reports (TA-2), not the policy id. The
  // previous suite expected `tools.file_delete` here and failed every iteration.
  const testCase = {
    name: 'Block file deletion',
    context: request('file_delete'),
    expected: {
      allowed: false,
      triggeredPolicies: ['tools.file_delete.allowed']
    }
  };

  requireThat(
    resolvePolicyMode('tools.file_delete', modeConfig, 'production') === PolicyMode.ENFORCE,
    'mode resolution did not return the policy override'
  );
  requireThat(
    tester.runTest(testCase).passed,
    `policy test case did not pass: ${tester.runTest(testCase).error ?? 'no error reported'}`
  );

  return [
    {
      name: 'mode resolution',
      note: 'Policy override, then environment, then default (Â§5.4).',
      budgetMs: 0.5,
      result: measure(
        () => resolvePolicyMode('tools.file_delete', modeConfig, 'production'),
        10000
      )
    },
    {
      name: 'context creation',
      note: 'Correlation and trace identifiers for one request.',
      budgetMs: 0.5,
      result: measure(() => ContextManager.createContext(), 10000)
    },
    {
      name: 'redaction: HASH, 10KB',
      note: `SHA-256 over ${content10kb.length} bytes.`,
      budgetMs: 5.0,
      result: measure(() => redactContent(content10kb, RedactionLevel.HASH), 2000)
    },
    {
      name: 'audit log write',
      note: 'In-process, synchronous, discarding sink. Excludes a real sink\'s I/O.',
      budgetMs: 2.0,
      result: measure(() => audit.log(auditEvent as never, auditContext), 2000)
    },
    {
      name: 'policy test case execution',
      note:
        'PolicyTester against a real engine, on a case that passes. Routes through ' +
        'engine.test() to engine.evaluate(), the non-mode entry point, so it is ' +
        'cheaper than a governed evaluation and NOT comparable to the Python figure, ' +
        'whose runner calls evaluate_with_mode(). See the note in this file.',
      budgetMs: 10.0,
      result: measure(() => tester.runTest(testCase), 1000)
    }
  ];
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/**
 * What was measured, reported before any number.
 *
 * `PACKAGE_VERSION` is the single source of truth for the SDK version inside `src/`, and
 * the `version-consistency` job in `publish.yml` fails a release if it disagrees with
 * package.json or the git tag. The check below is the benchmark's own belt: the Python
 * baseline's first run recorded the wrong version because it trusted install metadata
 * that had gone stale, and a baseline naming the wrong build is worse than no baseline,
 * because something will be compared against it later.
 */
function buildIdentity(): Record<string, string> {
  const identity: Record<string, string> = {
    package: `tealtiger ${PACKAGE_VERSION}`,
    module: path.resolve(__dirname, '..', 'src', 'index.ts'),
    node: process.version,
    platform: `${os.type()} ${os.release()}`,
    arch: process.arch,
    cpu: os.cpus()[0]?.model ?? 'unknown'
  };

  const declared = declaredPackageVersion();
  if (declared && declared !== PACKAGE_VERSION) {
    identity.version_mismatch =
      `package.json says ${declared}, but PACKAGE_VERSION in src/core/utils/version.ts ` +
      `says ${PACKAGE_VERSION}. One of them is wrong and this artifact cannot say which ` +
      `build it measured.`;
  }

  return identity;
}

function declaredPackageVersion(): string | undefined {
  try {
    const raw = fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8');
    return JSON.parse(raw).version as string;
  } catch {
    return undefined;
  }
}

export interface BenchmarkReport {
  build: Record<string, string>;
  methodology: Record<string, string | number>;
  sections: Section[];
  policy_evaluation_worst_p99_ms: number;
}

export function runBenchmarks(): { report: BenchmarkReport; blown: Entry[] } {
  const identity = buildIdentity();

  console.log('build under test');
  for (const [key, value] of Object.entries(identity)) {
    console.log(`  ${key.padEnd(10)}: ${value}`);
  }

  console.log('\nmethodology');
  console.log('  clock      : performance.now(), one timed call per sample');
  console.log(`  warmup     : ${Math.max(10, Math.floor(WARMUP * SCALE))} iterations discarded`);
  console.log('  percentiles: nearest-rank, no interpolation');
  console.log('  units      : milliseconds');

  const sections: Section[] = [
    { title: 'policy evaluation (the Phase 0 deliverable)', benchmarks: evaluationBenchmarks() },
    { title: "other components on a governed request's path", benchmarks: componentBenchmarks() }
  ];

  const blown: Entry[] = [];
  for (const section of sections) {
    console.log(`\n${section.title}`);
    console.log(
      `  ${'operation'.padEnd(42)} ${'p50'.padStart(9)} ${'p95'.padStart(9)} ` +
        `${'p99'.padStart(9)} ${'budget'.padStart(9)}`
    );
    for (const entry of section.benchmarks) {
      const over = entry.result.p99 > entry.budgetMs;
      if (over) {
        blown.push(entry);
      }
      console.log(
        `  ${entry.name.padEnd(42)} ${entry.result.p50.toFixed(4).padStart(9)} ` +
          `${entry.result.p95.toFixed(4).padStart(9)} ${entry.result.p99.toFixed(4).padStart(9)} ` +
          `${entry.budgetMs.toFixed(1).padStart(9)}${over ? '  OVER' : ''}`
      );
    }
  }

  const worstP99 = Math.max(...sections[0].benchmarks.map((e) => e.result.p99));
  console.log(`\npolicy evaluation, worst p99 across all paths: ${worstP99.toFixed(4)} ms`);
  console.log(
    "  RFC #387 asserts a '< 5ms overhead' design principle for the governed path as\n" +
      '  a whole. Policy evaluation is one component of that path, not the whole of it;\n' +
      '  this figure should not be quoted as having verified that claim. What it does\n' +
      '  establish is that evaluation is not where a 5ms budget would be spent.'
  );

  if (blown.length > 0) {
    console.log(`\n${blown.length} operation(s) exceeded a regression budget:`);
    for (const entry of blown) {
      console.log(
        `  ${entry.name}: p99 ${entry.result.p99.toFixed(4)} ms > ${entry.budgetMs} ms`
      );
    }
    console.log(
      '  Budgets are chosen regression guards, not specified requirements. An\n' +
        '  OVER means this got slower than it was, not that it is too slow.'
    );
  }

  return {
    report: {
      build: identity,
      methodology: {
        clock: 'performance.now',
        samples: 'one timed call per sample',
        warmup_iterations: WARMUP,
        percentile_method: 'nearest-rank, no interpolation',
        units: 'milliseconds'
      },
      sections,
      policy_evaluation_worst_p99_ms: worstP99
    },
    blown
  };
}

function main(): number {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  const smoke = argv.includes('--smoke');
  const jsonFlag = argv.indexOf('--json');
  const jsonPath = jsonFlag >= 0 ? argv[jsonFlag + 1] : undefined;

  if (smoke) {
    // For CI: proves this file still executes and that every precondition still holds,
    // which is the failure mode its Python counterpart actually had. The numbers a smoke
    // run produces are not a baseline and should not be quoted.
    SCALE = 0.01;
  }

  const { report, blown } = runBenchmarks();

  if (jsonPath) {
    fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
    console.log(`\nresults written to ${jsonPath}`);
  }

  return blown.length > 0 && check ? 1 : 0;
}

if (require.main === module) {
  process.exit(main());
}

