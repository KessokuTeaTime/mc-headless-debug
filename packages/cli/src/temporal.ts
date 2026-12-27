import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { captureBurst, captureTimed } from './burst.js';
import { readTargetConfig, type TargetOptions } from './target.js';

const regionSchema = z.strictObject({
  x: z.int().nonnegative(),
  y: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive(),
});

export const temporalSchema = z.strictObject({
  expect: z.enum(['fade', 'instant']).optional(),
  durationMs: z.int().min(1).max(300_000).optional(),
  frames: z.int().min(2).max(32).default(8),
  key: z.int().min(0).max(348).default(290),
  region: regionSchema.optional(),
  noiseThreshold: z.number().min(0).max(1).default(0.04),
  minChangeDistance: z.number().min(0).max(1).default(0.02),
  minChangedRatio: z.number().min(0).max(1).default(0.005),
  returnThreshold: z.number().min(0).max(1).default(0.05),
  intermediateThreshold: z.number().min(0).max(0.49).default(0.015),
  monotonicTolerance: z.number().min(0).max(1).default(0.08),
});

const sampleSchema = z.strictObject({
  frame: z.int(),
  tick: z.int(),
  screenshot: z.string().min(1),
});
const captureSchema = z.object({
  manifest: z.string().optional(),
  samples: z.array(sampleSchema).min(2),
});

type TemporalSpec = z.output<typeof temporalSchema>;
type Region = z.output<typeof regionSchema>;
type Sample = z.output<typeof sampleSchema>;
type Capture = z.output<typeof captureSchema>;

export interface TemporalFrameMetric {
  frame: number;
  tick: number;
  progress: number;
  distanceFromInitial: number;
  distanceFromToggled: number;
}

export interface TemporalMetrics {
  width: number;
  height: number;
  region: Region;
  regionPixels: number;
  signalPixels: number;
  changedPixelRatio: number;
  changeDistance: number;
  firstEndpointDistance: number;
  returnDistance: number;
  firstMaxRegression: number;
  secondMaxRegression: number;
  firstIntermediateFrames: number;
  secondIntermediateFrames: number;
  first: TemporalFrameMetric[];
  second: TemporalFrameMetric[];
}

export interface TemporalAnalysis {
  equal: boolean;
  reasons: string[];
  metrics: TemporalMetrics;
  report: string;
  strip: string;
}

const unitDistance = (sumSquares: number, pixels: number) =>
  pixels === 0 ? 0 : Math.sqrt(sumSquares / (pixels * 3)) / 255;

function defaultRegion(width: number, height: number): Region {
  const x = Math.floor(width * 0.2);
  const y = Math.floor(height * 0.68);
  return { x, y, width: width - x * 2, height: height - y };
}

function checkedRegion(region: Region | undefined, width: number, height: number): Region {
  const selected = region ?? defaultRegion(width, height);
  if (selected.x + selected.width > width || selected.y + selected.height > height) {
    throw new Error(
      `Temporal region ${selected.x},${selected.y} ${selected.width}x${selected.height} exceeds ${width}x${height}`,
    );
  }
  return selected;
}

function crop(source: PNG, region: Region): PNG {
  const cropped = new PNG({ width: region.width, height: region.height });
  PNG.bitblt(source, cropped, region.x, region.y, region.width, region.height, 0, 0);
  return cropped;
}

async function readCropped(sample: Sample, width: number, height: number, region: Region): Promise<PNG> {
  const decoded = PNG.sync.read(await readFile(sample.screenshot));
  if (decoded.width !== width || decoded.height !== height) {
    throw new Error(
      `Temporal frames must have one size; frame ${sample.frame} is ${decoded.width}x${decoded.height}, expected ${width}x${height}`,
    );
  }
  return crop(decoded, region);
}

async function readInitial(sample: Sample, selectedRegion: Region | undefined) {
  const decoded = PNG.sync.read(await readFile(sample.screenshot));
  const { width, height } = decoded;
  const region = checkedRegion(selectedRegion, width, height);
  return { width, height, region, image: crop(decoded, region) };
}

function skippedFrames(label: string, samples: Sample[], reasons: string[]): void {
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1]!.frame;
    const current = samples[index]!.frame;
    if (current !== previous + 1) {
      reasons.push(`${label} burst skips render frame ${previous} to ${current}`);
    }
  }
}

function regression(values: number[], increasing: boolean): number {
  let largest = 0;
  for (let index = 1; index < values.length; index += 1) {
    const change = increasing ? values[index - 1]! - values[index]! : values[index]! - values[index - 1]!;
    largest = Math.max(largest, change);
  }
  return largest;
}

function rounded(value: number): string {
  return value.toFixed(4);
}

interface Strip {
  image: PNG;
  scale: number;
  tileWidth: number;
  tileHeight: number;
}

function createStrip(columns: number, region: Region): Strip {
  const scale = Math.min(1, 256 / region.width, 256 / region.height);
  const tileWidth = Math.max(1, Math.round(region.width * scale));
  const tileHeight = Math.max(1, Math.round(region.height * scale));
  return {
    image: new PNG({ width: columns * tileWidth, height: tileHeight * 2 }),
    scale,
    tileWidth,
    tileHeight,
  };
}

