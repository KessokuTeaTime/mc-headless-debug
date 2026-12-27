import { randomUUID } from 'node:crypto';
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { PNG } from 'pngjs';
import { z } from 'zod';
import type { RpcClient } from './rpc-client.js';
import { rejectSymlinkPath } from './sessions.js';

const options = z.strictObject({
  name: z.string().optional(), layer: z.enum(['hud', 'frame']).default('frame'),
  region: z.strictObject({ x: z.int().nonnegative(), y: z.int().nonnegative(), width: z.int().positive(), height: z.int().positive() }).optional(),
  samples: z.int().min(1).max(12).default(1), stableFrames: z.int().min(1).max(12).default(1),
  maxSamples: z.int().min(1).max(60).default(20), tolerance: z.int().min(0).max(255).default(2),
});

// With ordinary source-over blending, white - black = 255 * (1 - alpha).
export function unmatte(black: PNG, white: PNG) {
  if (black.width !== white.width || black.height !== white.height) throw new Error('GUI resized between mattes');
  const b = black.data, w = white.data;
  for (let i = 0; i < b.length; i += 4) {
    const alpha = 255 - Math.max(0, Math.round((w[i]! - b[i]! + w[i+1]! - b[i+1]! + w[i+2]! - b[i+2]!) / 3));
    for (let c = i; c < i + 3; c++) b[c] = alpha ? Math.min(255, Math.round(b[c]! * 255 / alpha)) : 0;
    b[i+3] = alpha;
  }
  return black;
}

export async function captureLayer(client: RpcClient, params: Record<string, unknown>, path: string, timeout = 30000) {
  const spec = options.parse(params);
  const root = client.managedScreenshots;
  if (!root) throw new Error('Layer sampling requires a managed client');
  if (spec.samples + spec.stableFrames - 1 > spec.maxSamples) throw new Error('Insufficient maxSamples for stability request');
  const deadline = performance.now() + timeout;
  async function frame(matte?: string) {
    const name = randomUUID();
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error('Visual sampling timed out');
    const response = z.object({ path: z.string() }).parse(await client.call('screenshot.capture', { name, matte }, remaining));
    if (basename(response.path) !== `${name}.png`) throw new Error('Unexpected sampling filename');
    const file = join(root!, `${name}.png`);
    await rejectSymlinkPath(root!, file);
    const bytes = await readFile(file);
    await unlink(file);
    const image = PNG.sync.read(bytes);
    const r = spec.region;
    if (!r) return image;
    if (r.x + r.width > image.width || r.y + r.height > image.height) throw new Error('Region outside screenshot');
    const crop = new PNG({ width: r.width, height: r.height });
    PNG.bitblt(image, crop, r.x, r.y, r.width, r.height, 0, 0);
    return crop;
  }
  await rm(`${path}.motion`, { force: true });
  let previous: PNG | undefined, mask: PNG | undefined;
  let dynamicPixels = 0, stable = 0;
  for (let sample = 1; sample <= spec.maxSamples; sample++) {
    const image = spec.layer === 'hud' ? unmatte(await frame('black'), await frame('white')) : await frame();
    if (previous && (previous.width !== image.width || previous.height !== image.height)) throw new Error('Frame resized during sampling');
    let changed = false;
    if (previous) {
      for (let i = 0; i < image.data.length; i += 4) {
        if (mask?.data[i+3]) continue;
        for (let c = i; c < i + 4; c++) {
          if (Math.abs(previous.data[c]! - image.data[c]!) <= spec.tolerance) continue;
          if (sample <= spec.samples) {
            mask ??= new PNG({ width: image.width, height: image.height });
            mask.data[i+3] = 255;
            dynamicPixels++;
          } else changed = true;
          break;
        }
        if (changed) break;
      }
    }
    previous = image;
    if (sample < spec.samples) continue;
    stable = changed ? 1 : stable + 1;
    if (stable < spec.stableFrames) continue;
    if (dynamicPixels === image.width * image.height) throw new Error('Every sampled pixel is dynamic');
    if (mask) await writeFile(`${path}.motion`, PNG.sync.write(mask));
    await writeFile(path, PNG.sync.write(image));
    return { path, layer: spec.layer, region: spec.region, samples: sample, dynamicPixels, stableFrames: stable };
  }
  throw new Error(`Image did not stabilize within ${spec.maxSamples} samples`);
}
