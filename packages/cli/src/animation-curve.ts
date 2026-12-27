import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { detectHud } from './hud-vision.js';
import type { Region, TimedCapture, TimedSample } from './animation-types.js';

const regionSchema = z.strictObject({
  x: z.int().nonnegative(),
  y: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive(),
});

const searchSchema = z
  .strictObject({ min: z.int().min(-512).max(512), max: z.int().min(-512).max(512) })
  .superRefine((search, context) => {
    if (search.min > search.max)
      context.addIssue({ code: 'custom', message: 'search.min must not exceed search.max' });
    if (search.max - search.min > 512)
      context.addIssue({ code: 'custom', message: 'search range may span at most 512 pixels' });
  });

const expectedSampleSchema = z
  .strictObject({
    atMs: z.int().nonnegative(),
    opacity: z.number().min(0).max(1).optional(),
    shift: z.number().min(-512).max(512).optional(),
  })
  .superRefine((sample, context) => {
    if (sample.opacity === undefined && sample.shift === undefined) {
      context.addIssue({ code: 'custom', message: 'an expected sample needs opacity, shift, or both' });
    }
  });

const easingSchema = z.strictObject({
  showMs: z.number().positive().max(60_000),
  hideMs: z.number().positive().max(60_000),
  hiddenShift: z.number().min(-512).max(512),
  initialVisible: z.boolean().default(true),
  /** When omitted, every key recorded in the capture toggles visibility. */
  toggleKeys: z.array(z.int().min(0).max(348)).max(32).optional(),
});

/** Input for image-based opacity and one-axis displacement analysis. */
export const curveSchema = z
  .strictObject({
    axis: z.enum(['horizontal', 'vertical']),
    search: searchSchema,
    region: regionSchema.optional(),
    expected: z.array(expectedSampleSchema).min(1).max(256).optional(),
    easing: easingSchema.optional(),
    background: z.string().min(1).optional(),
    referenceSample: z.int().nonnegative().optional(),
    opacityTolerance: z.number().min(0).max(1).default(0.06),
    shiftTolerance: z.number().min(0).max(32).default(1.25),
    minSignal: z.number().min(0).max(1).default(0.025),
    minSignalPixels: z.int().min(1).max(100_000).default(12),
    maxMatchError: z.number().min(0).max(2).default(0.35),
  })
  .superRefine((spec, context) => {
    if ((spec.expected === undefined) === (spec.easing === undefined)) {
      context.addIssue({ code: 'custom', message: 'provide exactly one of expected or easing' });
    }
    if (spec.background !== undefined && spec.referenceSample !== undefined) {
      context.addIssue({ code: 'custom', message: 'background and referenceSample are mutually exclusive' });
    }
    if (spec.expected) {
      for (let index = 1; index < spec.expected.length; index += 1) {
        if (spec.expected[index]!.atMs <= spec.expected[index - 1]!.atMs) {
          context.addIssue({ code: 'custom', message: 'expected times must be strictly increasing' });
          break;
        }
      }
    }
  });

type CurveSpec = z.output<typeof curveSchema>;
type ExpectedPoint = z.output<typeof expectedSampleSchema>;

const captureSchema = z.strictObject({
  adapter: z.string().min(1),
  manifest: z.string().min(1),
  samples: z
    .array(
      z.strictObject({
        atMs: z.int().nonnegative(),
        frame: z.int(),
        tick: z.int(),
        screenshot: z.string().min(1),
        key: z.int().min(0).max(348).optional(),
      }),
    )
    .min(2)
    .max(256),
});

export interface CurveSampleMetric {
  atMs: number;
  frame: number;
  tick: number;
  expectedOpacity?: number;
  observedOpacity: number;
  opacityError?: number;
  expectedShift?: number;
  observedShift: number | null;
  shiftError?: number;
  matchError: number;
  matchConfidence: number;
  clippedSignalRatio: number;
  visibleSignalRatio: number;
  framebufferClipped: boolean;
  measurableShift: boolean;
}

export interface CurveMetrics {
  width: number;
  height: number;
  region: Region;
  axis: 'horizontal' | 'vertical';
  search: { min: number; max: number };
  signalPixels: number;
  matchedSignalPixels: number;
  templateSample: number;
  opacityAnchor: number;
  shiftAnchor: number;
  background: string;
  maxOpacityError: number;
  maxShiftError: number;
  samples: CurveSampleMetric[];
}

export interface CurveAnalysis {
  equal: boolean;
  reasons: string[];
  report: string;
  strip: string;
  metrics: CurveMetrics;
}

