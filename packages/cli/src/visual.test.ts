import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observe } from './interaction.js';
import { readTargetConfig } from './target.js';
import { visual } from './visual.js';

vi.mock('./interaction.js', () => ({ observe: vi.fn() }));
vi.mock('./target.js', () => ({ readTargetConfig: vi.fn() }));

const roots: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

function image(width: number, height: number, pixels: Array<[number, number, number, number]>): Buffer {
  const png = new PNG({ width, height });
  pixels.forEach((pixel, index) => {
    png.data.set(pixel, index * 4);
  });
  return PNG.sync.write(png);
}

async function fixture(baseline: Buffer, actual: Buffer) {
  const root = await mkdtemp(join(tmpdir(), 'mchd-visual-'));
  roots.push(root);
  const baselinePath = join(root, 'visual', 'baseline.png');
  const screenshot = join(root, 'screenshot.png');
  await mkdir(join(root, 'visual'), { recursive: true });
  await writeFile(baselinePath, baseline);
  await writeFile(screenshot, actual);
  vi.mocked(readTargetConfig).mockResolvedValue({ projectRoot: root } as never);
  vi.mocked(observe).mockResolvedValue({ screenshot } as never);
  return { root, options: { config: join(root, 'mchd.config.yaml'), session: 'one', target: 'client' } };
}

const black: [number, number, number, number] = [0, 0, 0, 255];
const white: [number, number, number, number] = [255, 255, 255, 255];

describe('visual', () => {
  it('excludes masked pixels from comparison', async () => {
    const { root, options } = await fixture(
      image(2, 1, [black, black]),
      image(2, 1, [white, black])
    );
    const result = await visual(options, {
      baseline: 'visual/baseline.png', masks: [{ x: 0, y: 0, width: 1, height: 1 }]
    }, 'evidence', false);

    expect(result).toMatchObject({ equal: true, diffPixels: 0, diffRatio: 0 });
    expect(result.baseline).toBe('visual/baseline.png');
    expect(PNG.sync.read(await readFile(join(root, 'evidence', 'diff.png')))).toMatchObject({ width: 2, height: 1 });
  });

  it('uses strict defaults and accepts explicit pixel and ratio tolerances', async () => {
    const subtle: [number, number, number, number] = [8, 8, 8, 255];
    const { options } = await fixture(
      image(2, 2, [black, black, black, black]),
      image(2, 2, [subtle, black, black, black])
    );

    await expect(visual(options, { baseline: 'visual/baseline.png' }, 'strict', false))
      .resolves.toMatchObject({ equal: false, maxDiffRatio: 0, threshold: 0, diffPixels: 1 });
    await expect(visual(options, {
      baseline: 'visual/baseline.png', threshold: 0.1, maxDiffRatio: 0
    }, 'threshold', false)).resolves.toMatchObject({ equal: true, diffPixels: 0 });
    await expect(visual(options, {
      baseline: 'visual/baseline.png', maxDiffRatio: 0.25
    }, 'ratio', false)).resolves.toMatchObject({ equal: true, diffPixels: 1, diffRatio: 0.25 });
  });

  it('distinguishes replacement baselines at the same path', async () => {
    const {root,options}=await fixture(image(1,1,[black]),image(1,1,[white]));
    const spec={baseline:'visual/baseline.png'};
    const before=await visual(options,spec,'before',false);
    await writeFile(join(root,spec.baseline),image(1,1,[white]));
    const after=await visual(options,spec,'after',false);
    expect(before.equal).toBe(false);
    expect(after.equal).toBe(true);
    expect(after.baselineSha256).not.toBe(before.baselineSha256);
  });

  it('reports dimension mismatch even when overlapping pixels match', async () => {
    const { options } = await fixture(image(1, 1, [black]), image(2, 1, [black, black]));
    const result = await visual(options, {
      baseline: 'visual/baseline.png', maxDiffRatio: 1
    }, 'evidence', false);

    expect(result).toMatchObject({
      equal: false, baselineWidth: 1, baselineHeight: 1, actualWidth: 2, actualHeight: 1,
      totalPixels: 2
    });
  });
});
