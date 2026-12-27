import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeCurve, curveSchema } from './animation-curve.js';
import type { TimedCapture, TimedSample } from './animation-types.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function backgroundColor(x: number, y: number): [number, number, number] {
  return [18 + ((x * 7 + y * 3) % 23), 25 + ((x * 2 + y * 11) % 19), 34 + ((x * 5 + y * 5) % 17)];
}

function foregroundColor(x: number, y: number): [number, number, number] {
  return [150 + ((x * 13 + y * 3) % 90), 100 + ((x * 5 + y * 17) % 100), 55 + ((x * 19 + y * 7) % 110)];
}

async function writeBackground(path: string, width: number, height: number): Promise<void> {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const color = backgroundColor(x, y);
      image.data[offset] = color[0];
      image.data[offset + 1] = color[1];
      image.data[offset + 2] = color[2];
      image.data[offset + 3] = 255;
    }
  }
  await writeFile(path, PNG.sync.write(image));
}

async function writeFrame(
  path: string,
  width: number,
  height: number,
  axis: 'horizontal' | 'vertical',
  shift: number,
  opacity: number,
  objectHeight = 8,
): Promise<void> {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const color = backgroundColor(x, y);
      image.data[offset] = color[0];
      image.data[offset + 1] = color[1];
      image.data[offset + 2] = color[2];
      image.data[offset + 3] = 255;
    }
  }
  const left = 10 + (axis === 'horizontal' ? Math.round(shift) : 0);
  const top = 5 + (axis === 'vertical' ? Math.round(shift) : 0);
  for (let localY = 0; localY < objectHeight; localY += 1) {
    for (let localX = 0; localX < 16; localX += 1) {
      const x = left + localX;
      const y = top + localY;
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const offset = (y * width + x) * 4;
      const foreground = foregroundColor(localX, localY);
      const background = backgroundColor(x, y);
      for (let channel = 0; channel < 3; channel += 1) {
        image.data[offset + channel] = Math.round(
          background[channel]! + opacity * (foreground[channel]! - background[channel]!),
        );
      }
    }
  }
  await writeFile(path, PNG.sync.write(image));
}

interface FixturePoint {
  atMs: number;
  opacity: number;
  shift: number;
  key?: number;
}

async function fixture(
  axis: 'horizontal' | 'vertical',
  points: readonly FixturePoint[],
  dimensions: { height: number; objectHeight: number } = { height: 32, objectHeight: 8 },
) {
  const root = await mkdtemp(join(tmpdir(), 'mchd-curve-'));
  roots.push(root);
  const samples: TimedSample[] = [];
  for (const [index, point] of points.entries()) {
    const screenshot = join(root, `${index}.png`);
    await writeFrame(
      screenshot,
      48,
      dimensions.height,
      axis,
      point.shift,
      point.opacity,
      dimensions.objectHeight,
    );
    samples.push({
      atMs: point.atMs,
      frame: index * 2,
      tick: index,
      screenshot,
      ...(point.key === undefined ? {} : { key: point.key }),
    });
  }
  const capture: TimedCapture = { adapter: 'synthetic', samples, manifest: join(root, 'frames.json') };
  return { root, capture };
}

const region = { x: 4, y: 2, width: 38, height: 28 };

describe('curveSchema', () => {
  it('is strict and requires one expectation source and an ordered signed search range', () => {
    expect(() => curveSchema.parse({ axis: 'vertical', search: { min: 0, max: 48 } })).toThrow(
      'provide exactly one',
    );
    expect(() =>
      curveSchema.parse({
        axis: 'vertical',
        search: { min: 4, max: -4 },
        expected: [{ atMs: 0, opacity: 1 }],
      }),
    ).toThrow('search.min');
    expect(() =>
      curveSchema.parse({
        axis: 'vertical',
        search: { min: 0, max: 48 },
        expected: [{ atMs: 0, opacity: 1 }],
        unknown: true,
      }),
    ).toThrow();
  });
});