function addToStrip(strip: Strip, image: PNG, row: number, column: number, region: Region): void {
  for (let y = 0; y < strip.tileHeight; y += 1) {
    const sourceY = Math.min(region.height - 1, Math.floor(y / strip.scale));
    for (let x = 0; x < strip.tileWidth; x += 1) {
      const sourceX = Math.min(region.width - 1, Math.floor(x / strip.scale));
      const source = (sourceY * image.width + sourceX) * 4;
      const target = ((row * strip.tileHeight + y) * strip.image.width + column * strip.tileWidth + x) * 4;
      strip.image.data[target] = image.data[source]!;
      strip.image.data[target + 1] = image.data[source + 1]!;
      strip.image.data[target + 2] = image.data[source + 2]!;
      strip.image.data[target + 3] = image.data[source + 3]!;
    }
  }
}

/** Analyze two opposite transitions without contacting a running client. */
export async function analyzeTransition(
  firstInput: { manifest?: string; samples: Sample[] },
  secondInput: { manifest?: string; samples: Sample[] },
  input: z.input<typeof temporalSchema>,
  directory: string,
): Promise<TemporalAnalysis> {
  const spec = temporalSchema.parse(input);
  const firstCapture = captureSchema.parse(firstInput);
  const secondCapture = captureSchema.parse(secondInput);
  const start = await readInitial(firstCapture.samples[0]!, spec.region);
  const { width, height, region, image: initial } = start;
  const toggled = await readCropped(secondCapture.samples[0]!, width, height, region);
  const regionPixels = region.width * region.height;
  const signal: number[] = [];
  let regionChangeSquares = 0;
  let projectionDenominator = 0;
  const minimumPixelDistance = spec.noiseThreshold * 255 * Math.sqrt(3);

  for (let y = 0; y < region.height; y += 1) {
    for (let x = 0; x < region.width; x += 1) {
      const offset = (y * region.width + x) * 4;
      let squares = 0;
      for (let channel = 0; channel < 3; channel += 1) {
        const difference = toggled.data[offset + channel]! - initial.data[offset + channel]!;
        squares += difference * difference;
      }
      regionChangeSquares += squares;
      if (Math.sqrt(squares) >= minimumPixelDistance) {
        signal.push(offset);
        projectionDenominator += squares;
      }
    }
  }

  const distance = (image: PNG, reference: PNG, offsets: number[]) => {
    let squares = 0;
    for (const offset of offsets) {
      for (let channel = 0; channel < 3; channel += 1) {
        const difference = image.data[offset + channel]! - reference.data[offset + channel]!;
        squares += difference * difference;
      }
    }
    return unitDistance(squares, offsets.length);
  };
  const progress = (image: PNG) => {
    if (projectionDenominator === 0) return 0;
    let numerator = 0;
    for (const offset of signal) {
      for (let channel = 0; channel < 3; channel += 1) {
        numerator +=
          (image.data[offset + channel]! - initial.data[offset + channel]!) *
          (toggled.data[offset + channel]! - initial.data[offset + channel]!);
      }
    }
    return numerator / projectionDenominator;
  };
  const stripImage = createStrip(Math.max(firstCapture.samples.length, secondCapture.samples.length), region);
  const frameMetrics = async (
    capture: Capture,
    row: number,
    firstImage: PNG,
  ): Promise<TemporalFrameMetric[]> => {
    const metrics: TemporalFrameMetric[] = [];
    for (const [index, sample] of capture.samples.entries()) {
      const image = index === 0 ? firstImage : await readCropped(sample, width, height, region);
      addToStrip(stripImage, image, row, index, region);
      metrics.push({
        frame: sample.frame,
        tick: sample.tick,
        progress: progress(image),
        distanceFromInitial: distance(image, initial, signal),
        distanceFromToggled: distance(image, toggled, signal),
      });
    }
    return metrics;
  };

  const firstMetrics = await frameMetrics(firstCapture, 0, initial);
  const secondMetrics = await frameMetrics(secondCapture, 1, toggled);
  const firstProgress = firstMetrics.map((frame) => frame.progress);
  const secondProgress = secondMetrics.map((frame) => frame.progress);
  // Count only samples strictly between the observed endpoints. Background drift
  // can offset the final frame from its reference without creating a transition.
  function intermediateFrames(values: number[]) {
    const start = values[0]!,
      end = values.at(-1)!;
    const low = Math.min(start, end) + spec.intermediateThreshold;
    const high = Math.max(start, end) - spec.intermediateThreshold;
    let count = 0;
    for (let i = 1; i < values.length - 1; i++) if (values[i]! > low && values[i]! < high) count++;
    return count;
  }
  const firstIntermediateFrames = intermediateFrames(firstProgress);
  const secondIntermediateFrames = intermediateFrames(secondProgress);
  const firstMaxRegression = regression(firstProgress, true);
  const secondMaxRegression = regression(secondProgress, false);
  const changeDistance = unitDistance(regionChangeSquares, regionPixels);
  const changedPixelRatio = signal.length / regionPixels;
  const firstEndpointDistance = firstMetrics.at(-1)!.distanceFromToggled;
  const returnDistance = secondMetrics.at(-1)!.distanceFromInitial;
  const reasons: string[] = [];

  if (firstCapture.samples.length !== spec.frames + 1) {
    reasons.push(
      `First burst has ${firstCapture.samples.length - 1} transition frames, expected ${spec.frames}`,
    );
  }
  if (secondCapture.samples.length !== spec.frames + 1) {
    reasons.push(
      `Second burst has ${secondCapture.samples.length - 1} transition frames, expected ${spec.frames}`,
    );
  }
  skippedFrames('First', firstCapture.samples, reasons);
  skippedFrames('Second', secondCapture.samples, reasons);
  if (changeDistance < spec.minChangeDistance) {
    reasons.push(
      `Visual change distance ${rounded(changeDistance)} is below ${rounded(spec.minChangeDistance)}`,
    );
  }
  if (changedPixelRatio < spec.minChangedRatio) {
    reasons.push(
      `Changed pixel ratio ${rounded(changedPixelRatio)} is below ${rounded(spec.minChangedRatio)}`,
    );
  }
  if (firstEndpointDistance > spec.returnThreshold) {
    reasons.push(
      `First transition did not settle at the toggled state (${rounded(firstEndpointDistance)} > ${rounded(spec.returnThreshold)})`,
    );
  }
  if (returnDistance > spec.returnThreshold) {
    reasons.push(
      `Second transition did not restore the initial state (${rounded(returnDistance)} > ${rounded(spec.returnThreshold)})`,
    );
  }
  if (spec.expect === 'instant') {
    if (firstIntermediateFrames) reasons.push('First transition unexpectedly has intermediate frames');
    if (secondIntermediateFrames) reasons.push('Second transition unexpectedly has intermediate frames');
  } else {
    if (firstIntermediateFrames === 0) reasons.push('First transition has no intermediate frame');
    if (secondIntermediateFrames === 0) reasons.push('Second transition has no intermediate frame');
  }
  if (firstMaxRegression > spec.monotonicTolerance) {
    reasons.push(
      `First transition regresses by ${rounded(firstMaxRegression)} (maximum ${rounded(spec.monotonicTolerance)})`,
    );
  }
  if (secondMaxRegression > spec.monotonicTolerance) {
    reasons.push(
      `Second transition regresses by ${rounded(secondMaxRegression)} (maximum ${rounded(spec.monotonicTolerance)})`,
    );
  }

  const metrics: TemporalMetrics = {
    width,
    height,
    region,
    regionPixels,
    signalPixels: signal.length,
    changedPixelRatio,
    changeDistance,
    firstEndpointDistance,
    returnDistance,
    firstMaxRegression,
    secondMaxRegression,
    firstIntermediateFrames,
    secondIntermediateFrames,
    first: firstMetrics,
    second: secondMetrics,
  };
  const evidenceDirectory = resolve(directory);
  const report = resolve(evidenceDirectory, 'temporal.json');
  const strip = resolve(evidenceDirectory, 'temporal.png');
  await mkdir(evidenceDirectory, { recursive: true });
  await Promise.all([
    writeFile(strip, PNG.sync.write(stripImage.image)),
    writeFile(
      report,
      JSON.stringify(
        {
          equal: reasons.length === 0,
          reasons,
          thresholds: spec,
          metrics,
          captures: {
            first: firstCapture.manifest,
            second: secondCapture.manifest,
          },
        },
        null,
        2,
      ) + '\n',
    ),
  ]);
  return { equal: reasons.length === 0, reasons, metrics, report, strip };
}

