import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { detectHud } from './hud-vision.js';
import { observe } from './interaction.js';
import { RpcClient } from './rpc-client.js';
import { writeJson } from './sessions.js';
import { readTargetConfig, type TargetOptions } from './target.js';
import { temporal, temporalSchema } from './temporal.js';

const orientation = z.enum(['horizontal', 'vertical']);
export const hudSchema = z.strictObject({
  orientation,
  toggle: z.boolean().default(false),
  minHearts: z.int().min(0).max(10).default(0),
  transition: z.enum(['instant', 'fade']).optional(),
  frames: temporalSchema.shape.frames,
  durationMs: temporalSchema.shape.durationMs,
});

async function capture(options: TargetOptions, screenshot: string) {
  const observation = await observe({ ...options, screenshot: true });
  const gui = z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
      guiScale: z.number().positive(),
      screen: z.null(),
    })
    .parse(observation.gui);
  await copyFile(observation.screenshot!, screenshot);
  const image = PNG.sync.read(await readFile(screenshot));
  return { screenshot, width: image.width, height: image.height, gui, ...detectHud(image, gui.guiScale) };
}

async function toggle(options: TargetOptions, before: Awaited<ReturnType<typeof capture>>) {
  const bar = before.hotbar!;
  const click = {
    x: ((bar.x + bar.width / 2) * before.gui.width) / before.width,
    y: ((bar.y + bar.height / 2) * before.gui.height) / before.height,
  };
  const { endpoint } = await readTargetConfig(options);
  const client = await RpcClient.fromEndpoint(endpoint);
  await client.call('gui.open', { screen: 'pause' });
  try {
    await client.call('wait.frames', { frames: 3 });
    // Custom pause controls can act on mouseReleased while mouseClicked returns false.
    // Only the unpaused framebuffer determines whether the switch took effect.
    await client.call('gui.click', click);
  } finally {
    await client.call('gui.open', { screen: 'none' });
  }
  await client.call('wait.ticks', { ticks: 24 });
  await client.call('wait.frames', { frames: 3 });
  return click;
}

export async function checkHud(options: TargetOptions, spec: z.output<typeof hudSchema>, directory: string) {
  await mkdir(directory, { recursive: true });
  const before = await capture(options, join(directory, 'before.png'));
  const failures: string[] = [];
  if (spec.toggle && before.hotbar?.orientation !== 'horizontal') failures.push('initial-horizontal-hotbar');
  const click = spec.toggle && !failures.length ? await toggle(options, before) : undefined;
  const after = click ? await capture(options, join(directory, 'after.png')) : before;
  const bar = after.hotbar;
  if (!bar) failures.push('missing-hotbar');
  else if (bar.orientation !== spec.orientation) failures.push(`expected-${spec.orientation}-hotbar`);
  if ((after.hearts?.count ?? 0) < spec.minHearts) failures.push(`expected-${spec.minHearts}-hearts`);
  let transition;
  if (spec.transition && bar && !failures.length) {
    const { x, y, width, height } = bar;
    transition = await temporal(
      options,
      {
        frames: spec.frames,
        durationMs: spec.durationMs,
        expect: spec.transition,
        region: { x, y, width, height },
        intermediateThreshold: 0.05,
      },
      directory,
    );
    if (!transition.equal)
      failures.push(...transition.reasons.map((reason) => reason.replace(/\d+\.\d+/g, '#')));
  }
  const report = join(directory, 'hud.json');
  const result = {
    equal: !failures.length,
    failures,
    report,
    before,
    ...(click ? { click, after } : {}),
    transition,
  };
  await writeJson(report, { ...result, expected: spec });
  return result;
}
