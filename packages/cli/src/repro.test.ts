import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { classifyReplay } from './repro.js';
import { chestScenario, extractRepro, parseReplacement } from './repro-plan.js';

const stack = (count: number, index = 0) => ({ index, item: count ? 'minecraft:diamond' : 'minecraft:air', count, components: {} });
const chest = (count: number) => Array.from({ length: 27 }, (_, i) => stack(i ? 0 : count, i));
const start = { event: 'start', session: 'case', targets: ['a', 'b'], settings: {
  traceTarget: 'b', traceSlot: 0, serverBlock: [1, 2, 3], components: true } };
const time = (index: number) => new Date(index * 1000).toISOString();
function sample(n: number, divergent: boolean) {
  return { event: 'sample', sample: n, recordedAt: time(n), equal: !divergent,
    slots: { a: chest(divergent ? 13 : 12), b: chest(divergent ? 14 : 12) },
    server: { differences: divergent ? [{ index: 0, expected: stack(13), mismatched: [{ target: 'b' }] }] : [] } };
}
const hit = { event: 'jvm', sample: 2, target: 'b', slotObject: '6',
  events: [{ id: '1', write: { object: '6', before: '13', after: '14' } }],
  writers: [{ id: '1', object: '6', field: 'stack.count',
  writer: { className: 'Mixin', method: 'increment', line: 5 }, injections: [], relation: 'direct-write' }] };
const end = { event: 'end', samples: 3, trace: { overflow: false, evicted: 0 } };
async function plan(last = sample(3, true), tail: unknown = end, window = hit) {
  const directory = await mkdtemp(join(tmpdir(), 'repro-'));
  try {
    const file = join(directory, 'watch.ndjson');
    const timeline = join(directory, 'server.ndjson');
    await writeFile(file, [start, sample(1, false), sample(2, true), window, last, tail].map(r => JSON.stringify(r)).join('\n'));
    await writeFile(timeline, JSON.stringify({ session: 'case', method: 'server.command', target: 'server', status: 'ok', id: randomUUID(),
      recordedAt: time(1.5), params: { command: 'item replace block 1 2 3 container.0 with diamond 13' } }));
    return await extractRepro(file, timeline);
  } finally { await rm(directory, { recursive: true }); }
}

it('rejects transient discrepancies, lost writes and mismatched object identities', async () => {
  await expect(plan(sample(3, false))).rejects.toThrow('sustained');
  await expect(plan(undefined, { ...end, trace: { ...end.trace, overflow: true } })).rejects.toThrow();
  await expect(plan(undefined, end, { ...hit, slotObject: '7' })).rejects.toThrow('direct writer');
  await expect(plan(undefined, end, { ...hit, events: [{ id: '1', write: { object: '6', before: '0', after: '13' } }] })).rejects.toThrow('direct writer');
});

it('reconstructs a targeted assertion and checks the entire chest, not just the repaired count', async () => {
  const p = await plan();
  const scenario = chestScenario(p, p.actions);
  expect(scenario.steps.at(-1)).toMatchObject({ target: 'b', assert: { where: { index: 0, count: 13 } } });
  const clean = { control: chest(13), server: chest(13), subject: chest(13) };
  expect(classifyReplay(p, chest(13), clean)).toBe('pass');
  expect(classifyReplay(p, chest(13), { ...clean, subject: chest(14) })).toBe('fail');
  expect(classifyReplay(p, chest(13), { ...clean, control: chest(14) })).toBe('inconclusive');
  clean.subject[4] = stack(3, 4);
  expect(classifyReplay(p, chest(13), clean)).toBe('regressed');
});

it('never replays arbitrary commands, other containers or unsupported item data', () => {
  const prefix = 'item replace block 1 2 3 container.';
  for (const command of ['stop', 'item replace block 1 2 4 container.0 with stone', prefix + '27 with stone',
    prefix + '0 with stone 1\nstop', prefix + '0 with diamond_sword[damage=4]']) {
    expect(() => parseReplacement(command, [1, 2, 3])).toThrow();
  }
});