export async function temporal(
  options: TargetOptions,
  input: z.input<typeof temporalSchema>,
  directory: string,
) {
  const spec = temporalSchema.parse(input);
  const config: ProjectConfig = await readTargetConfig(options);
  const evidenceDirectory = resolve(config.projectRoot, directory);
  if (spec.durationMs !== undefined) {
    const { durationMs, frames, key } = spec;
    if (durationMs < frames) throw new Error('durationMs must allow at least 1 ms per interval');
    const schedule = Array.from({ length: frames * 2 + 1 }, (_, i) => ({
      atMs: Math.round((i * durationMs) / frames),
      ...(i === 0 || i === frames ? { key } : {}),
    }));
    const { manifest, samples } = await captureTimed(options, schedule, evidenceDirectory);
    const framesOnly = samples.map(({ frame, tick, screenshot }) => ({ frame, tick, screenshot }));
    const analysis = await analyzeTransition(
      { manifest, samples: framesOnly.slice(0, frames + 1) },
      { manifest, samples: framesOnly.slice(frames) },
      spec,
      evidenceDirectory,
    );
    return { ...analysis, firstManifest: manifest, secondManifest: manifest };
  }
  const captureInput = { frames: spec.frames, key: spec.key };
  const first = await captureBurst(options, captureInput);
  const second = await captureBurst(options, captureInput);
  const analysis = await analyzeTransition(first, second, spec, evidenceDirectory);
  return {
    ...analysis,
    firstManifest: first.manifest,
    secondManifest: second.manifest,
  };
}
