import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { scenarioCallStepSchema, scenarioSchema, scenarioTargetSchema, type Scenario } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { componentArgument, componentData } from './component-data.js';
import { slotFlow } from './slot-flow.js';
import { recordedGesture } from './gestures.js';
import { containerLayout, containerType, position, readCommands, type Layout } from './container-layout.js';

const index = z.int().min(0).max(53);
const item = z.string().regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/);
const stack = z.object({ index, item, count: z.int().min(0).max(64), components: z.record(z.string(), z.string()) });
const captured = stack.extend({ components: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)), componentData: z.string().optional() });

export function restoreStack(value: z.infer<typeof captured>, raw: boolean) {
  if (raw !== (value.componentData !== undefined)) throw new Error('Missing or unexpected component data');
  const components = componentData(value.componentData ?? '{}');
  if (!isDeepStrictEqual(Object.keys(components).sort(), Object.keys(value.components).sort())) {
    throw new Error('Cannot replay hashed components without matching --component-data');
  }
  if (!value.count && Object.keys(components).length) throw new Error('Empty stack cannot have components');
  return { index: value.index, item: value.item, count: value.count, components };
}
const chest = z.array(captured).max(54).refine(rows => rows.every((row, i) => row.index === i &&
  (row.item === 'minecraft:air') === (row.count === 0)), 'Expected ordered shared slots');
const player = z.string().regex(/^[a-zA-Z0-9_]{1,16}$/).refine(name => name.toLowerCase() !== 'server');
const settings = z.object({ components: z.literal(true), inventory: z.boolean().default(false), componentData: z.boolean().default(false), serverBlock: position,
  secondBlock: position.optional(), containerType: containerType.default('chest') });
const header = z.object({
  event: z.literal('start'), session: scenarioTargetSchema, targets: z.tuple([player, player]),
  settings: settings.extend({ traceTarget: player, traceSlot: index })
});
const timestamp = z.iso.datetime();
const sample = z.object({ sample: z.int().positive(), recordedAt: timestamp, equal: z.boolean(),
  personal: z.record(z.string(), z.array(captured.extend({ index: z.int().min(-1).max(89) })).length(37)).optional(),
  slots: z.record(z.string(), chest), server: z.object({ differences: z.array(z.object({
    index, expected: z.object({ item, count: z.int(), componentData: z.string().optional() }), mismatched: z.array(z.object({ target: player }))
  })) }) });
const rawWrite = z.object({ object: z.string(), before: z.string(), after: z.string() });
const writer = z.object({ id: z.string(), object: z.string(), field: z.string(),
  writer: z.object({ className: z.string(), method: z.string(), line: z.int(), source: z.string().optional() }),
  injections: z.array(z.object({ source: z.string(), line: z.int(), relation: z.string() })) });

async function* rows(file: string) {
  const input = createReadStream(file);
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (line.trim()) yield JSON.parse(line) as Record<string, unknown>;
    }
  } finally { input.destroy(); }
}

// Reconstruct a command from parsed values; never execute recorded command text.
export function parseReplacement(command: string, layout: Layout, raw = false) {
  const match = /^item replace block (-?\d+) (-?\d+) (-?\d+) container\.(\d+) with ([a-z0-9_.:/-]+)(\[.*\])?(?: (\d+))?$/.exec(command);
  const half = match ? layout.blocks.findIndex(block => block.every((n, i) => n === Number(match[i + 1]))) : -1;
  if (!match || match[0] !== command || half < 0 || Number(match[4]) >= Math.min(layout.size, 27)) {
    throw new Error('Expected an item replacement at the watched chest');
  }
  const name = match[5]!.includes(':') ? match[5]! : `minecraft:${match[5]}`;
  if (match[6] && (!raw || name === 'minecraft:air')) throw new Error('Expected a component-data capture with a nonempty item');
  return stack.parse({ index: half * 27 + Number(match[4]), item: name, components: match[6] ? componentData(match[6]) : {},
    count: name === 'minecraft:air' ? 0 : z.int().min(1).max(64).parse(Number(match[7] ?? 1)) });
}

const observedHeader = header.extend({ settings: settings.extend({ traceTarget: z.never().optional(), traceSlot: z.never().optional() }) });
const observedSample = sample.extend({
  elapsedMs: z.int().nonnegative(), clocks: z.record(z.string(), z.object({ tick: z.int().nonnegative() })),
  server: sample.shape.server.extend({ block: position, secondBlock: position.optional(), containerType: containerType.default('chest') })
});