describe('analyzeCurve', () => {
  it('measures the Faded Widgets cosine fade and downward displacement at every time', async () => {
    const points = [0, 100, 200, 300, 400].map((atMs) => {
      const progress = atMs / 400;
      const opacity = 1 - (0.5 - 0.5 * Math.cos(Math.PI * progress));
      return {
        atMs,
        opacity,
        shift: 12 * (1 - opacity),
        ...(atMs === 0 || atMs === 400 ? { key: 290 } : {}),
      };
    });
    const { root, capture } = await fixture('vertical', points);
    const result = await analyzeCurve(
      capture,
      {
        axis: 'vertical',
        search: { min: 0, max: 12 },
        region,
        easing: { showMs: 400, hideMs: 400, hiddenShift: 12, toggleKeys: [290] },
        referenceSample: 4,
        opacityTolerance: 0.025,
      },
      join(root, 'evidence'),
    );

    expect(result).toMatchObject({ equal: true, reasons: [] });
    expect(result.metrics.samples.map((sample) => sample.observedOpacity)).toEqual([
      expect.closeTo(1, 2),
      expect.closeTo(points[1]!.opacity, 2),
      expect.closeTo(0.5, 2),
      expect.closeTo(points[3]!.opacity, 2),
      expect.closeTo(0, 3),
    ]);
    expect(result.metrics.samples.slice(0, -1).map((sample) => sample.observedShift)).toEqual([0, 2, 6, 10]);
    expect(JSON.parse(await readFile(result.report, 'utf8'))).toMatchObject({
      equal: true,
      captureManifest: capture.manifest,
      metrics: { axis: 'vertical', templateSample: 0 },
    });
    expect(PNG.sync.read(await readFile(result.strip))).toMatchObject({ width: 190, height: 28 });
  });

  it('follows key-driven reversal continuously in the middle of a flight', async () => {
    const visibility = [1, 0.75, 0.5, 0.75, 1];
    const points = visibility.map((value, index) => {
      const opacity = 0.5 - 0.5 * Math.cos(Math.PI * value);
      return {
        atMs: index * 100,
        opacity,
        shift: 10 * (1 - opacity),
        ...(index === 0 || index === 2 ? { key: 290 } : {}),
      };
    });
    const { root, capture } = await fixture('vertical', points);
    const background = join(root, 'background.png');
    await writeBackground(background, 48, 32);
    const result = await analyzeCurve(
      capture,
      {
        axis: 'vertical',
        search: { min: 0, max: 10 },
        region,
        easing: { showMs: 400, hideMs: 400, hiddenShift: 10, toggleKeys: [290] },
        background,
        opacityTolerance: 0.025,
      },
      join(root, 'reversal'),
    );

    expect(result.equal).toBe(true);
    expect(result.metrics.samples.map((sample) => sample.expectedShift)).toEqual([
      expect.closeTo(0, 6),
      expect.closeTo(points[1]!.shift, 6),
      5,
      expect.closeTo(points[3]!.shift, 6),
      expect.closeTo(0, 6),
    ]);
  });

  it('supports explicit rebound curves without a hidden or fully opaque endpoint', async () => {
    const points = [
      { atMs: 0, opacity: 0.95, shift: 0 },
      { atMs: 70, opacity: 0.7, shift: 5 },
      { atMs: 140, opacity: 0.45, shift: 9 },
      { atMs: 210, opacity: 0.75, shift: 4 },
      { atMs: 280, opacity: 0.35, shift: 11 },
    ];
    const { root, capture } = await fixture('horizontal', points);
    const background = join(root, 'background.png');
    await writeBackground(background, 48, 32);
    const result = await analyzeCurve(
      capture,
      {
        axis: 'horizontal',
        search: { min: 0, max: 12 },
        region,
        expected: points,
        background,
        opacityTolerance: 0.025,
      },
      join(root, 'bounce'),
    );

    expect(result).toMatchObject({ equal: true, reasons: [] });
    expect(result.metrics.samples.map((sample) => sample.observedShift)).toEqual([0, 5, 9, 4, 11]);
    expect(result.metrics.opacityAnchor).toBe(0.95);
  });

  it('allows expected movement past the framebuffer edge and leaves a one-line remnant unscored', async () => {
    const points = [
      { atMs: 0, opacity: 1, shift: 0 },
      { atMs: 100, opacity: 0.5, shift: 40 },
      { atMs: 150, opacity: 0.2, shift: 42 },
      { atMs: 200, opacity: 0, shift: 44 },
    ];
    const { root, capture } = await fixture('vertical', points, { height: 48, objectHeight: 24 });
    const result = await analyzeCurve(
      capture,
      {
        axis: 'vertical',
        search: { min: 0, max: 44 },
        region: { x: 4, y: 2, width: 38, height: 46 },
        expected: points,
        referenceSample: 3,
        opacityTolerance: 0.03,
      },
      join(root, 'edge'),
    );

    expect(result).toMatchObject({ equal: true, reasons: [] });
    expect(result.metrics.samples[1]).toMatchObject({
      observedOpacity: expect.closeTo(0.5, 2),
      observedShift: 40,
      measurableShift: true,
      clippedSignalRatio: expect.closeTo(0.875, 2),
      framebufferClipped: true,
    });
    expect(result.metrics.samples[2]).toMatchObject({
      observedShift: null,
      measurableShift: false,
    });
    expect(result.metrics.samples[2]!.opacityError).toBeUndefined();
  });

  it('does not pass a position-only assertion when the object has disappeared', async () => {
    const { root, capture } = await fixture('vertical', [
      { atMs: 0, opacity: 1, shift: 0 },
      { atMs: 100, opacity: 0, shift: 0 },
      { atMs: 200, opacity: 0, shift: 0 },
    ]);
    const result = await analyzeCurve(
      capture,
      {
        axis: 'vertical',
        search: { min: 0, max: 10 },
        region,
        referenceSample: 2,
        expected: [{ atMs: 100, shift: 4 }],
      },
      join(root, 'missing'),
    );
    expect(result.equal).toBe(false);
    expect(result.reasons).toContainEqual(expect.stringContaining('displacement is not measurable'));
  });

  it('tests a plain fade with zero displacement and reports actionable mismatches', async () => {
    const points = [
      { atMs: 0, opacity: 1, shift: 0 },
      { atMs: 100, opacity: 0.5, shift: 0 },
      { atMs: 200, opacity: 0, shift: 0 },
    ];
    const { root, capture } = await fixture('horizontal', points);
    const valid = await analyzeCurve(
      capture,
      {
        axis: 'horizontal',
        search: { min: 0, max: 0 },
        region,
        expected: points,
        referenceSample: 2,
        opacityTolerance: 0.02,
      },
      join(root, 'plain'),
    );
    expect(valid.equal).toBe(true);

    const invalid = await analyzeCurve(
      capture,
      {
        axis: 'horizontal',
        search: { min: 0, max: 0 },
        region,
        expected: [points[0]!, { ...points[1]!, opacity: 0.8 }, points[2]!],
        referenceSample: 2,
        opacityTolerance: 0.05,
      },
      join(root, 'invalid'),
    );
    expect(invalid.equal).toBe(false);
    expect(invalid.reasons).toContainEqual(expect.stringContaining('At 100ms opacity'));
    expect(invalid.metrics.maxOpacityError).toBeGreaterThan(0.25);
  });
});
