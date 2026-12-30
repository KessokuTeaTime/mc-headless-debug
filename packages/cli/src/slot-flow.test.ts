import { expect, it } from 'vitest';
import { slotFlow } from './slot-flow.js';
import { containerLayout, readCommands } from './container-layout.js';
import { parseReplacement, replacement } from './repro-plan.js';

function stack(index: number, count: number, item = 'minecraft:stone') {
  return { index, item, count, components: {} };
}

it('accounts for splits, merges, loss and surplus without assigning ambiguous pairs', () => {
  const before = [stack(0, 12), stack(1, 4)];
  const after = [stack(0, 3), stack(3, 6), stack(53, 7)];
  const split = slotFlow(before, after);
  expect(split.conserved).toBe(true);
  expect(split.changes[0]).toMatchObject({ sources: [{index:0,count:9},{index:1,count:4}],
    destinations: [{index:3,count:6},{index:53,count:7}], net: 0 });
  expect(slotFlow(after, before).changes[0]?.destinations).toEqual(split.changes[0]?.sources);
  expect(slotFlow(before, [stack(1, 9)]).itemNet).toEqual({'minecraft:stone': -7});
  expect(slotFlow(before, [stack(1, 18)]).itemNet).toEqual({'minecraft:stone': 2});
});

it('does not hide a component mutation behind a conserved count or treat sorting as a loss', () => {
  const sword = { ...stack(0, 1, 'minecraft:diamond_sword'), components: { damage: '1', name: 's' } };
  const before = [sword, stack(2, 3)];
  const after = [stack(0, 3), { ...sword, index: 2, components: { name: 's', damage: '1' } }];
  expect(slotFlow(before, after).conserved).toBe(true);
  expect(slotFlow(before, [{ ...sword, components: { damage: '2' } }, stack(2, 3)])).toMatchObject({
    conserved: false, itemNet: { 'minecraft:diamond_sword': 0 }, changes: [{ net: -1 }, { net: 1 }]
  });
});

it('maps both ends of each half, guards all orientations and rejects invalid mappings', () => {
  const serverBlock = [0,65,0];
  const layout = containerLayout({ serverBlock, secondBlock: [1,65,0] });
  for (const index of [0,26,27,53]) expect(parseReplacement(replacement(stack(index, 1)), layout)).toEqual(stack(index, 1));
  for (const [x,z,facing] of [[1,0,'south'],[-1,0,'north'],[0,1,'west'],[0,-1,'east']] as const) {
    const commands = readCommands(containerLayout({serverBlock,secondBlock:[x,65,z]}));
    expect(commands[0]).toContain(`type=right,facing=${facing}`);
    expect(commands[1]).toContain(`type=left,facing=${facing}`);
  }
  for (const secondBlock of [serverBlock,[0,66,0],[1,65,1],[2,65,0]]) expect(() => containerLayout({serverBlock,secondBlock})).toThrow();
  expect(() => containerLayout({serverBlock,secondBlock:[1,65,0],containerType:'barrel'})).toThrow();
  expect(() => parseReplacement('item replace block 1 65 0 container.27 with stone', layout)).toThrow();
  for (const [containerType,size] of [['hopper',5],['dropper',9],['dispenser',9],['shulker_box',27],['barrel',27]] as const) {
    const single = containerLayout({serverBlock,containerType});
    expect(parseReplacement(replacement(stack(size - 1, 7)),single).count).toBe(7);
    expect(() => parseReplacement(replacement(stack(size, 7)),single)).toThrow();
  }
});
