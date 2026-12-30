import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { classifyReplay, repro, reproSchema, summarizeReplays } from './repro.js';
import { chestScenario, extractRepro, parseReplacement, replacement, restoreStack } from './repro-plan.js';
import { componentData } from './component-data.js';
import { parseItems, slotReplaced } from './container-authority.js';
import { containerLayout } from './container-layout.js';
import { gesture, gestureHistory } from './gestures.js';

it('accepts only a single replacement at the requested block across both server formats', () => {
  const block = [0, 65, 0];
  expect(slotReplaced(['Replaced a slot at 0, 65, 0 with [Stone]'], block)).toBe(true);
  expect(slotReplaced(['Replaced 1 slot(s) at 0, 65, 0 with [Diamond]'], block)).toBe(true);
  expect(slotReplaced(['Replaced 2 slot(s) at 0, 65, 0 with [Diamond]'], block)).toBe(false);
  expect(slotReplaced(['Replaced a slot at 1, 65, 0 with [Stone]'], block)).toBe(false);
  expect(slotReplaced(['<alice> Replaced a slot at 0, 65, 0 with [Stone]'], block)).toBe(false);
});

it('counts complete signatures without treating intermittent or partial candidate faults as clean', () => {
  expect(summarizeReplays(['pass', 'fail', 'partial', 'pass'])).toMatchObject({
    outcome: 'fail', reproductionRate: 0.25, counts: { pass: 2, partial: 1, fail: 1 }
  });
  expect(summarizeReplays(['partial', 'pass']).outcome).toBe('partial');
  expect(summarizeReplays(['pass', 'pass']).outcome).toBe('pass');
  expect(summarizeReplays(['different-state', 'fail']).outcome).toBe('inconclusive');
  expect(summarizeReplays(['inconclusive', 'pass']).outcome).toBe('inconclusive');
  expect(summarizeReplays(['regressed', 'fail']).outcome).toBe('regressed');
  expect(summarizeReplays(['different-state']).reproductionRate).toBeNull();
  expect(summarizeReplays(['pass', 'fail'], 2, 8)).toMatchObject({ outcome: 'inconclusive', examples: { pass: 8, fail: 9 }, iidFailureUpper95: null });
  expect(summarizeReplays(['fail', 'pass', 'fail'], 2).outcome).toBe('fail');
  expect(summarizeReplays(Array(30).fill('pass')).iidFailureUpper95).toBeCloseTo(0.09503, 5);
  const input = { action: 'reduce', file: 'watch', jar: 'server', eulaFile: 'eula', replace: 'mod' };
  for (const repeats of [0, 1.5, 31]) expect(reproSchema.safeParse({ ...input, repeats }).success).toBe(false);
  for (const repeats of [1, 30]) expect(reproSchema.safeParse({ ...input, repeats }).success).toBe(true);
  for (const options of [{ minHits: 2 }, { tickGaps: [1, 1] }, { tickGaps: [-1] }, { tickGaps: [21] },
    { tickGaps: [0, 1], repeats: 16 }, { delayMs: 501 }, { delayMs: -1 }]) {
    expect(reproSchema.safeParse({ ...input, ...options }).success).toBe(false);
  }
  expect(reproSchema.safeParse({ ...input, repeats: 15, minHits: 15, tickGaps: [0, 20], delayMs: 500 }).success).toBe(true);
});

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
  expect(p.evidence.kind).toBe('direct-write');
  const scenario = chestScenario(p, p.actions);
  expect(scenario.steps.at(-1)).toMatchObject({ target: 'b', assert: { where: { index: 0, count: 13 } } });
  const clean = { control: chest(13), server: chest(13), subject: chest(13) };
  expect(classifyReplay(p, chest(13), clean)).toBe('pass');
  expect(classifyReplay(p, chest(13), { ...clean, subject: chest(14) })).toBe('fail');
  expect(classifyReplay(p, chest(13), { ...clean, control: chest(14) })).toBe('inconclusive');
  clean.subject[4] = stack(3, 4);
  expect(classifyReplay(p, chest(13), clean)).toBe('regressed');
});

function observation(n: number) {
  const frame = sample(n, n > 1);
  return { ...frame, elapsedMs: n * 500, clocks: { a: { tick: n }, b: { tick: n } },
    server: { ...frame.server, block: [1, 2, 3] } };
}

