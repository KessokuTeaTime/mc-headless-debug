import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { observe } from './interaction.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const maskSchema = z.strictObject({
  x: z.int().nonnegative(),
  y: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive()
});

export const visualSchema = z.strictObject({
  baseline: z.string().regex(/\.png$/i),
  threshold: z.number().min(0).max(1).optional(),
  maxDiffRatio: z.number().min(0).max(1).optional(),
  masks: z.array(maskSchema).optional()
});

export interface VisualResult {
  equal: boolean;
  diffPixels: number;
  totalPixels: number;
  diffRatio: number;
  threshold: number;
  maxDiffRatio: number;
  baseline: string;
  baselineSha256?: string;
  actual: string;
  diff: string;
  baselineWidth: number;
  baselineHeight: number;
  actualWidth: number;
  actualHeight: number;
}

function inside(root: string, path: string, label: string): string {
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  if (rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) {
    throw new Error(`${label} must be inside the project root`);
  }
  return resolved;
}

async function rejectSymlinks(root: string, target: string): Promise<void> {
  let current = root;
  for (const segment of relative(root, target).split(/[\\/]/).filter(Boolean)) {
    current = resolve(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new Error(`Visual paths must not contain symlinks: ${current}`);
      }
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

export function canvas(source: PNG, width: number, height: number): PNG {
  if (source.width === width && source.height === height) return source;
  const result = new PNG({ width, height });
  PNG.bitblt(source, result, 0, 0, source.width, source.height, 0, 0);
  return result;
}

function applyMasks(actual: PNG, expected: PNG, masks: z.infer<typeof maskSchema>[]): void {
  for (const mask of masks) {
    const left = Math.max(0, Math.floor(mask.x));
    const top = Math.max(0, Math.floor(mask.y));
    const right = Math.min(actual.width, Math.ceil(mask.x + Math.max(0, mask.width)));
    const bottom = Math.min(actual.height, Math.ceil(mask.y + Math.max(0, mask.height)));
    for (let y = top; y < bottom; y += 1) {
      if (left >= right) continue;
      const offset = (y * actual.width + left) * 4;
      expected.data.copy(actual.data, offset, offset, (y * actual.width + right) * 4);
    }
  }
}

export async function visual(
  options: TargetOptions,
  input: z.input<typeof visualSchema>,
  directory: string,
  update: boolean
): Promise<VisualResult> {
  const spec = visualSchema.parse(input);
  const config = await readTargetConfig(options);
  if (isAbsolute(spec.baseline)) throw new Error('Visual baseline must be relative to the project root');
  const baseline = inside(config.projectRoot, spec.baseline, 'Visual baseline');
  const evidenceDirectory = resolve(config.projectRoot, directory);
  await rejectSymlinks(config.projectRoot, baseline);
  await mkdir(evidenceDirectory, { recursive: true });

  const observation = await observe({ ...options, screenshot: true });
  if (!observation.screenshot) throw new Error('Managed client did not produce a screenshot');
  const actual = resolve(evidenceDirectory, 'actual.png');
  const diff = resolve(evidenceDirectory, 'diff.png');
  if (baseline === actual || baseline === diff) {
    throw new Error('Visual baseline must not overlap evidence files');
  }
  await copyFile(observation.screenshot, actual);

  const actualPng = PNG.sync.read(await readFile(actual));
  if (update) {
    await mkdir(dirname(baseline), { recursive: true });
    await rejectSymlinks(config.projectRoot, baseline);
    await copyFile(actual, baseline);
    const emptyDiff = new PNG({ width: actualPng.width, height: actualPng.height });
    await writeFile(diff, PNG.sync.write(emptyDiff));
    return {
      equal: true, diffPixels: 0, totalPixels: actualPng.width * actualPng.height, diffRatio: 0,
      threshold: spec.threshold ?? 0, maxDiffRatio: spec.maxDiffRatio ?? 0,
      baseline: relative(config.projectRoot, baseline), actual, diff,
      baselineWidth: actualPng.width, baselineHeight: actualPng.height,
      actualWidth: actualPng.width, actualHeight: actualPng.height
    };
  }

  let baselinePng: PNG;
  let baselineSha256: string;
  try {
    const bytes = await readFile(baseline);
    baselinePng = PNG.sync.read(bytes);
    baselineSha256 = createHash('sha256').update(bytes).digest('hex');
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`Visual baseline does not exist: ${relative(config.projectRoot, baseline)}`);
    }
    throw error;
  }
  const width = Math.max(actualPng.width, baselinePng.width);
  const height = Math.max(actualPng.height, baselinePng.height);
  const comparableActual = canvas(actualPng, width, height);
  const comparableBaseline = canvas(baselinePng, width, height);
  applyMasks(comparableActual, comparableBaseline, spec.masks ?? []);
  const diffPng = new PNG({ width, height });
  const threshold = spec.threshold ?? 0;
  const diffPixels = pixelmatch(
    comparableBaseline.data, comparableActual.data, diffPng.data, width, height, { threshold, includeAA: true }
  );
  await writeFile(diff, PNG.sync.write(diffPng));
  const totalPixels = width * height;
  const diffRatio = totalPixels === 0 ? 0 : diffPixels / totalPixels;
  const maxDiffRatio = spec.maxDiffRatio ?? 0;
  const sameDimensions = actualPng.width === baselinePng.width && actualPng.height === baselinePng.height;
  return {
    equal: sameDimensions && diffRatio <= maxDiffRatio,
    diffPixels, totalPixels, diffRatio, threshold, maxDiffRatio,
    baseline: relative(config.projectRoot, baseline), actual, diff,
    baselineSha256,
    baselineWidth: baselinePng.width, baselineHeight: baselinePng.height,
    actualWidth: actualPng.width, actualHeight: actualPng.height
  };
}
