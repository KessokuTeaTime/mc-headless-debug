import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { observe } from './interaction.js';
import { RpcClient } from './rpc-client.js';
import { writeJson } from './sessions.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const id = z.string().regex(/^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/);
const coordinate = z.int().min(-30000000).max(30000000);
export const focusSchema = z.strictObject({
  at: z.tuple([coordinate, coordinate, coordinate]).optional(),
  block: id.optional(),
  item: id.optional(),
  sneak: z.boolean().default(false),
  size: z.tuple([z.int().min(320).max(4096), z.int().min(240).max(2160)]).optional(),
  scale: z.int().min(1).max(9).optional(),
  ticks: z.int().min(0).max(600).default(28),
  cycle: z.union([z.string().regex(/^[a-zA-Z0-9]$/), z.int().min(32).max(348)]).optional(),
  shots: z.int().min(1).max(12).default(1),
});
const namespaced = (name: string) => (name.includes(':') ? name : `minecraft:${name}`);

export async function focus(options: TargetOptions, input: z.input<typeof focusSchema>) {
  const spec = focusSchema.parse(input);
  if (spec.block && !spec.at) throw new Error('Supply --at x,y,z to replace a block');
  if (spec.cycle !== undefined && (spec.shots < 2 || spec.ticks === 0))
    throw new Error('Cycling needs at least two shots and one settling tick');
  const { endpoint, artifacts } = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(endpoint);
  const initial = await observe(options);
  if (!initial.crosshair)
    throw new Error('Update the adapter and restart the client for crosshair observations');
  if (!initial.lifecycle.worldReady || initial.gui.screen !== null)
    throw new Error('Enter a world and close the current screen before focusing');
  const clocks = z
    .object({ integrated: z.boolean(), ticksPaused: z.boolean(), framesPaused: z.boolean() })
    .parse(initial.lifecycle.execution);
  if (clocks.framesPaused || clocks.ticksPaused)
    throw new Error('Resume ticks and rendering before focusing');
  if ((spec.at || spec.item) && !clocks.integrated)
    throw new Error('Changing aim, blocks or items requires an integrated world');
  const command = (command: string) => client.call('command.execute', { command });
  if (spec.size) {
    const [width, height] = spec.size;
    await client.call('window.resize', { width, height });
    await client.call('wait.frames', { frames: 2 });
  }
  if (spec.scale) await client.call('gui.scale', { scale: spec.scale });
  if (spec.at) {
    if (spec.block) {
      // Repeating setblock on the same block fails and may reset its state.
      const existing = z
        .object({ block: z.string() })
        .parse(await client.call('block.inspect', { position: spec.at }));
      if (existing.block !== namespaced(spec.block))
        await command(`setblock ${spec.at.join(' ')} ${spec.block}`);
    }
    // Teleport's default anchor is the feet, which misses nearby blocks at eye level.
    await command(`execute anchored eyes run tp @s ~ ~ ~ facing ${spec.at.map((n) => n + 0.5).join(' ')}`);
  }
  if (spec.item && initial.crosshair.item !== namespaced(spec.item))
    await command(`item replace entity @s weapon.mainhand with ${spec.item}`);
  const key = typeof spec.cycle === 'string' ? spec.cycle.toUpperCase().charCodeAt(0) : spec.cycle;
  await mkdir(artifacts, { recursive: true });
  const directory = await mkdtemp(join(artifacts, 'focus-'));
  const report = join(directory, 'report.json'),
    strip = join(directory, 'center.png');
  const samples = [];
  let sheet: PNG | undefined;
  const hold = spec.sneak && !initial.input.sneak;
  try {
    if (hold) await client.call('player.input', { input: 'sneak', down: true });
    for (let i = 0; i < spec.shots; i++) {
      if (i && key !== undefined)
        await client.call('input.dispatch', {
          events: [
            { type: 'key', key, action: 'press' },
            { type: 'key', key, action: 'release', delayTicks: 1 },
          ],
        });
      if (spec.ticks) await client.call('wait.ticks', { ticks: spec.ticks }, 120000);
      await client.call('wait.frames', { frames: 1 });
      const frame = await observe({ ...options, screenshot: true });
      const { crosshair: hit, framebuffer: fb, screenshot, lifecycle, gui } = frame;
      if (!hit || !fb || !screenshot) throw new Error('Missing frame evidence');
      samples.push({
        tick: lifecycle.tick,
        frame: lifecycle.frame,
        scale: gui.guiScale,
        width: fb.width,
        height: fb.height,
        crosshair: hit,
        screenshot,
      });
      const issues = [];
      if (gui.screen !== null || !lifecycle.worldReady) issues.push('gameplay interrupted');
      if (spec.sneak && !frame.input.sneak) issues.push('sneak is not active');
      if (spec.size && (spec.size[0] !== fb.width || spec.size[1] !== fb.height))
        issues.push(`framebuffer is ${fb.width}x${fb.height}`);
      if (spec.scale && spec.scale !== gui.guiScale) issues.push(`GUI scale is ${gui.guiScale}`);
      if (
        spec.at &&
        (hit.type !== 'block' || hit.x !== spec.at[0] || hit.y !== spec.at[1] || hit.z !== spec.at[2])
      )
        issues.push('target out of reach or occluded');
      if (spec.block && hit.block !== namespaced(spec.block))
        issues.push(`expected ${spec.block}, hit ${hit.block ?? hit.type}`);
      if (spec.item && hit.item !== namespaced(spec.item))
        issues.push(`expected ${spec.item}, holding ${hit.item}`);
      if (issues.length) {
        await writeJson(report, { spec, samples, issues });
        throw new Error(`${issues.join('; ')}. Evidence: ${report}`);
      }
      const image = PNG.sync.read(await readFile(screenshot));
      const width = Math.min(image.width, 400),
        height = Math.min(image.height, 180);
      sheet ??= new PNG({ width, height: height * spec.shots });
      if (sheet.width !== width || sheet.height !== height * spec.shots)
        throw new Error('Window size changed during capture');
      PNG.bitblt(
        image,
        sheet,
        Math.floor((image.width - width) / 2),
        Math.floor((image.height - height) / 2),
        width,
        height,
        0,
        height * i,
      );
    }
  } finally {
    if (hold) await client.call('player.input', { input: 'sneak', down: false });
  }
  const result = { report, strip, samples };
  await writeFile(strip, PNG.sync.write(sheet!));
  await writeJson(report, { spec, ...result });
  return result;
}