interface SignalPixel {
  x: number;
  y: number;
  foreground: [number, number, number];
  strength: number;
}

interface Match {
  opacity: number;
  absoluteShift: number | null;
  matchedShift: number;
  error: number;
  confidence: number;
  clipped: number;
  measurable: boolean;
}

const MAX_MATCH_PIXELS = 8_192;
const MIN_MEASURABLE_OPACITY = 0.025;
const MIN_VISIBLE_SIGNAL_RATIO = 0.04;

function checkedCapture(input: TimedCapture): TimedCapture {
  const capture = captureSchema.parse(input) as TimedCapture;
  if (capture.samples[0]!.atMs !== 0) throw new Error('Timed capture must start at 0ms');
  for (let index = 1; index < capture.samples.length; index += 1) {
    if (capture.samples[index]!.atMs <= capture.samples[index - 1]!.atMs) {
      throw new Error('Timed capture sample times must be strictly increasing');
    }
  }
  return capture;
}

function generatedExpected(
  samples: readonly TimedSample[],
  easing: NonNullable<CurveSpec['easing']>,
): ExpectedPoint[] {
  let visibility = easing.initialVisible ? 1 : 0;
  let targetVisible = easing.initialVisible;
  let previousMs = samples[0]!.atMs;
  const expected: ExpectedPoint[] = [];
  for (const sample of samples) {
    const elapsed = sample.atMs - previousMs;
    if (elapsed > 0) {
      const duration = targetVisible ? easing.showMs : easing.hideMs;
      visibility = Math.max(0, Math.min(1, visibility + (targetVisible ? 1 : -1) * (elapsed / duration)));
    }
    const opacity = 0.5 - 0.5 * Math.cos(Math.PI * visibility);
    expected.push({ atMs: sample.atMs, opacity, shift: easing.hiddenShift * (1 - opacity) });
    if (
      sample.key !== undefined &&
      (easing.toggleKeys === undefined || easing.toggleKeys.includes(sample.key))
    ) {
      targetVisible = !targetVisible;
    }
    previousMs = sample.atMs;
  }
  return expected;
}

function expectedByTime(samples: readonly TimedSample[], spec: CurveSpec): Map<number, ExpectedPoint> {
  const points = spec.easing ? generatedExpected(samples, spec.easing) : spec.expected!;
  const sampleTimes = new Set(samples.map((sample) => sample.atMs));
  for (const point of points) {
    if (!sampleTimes.has(point.atMs))
      throw new Error(`Expected curve time ${point.atMs}ms has no captured sample`);
  }
  return new Map(points.map((point) => [point.atMs, point]));
}

function crop(image: PNG, region: Region): PNG {
  const result = new PNG({ width: region.width, height: region.height });
  PNG.bitblt(image, result, region.x, region.y, region.width, region.height, 0, 0);
  return result;
}

function validateRegion(region: Region, width: number, height: number): Region {
  if (region.x + region.width > width || region.y + region.height > height) {
    throw new Error(
      `Curve region ${region.x},${region.y} ${region.width}x${region.height} exceeds ${width}x${height}`,
    );
  }
  return region;
}

function inferredRegion(image: PNG, spec: CurveSpec): Region {
  const hotbar = detectHud(image).hotbar;
  if (!hotbar) throw new Error('Could not infer a hotbar; provide an explicit curve region');
  const before = Math.min(0, spec.search.min);
  const after = Math.max(0, spec.search.max);
  const region =
    spec.axis === 'horizontal'
      ? { x: hotbar.x + before, y: hotbar.y, width: hotbar.width + after - before, height: hotbar.height }
      : { x: hotbar.x, y: hotbar.y + before, width: hotbar.width, height: hotbar.height + after - before };
  const left = Math.max(0, region.x);
  const top = Math.max(0, region.y);
  const right = Math.min(image.width, region.x + region.width);
  const bottom = Math.min(image.height, region.y + region.height);
  if (right <= left || bottom <= top)
    throw new Error('Inferred hotbar curve region is outside the framebuffer');
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function differenceEnergy(image: PNG, background: PNG): number {
  let energy = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      const difference = image.data[offset + channel]! - background.data[offset + channel]!;
      energy += difference * difference;
    }
  }
  return energy;
}

