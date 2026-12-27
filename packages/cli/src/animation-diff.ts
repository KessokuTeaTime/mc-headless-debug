import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { z } from 'zod';
import type { Region, TimedCapture, TimedSample } from './animation-types.js';

const regionSchema = z.strictObject({
  x: z.int().nonnegative(),
  y: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive(),
});

export const animationDiffSchema = z.strictObject({
  region: regionSchema.optional(),
  threshold: z.number().min(0).max(1).optional(),
  maxDiffRatio: z.number().min(0).max(1).optional(),
});

const timedSampleSchema = z.strictObject({
  atMs: z.int().nonnegative(),
  frame: z.int().nonnegative(),
  tick: z.int().nonnegative(),
  screenshot: z.string().min(1),
  key: z.int().min(0).max(348).optional(),
});

const timedCaptureManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  adapter: z.string().min(1),
  samples: z.array(timedSampleSchema).min(1),
});

export type AnimationDiffInput = z.input<typeof animationDiffSchema>;

export interface AnimationDiffPoint {
  atMs: number;
  key?: number | undefined;
  first: {
    frame: number;
    tick: number;
    screenshot: string;
    width: number;
    height: number;
  };
  second: {
    frame: number;
    tick: number;
    screenshot: string;
    width: number;
    height: number;
  };
  diff: string;
  equal: boolean;
  reasons: string[];
  diffPixels: number;
  totalPixels: number;
  diffRatio: number;
}

export interface AnimationDiffResult {
  equal: boolean;
  reasons: string[];
  report: string;
  first: { adapter: string; manifest: string };
  second: { adapter: string; manifest: string };
  threshold: number;
  maxDiffRatio: number;
  region?: Region | undefined;
  points: AnimationDiffPoint[];
  failingTimepoints: number[];
}

type StoredAnimationDiff = Omit<AnimationDiffResult, 'report'> & { schemaVersion: 1 };

/** Read and validate a timed-capture manifest, resolving its screenshot paths. */
export async function readTimedCapture(file: string): Promise<TimedCapture> {
  const manifest = resolve(file);
  let source: string;
  try {
    source = await readFile(manifest, 'utf8');
  } catch (error) {
    throw new Error(`Unable to read timed capture manifest ${manifest}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON in timed capture manifest ${manifest}`, { cause: error });
  }

  let value: z.output<typeof timedCaptureManifestSchema>;
  try {
    value = timedCaptureManifestSchema.parse(parsed);
  } catch (error) {
    throw new Error(`Invalid timed capture manifest ${manifest}`, { cause: error });
  }

  if (value.samples[0]?.atMs !== 0) {
    throw new Error(`Timed capture must start at 0ms: ${manifest}`);
  }
  for (let index = 1; index < value.samples.length; index += 1) {
    const previous = value.samples[index - 1];
    const current = value.samples[index];
    if (!previous || !current || current.atMs <= previous.atMs) {
      throw new Error(`Timed capture times must be strictly increasing and unique: ${manifest}`);
    }
  }

  const base = dirname(manifest);
  return {
    adapter: value.adapter,
    manifest,
    samples: value.samples.map((sample): TimedSample => ({
      ...sample,
      screenshot: isAbsolute(sample.screenshot)
        ? resolve(sample.screenshot)
        : resolve(base, sample.screenshot),
    })),
  };
}

function schedules(first: TimedCapture, second: TimedCapture): { reasons: string[]; times: number[] } {
  const reasons: string[] = [];
  const times = new Set<number>();
  if (first.samples.length !== second.samples.length) {
    reasons.push(
      `Capture schedules have different lengths (${first.samples.length} and ${second.samples.length})`,
    );
  }
  const length = Math.max(first.samples.length, second.samples.length);
  for (let index = 0; index < length; index += 1) {
    const a = first.samples[index];
    const b = second.samples[index];
    if (!a || !b) {
      const sample = a ?? b;
      if (sample) times.add(sample.atMs);
      continue;
    }
    if (a.atMs !== b.atMs) {
      reasons.push(`Capture schedules differ at index ${index} (${a.atMs}ms and ${b.atMs}ms)`);
      times.add(a.atMs);
      times.add(b.atMs);
      continue;
    }
    if (a.key !== b.key) {
      const firstKey = a.key === undefined ? 'none' : String(a.key);
      const secondKey = b.key === undefined ? 'none' : String(b.key);
      reasons.push(`Key taps differ at ${a.atMs}ms (${firstKey} and ${secondKey})`);
      times.add(a.atMs);
    }
  }
  return { reasons, times: [...times].sort((a, b) => a - b) };
}

