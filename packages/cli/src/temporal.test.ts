import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureBurst, captureTimed } from './burst.js';
import { readTargetConfig } from './target.js';
import { analyzeTransition, temporal } from './temporal.js';

vi.mock('./burst.js', () => ({ captureBurst: vi.fn(), captureTimed: vi.fn() }));
vi.mock('./target.js', () => ({ readTargetConfig: vi.fn() }));

const roots: string[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface Color {
  r: number;
  g: number;
  b: number;
}

interface FixtureSample {
  frame: number;
  tick: number;
  screenshot: string;
}

async function png(path: string, width: number, height: number, pixels: (x: number, y: number) => Color) {
  const image = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      const color = pixels(x, y);
      image.data[offset] = color.r;
      image.data[offset + 1] = color.g;
      image.data[offset + 2] = color.b;
      image.data[offset + 3] = 255;
    }
  }
  await writeFile(path, PNG.sync.write(image));
}

async function transitionFixture(values: number[]) {
  const root = await mkdtemp(join(tmpdir(), 'mchd-temporal-'));
  roots.push(root);
  const samples: FixtureSample[] = [];
  for (const [index, value] of values.entries()) {
    const screenshot = join(root, `${index}.png`);
    await png(screenshot, 10, 6, (x, y) => {
      const signal = x >= 3 && x < 7 && y >= 2;
      const backgroundNoise = (index + x + y) % 3;
      const level = signal ? Math.round(value * 220) : backgroundNoise;
      return { r: level, g: level, b: level };
    });
    samples.push({ frame: 100 + index, tick: 200 + index * 2, screenshot });
  }
  return { root, samples };
}

describe('analyzeTransition', () => {
  it('ignores minor background noise but rejects skipped and abrupt frames', async () => {
    const first = await transitionFixture([0, 0.5, 1]);
    const second = await transitionFixture([1, 0.5, 0]);
    const valid = await analyzeTransition(
      { samples: first.samples },
      { samples: second.samples },
      { frames: 2, region: { x: 0, y: 0, width: 10, height: 6 } },
      join(first.root, 'valid'),
    );
    expect(valid).toMatchObject({ equal: true, reasons: [] });

    const abruptFirst = await transitionFixture([0, 1, 1]);
    const skipped = structuredClone(abruptFirst.samples);
    skipped[1]!.frame += 1;
    const abruptSecond = await transitionFixture([1, 0, 0]);
    const invalid = await analyzeTransition(
      { samples: skipped },
      { samples: abruptSecond.samples },
      { frames: 2, region: { x: 0, y: 0, width: 10, height: 6 } },
      join(first.root, 'invalid'),
    );
    expect(invalid.equal).toBe(false);
    expect(invalid.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('skips render frame'),
        'First transition has no intermediate frame',
        'Second transition has no intermediate frame',
      ]),
    );
  });

  it('requires an actual instantaneous change in both directions for a vanilla control', async () => {
    const first = await transitionFixture([0, 1, 1]);
    const second = await transitionFixture([1, 0, 0]);
    const spec = { expect: 'instant' as const, frames: 2, region: { x: 0, y: 0, width: 10, height: 6 } };
    expect((await analyzeTransition(first, second, spec, first.root)).equal).toBe(true);
    const offset = await transitionFixture([1, 0.025, 0.025]);
    expect((await analyzeTransition(first, offset, spec, first.root)).equal).toBe(true);
    expect(
      (await analyzeTransition(first, offset, { ...spec, expect: 'fade' }, first.root)).reasons,
    ).toContain('Second transition has no intermediate frame');
    const slow = await transitionFixture([1, 0.5, 0]);
    expect((await analyzeTransition(first, slow, spec, first.root)).reasons).toContain(
      'Second transition unexpectedly has intermediate frames',
    );
    expect((await analyzeTransition(first, first, spec, first.root)).equal).toBe(false);
  });

  it('rejects a toggle that makes no visual change', async () => {
    const first = await transitionFixture([0, 0, 0]);
    const second = await transitionFixture([0, 0, 0]);
    const result = await analyzeTransition(
      { samples: first.samples },
      { samples: second.samples },
      { frames: 2, region: { x: 0, y: 0, width: 10, height: 6 } },
      join(first.root, 'unchanged'),
    );

    expect(result.equal).toBe(false);
    expect(result.reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Visual change distance'),
        expect.stringContaining('Changed pixel ratio'),
      ]),
    );
  });
});

describe('temporal', () => {
  it('measures a single timed round trip with one shared endpoint', async () => {
    const fixture = await transitionFixture([0, 0.5, 1, 0.5, 0]);
    const manifest = join(fixture.root, 'frames.json');
    const samples = fixture.samples.map((frame, i) => ({
      ...frame,
      atMs: i * 200,
      ...(i === 0 || i === 2 ? { key: 290 } : {}),
    }));
    vi.mocked(readTargetConfig).mockResolvedValue({ projectRoot: fixture.root } as never);
    vi.mocked(captureTimed).mockResolvedValue({ manifest, samples, adapter: 'test' });
    const spec = { durationMs: 400, frames: 2, region: { x: 0, y: 0, width: 10, height: 6 } };
    const result = await temporal({ config: 'test' }, spec, fixture.root);
    expect(result.equal).toBe(true);
    expect(result.metrics.first.at(-1)?.frame).toBe(result.metrics.second[0]?.frame);
    expect(vi.mocked(captureTimed).mock.calls[0]?.[1]).toEqual([
      { atMs: 0, key: 290 },
      { atMs: 200 },
      { atMs: 400, key: 290 },
      { atMs: 600 },
      { atMs: 800 },
    ]);
    await expect(temporal({ config: 'test' }, { ...spec, durationMs: 1 }, fixture.root)).rejects.toThrow(
      '1 ms',
    );
  });
  it('uses the same key for both bursts and reports their manifests as evidence', async () => {
    const first = await transitionFixture([0, 0.5, 1]);
    const second = await transitionFixture([1, 0.5, 0]);
    const firstCapture = { manifest: join(first.root, 'frames.json'), samples: first.samples };
    const secondCapture = { manifest: join(second.root, 'frames.json'), samples: second.samples };
    vi.mocked(readTargetConfig).mockResolvedValue({ projectRoot: first.root } as never);
    vi.mocked(captureBurst).mockResolvedValueOnce(firstCapture).mockResolvedValueOnce(secondCapture);

    const result = await temporal(
      { config: join(first.root, 'mchd.config.yaml'), session: 'fade', target: 'alice' },
      { frames: 2, key: 291, region: { x: 0, y: 0, width: 10, height: 6 } },
      'temporal-evidence',
    );

    expect(captureBurst).toHaveBeenNthCalledWith(1, expect.any(Object), { frames: 2, key: 291 });
    expect(captureBurst).toHaveBeenNthCalledWith(2, expect.any(Object), { frames: 2, key: 291 });
    expect(result).toMatchObject({
      equal: true,
      firstManifest: firstCapture.manifest,
      secondManifest: secondCapture.manifest,
    });
  });
});
