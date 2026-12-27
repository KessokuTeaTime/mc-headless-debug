import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { animationDiffSchema, compareAnimations, readTimedCapture } from './animation-diff.js';

const roots: string[] = [];
const black: [number, number, number, number] = [0, 0, 0, 255];
const white: [number, number, number, number] = [255, 255, 255, 255];
const dark: [number, number, number, number] = [8, 8, 8, 255];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function image(width: number, height: number, pixels: Array<[number, number, number, number]>): Buffer {
  const png = new PNG({ width, height });
  pixels.forEach((pixel, index) => png.data.set(pixel, index * 4));
  return PNG.sync.write(png);
}

type FixtureSample = {
  atMs: number;
  frame: number;
  tick: number;
  key?: number;
  pixels: Array<[number, number, number, number]>;
  width: number;
  height: number;
};

async function manifest(
  root: string,
  name: string,
  adapter: string,
  samples: FixtureSample[],
): Promise<string> {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  const entries = [];
  for (const [index, sample] of samples.entries()) {
    const screenshot = `frame-${index}.png`;
    await writeFile(join(directory, screenshot), image(sample.width, sample.height, sample.pixels));
    entries.push({
      atMs: sample.atMs,
      frame: sample.frame,
      tick: sample.tick,
      screenshot,
      ...(sample.key === undefined ? {} : { key: sample.key }),
    });
  }
  const file = join(directory, 'capture.json');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, adapter, samples: entries }));
  return file;
}

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-animation-diff-'));
  roots.push(directory);
  return directory;
}

describe('readTimedCapture', () => {
  it('validates the strict manifest and resolves screenshot paths relative to it', async () => {
    const directory = await root();
    const file = await manifest(directory, 'capture', 'fabric', [
      {
        atMs: 0,
        frame: 2,
        tick: 3,
        pixels: [black],
        width: 1,
        height: 1,
      },
    ]);

    const capture = await readTimedCapture(file);

    expect(capture).toMatchObject({ adapter: 'fabric', manifest: file });
    expect(capture.samples[0]?.screenshot).toBe(join(directory, 'capture', 'frame-0.png'));
    expect(isAbsolute(capture.samples[0]?.screenshot ?? '')).toBe(true);
    await expect(animationDiffSchema.parseAsync({ extra: true })).rejects.toThrow();
  });

  it('rejects captures that do not have unique increasing integer times starting at zero', async () => {
    const directory = await root();
    const startsLate = await manifest(directory, 'late', 'fabric', [
      {
        atMs: 1,
        frame: 0,
        tick: 0,
        pixels: [black],
        width: 1,
        height: 1,
      },
    ]);
    const duplicate = await manifest(directory, 'duplicate', 'fabric', [
      { atMs: 0, frame: 0, tick: 0, pixels: [black], width: 1, height: 1 },
      { atMs: 0, frame: 1, tick: 0, pixels: [black], width: 1, height: 1 },
    ]);

    await expect(readTimedCapture(startsLate)).rejects.toThrow(/start at 0ms/);
    await expect(readTimedCapture(duplicate)).rejects.toThrow(/strictly increasing and unique/);
  });
});