async function readPng(sample: TimedSample, capture: string): Promise<PNG> {
  let bytes: Buffer;
  try {
    bytes = await readFile(sample.screenshot);
  } catch (error) {
    throw new Error(`Unable to read ${capture} screenshot at ${sample.atMs}ms: ${sample.screenshot}`, {
      cause: error,
    });
  }
  try {
    return PNG.sync.read(bytes);
  } catch (error) {
    throw new Error(`Invalid PNG for ${capture} capture at ${sample.atMs}ms: ${sample.screenshot}`, {
      cause: error,
    });
  }
}

function canvas(source: PNG, width: number, height: number): PNG {
  if (source.width === width && source.height === height) return source;
  const result = new PNG({ width, height });
  PNG.bitblt(source, result, 0, 0, source.width, source.height, 0, 0);
  return result;
}

function crop(source: PNG, region: Region): PNG {
  const result = new PNG({ width: region.width, height: region.height });
  const width = Math.min(region.width, Math.max(0, source.width - region.x));
  const height = Math.min(region.height, Math.max(0, source.height - region.y));
  if (width > 0 && height > 0) {
    PNG.bitblt(source, result, region.x, region.y, width, height, 0, 0);
  }
  return result;
}

function contains(image: PNG, region: Region): boolean {
  return region.x + region.width <= image.width && region.y + region.height <= image.height;
}

function storedResult(
  first: TimedCapture,
  second: TimedCapture,
  threshold: number,
  maxDiffRatio: number,
  region: Region | undefined,
  reasons: string[],
  points: AnimationDiffPoint[],
  failingTimepoints: number[],
): StoredAnimationDiff {
  return {
    schemaVersion: 1,
    equal: reasons.length === 0,
    reasons,
    first: { adapter: first.adapter, manifest: first.manifest },
    second: { adapter: second.adapter, manifest: second.manifest },
    threshold,
    maxDiffRatio,
    ...(region ? { region } : {}),
    points,
    failingTimepoints,
  };
}