// Require the same healthy reference client on every divergent slot. A delta
// absent from the server comparison cannot be assigned to either client.
function observedSubject(current: z.infer<typeof observedSample>, targets: [string, string], raw: boolean) {
  const differences = current.server.differences;
  const subject = differences[0]?.mismatched[0]?.target;
  if (!subject || !targets.includes(subject) || current.equal) return;
  const control = subject === targets[0] ? targets[1] : targets[0];
  const reference = current.slots[control]!;
  const suspect = current.slots[subject]!;
  const seen = new Set<number>();
  for (const { index, expected, mismatched } of differences) {
    if (seen.has(index) || mismatched.length !== 1 || mismatched[0]!.target !== subject) return;
    seen.add(index);
    const good = reference[index], bad = suspect[index];
    if (!good || !bad || good.item !== expected.item || good.count !== expected.count) return;
    const stack = restoreStack(good, raw);
    if (raw && !isDeepStrictEqual(stack.components, componentData(expected.componentData ?? '{}'))) return;
    if (isDeepStrictEqual(stack, restoreStack(bad, raw))) return;
  }
  if (reference.some((s, i) => !seen.has(i) && !isDeepStrictEqual(s, suspect[i]))) return;
  return subject;
}

// Without a field probe, require one unambiguous failure that persists through the end of the recording.
async function observedCapture(file: string) {
  let start: z.infer<typeof observedHeader> | undefined;
  let initial: z.infer<typeof observedSample> | undefined;
  let failure: z.infer<typeof observedSample> | undefined;
  let last: z.infer<typeof observedSample> | undefined;
  let size = 0;
  let gestures: z.infer<typeof recordedGesture>[] = [];
  let complete = false;
  for await (const row of rows(file)) {
    if (!start) {
      start = observedHeader.parse(row);
      size = containerLayout(start.settings).size;
      if (start.targets[0].toLowerCase() === start.targets[1].toLowerCase()) throw new Error('Expected two distinct players');
      continue;
    }
    if (complete) throw new Error('Unexpected data after watch end');
    if (row.event === 'end') {
      z.object({ reason: z.literal('duration'), samples: z.literal(last?.sample ?? 0), trace: z.never().optional() }).parse(row);
      if (start.settings.inventory) {
        if (row.incomplete) throw new Error(`Incomplete player inputs: ${row.incomplete}`);
        gestures = z.array(recordedGesture).min(1).max(16).parse(row.gestures);
      }
      complete = true;
      continue;
    }
    if (row.event === 'mismatch' || row.event === 'recovery') continue;
    if (row.event !== 'sample') throw new Error('Expected an untraced watch without errors');
    const current = observedSample.parse(row);
    const [a, b] = start.targets;
    if (current.sample !== (last?.sample ?? 0) + 1 || (last && (current.elapsedMs <= last.elapsedMs || current.recordedAt < last.recordedAt)) ||
        !isDeepStrictEqual(current.server.block, start.settings.serverBlock) || current.server.containerType !== start.settings.containerType ||
        !isDeepStrictEqual(current.server.secondBlock, start.settings.secondBlock)) throw new Error('Inconsistent watch samples or server block');
    for (const target of start.targets) {
      if (start.settings.inventory) {
        const slots = current.personal?.[target];
        if (!slots || slots.some((s, i) => s.index !== (i === 36 ? -1 : size + i) || (s.count === 0) !== (s.item === 'minecraft:air'))) {
          throw new Error('Expected ordered player inventory, hotbar and cursor');
        }
        if (!initial && slots[36]!.count) throw new Error('Begin recording with an empty cursor');
      }
      if (current.slots[target]?.length !== size || !Object.hasOwn(current.clocks, target) ||
          (last && current.clocks[target]!.tick < last.clocks[target]!.tick)) throw new Error(`Missing snapshot or invalid clock for ${target}`);
    }
    last = current;
    if (!initial) {
      if (!current.equal || current.server.differences.length || !isDeepStrictEqual(current.slots[a], current.slots[b])) {
        throw new Error('Begin monitoring with a synchronized chest');
      }
      initial = current;
      continue;
    }
    if (failure && isDeepStrictEqual(failure.slots, current.slots) && isDeepStrictEqual(failure.personal, current.personal) &&
        isDeepStrictEqual(failure.server, current.server) && !current.equal) continue;
    failure = undefined;
    if (observedSubject(current, start.targets, start.settings.componentData)) failure = current;
  }
  if (!complete || !start || !initial || !failure || !last || last.sample - failure.sample < 2 || last.elapsedMs - failure.elapsedMs < 1000) {
    throw new Error('Need persistent slot differences on one client across three final samples and at least one second');
  }
  for (const target of start.targets) {
    if (last.clocks[target]!.tick <= failure.clocks[target]!.tick) throw new Error('Need advancing client ticks during confirmation');
  }
  const diff = failure.server.differences.reduce((a, b) => a.index < b.index ? a : b);
  const subject = diff.mismatched[0]!.target;
  const evidence = { kind: 'observed' as const, samples: last.sample - failure.sample + 1, durationMs: last.elapsedMs - failure.elapsedMs };
  let previousStart = Date.parse(initial.recordedAt);
  const ids = new Set<string>();
  for (const action of gestures) {
    if (!start.targets.includes(action.target) || ids.has(action.id) || action.params.slots.some(i => i >= size + 36)) {
      throw new Error('Invalid player, slot or duplicate gesture');
    }
    const from = Date.parse(action.startedAt), to = Date.parse(action.recordedAt);
    if (from < previousStart || to < from || to > Date.parse(failure.recordedAt)) {
      throw new Error('Unordered player input or operation outside the recorded trigger window');
    }
    previousStart = from;
    ids.add(action.id);
  }
  const parallel = gestureGroups(gestures).filter(group => group.length > 1).map(group => group.map(g => g.id));
  return { start, initial, failure, subject, slot: diff.index, hits: [], evidence: { ...evidence, parallel }, through: last.recordedAt, gestures };
}

