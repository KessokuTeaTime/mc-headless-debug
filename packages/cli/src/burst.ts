import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { TimedCapture } from './animation-types.js';
import { RpcClient } from './rpc-client.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const key = z.int().min(0).max(348).optional();
export const burstSchema = z.object({ frames: z.int().min(1).max(32).default(8), key });
const point = z.strictObject({ atMs: z.int().min(0).max(600_000), key });
export const scheduleSchema = z
  .array(point)
  .min(2)
  .max(65)
  .refine(
    (times) => times.every(({ atMs }, i) => (i === 0 ? atMs === 0 : atMs > times[i - 1]!.atMs)),
    'Sample times must start at zero and strictly increase',
  )
  .refine((times) => times.at(-1)?.key === undefined, 'The last sample cannot tap a key');
const sample = z.object({ tick: z.int(), frame: z.int(), path: z.string() });
const timedSample = sample.extend(point.shape);

async function source(options: TargetOptions) {
  const { endpoint, artifacts, runtime } = await readTargetConfig(options);
  if (runtime.options.dedicated) throw new Error('Frame capture requires a game client');
  const client = await RpcClient.fromEndpoint(endpoint);
  const screenshots = options.session ? join(dirname(endpoint.tokenFile), 'game', 'screenshots') : undefined;
  return { client, artifacts, adapter: runtime.adapter, screenshots };
}

async function persist<T extends z.output<typeof sample>>(
  { screenshots, artifacts }: Awaited<ReturnType<typeof source>>,
  frames: T[],
  directory?: string,
) {
  if (!directory) {
    await mkdir(artifacts, { recursive: true });
    directory = await mkdtemp(join(artifacts, 'burst-'));
  } else await mkdir(directory, { recursive: true });
  const dest = directory;
  const manifest = join(dest, 'frames.json');
  const samples = await Promise.all(
    frames.map(async ({ path, ...item }, i) => {
      if (item.frame !== frames[0]!.frame + i) throw new Error('Nonconsecutive render frames');
      const name = basename(path);
      if (!/^burst-[a-f0-9-]+\.png$/.test(name)) throw new Error('Invalid frame name');
      const screenshot = join(dest, `${String(i).padStart(2, '0')}.png`);
      await copyFile(screenshots ? join(screenshots, name) : path, screenshot);
      return { ...item, screenshot };
    }),
  );
  return { manifest, samples };
}

export async function captureBurst(options: TargetOptions, input: z.input<typeof burstSchema>) {
  const request = burstSchema.parse(input);
  const target = await source(options);
  const frames = z
    .array(sample)
    .length(request.frames + 1)
    .parse(await target.client.call('input.burst', request, 120000));
  const capture = await persist(target, frames);
  await writeFile(capture.manifest, JSON.stringify(capture.samples, null, 2) + '\n');
  return capture;
}

export async function captureTimed(
  options: TargetOptions,
  points: z.input<typeof scheduleSchema>,
  directory?: string,
): Promise<TimedCapture> {
  const samples = scheduleSchema.parse(points);
  const target = await source(options);
  const frames = z
    .array(timedSample)
    .length(samples.length)
    .parse(await target.client.call('clock.capture', { samples }, 300000));
  for (const [i, frame] of frames.entries()) {
    const expected = samples[i]!;
    if (frame.atMs !== expected.atMs || frame.key !== expected.key)
      throw new Error(`Clock or key mismatch at sample ${i}`);
  }
  const capture = await persist(target, frames, directory);
  await writeFile(
    capture.manifest,
    JSON.stringify({ schemaVersion: 1, adapter: target.adapter, samples: capture.samples }, null, 2) + '\n',
  );
  return { ...capture, adapter: target.adapter };
}
