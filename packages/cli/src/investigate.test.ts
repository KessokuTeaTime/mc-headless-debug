import { projectConfigSchema, scenarioSchema } from '@mc-headless-debug/protocol';
import { describe, expect, it } from 'vitest';
import { planInvestigation } from './investigate.js';
import { divergence, locate, traceSchema } from './investigation-trace.js';

const project = projectConfigSchema.parse({ schemaVersion: 1, runtime: { adapter: 'demo' }, endpoint: {} });
const probe = { call: 'player.get', assert: { path: 'selectedSlot', equals: 0 } };
function plan(steps: unknown[]) {
  return planInvestigation(
    scenarioSchema.parse({ schemaVersion: 1, name: 'investigation', steps }),
    'alice',
    project,
  );
}
function trace() {
  const clock = { controlled: true, elapsedMs: 100, rate: 0 };
  const point = (tick: number, frame: number, selectedSlot: number, boundary: string) => ({
    tick,
    frame,
    state: { selectedSlot },
    boundary,
  });
  return traceSchema.parse({
    schemaVersion: 1,
    session: 'source',
    field: 'selectedSlot',
    expected: 0,
    mods: { 'bridge.jar': 'hash' },
    records: [
      {
        step: 0,
        call: 'initial',
        tick: 100,
        frame: 70,
        changes: [point(100, 70, 0, 'start')],
        probe: 0,
        clock,
      },
      {
        step: 1,
        call: 'input.dispatch',
        tick: 103,
        frame: 72,
        changes: [point(101, 70, 3, 'tick'), point(102, 70, 0, 'tick')],
        probe: 0,
        clock,
      },
      {
        step: 2,
        call: 'clock.capture',
        tick: 108,
        frame: 78,
        changes: [point(104, 73, 2, 'frame')],
        probe: 2,
        clock,
        samples: [
          { atMs: 0, key: 290, pixels: 'first' },
          { atMs: 5, pixels: 'last' },
        ],
      },
    ],
  });
}

describe('checkpoint investigations', () => {
  it('separates transient mismatches from the final failure without assuming monotonicity', () => {
    const sample = trace();
    expect(locate(sample)).toMatchObject({
      failed: true,
      firstMismatch: { step: 1, tick: 101, frame: 70, actual: 3 },
      finalMismatch: { step: 2, tick: 104, frame: 73, boundary: 'frame', actual: 2 },
      lastMatching: { step: 1, actual: 0 },
    });
    sample.records.pop();
    expect(locate(sample)).toMatchObject({
      failed: false,
      firstMismatch: { tick: 101 },
      finalMismatch: undefined,
    });
  });
  it('recognizes initial failures and null screens without losing the first observation', () => {
    const sample = trace();
    sample.records.length = 1;
    sample.field = 'screen';
    sample.expected = null;
    const row = sample.records[0]!;
    row.changes[0]!.state = { screen: 'InventoryScreen' };
    row.probe = 'InventoryScreen';
    expect(locate(sample)).toMatchObject({
      failed: true,
      firstMismatch: { step: 0, boundary: 'start' },
      lastMatching: undefined,
    });
  });
  it('ignores raw JVM counters but requires the same events, virtual time and captured pixels', () => {
    const original = trace(),
      replayed = trace();
    replayed.session = 'other';
    replayed.records[1]!.tick += 100;
    replayed.records[1]!.changes[0]!.frame += 50;
    expect(divergence(original, replayed)).toBeUndefined();
    replayed.records[2]!.samples![1]!.pixels = 'other';
    expect(divergence(original, replayed)).toEqual({ step: 2, reason: 'timed-frames' });
    replayed.records[1]!.changes = [];
    expect(divergence(original, replayed)).toEqual({ step: 1, reason: 'state' });
    replayed.records[0]!.clock.elapsedMs = 99;
    expect(divergence(original, replayed)).toEqual({ step: 0, reason: 'clock' });
    replayed.mods = {};
    expect(divergence(original, replayed)).toEqual({ reason: 'mods' });
  });
  it('retains the original step index and removes recorded target bindings for standalone use', () => {
    const result = plan([
      { call: 'gui.open', target: 'alice', with: { screen: 'inventory' } },
      { ...probe, target: 'alice' },
    ]);
    expect(result.actions).toMatchObject([{ step: 1, input: { call: 'gui.open' } }]);
    expect(result.actions[0]!.input).not.toHaveProperty('target');
    expect(result.probe).not.toHaveProperty('target');
  });
  it('rejects unsafe or unobservable reductions before any client starts', () => {
    for (const input of [
      { call: 'chat.send', with: { password: 'hidden' } },
      { call: 'gui.click', with: { ref: 'stale' } },
      { call: 'clock.rate', with: { rate: 1 } },
      { call: 'server.command' },
      { call: 'execution.trace' },
      { call: 'world.publish' },
      { call: 'gui.open', target: 'bob' },
      { parallel: [{ call: 'player.get' }] },
    ])
      expect(() => plan([input, probe])).toThrow();
    expect(() => plan([{ call: 'runtime.lifecycle', assert: { path: 'tick', equals: 3 } }])).toThrow(
      'scalar assertion',
    );
    expect(() => plan([{ call: 'player.get' }])).toThrow('scalar assertion');
  });
});