async function observed(frames: object[], options: { traced?: boolean; strict?: boolean; late?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'observed-'));
  try {
    const file = join(dir, 'watch.ndjson'), timeline = join(dir, 'server.ndjson');
    const header = { ...start, targets: ['b', 'a'], settings: { serverBlock: [1, 2, 3], components: true } };
    await writeFile(file, [options.traced ? start : header, ...frames,
      { event: 'end', reason: 'duration', samples: frames.length }].map(row => JSON.stringify(row)).join('\n'));
    await writeFile(timeline, (options.late ? [1.5, 2.5] : [1.5]).map(n => JSON.stringify({
      session: 'case', id: randomUUID(), target: 'server', method: 'server.command', status: 'ok', recordedAt: time(n),
      params: { command: 'item replace block 1 2 3 container.0 with diamond 13' }
    })).join('\n'));
    return await repro('unused', { action: 'plan', file, timeline, observed: !options.strict });
  } finally { await rm(dir, { recursive: true }); }
}

it('preserves the acting player, ordered menu actions, and private guard slots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gesture-'));
  try {
    const file = join(dir, 'watch.ndjson'), timeline = join(dir, 'server.ndjson');
    const header = { ...start, settings: { serverBlock: [1, 2, 3], components: true, inventory: true } };
    const bag = () => Array.from({ length: 37 }, (_, i) => stack(0, i === 36 ? -1 : 27 + i));
    const frames = [1, 2, 3, 4].map(n => ({ ...observation(n), personal: { a: bag(), b: bag() } }));
    frames[0]!.slots = { a: chest(26), b: chest(26) };
    for (const f of frames.slice(1)) f.personal.a[36] = stack(13, -1);
    const move = { id: randomUUID(), target: 'a', startedAt: time(1.3), recordedAt: time(1.5), params: { operation: 'right', slots: [0] } };
    const save = async (gestures: unknown[]) => writeFile(file, [header, ...frames,
      { event: 'end', reason: 'duration', samples: frames.length, gestures }].map(row => JSON.stringify(row)).join('\n'));
    await writeFile(timeline, '');
    const read = () => extractRepro(file, timeline, true);
    await save([move]);
    const p = await read();
    const steps = chestScenario(p, p.actions).steps;
    expect(p.flow.control).toMatchObject({ conserved: true, changes: [{ destinations: [{ index: -1, count: 13 }] }] });
    expect(steps).toContainEqual(expect.objectContaining({ target: 'a', call: 'gui.slot', with: move.params }));
    const state = { server: chest(13), control: chest(13), subject: chest(13), personal: frames[1]!.personal };
    expect(classifyReplay(p, chest(13), state)).toBe('pass');
    expect(classifyReplay(p, chest(13), { ...state, personal: { a: bag(), b: bag() } })).toBe('regressed');
    expect(classifyReplay(p, chest(12), state)).toBe('different-state');
    const other = { ...move, id: randomUUID(), target: 'b', startedAt: time(1.4), recordedAt: time(1.6) };
    const next = { ...move, id: randomUUID(), startedAt: time(1.6), recordedAt: time(1.7) };
    await save([move, other, next]);
    const race = await read();
    expect(race.evidence).toMatchObject({ parallel: [[move.id, other.id]] });
    const timed = chestScenario(race, race.actions, 4).steps;
    const first = timed.findIndex(s => 'parallel' in s && s.parallel[0]?.call === 'gui.slot');
    expect(timed.slice(first, first + 3)).toMatchObject([
      { parallel: [{ target: 'a', call: 'gui.slot' }, { target: 'b', call: 'gui.slot' }] },
      { parallel: [{ target: 'a', with: { ticks: 4 } }, { target: 'b', with: { ticks: 4 } }] },
      { target: 'a', call: 'gui.slot' }
    ]);
    expect(chestScenario(race, race.actions, 0).steps[first + 1]).toMatchObject({ call: 'gui.slot' });
    expect(chestScenario(race, race.actions.slice(1), 1).steps[first]).toMatchObject({ target: 'b', call: 'gui.slot' });
    await save([move, { ...other, target: 'a' }]);
    await expect(read()).rejects.toThrow('Overlapping');
    await save([move, other, { ...next, startedAt: time(1.55) }]);
    await expect(read()).rejects.toThrow('Overlapping');
    await save([next, move]);
    await expect(read()).rejects.toThrow('Unordered');
    await save([{ ...move, target: 'other' }]);
    await expect(read()).rejects.toThrow('Invalid player');
    await save([{ ...move, params: { operation: 'shift', slots: [63] } }]);
    await expect(read()).rejects.toThrow('Invalid player');
    await save([move]);
    await writeFile(timeline, JSON.stringify({ session: 'case', target: 'server', method: 'server.command',
      recordedAt: time(1.7), params: { command: 'item replace block 1 2 3 container.0 with diamond 13' } }));
    await expect(read()).rejects.toThrow('mix server writes');
    frames[0]!.personal.a[36] = stack(1, -1);
    await save([move]);
    await expect(read()).rejects.toThrow('empty cursor');
  } finally { await rm(dir, { recursive: true }); }
});

