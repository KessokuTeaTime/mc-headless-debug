import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { scenarioTargetSchema } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { compareContainers, containerOptions } from './interaction.js';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const targets = z
  .array(scenarioTargetSchema)
  .min(2)
  .refine((ids) => new Set(ids).size === ids.length, 'Targets must be distinct');
const base = { targets, timeoutMs: z.int().nonnegative().max(60000).default(0) };
export const consistencySchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('container'), components: containerOptions.shape.components, serverBlock: containerOptions.shape.serverBlock }),
  z.strictObject({ ...base, kind: z.literal('inventory') }),
  z.strictObject({ ...base, kind: z.literal('players') }),
  z.strictObject({
    ...base,
    kind: z.literal('player'),
    fields: z.array(z.enum(['x', 'y', 'z', 'yaw', 'pitch', 'health', 'selectedSlot'])).min(1),
  }),
  z.strictObject({
    ...base,
    kind: z.literal('entities'),
    type: z.string().min(1).optional(),
    tolerance: z.number().nonnegative().default(0),
    minCount: z.int().nonnegative().default(1),
  }),
]);
const identity = z.object({ uuid: z.string().min(1) });
const roster = z.array(identity.extend({ name: z.string(), gameMode: z.string() }));
const entities = z.array(
  identity.extend({
    type: z.string(),
    x: z.number(),
    y: z.number(),
    z: z.number(),
    item: z.string().optional(),
    count: z.int().optional(),
  }),
);
const inventory = z.object({
  selectedSlot: z.int(),
  slots: z.array(z.object({ slot: z.int(), item: z.string(), count: z.int() })),
});
type Spec = z.output<typeof consistencySchema>;

function keyed<T extends { uuid: string }>(rows: T[]) {
  return Object.fromEntries(rows.map(({ uuid, ...value }) => [uuid, value]));
}

async function sample(client: RpcClient, spec: Exclude<Spec, { kind: 'container' }>): Promise<Record<string, unknown>> {
  switch (spec.kind) {
    case 'players':
      return keyed(roster.parse(await client.call('player.list')));
    case 'entities':
      return keyed(
        entities.parse(
          await client.call('entity.query', { client: true, ...(spec.type ? { type: spec.type } : {}) }),
        ),
      );
    case 'inventory': {
      const { slots, selectedSlot } = inventory.parse(
        await client.call('player.inventory', { includeEmpty: true }),
      );
      return { selectedSlot, ...Object.fromEntries(slots.map(({ slot, ...value }) => [slot, value])) };
    }
    case 'player': {
      const state = z.record(z.string(), z.unknown()).parse(await client.call('player.get'));
      return Object.fromEntries(spec.fields.map((field) => [field, z.number().parse(state[field])]));
    }
  }
}

function matches(first: unknown, other: unknown, spec: Spec) {
  if (spec.kind !== 'entities' || !first || !other) return isDeepStrictEqual(first, other);
  const { x, y, z, ...rest } = first as z.infer<typeof entities>[number];
  const { x: ox, y: oy, z: oz, ...otherRest } = other as z.infer<typeof entities>[number];
  return Math.hypot(x - ox, y - oy, z - oz) <= spec.tolerance && isDeepStrictEqual(rest, otherRest);
}

export async function consistency(options: TargetOptions, input: z.input<typeof consistencySchema>) {
  if (!options.session) throw new Error('Consistency requires a session');
  const spec = consistencySchema.parse(input);
  if (spec.kind === 'container') {
    return compareContainers({ ...options, serverBlock: spec.serverBlock, components: spec.components, timeoutMs: spec.timeoutMs }, spec.targets);
  }
  const clients = await Promise.all(
    spec.targets.map(async target => RpcClient.fromEndpoint((await readTargetConfig({ ...options, target })).endpoint)),
  );
  const deadline = Date.now() + spec.timeoutMs;
  const compare = async () => {
    const samples = await Promise.all(clients.map((client) => sample(client, spec)));
    const keys = new Set(samples.flatMap((row) => Object.keys(row)));
    const differences: Record<string, unknown>[] = [];
    for (const key of keys) {
      if (samples.some((row) => !matches(samples[0]![key], row[key], spec))) {
        differences.push({
          key,
          values: Object.fromEntries(spec.targets.map((target, i) => [target, samples[i]![key] ?? null])),
        });
      }
    }
    const minimum =
      spec.kind === 'entities' ? spec.minCount : spec.kind === 'players' ? spec.targets.length : 1;
    const counts = samples.map((row) => Object.keys(row).length);
    if (counts.some((count) => count < minimum)) differences.push({ minimum, counts });
    return { targets: spec.targets, equal: !differences.length, differences, counts };
  };
  for (;;) {
    const result = await compare();
    const remaining = deadline - Date.now();
    if (result.equal || remaining <= 0) return result;
    await delay(Math.min(remaining, 150));
  }
}