function buildSignal(template: PNG, background: PNG, opacityAnchor: number, threshold: number) {
  const signal: SignalPixel[] = [];
  const minimumStrength = threshold * 255 * Math.sqrt(3);
  for (let y = 0; y < template.height; y += 1) {
    for (let x = 0; x < template.width; x += 1) {
      const offset = (y * template.width + x) * 4;
      const foreground: [number, number, number] = [0, 0, 0];
      let strengthSquared = 0;
      for (let channel = 0; channel < 3; channel += 1) {
        const backgroundChannel = background.data[offset + channel]!;
        const value =
          backgroundChannel + (template.data[offset + channel]! - backgroundChannel) / opacityAnchor;
        foreground[channel] = value;
        const difference = value - backgroundChannel;
        strengthSquared += difference * difference;
      }
      const strength = Math.sqrt(strengthSquared);
      if (strength >= minimumStrength) signal.push({ x, y, foreground, strength });
    }
  }
  if (signal.length <= MAX_MATCH_PIXELS) return { all: signal, matched: signal };
  const matched: SignalPixel[] = [];
  for (let index = 0; index < MAX_MATCH_PIXELS; index += 1) {
    matched.push(signal[Math.floor((index * signal.length) / MAX_MATCH_PIXELS)]!);
  }
  return { all: signal, matched };
}

function matchSample(
  image: PNG,
  background: PNG,
  signal: readonly SignalPixel[],
  spec: CurveSpec,
  shiftAnchor: number,
): Match {
  const firstRelative = Math.ceil(spec.search.min - shiftAnchor);
  const lastRelative = Math.floor(spec.search.max - shiftAnchor);
  const candidates: {
    relative: number;
    opacity: number;
    error: number;
    selectionError: number;
    clipped: number;
  }[] = [];
  let totalStrength = 0;
  for (const pixel of signal) totalStrength += pixel.strength;

  for (let relative = firstRelative; relative <= lastRelative; relative += 1) {
    let numerator = 0;
    let denominator = 0;
    let currentSquares = 0;
    let clippedStrength = 0;
    for (const pixel of signal) {
      const x = pixel.x + (spec.axis === 'horizontal' ? relative : 0);
      const y = pixel.y + (spec.axis === 'vertical' ? relative : 0);
      if (x < 0 || y < 0 || x >= image.width || y >= image.height) {
        clippedStrength += pixel.strength;
        continue;
      }
      const source = (y * image.width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const current = image.data[source + channel]! - background.data[source + channel]!;
        const basis = pixel.foreground[channel]! - background.data[source + channel]!;
        numerator += current * basis;
        denominator += basis * basis;
        currentSquares += current * current;
      }
    }
    const opacity = denominator === 0 ? 0 : Math.max(0, numerator / denominator);
    const residual = Math.max(0, currentSquares - 2 * opacity * numerator + opacity * opacity * denominator);
    const error = denominator === 0 ? Number.POSITIVE_INFINITY : Math.sqrt(residual / denominator);
    const correlationSquared =
      denominator === 0 || currentSquares === 0 || numerator <= 0
        ? 0
        : Math.max(0, Math.min(1, (numerator * numerator) / (denominator * currentSquares)));
    const selectionError = Math.sqrt(1 - correlationSquared);
    candidates.push({
      relative,
      opacity,
      error,
      selectionError,
      clipped: totalStrength === 0 ? 1 : clippedStrength / totalStrength,
    });
  }
  candidates.sort(
    (left, right) =>
      left.selectionError - right.selectionError || left.clipped - right.clipped || left.error - right.error,
  );
  const best = candidates[0];
  if (!best) throw new Error('Curve search range contains no integer displacement');
  const second = candidates[1];
  const visibleSignalRatio = 1 - best.clipped;
  const measurable = best.opacity >= MIN_MEASURABLE_OPACITY && visibleSignalRatio >= MIN_VISIBLE_SIGNAL_RATIO;
  return {
    opacity: best.opacity,
    absoluteShift: measurable ? shiftAnchor + best.relative : null,
    matchedShift: shiftAnchor + best.relative,
    error: best.error,
    confidence: second ? Math.max(0, second.selectionError - best.selectionError) : 1,
    clipped: best.clipped,
    measurable,
  };
}

function makeStrip(images: readonly PNG[]): PNG {
  const source = images[0]!;
  const scale = Math.min(1, 256 / source.width, 256 / source.height);
  const tileWidth = Math.max(1, Math.round(source.width * scale));
  const tileHeight = Math.max(1, Math.round(source.height * scale));
  const strip = new PNG({ width: tileWidth * images.length, height: tileHeight });
  for (const [column, image] of images.entries()) {
    for (let y = 0; y < tileHeight; y += 1) {
      const sourceY = Math.min(image.height - 1, Math.floor(y / scale));
      for (let x = 0; x < tileWidth; x += 1) {
        const sourceX = Math.min(image.width - 1, Math.floor(x / scale));
        const from = (sourceY * image.width + sourceX) * 4;
        const to = (y * strip.width + column * tileWidth + x) * 4;
        strip.data[to] = image.data[from]!;
        strip.data[to + 1] = image.data[from + 1]!;
        strip.data[to + 2] = image.data[from + 2]!;
        strip.data[to + 3] = image.data[from + 3]!;
      }
    }
  }
  return strip;
}