async function tracedCapture(file: string) {
  let start: z.infer<typeof header> | undefined;
  let initial: z.infer<typeof sample> | undefined;
  let failure: z.infer<typeof sample> | undefined;
  let badCount: number | undefined;
  let hits: (z.infer<typeof writer> & { before: string; after: string })[] = [];
  // A matching writer can have been drained before its object entered the slot.
  const pending = new Map<string, z.infer<typeof rawWrite>>();
  let confirmed = false, complete = false;
  let lastSample = 0;
  for await (const row of rows(file)) {
    if (!start) {
      start = header.parse(row);
      if (start.settings.inventory) throw new Error('Record gestures without JDI and use --observed');
      continue;
    }
    if (complete || row.event === 'start' || row.event === 'error') throw new Error('Invalid watch sequence');
    const { traceSlot: slot, traceTarget: subject } = start.settings;
    const control = start.targets.find(t => t !== subject);
    if (!control || !start.targets.includes(subject) || control.toLowerCase() === subject.toLowerCase()) throw new Error('Expected two distinct players');
    if (row.event === 'end') {
      z.object({ samples: z.literal(lastSample), trace: z.object({ overflow: z.literal(false), evicted: z.literal(0) }) }).parse(row);
      complete = true;
    } else if (row.event === 'sample') {
      const current = sample.parse(row);
      if (current.sample !== ++lastSample) throw new Error('Missing watch samples');
      const expected = current.slots[control]?.[slot], actual = current.slots[subject]?.[slot];
      if (!expected || !actual) throw new Error('Missing player snapshot');
      if (!initial) {
        if (!current.equal || current.server.differences.length || !isDeepStrictEqual(current.slots[control], current.slots[subject])) {
          throw new Error('Begin monitoring with a synchronized chest');
        }
        initial = current;
        continue;
      }
      if (confirmed) continue;
      const diff = current.server.differences.find(d => d.index === slot);
      const matches = diff && diff.mismatched.length === 1 && diff.mismatched[0]?.target === subject &&
        diff.expected.item === expected.item && diff.expected.count === expected.count && actual.item === expected.item && actual.count !== expected.count;
      if (matches && failure && badCount === actual.count && isDeepStrictEqual(expected, failure.slots[control]![slot])) {
        confirmed = true;
      } else {
        failure = matches ? current : undefined;
        badCount = actual.count;
        hits = [];
      }
    } else if (row.event === 'jvm' && row.target === subject && row.sample !== 0 && !confirmed) {
      const events = z.array(z.object({ id: z.string(), write: z.unknown() })).parse(row.events);
      for (const event of events) {
        const parsed = rawWrite.safeParse(event.write);
        if (parsed.success) pending.set(event.id, parsed.data);
      }
      const writes = z.array(z.looseObject({ id: z.string(), relation: z.string(), object: z.string().optional() })).parse(row.writers);
      for (const w of writes) {
        const raw = pending.get(w.id);
        pending.delete(w.id);
        if (failure && row.sample === failure.sample && w.relation === 'direct-write' && raw &&
            raw.object === row.slotObject && raw.object === w.object && raw.before === String(failure.slots[control]![slot]!.count) &&
            raw.after === String(badCount)) {
          hits.push({ ...writer.parse(w), before: raw.before, after: raw.after });
        }
      }
      while (pending.size > 200) pending.delete(pending.keys().next().value!);
    }
  }
  if (!start || !initial || !failure || !confirmed || !complete || !hits.length) throw new Error('Need a complete capture with a sustained count mismatch and a direct writer');
  return { start, initial, failure, subject: start.settings.traceTarget, slot: start.settings.traceSlot, hits,
    evidence: { kind: 'direct-write' as const }, through: failure.recordedAt, gestures: [] };
}