it('rejects ambiguous gestures and incomplete or unrelated input without retaining private parameters', () => {
  for (const params of [{ operation: 'drag', slots: [1, 1] }, { operation: 'left', slots: [0, 1] },
    { operation: 'swap', slots: [0] }, { operation: 'swap', slots: [0], hotbar: 9 }, { operation: 'drop', slots: [-1] },
    { operation: 'drop-stack', slots: [0], hotbar: 1 }]) expect(gesture.safeParse(params).success).toBe(false);
  const row = { schemaVersion: 1 as const, id: randomUUID(), status: 'ok' as const, method: 'gui.observe', recordedAt: time(1) };
  expect(gestureHistory([[row]], time(0))).toHaveProperty('incomplete');
  const chat = { ...row, method: 'chat.send', recordedAt: time(2), params: { message: 'secret' } };
  const result = gestureHistory([[row, chat]], time(1));
  expect(result).toHaveProperty('incomplete');
  expect(JSON.stringify(result)).not.toContain('secret');
});
it('infers the subject from authority, not argument order, without claiming a writer', async () => {
  const frames = [1, 2, 3, 4].map(observation);
  await expect(observed(frames)).resolves.toMatchObject({ subject: 'b', control: 'a', slot: 0, hits: [],
    expected: stack(13), actual: stack(14), evidence: { kind: 'observed', samples: 3, durationMs: 1000 } });
  await expect(observed(frames, { strict: true })).rejects.toThrow();
  await expect(observed(frames, { traced: true })).rejects.toThrow();
  await expect(observed(frames, { late: true })).rejects.toThrow('confirmation window');
});

it('rejects recovered, brief, ambiguous, stalled and incomplete observations', async () => {
  const frames = [1, 2, 3, 4].map(observation);
  await expect(observed(frames.slice(0, 3))).rejects.toThrow('persistent');
  const recovered = observation(5);
  recovered.slots.b = chest(13);
  recovered.equal = true;
  recovered.server.differences = [];
  await expect(observed([...frames, recovered])).rejects.toThrow('persistent');
  const extraSlot = observation(4), both = observation(4), moved = observation(4);
  extraSlot.slots.b[1] = stack(1, 1);
  both.server.differences[0]!.mismatched.push({ target: 'a' });
  moved.server.block[0] = 9;
  for (const last of [extraSlot, both, moved, { ...observation(4), elapsedMs: 1999 }, observation(5)]) {
    await expect(observed([...frames.slice(0, 3), last])).rejects.toThrow();
  }
  for (const f of frames) f.clocks.b.tick = 1;
  await expect(observed(frames)).rejects.toThrow('advancing');
});

it('keeps a loss in a second slot in the signature and rejects mixed client attribution', async () => {
  const frames = [1, 2, 3, 4].map(observation);
  for (const frame of frames) {
    frame.slots.a[3] = stack(2, 3);
    if (frame.sample === 1) frame.slots.b[3] = stack(2, 3);
    else frame.server.differences.push({ index: 3, expected: stack(2, 3), mismatched: [{ target: 'b' }] });
  }
  const p = await observed(frames);
  if (!('initial' in p)) throw new Error('Missing plan');
  expect(p.mismatches.map(m => m.slot)).toEqual([0, 3]);
  expect(p.flow.difference.itemNet).toEqual({ 'minecraft:diamond': -1 });
  const server = frames[1]!.slots.a;
  const subject = frames[1]!.slots.b.slice();
  const state = { server, control: server, subject };
  expect(classifyReplay(p, server, state)).toBe('fail');
  subject[3] = stack(2, 3);
  expect(classifyReplay(p, server, state)).toBe('partial');
  subject[4] = stack(1, 4);
  expect(classifyReplay(p, server, state)).toBe('regressed');
  for (const frame of frames.slice(1)) frame.server.differences[1]!.mismatched[0]!.target = 'a';
  await expect(observed(frames)).rejects.toThrow('persistent');
});

