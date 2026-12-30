import { createHash } from 'node:crypto';
import { z } from 'zod';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';

// Split only at this SNBT depth: names, lore and nested inventories may contain commas.
function parts(text: string, open: string, close: string) {
  if (!text.startsWith(open) || !text.endsWith(close)) throw new Error('Incomplete server container data');
  const rows: string[] = [];
  let start = 1, quote = '', depth = 0;
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    else if (!depth && c === ',') {
      rows.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote || depth) throw new Error('Unbalanced server container data');
  const last = text.slice(start, -1).trim();
  if (last) rows.push(last);
  return rows;
}

function fields(text: string) {
  return Object.fromEntries(parts(text, '{', '}').map(field => {
    const match = /^(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*:\s*(.+)$/.exec(field);
    if (!match) throw new Error('Unsupported server item encoding');
    return [match[1] ?? match[2] ?? match[3]!, match[4]!];
  }));
}

export function parseItems(text: string) {
  const slots = new Map<number, { item: string; count: number; damage?: number }>();
  for (const row of parts(text, '[', ']')) {
    const stack = fields(row);
    const index = z.coerce.number().int().nonnegative().parse(stack.Slot?.replace(/b$/i, ''));
    const item = /^['"]([a-z0-9_.-]+:[a-z0-9_./-]+)['"]$/.exec(stack.id ?? '')?.[1];
    if (!item || slots.has(index)) throw new Error('Invalid or duplicate server slot');
    const count = z.coerce.number().int().positive().parse(stack.count ?? '1');
    const damage = fields(stack.components ?? '{}')['minecraft:damage'];
    slots.set(index, { item, count, ...(damage === undefined ? {} : { damage: z.coerce.number().int().nonnegative().parse(damage) }) });
  }
  return slots;
}

export async function readServerSlots(client: RpcClient, block: number[]) {
  const position = block.join(' ');
  const lines = z.array(z.string()).parse(await client.call('server.command', { command: `data get block ${position} Items` }));
  const prefix = `${block.join(', ')} has the following block data: `;
  const matches = lines.filter(line => line.startsWith(prefix));
  if (matches.length !== 1) throw new Error(`Expected one Items response at ${position}; check loaded block and server locale`);
  return parseItems(matches[0]!.slice(prefix.length).trim());
}

type ClientSlot = { item: string; count: number; components?: Record<string, string> };
export async function authority(options: TargetOptions, block: number[], targets: string[], clients: {slots: Map<number, ClientSlot>}[], components: boolean) {
  if (targets.includes('server')) throw new Error('server must not be a client target');
  const { endpoint } = await readTargetConfig({ ...options, target: 'server' });
  const client = await RpcClient.fromEndpoint(endpoint);
  const slots = await readServerSlots(client, block);
  const differences = [];
  for (const index of new Set([...slots.keys(), ...clients.flatMap(c => [...c.slots.keys()])])) {
    const expected = slots.get(index) ?? { item: 'minecraft:air', count: 0 };
    const hash = components && expected.damage !== undefined ? createHash('sha256').update(String(expected.damage)).digest('hex') : undefined;
    const mismatched = clients.flatMap(({ slots }, i) => {
      const actual = slots.get(index);
      if (actual?.item === expected.item && actual.count === expected.count && (!components || actual.components?.['minecraft:damage'] === hash)) return [];
      return [{ target: targets[i], actual: actual ?? null }];
    });
    if (mismatched.length) differences.push({ index, expected, mismatched });
  }
  return { block, fields: components ? ['item', 'count', 'minecraft:damage'] : ['item', 'count'], differences };
}
