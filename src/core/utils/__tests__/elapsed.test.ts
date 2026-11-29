/**
 * Tests for the elapsed-time helpers.
 *
 * The point of these is narrow and deliberate: they pin the two properties that the
 * `Date.now()` implementation failed to have. A sub-millisecond operation must report
 * a non-zero duration, and the figure must be a float rather than a value truncated
 * to a whole millisecond.
 */

import { elapsedMsSince, monotonicNow } from '../elapsed';

describe('monotonicNow', () => {
  it('returns a number', () => {
    expect(typeof monotonicNow()).toBe('number');
  });

  it('never goes backwards', () => {
    const first = monotonicNow();
    const second = monotonicNow();
    expect(second).toBeGreaterThanOrEqual(first);
  });
});

describe('elapsedMsSince', () => {
  it('reports a non-zero duration for sub-millisecond work', () => {
    // The whole reason this module exists. With Date.now(), whose resolution in Node
    // is about a millisecond, this assertion fails for all but a handful of runs: the
    // work below takes tens of microseconds and the difference reads as exactly 0.
    //
    // Measured over many samples so a single scheduler hiccup cannot make it pass by
    // accident, and so an implementation that returned 0 most of the time would fail
    // here rather than flake.
    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = monotonicNow();
      JSON.stringify({ tool: 'file_delete', allowed: false, nested: [1, 2, 3] });
      samples.push(elapsedMsSince(start));
    }

    const zeros = samples.filter((s) => s === 0).length;
    expect(zeros).toBe(0);
  });

  it('reports fractions of a millisecond rather than whole milliseconds', () => {
    const samples: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = monotonicNow();
      JSON.stringify({ tool: 'file_delete' });
      samples.push(elapsedMsSince(start));
    }

    // Every sample should be well under a millisecond, and at least one should carry a
    // fractional part. A duration that is always a whole number is the signature of a
    // truncating implementation or a coarse clock.
    expect(Math.max(...samples)).toBeLessThan(1);
    expect(samples.some((s) => !Number.isInteger(s))).toBe(true);
  });

  it('never returns a negative duration', () => {
    const start = monotonicNow();
    expect(elapsedMsSince(start)).toBeGreaterThanOrEqual(0);
  });

  it('rounds to microsecond resolution', () => {
    const start = monotonicNow();
    const elapsed = elapsedMsSince(start);
    // Three decimal places of a millisecond. Asserted so the serialised form stays
    // readable in audit events rather than carrying a dozen meaningless digits.
    expect(elapsed).toBe(Math.round(elapsed * 1000) / 1000);
  });

  it('measures a deliberate delay to roughly the right magnitude', async () => {
    const start = monotonicNow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const elapsed = elapsedMsSince(start);

    // Loose bounds on purpose: this asserts that the helper measures real elapsed time
    // in milliseconds, not that the host scheduler is precise.
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(500);
  });
});