it('rebuilds a typed patch without routing long integers or nested arrays through JS numbers', () => {
  const patch = `{"minecraft:custom_name":'"Blade, [A]"',"minecraft:custom_data":{serial:9007199254740993L,flags:[I;2,1]},"!minecraft:repair_cost":{},"minecraft:container":[{slot:0,item:{id:"minecraft:stone",count:3}}]}`;
  const items = `[{Slot:1b,id:"minecraft:shulker_box",count:1,components:${patch}}]`;
  expect(parseItems(items).get(1)).toEqual({ item: 'minecraft:shulker_box', count: 1 });
  const data = componentData(parseItems(items, true).get(1)!.componentData!);
  expect(data['minecraft:custom_data']).toBe('{"flags":[I;2,1],"serial":9007199254740993L}');
  const value = { index: 1, item: 'minecraft:shulker_box', count: 1, components: data };
  expect(replacement(value)).toContain('!minecraft:repair_cost');
  expect(parseReplacement(replacement(value), containerLayout({ serverBlock: [0,65,0] }), true)).toEqual(value);
  expect(componentData('[damage=7]')).toEqual(componentData('{"minecraft:damage":7}'));
});

it('rejects duplicate, incomplete, unbounded or untrusted patches and missing raw values', () => {
  for (const bad of ['[damage=2,minecraft:damage=4]', '[!damage,damage=2]', '[!damage=4]',
    '[damage=2] 1 run stop', '[damage=3]\nstop', '[custom_data={x:[1,2}]', '[custom_data={x:2,x:3}]',
    '[custom_data=' + '['.repeat(65) + '1' + ']'.repeat(65) + ']', '[custom_name="' + 'x'.repeat(32768) + '"]']) {
    expect(() => parseReplacement(`item replace block 1 2 3 container.1 with stone${bad}`, containerLayout(start.settings), true)).toThrow();
  }
  const hashed = { ...stack(1), components: { 'minecraft:damage': 'a'.repeat(64) } };
  expect(() => restoreStack(hashed, false)).toThrow('hashed');
  expect(() => restoreStack(hashed, true)).toThrow('Missing');
  expect(() => restoreStack({ ...hashed, componentData: '{}' }, true)).toThrow('hashed');
});

it('distinguishes equal counts with different damage and exports both component assertions', async () => {
  const p = await plan();
  p.componentData = true;
  p.fingerprints = { 'minecraft:damage': 'a'.repeat(64) };
  p.expected = { ...stack(1), item: 'minecraft:diamond_sword', components: componentData('[damage=7]') };
  p.actual = { ...p.expected, components: componentData('[damage=9]') };
  p.mismatches = [{ slot: 0, expected: p.expected, actual: p.actual, fingerprints: p.fingerprints, changedComponents: ['minecraft:damage'] }];
  const expected = chest(0);
  expected[0] = p.expected;
  const subject = expected.slice();
  subject[0] = p.actual;
  expect(classifyReplay(p, expected, { server: expected, control: expected, subject })).toBe('fail');
  subject[0] = { ...p.expected, components: {} };
  expect(classifyReplay(p, expected, { server: expected, control: expected, subject })).toBe('regressed');
  expect(chestScenario(p, p.actions).steps.slice(-2)).toMatchObject(['a', 'b'].map(target => ({
    target, call: 'gui.observe', assert: { path: 'gui.slots.0.components', equals: p.fingerprints }
  })));
});

it('never replays arbitrary commands, other containers or unsupported item data', () => {
  const prefix = 'item replace block 1 2 3 container.';
  for (const command of ['stop', 'item replace block 1 2 4 container.0 with stone', prefix + '27 with stone',
    prefix + '0 with stone 1\nstop', prefix + '0 with diamond_sword[damage=4]']) {
    expect(() => parseReplacement(command, containerLayout(start.settings))).toThrow();
  }
});
