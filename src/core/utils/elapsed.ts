/**
 * Measuring how long something took.
 *
 * One place to make this choice, so it is made once and can be grepped for.
 *
 * **Why this module exists.** Durations across this SDK were measured with
 * `Date.now()`, a wall-clock source with about a millisecond of resolution in Node.
 * Policy evaluation takes a few *microseconds*, so `evaluation_time_ms` reported `0`
 * for almost every decision, and the occasional `1` was a clock tick rather than a
 * slow evaluation. A caller profiling with that field would conclude evaluation is
 * free and would see spikes that never happened.
 *
 * Wall-clock time is also not monotonic. NTP corrections, manual clock changes and
 * DST transitions move it, forwards or backwards, which means a `Date.now()`
 * difference can be negative or can include a jump that no code spent.
 *
 * The conformance specification states the rule directly (§3.6): implementations MUST
 * NOT measure elapsed time with a wall-clock source.
 *
 * **When NOT to use this.** A monotonic clock has an arbitrary origin and is only
 * comparable to readings from the same process. Anything that asks "how old is this
 * thing?" against a stored or persisted timestamp — cache TTLs, attestation age, a
 * rate-limit window, a circuit-breaker cooldown recorded as a `Date` — must keep
 * using `Date.now()`, because the thing it compares against is wall-clock. Those
 * sites are deliberately left alone, and each carries a comment saying so.
 *
 * @module core/utils/elapsed
 */

/**
 * A monotonic reading, in fractional milliseconds, for use as the start of a
 * measurement.
 *
 * The value is meaningless on its own: its origin is arbitrary and process-local.
 * Only differences between two readings from the same process mean anything.
 */
export function monotonicNow(): number {
  return performance.now();
}

/**
 * Milliseconds elapsed since a `monotonicNow()` reading, rounded to microseconds.
 *
 * Rounded rather than returned raw because `performance.now()` carries more decimal
 * places than the measurement is worth, and an unrounded float serialises into audit
 * events as noise like `0.04190000006929040`. Microsecond resolution is three orders
 * of magnitude finer than the clock this replaces.
 *
 * Returns a float. Nothing in this package pinned these fields to integers, and
 * truncating to one would reintroduce the defect this module exists to fix:
 * `Math.floor(0.054)` is `0` whatever clock produced it.
 */
export function elapsedMsSince(start: number): number {
  return Math.round((performance.now() - start) * 1000) / 1000;
}
