import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeAudio, describeAudio } from './audio-analysis.js';

const roots: string[] = [];
const sampleRate = 48_000;
const channels = 2;
const blockAlign = 4;

async function fixture(
  durationMs: number,
  sample: (frame: number, channel: number) => number = () => 0,
): Promise<{ root: string; path: string; bytes: Buffer }> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-audio-analysis-'));
  roots.push(root);
  const frames = durationMs * 48;
  const bytes = Buffer.alloc(44 + frames * blockAlign);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * blockAlign, 28);
  bytes.writeUInt16LE(blockAlign, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(frames * blockAlign, 40);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const value = Math.max(-32_768, Math.min(32_767, Math.round(sample(frame, channel))));
      bytes.writeInt16LE(value, 44 + (frame * channels + channel) * 2);
    }
  }
  const path = join(root, 'capture.wav');
  await writeFile(path, bytes);
  return { root, path, bytes };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('audio analysis', () => {
  it('describes canonical PCM and reports normalized peak, RMS, and silence levels', async () => {
    const tone = await fixture(100, (frame) => 16_384 * Math.sin(2 * Math.PI * 1_000 * frame / sampleRate));
    const description = await describeAudio(tone.path);
    expect(description).toMatchObject({
      path: tone.path,
      durationMs: 100,
      sampleRate,
      channels,
      bitsPerSample: 16,
      encoding: 'pcm_s16le',
      frames: 4_800,
    });
    expect(description.levels.peak).toBeCloseTo(0.5, 4);
    expect(description.levels.rms).toBeCloseTo(0.5 / Math.sqrt(2), 4);
    expect(description.levels.peakDbfs).toBeCloseTo(-6.0206, 3);

    const silent = await fixture(1);
    expect((await describeAudio(silent.path)).levels).toEqual({
      peak: 0,
      rms: 0,
      peakDbfs: null,
      rmsDbfs: null,
    });
  });

  it('writes exact canonical interval slices to unique sibling WAV files', async () => {
    const input = await fixture(50, (frame, channel) => frame * 2 + channel - 2_000);
    const first = await analyzeAudio(input.path, { action: 'slice', fromMs: 10, toMs: 25 });
    const second = await analyzeAudio(input.path, { action: 'slice', fromMs: 10, toMs: 25 });
    expect(first).toMatchObject({
      action: 'slice',
      durationMs: 15,
      sampleRate,
      channels,
      frames: 720,
      fromMs: 10,
      toMs: 25,
      source: input.path,
    });
    expect(first.path).not.toBe(second.path);
    expect(dirname(first.path)).toBe(input.root);
    expect(basename(first.path)).toMatch(/^capture\.slice-[0-9a-f-]+\.wav$/);

    const output = await readFile(first.path);
    expect(output.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(output.readUInt32LE(4)).toBe(output.length - 8);
    expect(output.readUInt32LE(40)).toBe(720 * blockAlign);
    expect(output.subarray(44)).toEqual(input.bytes.subarray(44 + 10 * 48 * blockAlign, 44 + 25 * 48 * blockAlign));
    expect((await describeAudio(first.path)).durationMs).toBe(15);
  });

  it('renders bounded spectrograms with explicit axes and preserves anti-phase stereo energy', async () => {
    const frequency = 1_000;
    const input = await fixture(2_000, (frame, channel) => {
      const tone = 24_000 * Math.sin(2 * Math.PI * frequency * frame / sampleRate);
      return channel === 0 ? tone : -tone;
    });
    const result = await analyzeAudio(input.path, { action: 'spectrum', fromMs: 250, toMs: 1_750 });
    expect(result.action).toBe('spectrum');
    if (result.action !== 'spectrum') throw new Error('Expected spectrum result');
    expect(result).toMatchObject({
      durationMs: 1_500,
      fromMs: 250,
      toMs: 1_750,
      dominantHz: expect.any(Number),
      fftSize: 2_048,
      window: 'hann',
      channelAggregation: 'mean-power',
      height: 1_025,
      axes: {
        time: {
          unit: 'ms',
          direction: 'left-to-right',
          interval: '[fromMs,toMs)',
          fromMs: 250,
          toMs: 1_750,
        },
        frequency: {
          unit: 'Hz',
          direction: 'bottom-to-top',
          minHz: 0,
          maxHz: 24_000,
          binHz: 23.4375,
          topRowHz: 24_000,
          rowStepHz: -23.4375,
        },
      },
      scale: {
        quantity: 'magnitude',
        unit: 'dBFS',
        min: -100,
        max: 0,
        encoding: 'grayscale',
        mapping: 'linear',
        pixelMin: 0,
        pixelMax: 255,
        low: '#000000',
        high: '#ffffff',
        clipping: true,
      },
    });
    expect(result.dominantHz).toBeCloseTo(frequency, -1);
    const image = PNG.sync.read(await readFile(result.path));
    expect(image).toMatchObject({ width: result.width, height: result.height });
    const row = image.height - 1 - Math.round(frequency / result.axes.frequency.binHz);
    const pixel = (y: number) => image.data[4 * (y * image.width + Math.floor(image.width / 2))]!;
    expect(pixel(row)).toBeGreaterThan(220);
    expect(pixel(row - 100)).toBeLessThan(20);
  });

  it('reports no dominant frequency for silence and defaults to the whole interval', async () => {
    const input = await fixture(20);
    const result = await analyzeAudio(input.path, { action: 'spectrum' });
    expect(result).toMatchObject({
      action: 'spectrum',
      durationMs: 20,
      fromMs: 0,
      toMs: 20,
      dominantHz: null,
      levels: { peak: 0, rms: 0, peakDbfs: null, rmsDbfs: null },
    });
  });

  it('rejects malformed, truncated, symlinked, oversized, and non-integral-duration inputs', async () => {
    const malformed = await fixture(2);
    malformed.bytes.writeUInt32LE(44_100, 24);
    await writeFile(malformed.path, malformed.bytes);
    await expect(describeAudio(malformed.path)).rejects.toThrow('sample rate');

    const truncated = await fixture(2);
    await truncate(truncated.path, truncated.bytes.length - 1);
    await expect(describeAudio(truncated.path)).rejects.toThrow(/RIFF size|truncated/i);

    const linked = await fixture(2);
    const link = join(linked.root, 'linked.wav');
    await symlink(linked.path, link);
    await expect(describeAudio(link)).rejects.toThrow('symbolic link');

    const oversized = await fixture(1);
    await truncate(oversized.path, 44 + 60_000 * 48 * blockAlign + 1);
    await expect(describeAudio(oversized.path)).rejects.toThrow('size limit');

    const fractional = await fixture(2);
    const fractionalBytes = Buffer.concat([fractional.bytes, Buffer.alloc(blockAlign)]);
    fractionalBytes.writeUInt32LE(fractionalBytes.length - 8, 4);
    fractionalBytes.writeUInt32LE(fractionalBytes.length - 44, 40);
    await writeFile(fractional.path, fractionalBytes);
    await expect(describeAudio(fractional.path)).rejects.toThrow('integer number of milliseconds');
  });

  it('rejects invalid requested intervals without creating output', async () => {
    const input = await fixture(100);
    for (const request of [
      { action: 'slice' as const, fromMs: -1 },
      { action: 'slice' as const, fromMs: 10.5 },
      { action: 'spectrum' as const, fromMs: 50, toMs: 50 },
      { action: 'spectrum' as const, toMs: 101 },
    ]) {
      await expect(analyzeAudio(input.path, request)).rejects.toThrow(/interval|integer/);
    }
  });
});