describe('compareAnimations', () => {
  it('compares every matching virtual timestamp and reports normalized pixel metrics', async () => {
    const directory = await root();
    const first = await manifest(directory, 'first', 'fabric', [
      { atMs: 0, frame: 1, tick: 0, key: 32, pixels: [black, black], width: 2, height: 1 },
      { atMs: 50, frame: 2, tick: 1, pixels: [black, black], width: 2, height: 1 },
    ]);
    const second = await manifest(directory, 'second', 'neoforge', [
      { atMs: 0, frame: 90, tick: 8, key: 32, pixels: [white, black], width: 2, height: 1 },
      { atMs: 50, frame: 91, tick: 9, pixels: [black, black], width: 2, height: 1 },
    ]);
    const output = join(directory, 'comparison');

    const result = await compareAnimations(first, second, {}, output);

    expect(result).toMatchObject({
      equal: false,
      first: { adapter: 'fabric', manifest: first },
      second: { adapter: 'neoforge', manifest: second },
      threshold: 0,
      maxDiffRatio: 0,
      failingTimepoints: [0],
    });
    expect(result.points).toHaveLength(2);
    expect(result.points[0]).toMatchObject({
      atMs: 0,
      key: 32,
      equal: false,
      diffPixels: 1,
      totalPixels: 2,
      diffRatio: 0.5,
      first: { frame: 1, tick: 0, screenshot: join(directory, 'first', 'frame-0.png') },
      second: { frame: 90, tick: 8, screenshot: join(directory, 'second', 'frame-0.png') },
    });
    expect(result.points[1]).toMatchObject({ equal: true, diffPixels: 0, diffRatio: 0 });
    expect(PNG.sync.read(await readFile(join(output, 'diff-0.png')))).toMatchObject({ width: 2, height: 1 });
    const report = await readFile(result.report, 'utf8');
    expect(JSON.parse(report)).toMatchObject({ schemaVersion: 1, failingTimepoints: [0] });
    expect(report).not.toContain('\n  "');
  });

  it('applies the same framebuffer region and threshold to each timepoint', async () => {
    const directory = await root();
    const first = await manifest(directory, 'first', 'fabric', [
      {
        atMs: 0,
        frame: 0,
        tick: 0,
        pixels: [black, black, black],
        width: 3,
        height: 1,
      },
    ]);
    const second = await manifest(directory, 'second', 'fabric', [
      {
        atMs: 0,
        frame: 0,
        tick: 0,
        pixels: [dark, black, white],
        width: 3,
        height: 1,
      },
    ]);

    const result = await compareAnimations(
      first,
      second,
      {
        region: { x: 0, y: 0, width: 2, height: 1 },
        threshold: 0.1,
        maxDiffRatio: 0,
      },
      join(directory, 'comparison'),
    );

    expect(result).toMatchObject({ equal: true, failingTimepoints: [] });
    expect(result.points[0]).toMatchObject({ equal: true, diffPixels: 0, totalPixels: 2, diffRatio: 0 });
    expect(PNG.sync.read(await readFile(result.points[0]?.diff ?? ''))).toMatchObject({
      width: 2,
      height: 1,
    });
  });

  it('rejects the whole comparison when complete times or key taps differ', async () => {
    const directory = await root();
    const first = await manifest(directory, 'first', 'fabric', [
      { atMs: 0, frame: 0, tick: 0, key: 1, pixels: [black], width: 1, height: 1 },
      { atMs: 10, frame: 1, tick: 0, pixels: [black], width: 1, height: 1 },
    ]);
    const second = await manifest(directory, 'second', 'fabric', [
      {
        atMs: 0,
        frame: 100,
        tick: 20,
        key: 2,
        pixels: [black],
        width: 1,
        height: 1,
      },
    ]);
    const output = join(directory, 'comparison');

    const result = await compareAnimations(first, second, {}, output);

    expect(result.equal).toBe(false);
    expect(result.points).toEqual([]);
    expect(result.failingTimepoints).toEqual([0, 10]);
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/different lengths/),
        expect.stringMatching(/Key taps differ at 0ms/),
      ]),
    );
    await expect(access(join(output, 'diff-0.png'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('makes dimension changes and mismatches fail independently of ratio tolerance', async () => {
    const directory = await root();
    const first = await manifest(directory, 'first', 'fabric', [
      { atMs: 0, frame: 0, tick: 0, pixels: [black], width: 1, height: 1 },
      { atMs: 10, frame: 1, tick: 0, pixels: [black, black], width: 2, height: 1 },
    ]);
    const second = await manifest(directory, 'second', 'fabric', [
      { atMs: 0, frame: 0, tick: 0, pixels: [black], width: 1, height: 1 },
      { atMs: 10, frame: 1, tick: 0, pixels: [black], width: 1, height: 1 },
    ]);

    const result = await compareAnimations(
      first,
      second,
      {
        maxDiffRatio: 1,
      },
      join(directory, 'comparison'),
    );

    expect(result).toMatchObject({ equal: false, failingTimepoints: [10] });
    expect(result.points[1]).toMatchObject({ diffPixels: 1, totalPixels: 2, diffRatio: 0.5 });
    expect(result.points[1]?.reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/First capture dimensions changed/),
        expect.stringMatching(/Screenshot dimensions differ/),
      ]),
    );
  });
});
