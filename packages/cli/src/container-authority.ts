import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';
import { componentData, fields, parts } from './component-data.js';
import { containerLayout, readCommands, type Layout, type LayoutOptions } from './container-layout.js';

export function slotReplaced(lines: string[], block: number[]) {
  const location = ` at ${block.join(', ')} with `;
  return lines.some(line => line.startsWith(`Replaced a slot${location}`) || line.startsWith(`Replaced 1 slot(s)${location}`));
}

export function parseItems(text: string, raw = false) {
  const slots = new Map<number, { item: string; count: number; damage?: number; componentData?: string }>();
  for (const row of parts(text, '[', ']')) {
    const stack = fields(row);
    const index = z.coerce.number().int().nonnegative().parse(stack.Slot?.replace(/b$/i, ''));
    const item = /^['"]([a-z0-9_.-]+:[a-z0-9_./-]+)['"]$/.exec(stack.id ?? '')?.[1];
    if (!item || slots.has(index)) throw new Error('Invalid or duplicate server slot');
    const count = z.coerce.number().int().positive().parse(stack.count ?? '1');
    const damage = fields(stack.components ?? '{}')['minecraft:damage'];
    slots.set(index, { item, count, ...(raw ? { componentData: stack.components ?? '{}' } : {}),
      ...(damage === undefined ? {} : { damage: z.coerce.number().int().nonnegative().parse(damage) }) });
  }
  return slots;
}

export async function readServerSlots(client: RpcClient, layout: Layout, raw = false) {
  const slots = new Map<number, { item: string; count: number; damage?: number; componentData?: string }>();
  // Server console replies share a stream. Read halves sequentially, not concurrently.
  for (const [half, command] of readCommands(layout).entries()) {
    const block = layout.blocks[half]!;
    const lines = z.array(z.string()).parse(await client.call('server.command', { command }));
    const prefix = `${block.join(', ')} has the following block data: `;
    const matches = lines.filter(line => line.startsWith(prefix));
    if (matches.length !== 1) throw new Error(`Expected Items at ${block.join(' ')}; check loaded block, GUI half order and server locale`);
    for (const [index, stack] of parseItems(matches[0]!.slice(prefix.length).trim(), raw)) {
      if (index >= Math.min(layout.size, 27)) throw new Error(`Unexpected local server slot ${index}`);
      slots.set(half * 27 + index, stack);
    }
  }
  return slots;
}

type ClientSlot = { item: string; count: number; components?: Record<string, string>; componentData?: string };
export async function authority(options: TargetOptions, mapping: LayoutOptions, targets: string[], clients: {slots: Map<number, ClientSlot>}[], components: boolean, raw = false) {
  if (targets.includes('server')) throw new Error('server must not be a client target');
  const layout = containerLayout(mapping);
  if (clients.some(({ slots }) => slots.size !== layout.size || [...slots.keys()].some(i => i >= layout.size))) {
    throw new Error(`Expected ${layout.size} shared slots; check --container-type and --second-block`);
  }
  const { endpoint } = await readTargetConfig({ ...options, target: 'server' });
  const client = await RpcClient.fromEndpoint(endpoint);
  const slots = await readServerSlots(client, layout, raw);
  const differences = [];
  for (const index of new Set([...slots.keys(), ...clients.flatMap(c => [...c.slots.keys()])])) {
    const expected = slots.get(index) ?? { item: 'minecraft:air', count: 0 };
    const patch = raw ? componentData(expected.componentData ?? '{}') : undefined;
    const hash = !raw && components && expected.damage !== undefined ? createHash('sha256').update(String(expected.damage)).digest('hex') : undefined;
    const mismatched = clients.flatMap(({ slots }, i) => {
      const actual = slots.get(index);
      if (actual?.item === expected.item && actual.count === expected.count && (patch
        ? isDeepStrictEqual(componentData(actual.componentData!), patch)
        : !components || actual.components?.['minecraft:damage'] === hash)) return [];
      return [{ target: targets[i], actual: actual ?? null }];
    });
    if (mismatched.length) differences.push({ index, expected, mismatched });
  }
  return { block: layout.blocks[0], secondBlock: layout.blocks[1], containerType: layout.type,
    fields: raw ? ['item', 'count', 'componentData'] : components ? ['item', 'count', 'minecraft:damage'] : ['item', 'count'], differences };
}