/** Compare two captures at their complete virtual-time schedule and persist diff evidence. */
export async function compareAnimations(
  firstFile: string,
  secondFile: string,
  input: AnimationDiffInput,
  directory: string,
): Promise<AnimationDiffResult> {
  const spec = animationDiffSchema.parse(input);
  const [first, second] = await Promise.all([readTimedCapture(firstFile), readTimedCapture(secondFile)]);
  const output = resolve(directory);
  const report = join(output, 'comparison.json');
  if (report === first.manifest || report === second.manifest) {
    throw new Error('Animation comparison report must not overlap an input manifest');
  }
  await mkdir(output, { recursive: true });

  const threshold = spec.threshold ?? 0;
  const maxDiffRatio = spec.maxDiffRatio ?? 0;
  const schedule = schedules(first, second);
  if (schedule.reasons.length > 0) {
    const stored = storedResult(
      first,
      second,
      threshold,
      maxDiffRatio,
      spec.region,
      schedule.reasons,
      [],
      schedule.times,
    );
    await writeFile(report, `${JSON.stringify(stored)}\n`);
    return { ...stored, report };
  }

  const screenshotPaths = new Set([
    ...first.samples.map((sample) => sample.screenshot),
    ...second.samples.map((sample) => sample.screenshot),
  ]);
  for (const sample of first.samples) {
    const diff = join(output, `diff-${sample.atMs}.png`);
    if (screenshotPaths.has(diff)) {
      throw new Error(`Animation diff output overlaps a screenshot: ${diff}`);
    }
  }

  const reasons: string[] = [];
  const points: AnimationDiffPoint[] = [];
  let firstDimensions: { width: number; height: number } | undefined;
  let secondDimensions: { width: number; height: number } | undefined;

  for (let index = 0; index < first.samples.length; index += 1) {
    const firstSample = first.samples[index];
    const secondSample = second.samples[index];
    if (!firstSample || !secondSample) throw new Error('Capture schedule changed during comparison');
    const [firstPng, secondPng] = await Promise.all([
      readPng(firstSample, 'first'),
      readPng(secondSample, 'second'),
    ]);
    firstDimensions ??= { width: firstPng.width, height: firstPng.height };
    secondDimensions ??= { width: secondPng.width, height: secondPng.height };

    const pointReasons: string[] = [];
    if (firstPng.width !== firstDimensions.width || firstPng.height !== firstDimensions.height) {
      pointReasons.push(
        `First capture dimensions changed from ${firstDimensions.width}x${firstDimensions.height} to ${firstPng.width}x${firstPng.height}`,
      );
    }
    if (secondPng.width !== secondDimensions.width || secondPng.height !== secondDimensions.height) {
      pointReasons.push(
        `Second capture dimensions changed from ${secondDimensions.width}x${secondDimensions.height} to ${secondPng.width}x${secondPng.height}`,
      );
    }
    if (firstPng.width !== secondPng.width || firstPng.height !== secondPng.height) {
      pointReasons.push(
        `Screenshot dimensions differ (${firstPng.width}x${firstPng.height} and ${secondPng.width}x${secondPng.height})`,
      );
    }

    let comparableFirst: PNG;
    let comparableSecond: PNG;
    let width: number;
    let height: number;
    if (spec.region) {
      if (!contains(firstPng, spec.region)) {
        pointReasons.push(`Region is outside the first screenshot (${firstPng.width}x${firstPng.height})`);
      }
      if (!contains(secondPng, spec.region)) {
        pointReasons.push(`Region is outside the second screenshot (${secondPng.width}x${secondPng.height})`);
      }
      width = Math.min(spec.region.width, Math.max(firstPng.width, secondPng.width));
      height = Math.min(spec.region.height, Math.max(firstPng.height, secondPng.height));
      const region = { ...spec.region, width, height };
      comparableFirst = crop(firstPng, region);
      comparableSecond = crop(secondPng, region);
    } else {
      width = Math.max(firstPng.width, secondPng.width);
      height = Math.max(firstPng.height, secondPng.height);
      comparableFirst = canvas(firstPng, width, height);
      comparableSecond = canvas(secondPng, width, height);
    }

    const diffPng = new PNG({ width, height });
    const diffPixels = pixelmatch(comparableFirst.data, comparableSecond.data, diffPng.data, width, height, {
      threshold,
      includeAA: true,
    });
    const totalPixels = width * height;
    const diffRatio = diffPixels / totalPixels;
    if (diffRatio > maxDiffRatio) {
      pointReasons.push(`Diff ratio ${diffRatio} exceeds maximum ${maxDiffRatio}`);
    }
    const diff = join(output, `diff-${firstSample.atMs}.png`);
    await writeFile(diff, PNG.sync.write(diffPng));

    const point: AnimationDiffPoint = {
      atMs: firstSample.atMs,
      ...(firstSample.key === undefined ? {} : { key: firstSample.key }),
      first: {
        frame: firstSample.frame,
        tick: firstSample.tick,
        screenshot: firstSample.screenshot,
        width: firstPng.width,
        height: firstPng.height,
      },
      second: {
        frame: secondSample.frame,
        tick: secondSample.tick,
        screenshot: secondSample.screenshot,
        width: secondPng.width,
        height: secondPng.height,
      },
      diff,
      equal: pointReasons.length === 0,
      reasons: pointReasons,
      diffPixels,
      totalPixels,
      diffRatio,
    };
    points.push(point);
    for (const reason of pointReasons) reasons.push(`${firstSample.atMs}ms: ${reason}`);
  }

  const failingTimepoints = points.filter((point) => !point.equal).map((point) => point.atMs);
  const stored = storedResult(
    first,
    second,
    threshold,
    maxDiffRatio,
    spec.region,
    reasons,
    points,
    failingTimepoints,
  );
  await writeFile(report, `${JSON.stringify(stored)}\n`);
  return { ...stored, report };
}
