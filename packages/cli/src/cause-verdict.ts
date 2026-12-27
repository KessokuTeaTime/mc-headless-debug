import { isDeepStrictEqual } from 'node:util';
import { locate, type Trace } from './investigation-trace.js';

export type Guard = { name: string; passed: boolean; actual: unknown; expected: unknown };
export type Evidence = {
  trace: Trace;
  states: Record<string, Trace['expected']>[];
  guards: Guard[];
  overflow: boolean;
  writes: number;
  bindings: { bound: boolean; error?: string | undefined }[];
};

// Remove transitions caused solely by the field under test. A health dip followed
// by a recovery must not disappear just because the final health is unchanged.
function collateral(evidence: Evidence, index: number) {
  const baseline = evidence.states[Math.max(0, index - 1)]!;
  const states = [];
  for (const state of [baseline, ...evidence.trace.records[index]!.changes.map((c) => c.state)]) {
    const { [evidence.trace.field]: ignored, ...rest } = state;
    if (!isDeepStrictEqual(states.at(-1), rest)) states.push(rest);
  }
  return states;
}

export function assessFix(before: Evidence, after: Evidence) {
  const original = locate(before.trace),
    candidate = locate(after.trace);
  const issues: string[] = [],
    regressions: string[] = [],
    review: string[] = [];
  if (original.field !== candidate.field || !isDeepStrictEqual(original.expected, candidate.expected))
    issues.push('Different assertion');
  if (!isDeepStrictEqual(before.states[0], after.states[0])) issues.push('Initial state differs');
  if (
    !isDeepStrictEqual(
      before.guards.map((g) => [g.name, g.expected]),
      after.guards.map((g) => [g.name, g.expected]),
    )
  )
    issues.push('Guard definitions differ');
  if (before.trace.records.length !== after.trace.records.length) issues.push('Incomplete action sequence');
  for (const [i, record] of before.trace.records.entries()) {
    const next = after.trace.records[i];
    if (
      !next ||
      record.step !== next.step ||
      record.call !== next.call ||
      !isDeepStrictEqual(record.clock, next.clock)
    ) {
      issues.push(`Step ${record.step}: input sequence or virtual clock differs`);
      break;
    }
    const a = before.states[i]!,
      b = after.states[i]!;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (key !== original.field && !isDeepStrictEqual(a[key], b[key]))
        regressions.push(
          `Step ${record.step}: ${key} changed from ${JSON.stringify(a[key])} to ${JSON.stringify(b[key])}`,
        );
    }
    if (!isDeepStrictEqual(collateral(before, i), collateral(after, i)))
      review.push(`Step ${record.step}: other state transitions differ`);
    if (!isDeepStrictEqual(record.samples, next.samples))
      review.push(`Step ${record.step}: timed frame pixels differ`);
  }
  for (const [i, guard] of before.guards.entries()) {
    if (!guard.passed) issues.push(`Baseline guard failed: ${guard.name}`);
    else if (after.guards[i]?.passed === false) regressions.push(`Candidate guard failed: ${guard.name}`);
  }
  if (before.overflow || after.overflow) review.push('JDI event buffer overflow');
  if (!before.writes) review.push('No field modification was observed during baseline actions');
  if ([before, after].some((run) => run.bindings.some((b) => !b.bound || b.error)))
    review.push('Unbound or rejected breakpoint');
  if (!before.guards.length) review.push('No additional project guards supplied');
  const outcome = issues.length
    ? 'inconclusive'
    : !original.failed
      ? 'not-reproduced'
      : regressions.length
        ? 'regressed'
        : candidate.failed
          ? 'still-failing'
          : review.length
            ? 'needs-review'
            : 'verified';
  return { outcome, original, candidate, issues, regressions, review, passed: outcome === 'verified' };
}
