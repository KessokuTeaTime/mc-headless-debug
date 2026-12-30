import { z } from 'zod';

export const containerType = z.enum(['chest', 'barrel', 'shulker_box', 'hopper', 'dispenser', 'dropper']);
const sizes = { chest: 27, barrel: 27, shulker_box: 27, hopper: 5, dispenser: 9, dropper: 9 };
export const position = z.tuple([z.int32(), z.int32(), z.int32()]);
export type LayoutOptions = {
  serverBlock?: number[] | undefined;
  secondBlock?: number[] | undefined;
  containerType?: z.infer<typeof containerType> | undefined;
};

export function containerLayout({ serverBlock, secondBlock, containerType: type = 'chest' }: LayoutOptions) {
  if (!serverBlock) throw new Error('A server block is required for container mapping');
  if (!secondBlock) return { type, size: sizes[type], blocks: [serverBlock] };
  const [x, y, z] = position.parse(serverBlock);
  const [x2, y2, z2] = position.parse(secondBlock);
  if (type !== 'chest' || y !== y2 || Math.abs(x2 - x) + Math.abs(z2 - z) !== 1) {
    throw new Error('Double chests require horizontally adjacent chest blocks in GUI order');
  }
  // Vanilla presents the right half first. Its partner lies counterclockwise from facing.
  const facing = x2 > x ? 'south' : x2 < x ? 'north' : z2 > z ? 'west' : 'east';
  return { type, size: 54, blocks: [serverBlock, secondBlock], facing };
}

export type Layout = { type: z.infer<typeof containerType>; size: number; blocks: number[][]; facing?: string };

export function readCommands(layout: Layout) {
  return layout.blocks.map((block, half) => {
    const pos = block.join(' ');
    const read = `data get block ${pos} Items`;
    if (!layout.facing) return read;
    const state = `minecraft:chest[type=${half ? 'left' : 'right'},facing=${layout.facing}]`;
    return `execute if block ${pos} ${state} run ${read}`;
  });
}

export function replayLayout(layout: Layout) {
  return containerLayout({ containerType: layout.type, serverBlock: [0, 65, 0], secondBlock: layout.size === 54 ? [1, 65, 0] : undefined });
}