function rounded(value: number): string {
  return value.toFixed(3);
}

function clipsAtFramebuffer(
  match: Match,
  shiftAnchor: number,
  spec: CurveSpec,
  region: Region,
  width: number,
  height: number,
): boolean {
  const relative = match.matchedShift - shiftAnchor;
  if (spec.axis === 'horizontal') {
    return (relative < 0 && region.x === 0) || (relative > 0 && region.x + region.width === width);
  }
  return (relative < 0 && region.y === 0) || (relative > 0 && region.y + region.height === height);
}

/** Analyze a timed capture without contacting a running client. */
export async function analyzeCurve(
  captureInput: TimedCapture,
  input: z.input<typeof curveSchema>,
  directory: string,
): Promise<CurveAnalysis> {
  const spec = curveSchema.parse(input);
  const capture = checkedCapture(captureInput);
  const expected = expectedByTime(capture.samples, spec);

  let preferred = 0;
  let preferredOpacity = -1;
  for (const [index, sample] of capture.samples.entries()) {
    const opacity = expected.get(sample.atMs)?.opacity;
    if (opacity !== undefined && opacity > preferredOpacity) {
      preferred = index;
      preferredOpacity = opacity;
    }
  }
  const preferredImage = PNG.sync.read(await readFile(capture.samples[preferred]!.screenshot));
  const width = preferredImage.width;
  const height = preferredImage.height;
  const region = validateRegion(spec.region ?? inferredRegion(preferredImage, spec), width, height);

  let fullBackground: PNG;
  let backgroundLabel: string;
  if (spec.background !== undefined) {
    fullBackground = PNG.sync.read(await readFile(spec.background));
    backgroundLabel = spec.background;
  } else {
    let reference = spec.referenceSample;
    if (reference === undefined) {
      reference = capture.samples.findIndex(
        (sample) => (expected.get(sample.atMs)?.opacity ?? 1) <= 0.000_001,
      );
      if (reference < 0) {
        throw new Error(
          'Curve analysis needs background, referenceSample, or a captured zero-opacity expectation',
        );
      }
    }
    if (reference >= capture.samples.length)
      throw new Error(`referenceSample ${reference} is outside the capture`);
    fullBackground =
      reference === preferred
        ? preferredImage
        : PNG.sync.read(await readFile(capture.samples[reference]!.screenshot));
    backgroundLabel = `sample:${reference}`;
  }
  if (fullBackground.width !== width || fullBackground.height !== height) {
    throw new Error(
      `Curve background is ${fullBackground.width}x${fullBackground.height}, expected ${width}x${height}`,
    );
  }
  const background = crop(fullBackground, region);
  const images: PNG[] = [];
  for (const [index, sample] of capture.samples.entries()) {
    const image = index === preferred ? preferredImage : PNG.sync.read(await readFile(sample.screenshot));
    if (image.width !== width || image.height !== height) {
      throw new Error(
        `Curve frames must have one size; sample ${index} is ${image.width}x${image.height}, expected ${width}x${height}`,
      );
    }
    images.push(crop(image, region));
  }

  let templateSample = 0;
  let templateEnergy = -1;
  for (const [index, image] of images.entries()) {
    const energy = differenceEnergy(image, background);
    if (energy > templateEnergy) {
      templateSample = index;
      templateEnergy = energy;
    }
  }
  const templateExpected = expected.get(capture.samples[templateSample]!.atMs);
  const opacityAnchor =
    templateExpected?.opacity && templateExpected.opacity > 0 ? templateExpected.opacity : 1;
  const shiftAnchor = templateExpected?.shift ?? 0;
  const signal = buildSignal(images[templateSample]!, background, opacityAnchor, spec.minSignal);
  const reasons: string[] = [];
  if (signal.all.length < spec.minSignalPixels) {
    reasons.push(`Only ${signal.all.length} signal pixels were found; need at least ${spec.minSignalPixels}`);
  }

  const samples: CurveSampleMetric[] = [];
  let maxOpacityError = 0;
  let maxShiftError = 0;
  for (const [index, sample] of capture.samples.entries()) {
    const point = expected.get(sample.atMs);
    const match =
      signal.matched.length === 0
        ? {
            opacity: 0,
            absoluteShift: null,
            matchedShift: shiftAnchor,
            error: 1,
            confidence: 0,
            clipped: 0,
            measurable: false,
          }
        : matchSample(images[index]!, background, signal.matched, spec, shiftAnchor);
    const framebufferClipped =
      match.clipped > 0 && clipsAtFramebuffer(match, shiftAnchor, spec, region, width, height);
    const enoughVisibleSignal = 1 - match.clipped >= MIN_VISIBLE_SIGNAL_RATIO;
    const scoreFrame = !framebufferClipped || enoughVisibleSignal;
    const opacityError =
      point?.opacity === undefined || !scoreFrame ? undefined : Math.abs(match.opacity - point.opacity);
    const shiftError =
      point?.shift === undefined || match.absoluteShift === null
        ? undefined
        : Math.abs(match.absoluteShift - point.shift);
    if (opacityError !== undefined) maxOpacityError = Math.max(maxOpacityError, opacityError);
    if (shiftError !== undefined) maxShiftError = Math.max(maxShiftError, shiftError);
    if (opacityError !== undefined && opacityError > spec.opacityTolerance) {
      reasons.push(
        `At ${sample.atMs}ms opacity ${rounded(match.opacity)} differs from ${rounded(point!.opacity!)} by ${rounded(opacityError)} (maximum ${rounded(spec.opacityTolerance)})`,
      );
    }
    const shiftShouldBeVisible = point?.opacity === undefined || point.opacity >= MIN_MEASURABLE_OPACITY;
    if (point?.shift !== undefined && !match.measurable && shiftShouldBeVisible && scoreFrame) {
      const cause = !enoughVisibleSignal
        ? `less than ${(MIN_VISIBLE_SIGNAL_RATIO * 100).toFixed(0)}% of the HUD remains in the analysis region`
        : 'the visual signal is too faint';
      reasons.push(`At ${sample.atMs}ms displacement is not measurable because ${cause}`);
    } else if (shiftError !== undefined && shiftError > spec.shiftTolerance) {
      reasons.push(
        `At ${sample.atMs}ms ${spec.axis} shift ${rounded(match.absoluteShift!)}px differs from ${rounded(point!.shift!)}px by ${rounded(shiftError)}px (maximum ${rounded(spec.shiftTolerance)}px)`,
      );
    }
    if (
      scoreFrame &&
      match.error > spec.maxMatchError &&
      (point?.opacity ?? match.opacity) >= MIN_MEASURABLE_OPACITY
    ) {
      reasons.push(
        `At ${sample.atMs}ms image match error ${rounded(match.error)} exceeds ${rounded(spec.maxMatchError)}; the HUD may have changed shape or the background may be unstable`,
      );
    }
    if (
      !framebufferClipped &&
      match.clipped > 0.05 &&
      (point?.opacity ?? match.opacity) >= MIN_MEASURABLE_OPACITY
    ) {
      reasons.push(
        `At ${sample.atMs}ms ${(match.clipped * 100).toFixed(1)}% of the matched HUD is clipped by the region`,
      );
    }
    samples.push({
      atMs: sample.atMs,
      frame: sample.frame,
      tick: sample.tick,
      ...(point?.opacity === undefined ? {} : { expectedOpacity: point.opacity }),
      observedOpacity: match.opacity,
      ...(opacityError === undefined ? {} : { opacityError }),
      ...(point?.shift === undefined ? {} : { expectedShift: point.shift }),
      observedShift: match.absoluteShift,
      ...(shiftError === undefined ? {} : { shiftError }),
      matchError: match.error,
      matchConfidence: match.confidence,
      clippedSignalRatio: match.clipped,
      visibleSignalRatio: 1 - match.clipped,
      framebufferClipped,
      measurableShift: match.measurable,
    });
  }

  const metrics: CurveMetrics = {
    width,
    height,
    region,
    axis: spec.axis,
    search: spec.search,
    signalPixels: signal.all.length,
    matchedSignalPixels: signal.matched.length,
    templateSample,
    opacityAnchor,
    shiftAnchor,
    background: backgroundLabel,
    maxOpacityError,
    maxShiftError,
    samples,
  };
  await mkdir(directory, { recursive: true });
  const report = resolve(directory, 'curve-report.json');
  const strip = resolve(directory, 'curve-strip.png');
  const result = { equal: reasons.length === 0, reasons, metrics, report, strip };
  await Promise.all([
    writeFile(report, `${JSON.stringify({ ...result, captureManifest: capture.manifest }, null, 2)}\n`),
    writeFile(strip, PNG.sync.write(makeStrip(images))),
  ]);
  return result;
}