export async function extractRepro(file: string, timeline = resolve(dirname(file), '../server/timeline.ndjson'), observed = false) {
  const { start, initial, failure, subject, slot, hits, evidence, through, gestures } = await (observed ? observedCapture(file) : tracedCapture(file));
  const block = start.settings.serverBlock;
  const layout = containerLayout(start.settings);
  const reads = new Set(readCommands(layout));
  for (const frame of [initial, failure]) {
    if (start.targets.some(target => frame.slots[target]?.length !== layout.size)) throw new Error('Container size changed');
  }
  const raw = start.settings.componentData;
  const control = start.targets.find(t => t !== subject)!;
  const actions: (z.infer<typeof stack> & { id: string })[] = [];
  for await (const row of rows(timeline)) {
    if (row.session !== start.session || row.target !== 'server' || row.method !== 'server.command') continue;
    const time = timestamp.parse(row.recordedAt);
    if (time <= initial.recordedAt || time > through) continue;
    const { command } = z.object({ command: z.string() }).parse(row.params);
    if (reads.has(command)) continue;
    if (gestures.length) throw new Error('Do not mix server writes and player gestures in one recording');
    if (time > failure.recordedAt) throw new Error('Server operation during confirmation window');
    if (row.status !== 'ok') throw new Error('Failed server operation in recording');
    const id = z.uuid().parse(row.id);
    if (actions.some(a => a.id === id)) throw new Error('Duplicate server operation');
    actions.push({ ...parseReplacement(command, layout, raw), id });
    if (actions.length > 16) throw new Error('Capture at most 16 server writes per reduction');
  }
  const original = initial.slots[control]!.map(s => restoreStack(s, raw));
  const reference = failure.slots[control]!.map(s => restoreStack(s, raw));
  const divergent = failure.slots[subject]!.map(s => restoreStack(s, raw));
  const replay = original.slice();
  for (const { id, ...action } of actions) replay[action.index] = action;
  if (!gestures.length && (!actions.length || !isDeepStrictEqual(replay, reference) || isDeepStrictEqual(original, reference))) {
    throw new Error('Server writes do not explain the recorded control state');
  }
  const mismatches = reference.flatMap((expected, index) => {
    const actual = divergent[index]!;
    if (isDeepStrictEqual(expected, actual)) return [];
    const changedComponents = [...new Set([...Object.keys(expected.components), ...Object.keys(actual.components)])]
      .filter(key => expected.components[key] !== actual.components[key]).sort();
    return [{ slot: index, expected, actual, changedComponents,
      fingerprints: raw ? failure.slots[control]![index]!.components : undefined }];
  });
  const primary = mismatches.find(m => m.slot === slot);
  if (!primary || (!observed && mismatches.length !== 1)) throw new Error('Direct evidence must isolate the traced slot');
  const inventories = (frame: z.infer<typeof sample>) => Object.fromEntries(start.targets.map(target =>
    [target, frame.personal![target]!.map(s => restoreStack(s, raw))]));
  const inventory = gestures.length ? { initial: inventories(initial), final: inventories(failure), reference } : undefined;
  const inputs: Actions = gestures.length ? gestures : actions;
  const transfer = (target: string, final: typeof original) => inventory
    ? slotFlow(original.concat(inventory.initial[target]!), final.concat(inventory.final[target]!))
    : slotFlow(original, final);
  return { subject, control, initial: original, actions: inputs, inventory, hits, evidence, sample: failure.sample, block, layout,
    componentData: raw, ...primary, mismatches, flow: { control: transfer(control, reference),
      subject: transfer(subject, divergent), difference: slotFlow(reference, divergent) } };
}

