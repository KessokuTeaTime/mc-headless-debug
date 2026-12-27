import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectConfigSchema } from '@mc-headless-debug/protocol';
import { it, expect } from 'vitest';
import { variants } from './cause.js';
import { assessFix, type Evidence } from './cause-verdict.js';

function observed(slot: number): Evidence {
  const clock = { controlled: false, elapsedMs: 0, rate: 1 };
  const initial = { health: 20, selectedSlot: 0 };
  const final = { health: 20, selectedSlot: slot };
  return {
    states: [initial, final],
    writes: 1,
    bindings: [{ bound: true }],
    overflow: false,
    guards: [{ name: 'Healthy', expected: 20, actual: 20, passed: true }],
    trace: {
      schemaVersion: 1,
      session: 'branch',
      field: 'selectedSlot',
      expected: 2,
      mods: {},
      records: [
        {
          step: 0,
          call: 'initial',
          tick: 8,
          frame: 8,
          probe: 0,
          changes: [{ boundary: 'start', tick: 8, frame: 8, state: initial }],
          clock,
        },
        {
          step: 1,
          call: 'input.dispatch',
          tick: 10,
          frame: 11,
          probe: slot,
          changes: [{ boundary: 'tick', tick: 9, frame: 10, state: final }],
          clock,
        },
      ],
    },
  };
}

it('requires reproduction before claiming that a change fixed an assertion', () => {
  expect(assessFix(observed(5), observed(2))).toMatchObject({ outcome: 'verified', passed: true });
  expect(assessFix(observed(2), observed(2))).toMatchObject({ outcome: 'not-reproduced', passed: false });
  expect(assessFix(observed(5), observed(6))).toMatchObject({ outcome: 'still-failing', passed: false });
  const altered = observed(2);
  altered.states[0]!.health = 18;
  expect(assessFix(observed(5), altered).outcome).toBe('inconclusive');
});

it('does not certify a repair that breaks another behavior or lacks evidence', () => {
  const original = observed(5),
    candidate = observed(2);
  candidate.guards[0]!.passed = false;
  expect(assessFix(original, candidate)).toMatchObject({
    outcome: 'regressed',
    regressions: ['Candidate guard failed: Healthy'],
  });
  original.guards[0]!.passed = false;
  expect(assessFix(original, candidate).outcome).toBe('inconclusive');
  const health = observed(2);
  health.states[1]!.health = 19;
  expect(assessFix(observed(5), health).outcome).toBe('regressed');
  const dip = observed(2);
  dip.trace.records[1]!.changes.unshift({
    boundary: 'frame',
    tick: 8,
    frame: 9,
    state: { health: 2, selectedSlot: 0 },
  });
  expect(assessFix(observed(5), dip).outcome).toBe('needs-review');
  expect(assessFix({ ...observed(5), writes: 0 }, observed(2)).outcome).toBe('needs-review');
  expect(assessFix(observed(5), { ...observed(2), overflow: true }).outcome).toBe('needs-review');
  expect(assessFix({ ...observed(5), guards: [] }, { ...observed(2), guards: [] }).outcome).toBe(
    'needs-review',
  );
});

it('pins exactly one JAR by filename and rejects unchanged bytes, unknowns and ambiguous names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mchd-fix-'));
  try {
    await mkdir(join(root, 'patch'));
    const candidate = join(root, 'patch', 'subject.jar');
    await writeFile(join(root, 'subject.jar'), 'old');
    await writeFile(join(root, 'dep.jar'), 'dependency');
    const config = projectConfigSchema.parse({
      schemaVersion: 1,
      projectRoot: root,
      runtime: { adapter: 'test', options: { mods: ['subject.jar', 'dep.jar'] } },
      endpoint: {},
    });
    const swap = { candidate, replace: 'subject.jar' };
    await writeFile(candidate, 'old');
    await expect(variants(config, swap)).rejects.toThrow('unchanged');
    await writeFile(candidate, 'new');
    const result = await variants(config, swap);
    expect(result.before.hashes['dep.jar']).toBe(result.after!.hashes['dep.jar']);
    expect(result.before.hashes['subject.jar']).not.toBe(result.after!.hashes['subject.jar']);
    expect(config.runtime.options.mods).toEqual(['subject.jar', 'dep.jar']);
    await expect(variants(config, { candidate, replace: 'bad.jar' })).rejects.toThrow('Unknown');
    await expect(
      variants(config, { candidate: join(root, 'dep.jar'), replace: 'subject.jar' }),
    ).rejects.toThrow('Duplicate');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
