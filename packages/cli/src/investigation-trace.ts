import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ScenarioCallStep } from '@mc-headless-debug/protocol';
import { PNG } from 'pngjs';
import { inquiry } from './inquiry-budget.js';
import { z } from 'zod';
import { captureTimed, scheduleSchema } from './burst.js';
import { ACTION_METHOD } from './ownership.js';
import type { RpcClient } from './rpc-client.js';
import { executeCall, parseAssertionPath } from './scenario-runner.js';
import { writeJson } from './sessions.js';
import type { TargetOptions } from './target.js';

const scalar = z.union([z.boolean(), z.number(), z.string(), z.null()]);
const boundary = z.object({
  tick: z.int().nonnegative(),
  frame: z.int().nonnegative(),
  boundary: z.enum(['start', 'tick', 'frame']),
  state: z.record(z.string(), scalar),
});
const clock = z.object({ controlled: z.boolean(), elapsedMs: z.number(), rate: z.number() });
const chunk = z.object({
  tick: z.int(),
  frame: z.int(),
  overflow: z.boolean(),
  changes: z.array(boundary),
  clock,
  state: boundary.shape.state,
});
const record = z.object({
  step: z.int().nonnegative(),
  call: z.string(),
  tick: z.int(),
  frame: z.int(),
  changes: z.array(boundary),
  probe: scalar,
  clock,
  samples: z.array(z.object({ atMs: z.int(), key: z.int().optional(), pixels: z.string() })).optional(),
  manifest: z.string().optional(),
});
export const traceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  session: z.string(),
  field: z.string(),
  expected: scalar,
  records: z.array(record).min(1),
  mods: z.record(z.string(), z.string()),
});
export type Trace = z.output<typeof traceSchema>;

export function watchField(step: ScenarioCallStep) {
  const path = parseAssertionPath(step.assert?.path);
  const field = String(path[0]);
  const supported =
    step.call === 'runtime.lifecycle'
      ? ['screen', 'phase', 'worldReady', 'worldLoaded', 'menuReady', 'inWorld', 'overlay', 'gameReady']
      : step.call === 'player.get'
        ? ['health', 'selectedSlot']
        : [];
  if (
    !step.assert ||
    step.assert.where ||
    path.length !== 1 ||
    !supported.includes(field) ||
    !scalar.safeParse(step.assert.equals).success
  )
    throw new Error(
      'End with a scalar assertion on runtime.lifecycle (screen, phase, overlay or readiness) or player.get (health or selectedSlot)',
    );
  return field;
}

/** The earliest departure and the start of the final failing interval can differ. */
export function locate(trace: Trace) {
  const { field, expected, records } = trace;
  type Location = { tick: number; frame: number; boundary: string; step: number; actual: Trace['expected'] };
  let first: Location | undefined, current: Location | undefined, previous: Location | undefined;
  const visit = (location: Location) => {
    if (!isDeepStrictEqual(location.actual, expected)) {
      first ??= location;
      current ??= location;
    } else {
      previous = location;
      current = undefined;
    }
  };
  for (const row of records) {
    for (const point of row.changes) {
      if (!Object.hasOwn(point.state, field)) continue;
      visit({
        step: row.step,
        boundary: point.boundary,
        tick: point.tick,
        frame: point.frame,
        actual: point.state[field]!,
      });
    }
    visit({ step: row.step, boundary: 'probe', tick: row.tick, frame: row.frame, actual: row.probe });
  }
  const last = records.at(-1)!;
  return {
    field,
    expected,
    actual: last.probe,
    failed: !isDeepStrictEqual(last.probe, expected),
    firstMismatch: first,
    finalMismatch: current,
    lastMatching: previous,
  };
}

export function divergence(left: Trace, right: Trace) {
  if (left.field !== right.field || !isDeepStrictEqual(left.expected, right.expected))
    return { reason: 'assertion' };
  if (!isDeepStrictEqual(left.mods, right.mods)) return { reason: 'mods' };
  for (let i = 0; i < Math.max(left.records.length, right.records.length); i++) {
    const a = left.records[i],
      b = right.records[i];
    if (!a || !b || a.step !== b.step || a.call !== b.call)
      return { reason: 'steps', step: a?.step ?? b?.step };
    if (a.probe !== b.probe) return { reason: 'probe', step: a.step };
    if (!isDeepStrictEqual(a.clock, b.clock)) return { reason: 'clock', step: a.step };
    if (!isDeepStrictEqual(a.samples, b.samples)) return { reason: 'timed-frames', step: a.step };
    // Absolute game counters include startup time. Compare ordered state transitions instead.
    if (
      !isDeepStrictEqual(
        a.changes.map((c) => c.state),
        b.changes.map((c) => c.state),
      )
    )
      return { reason: 'state', step: a.step };
  }
  return undefined;
}

export class ReplayStepError extends Error {}

export async function traceSteps(
  options: TargetOptions,
  client: RpcClient,
  directory: string,
  actions: { step: number; input: ScenarioCallStep }[],
  probe: ScenarioCallStep,
  mods: Trace['mods'],
  checkpoint?: (step: number, trace: Trace) => Promise<void>,
  observer?: {
    before(step: number): Promise<void>;
    after(row: Trace['records'][number], state: z.output<typeof chunk>['state']): Promise<void>;
  },
) {
  const field = watchField(probe);
  const trace: Trace = {
    schemaVersion: 1,
    session: options.session!,
    field,
    expected: scalar.parse(probe.assert!.equals),
    records: [],
    mods,
  };
  const file = join(directory, 'trace.json');
  const journal = join(directory, 'states.jsonl');
  async function mark(
    step: number,
    call: string,
    part: z.output<typeof chunk>,
    extra: Pick<z.output<typeof record>, 'manifest' | 'samples'> = {},
  ) {
    if (part.overflow) throw new Error('State trace overflow: more than 4096 transitions in one step');
    const value = scalar.parse(part.state[field]);
    trace.records.push({
      step,
      call,
      tick: part.tick,
      frame: part.frame,
      changes: part.changes,
      probe: value,
      clock: part.clock,
      ...extra,
    });
    if (checkpoint) await appendFile(journal, JSON.stringify(trace.records.at(-1)) + '\n', { mode: 0o600 });
    await observer?.after(trace.records.at(-1)!, part.state);
  }
  const history = async (action: string) => chunk.parse(await client.call('execution.trace', { action }));
  const initial = await history('start');
  try {
    await mark(0, 'initial', initial);
    for (const { step, input } of actions) {
      inquiry()?.check();
      if (ACTION_METHOD.test(input.call)) await checkpoint?.(step, trace);
      await observer?.before(step);
      try {
        const extra: Pick<z.output<typeof record>, 'manifest' | 'samples'> = {};
        if (input.call === 'clock.capture') {
          const capture = await captureTimed(
            options,
            scheduleSchema.parse(input.with.samples),
            join(directory, `frames-${step}`),
          );
          extra.manifest = capture.manifest;
          extra.samples = [];
          for (const { atMs, key, screenshot } of capture.samples) {
            const image = PNG.sync.read(await readFile(screenshot));
            const pixels = createHash('sha256')
              .update(`${image.width}x${image.height}:`)
              .update(image.data)
              .digest('hex');
            extra.samples.push({ atMs, key, pixels });
          }
        } else await executeCall(input, client, directory);
        await mark(step, input.call, await history('drain'), extra);
      } catch (error) {
        throw new ReplayStepError(
          `Step ${step} (${input.call}): ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
  } finally {
    await history('stop');
    if (trace.records.length) await writeJson(file, trace);
  }
  return trace;
}