export type Plan = Awaited<ReturnType<typeof extractRepro>>;
export type Actions = ((z.infer<typeof stack> & { id: string }) | z.infer<typeof recordedGesture>)[];
export function replacement(value: Plan['expected']) {
  return `item replace block ${Math.floor(value.index / 27)} 65 0 container.${value.index % 27} with ${value.item}${componentArgument(value.components)}${value.count ? ` ${value.count}` : ''}`;
}

type Gesture = z.infer<typeof recordedGesture>;

// Accept only isolated pairs: a chain of overlapping RPCs has no single safe dispatch order.
function gestureGroups(actions: Actions) {
  const groups: Gesture[][] = [];
  let end = -Infinity;
  for (const action of actions) {
    if (!('params' in action)) throw new Error('Expected player gestures');
    if (Date.parse(action.startedAt) < end) {
      const group = groups.at(-1)!;
      if (group.length !== 1 || group[0]!.target === action.target) throw new Error('Overlapping inputs require an isolated pair of different players');
      group.push(action);
    } else groups.push([action]);
    end = Math.max(end, Date.parse(action.recordedAt));
  }
  return groups;
}

export function gestureSteps(actions: Actions, gap: number): Scenario['steps'] {
  const steps: Scenario['steps'] = [];
  const groups = gestureGroups(actions);
  for (const [index, group] of groups.entries()) {
    const calls = group.map(action => scenarioCallStepSchema.parse({ target: action.target, call: 'gui.slot', with: action.params }));
    steps.push(calls.length === 1 ? calls[0]! : { parallel: calls });
    if (gap && index + 1 < groups.length) {
      const waits = group.map(({ target }) => scenarioCallStepSchema.parse({ target, call: 'wait.ticks', with: { ticks: gap } }));
      steps.push(waits.length === 1 ? waits[0]! : { parallel: waits });
    }
  }
  return steps;
}

export function chestScenario(plan: Plan, actions?: Actions, gap = 2) {
  const players = [plan.control, plan.subject];
  const server = (command: string) => ({ target: 'server', call: 'server.command', with: { command } });
  const wait = (ticks: number) => ({ parallel: players.map(target => ({ target, call: 'wait.ticks', with: { ticks } })) });
  const checks = plan.mismatches.flatMap(({ slot, expected }) => players.map(target => ({ target, call: 'gui.inspect', assert: {
    path: 'slots', where: { index: slot, item: expected.item, count: expected.count }, equals: 1
  } })));
  const patches = plan.componentData ? plan.mismatches.flatMap(({ slot, fingerprints }) => players.map(target => ({
    target, call: 'gui.observe', with: { components: true }, assert: { path: `gui.slots.${slot}.components`, equals: fingerprints }
  }))) : [];
  const inventory = plan.inventory;
  const personal = inventory ? players.flatMap(target => [server(`clear ${target}`),
    ...inventory.initial[target]!.flatMap((s, i) => {
      if (!s.count) return [];
      const slot = i < 27 ? `inventory.${i}` : `hotbar.${i - 27}`;
      return [server(`item replace entity ${target} ${slot} with ${s.item}${componentArgument(s.components)} ${s.count}`)];
    })]) : [];
  const triggers = inventory ? gestureSteps(actions ?? [], gap) : (actions ?? []).map(action => {
    if ('params' in action) throw new Error('Expected server writes');
    return server(replacement(action));
  });
  const setup = plan.layout.size === 54 ? [server('setblock 1 65 0 air'),
    server('setblock 0 65 0 chest[facing=south,type=right]'), server('setblock 1 65 0 chest[facing=south,type=left]')]
    : [server(`setblock 0 65 0 ${plan.layout.type}`)];
  return scenarioSchema.parse({ schemaVersion: 1, name: 'Reproduce shared container state', steps: [
    { barrier: { targets: players, condition: 'worldReady' } },
    server(`tp ${plan.control} 0 -59 0`), server(`tp ${plan.subject} 0 -59 4`), wait(15),
    server('forceload add 0 0'), server('fill -3 64 -3 3 64 3 stone'), server('setblock 0 65 0 air'), ...setup,
    ...(inventory ? [server('kill @e[type=minecraft:item,x=0,y=65,z=0,distance=..12]')] : []),
    ...personal, ...plan.initial.filter(s => s.count).map(s => server(replacement(s))),
    server(`tp ${plan.control} 0.5 65 2.5 180 30`), server(`tp ${plan.subject} 2.5 65 0.5 90 30`), wait(15),
    { parallel: players.map(target => ({ target, call: 'player.useBlock', with: { x: 0, y: 65, z: 0 } })) }, wait(10),
    ...(actions ? [...triggers, wait(15), ...checks, ...patches] : [])
  ] });
}
