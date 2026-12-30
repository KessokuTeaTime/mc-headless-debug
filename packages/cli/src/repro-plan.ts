import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { scenarioSchema, scenarioTargetSchema } from '@mc-headless-debug/protocol';
import { z } from 'zod';

const index = z.int().min(0).max(26);
const item = z.string().regex(/^[a-z0-9_.-]+:[a-z0-9_./-]+$/);
const stack = z.object({ index, item, count: z.int().min(0).max(64),
  components: z.record(z.string(), z.string()).refine(value => !Object.keys(value).length, 'Cannot replay hashed components') });
const chest = z.array(stack).length(27).refine(rows => rows.every((row, i) => row.index === i &&
  (row.item === 'minecraft:air') === (row.count === 0)), 'Expected an ordered single chest of plain stacks');
const player = z.string().regex(/^[a-zA-Z0-9_]{1,16}$/).refine(name => name.toLowerCase() !== 'server');
const header = z.object({
  event: z.literal('start'), session: scenarioTargetSchema, targets: z.tuple([player, player]),
  settings: z.object({ components: z.literal(true), traceTarget: player, traceSlot: index,
    serverBlock: z.tuple([z.int32(), z.int32(), z.int32()]) })
});
const timestamp = z.iso.datetime();
const sample = z.object({ sample: z.int().positive(), recordedAt: timestamp, equal: z.boolean(),
  slots: z.record(z.string(), chest), server: z.object({ differences: z.array(z.object({
    index, expected: z.object({ item, count: z.int() }), mismatched: z.array(z.object({ target: player }))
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

// Only replay structured plain-stack writes. Never execute command text from a log.
export function parseReplacement(command: string, block: number[]) {
  const match = /^item replace block (-?\d+) (-?\d+) (-?\d+) container\.(\d+) with ([a-z0-9_.:/-]+)(?: (\d+))?$/.exec(command);
  if (!match || match[0] !== command || !block.every((n, i) => n === Number(match[i + 1]))) {
    throw new Error('Expected a plain item replacement at the watched chest');
  }
  const name = match[5]!.includes(':') ? match[5]! : `minecraft:${match[5]}`;
  return stack.parse({ index: Number(match[4]), item: name, components: {},
    count: name === 'minecraft:air' ? 0 : z.int().min(1).max(64).parse(Number(match[6] ?? 1)) });
}

export async function extractRepro(file: string, timeline = resolve(dirname(file), '../server/timeline.ndjson')) {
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
    if (!start) { start = header.parse(row); continue; }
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
  const { traceTarget: subject, traceSlot: slot, serverBlock: block } = start.settings;
  const control = start.targets.find(t => t !== subject)!;
  const actions: (z.infer<typeof stack> & { id: string })[] = [];
  for await (const row of rows(timeline)) {
    if (row.session !== start.session || row.target !== 'server' || row.method !== 'server.command') continue;
    const time = timestamp.parse(row.recordedAt);
    if (time <= initial.recordedAt || time > failure.recordedAt) continue;
    const { command } = z.object({ command: z.string() }).parse(row.params);
    if (command === `data get block ${block.join(' ')} Items`) continue;
    if (row.status !== 'ok') throw new Error('Failed server operation in recording');
    const id = z.uuid().parse(row.id);
    if (actions.some(a => a.id === id)) throw new Error('Duplicate server operation');
    actions.push({ ...parseReplacement(command, block), id });
    if (actions.length > 16) throw new Error('Capture at most 16 server writes per reduction');
  }
  const original = initial.slots[control]!;
  const expected = failure.slots[control]![slot]!;
  const actual = failure.slots[subject]![slot]!;
  const replay = original.slice();
  for (const { id, ...action } of actions) replay[action.index] = action;
  if (!actions.length || !isDeepStrictEqual(replay, failure.slots[control]) || isDeepStrictEqual(original[slot], expected)) {
    throw new Error('Server writes do not explain the recorded control state');
  }
  return { subject, control, slot, initial: original, expected, actual, actions, hits, sample: failure.sample, block };
}

export type Plan = Awaited<ReturnType<typeof extractRepro>>;
export type Actions = Plan['actions'];
export function replacement(value: Plan['expected']) {
  return `item replace block 0 65 0 container.${value.index} with ${value.item}${value.count ? ` ${value.count}` : ''}`;
}

export function chestScenario(plan: Plan, actions?: Actions) {
  const players = [plan.control, plan.subject];
  const server = (command: string) => ({ target: 'server', call: 'server.command', with: { command } });
  const wait = (ticks: number) => ({ parallel: players.map(target => ({ target, call: 'wait.ticks', with: { ticks } })) });
  const checks = players.map(target => ({ target, call: 'gui.inspect', assert: {
    path: 'slots', where: { index: plan.slot, item: plan.expected.item, count: plan.expected.count }, equals: 1
  } }));
  return scenarioSchema.parse({ schemaVersion: 1, name: 'Reproduce shared chest count', steps: [
    { barrier: { targets: players, condition: 'worldReady' } },
    server(`tp ${plan.control} 0 -59 0`), server(`tp ${plan.subject} 0 -59 4`), wait(15),
    server('forceload add 0 0'), server('fill -3 64 -3 3 64 3 stone'), server('setblock 0 65 0 air'), server('setblock 0 65 0 chest'),
    ...plan.initial.filter(s => s.count).map(s => server(replacement(s))),
    server(`tp ${plan.control} 0.5 65 2.5 180 30`), server(`tp ${plan.subject} 2.5 65 0.5 90 30`), wait(15),
    { parallel: players.map(target => ({ target, call: 'player.useBlock', with: { x: 0, y: 65, z: 0 } })) }, wait(10),
    ...(actions ? [...actions.map(action => server(replacement(action))), wait(15), ...checks] : [])
  ] });
}
