import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { PNG } from 'pngjs';

const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BITS_PER_SAMPLE = 16;
const BLOCK_ALIGN = CHANNELS * BITS_PER_SAMPLE / 8;
const BYTE_RATE = SAMPLE_RATE * BLOCK_ALIGN;
const HEADER_BYTES = 44;
const FRAMES_PER_MS = SAMPLE_RATE / 1_000;
const MAX_DURATION_MS = 60_000;
const MAX_FILE_BYTES = HEADER_BYTES + MAX_DURATION_MS * FRAMES_PER_MS * BLOCK_ALIGN;
const FFT_SIZE = 2_048;
const FFT_BINS = FFT_SIZE / 2 + 1;
const SPECTROGRAM_HOP_FRAMES = 192;
// Keep at least 50% overlap even at the 60 s limit so transient sounds cannot fall between windows.
const MAX_SPECTROGRAM_COLUMNS = Math.ceil(MAX_DURATION_MS * FRAMES_PER_MS / (FFT_SIZE / 2));
const MIN_DBFS = -100;
const MAX_DBFS = 0;

export interface AudioLevels {
  /** Largest absolute sample, normalized so -32768 is 1. */
  peak: number;
  /** Root mean square of all channel samples, normalized to full scale. */
  rms: number;
  peakDbfs: number | null;
  rmsDbfs: number | null;
}

export interface AudioDescription {
  path: string;
  durationMs: number;
  sampleRate: 48_000;
  channels: 2;
  bitsPerSample: 16;
  encoding: 'pcm_s16le';
  frames: number;
  levels: AudioLevels;
}

export interface AudioSliceResult extends AudioDescription {
  action: 'slice';
  fromMs: number;
  toMs: number;
  source: string;
}

export interface SpectrogramAxes {
  time: {
    unit: 'ms';
    direction: 'left-to-right';
    interval: '[fromMs,toMs)';
    fromMs: number;
    toMs: number;
    firstColumnCenterMs: number;
    columnStepMs: number;
  };
  frequency: {
    unit: 'Hz';
    direction: 'bottom-to-top';
    minHz: 0;
    maxHz: 24_000;
    binHz: number;
    topRowHz: 24_000;
    rowStepHz: number;
  };
}

export interface SpectrogramScale {
  quantity: 'magnitude';
  unit: 'dBFS';
  min: -100;
  max: 0;
  encoding: 'grayscale';
  mapping: 'linear';
  pixelMin: 0;
  pixelMax: 255;
  low: '#000000';
  high: '#ffffff';
  clipping: true;
}

export interface AudioSpectrumResult extends AudioDescription {
  action: 'spectrum';
  fromMs: number;
  toMs: number;
  source: string;
  dominantHz: number | null;
  width: number;
  height: number;
  fftSize: 2_048;
  window: 'hann';
  channelAggregation: 'mean-power';
  axes: SpectrogramAxes;
  scale: SpectrogramScale;
}

export type AudioAnalysisResult = AudioSliceResult | AudioSpectrumResult;

export interface AudioAnalysisRequest {
  action: 'slice' | 'spectrum';
  fromMs?: number | undefined;
  toMs?: number | undefined;
}

interface ValidatedWav {
  path: string;
  bytes: Buffer;
  frames: number;
  durationMs: number;
}

/** Describes a canonical managed-audio WAV without creating any output files. */
export async function describeAudio(file: string): Promise<AudioDescription> {
  const wav = await readCanonicalWav(file);
  return description(wav.path, wav.durationMs, wav.frames, levels(wav.bytes, 0, wav.frames));
}

/** Creates a unique sibling WAV slice or time/frequency spectrogram. */
export async function analyzeAudio(
  file: string,
  request: AudioAnalysisRequest,
): Promise<AudioAnalysisResult> {
  const wav = await readCanonicalWav(file);
  const { fromMs, toMs, fromFrame, toFrame } = interval(request, wav.durationMs);
  const selectedLevels = levels(wav.bytes, fromFrame, toFrame);

  if (request.action === 'slice') {
    // Reuse the bytes before the interval for the header. Only the in-memory view is changed.
    const output = wav.bytes.subarray(fromFrame * BLOCK_ALIGN, HEADER_BYTES + toFrame * BLOCK_ALIGN);
    if (fromFrame !== 0) wav.bytes.copy(output, 0, 0, HEADER_BYTES);
    output.writeUInt32LE(output.length - 8, 4);
    output.writeUInt32LE(output.length - HEADER_BYTES, 40);
    const path = await writeUniqueSibling(wav.path, 'slice', '.wav', output);
    return {
      action: 'slice',
      ...description(path, toMs - fromMs, toFrame - fromFrame, selectedLevels),
      fromMs,
      toMs,
      source: wav.path,
    };
  }

  if (request.action !== 'spectrum') {
    throw new Error(`Unsupported audio analysis action: ${String(request.action)}`);
  }

  const spectrum = renderSpectrum(wav.bytes, fromFrame, toFrame, selectedLevels.peak === 0);
  const path = await writeUniqueSibling(wav.path, 'spectrum', '.png', PNG.sync.write(spectrum.image));
  return {
    action: 'spectrum',
    ...description(path, toMs - fromMs, toFrame - fromFrame, selectedLevels),
    fromMs,
    toMs,
    source: wav.path,
    dominantHz: spectrum.dominantHz,
    width: spectrum.image.width,
    height: spectrum.image.height,
    fftSize: FFT_SIZE,
    window: 'hann',
    channelAggregation: 'mean-power',
    axes: {
      time: {
        unit: 'ms',
        direction: 'left-to-right',
        interval: '[fromMs,toMs)',
        fromMs,
        toMs,
        firstColumnCenterMs: fromMs + (toMs - fromMs) / (2 * spectrum.image.width),
        columnStepMs: (toMs - fromMs) / spectrum.image.width,
      },
      frequency: {
        unit: 'Hz',
        direction: 'bottom-to-top',
        minHz: 0,
        maxHz: 24_000,
        binHz: SAMPLE_RATE / FFT_SIZE,
        topRowHz: 24_000,
        rowStepHz: -SAMPLE_RATE / FFT_SIZE,
      },
    },
    scale: {
      quantity: 'magnitude',
      unit: 'dBFS',
      min: MIN_DBFS,
      max: MAX_DBFS,
      encoding: 'grayscale',
      mapping: 'linear',
      pixelMin: 0,
      pixelMax: 255,
      low: '#000000',
      high: '#ffffff',
      clipping: true,
    },
  };
}

function description(path: string, durationMs: number, frames: number, audioLevels: AudioLevels): AudioDescription {
  return {
    path,
    durationMs,
    sampleRate: SAMPLE_RATE,
    channels: CHANNELS,
    bitsPerSample: BITS_PER_SAMPLE,
    encoding: 'pcm_s16le',
    frames,
    levels: audioLevels,
  };
}

async function readCanonicalWav(file: string): Promise<ValidatedWav> {
  const path = resolve(file);
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) throw new Error(`Audio input must not be a symbolic link: ${path}`);
  if (!entry.isFile()) throw new Error(`Audio input is not a regular file: ${path}`);
  if (entry.size > MAX_FILE_BYTES) {
    throw new Error(`Audio input exceeds the ${MAX_DURATION_MS}ms size limit: ${path}`);
  }
  if (entry.size < HEADER_BYTES) throw new Error(`Truncated WAV header: ${path}`);

  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw new Error(`Unable to open audio input without following symlinks: ${path}`, { cause: error });
  }

  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error(`Audio input changed while it was being opened: ${path}`);
    }
    if (opened.size !== entry.size) throw new Error(`Audio input changed size while it was being opened: ${path}`);

    const bytes = Buffer.allocUnsafe(entry.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (read.bytesRead === 0) throw new Error(`Truncated WAV data: ${path}`);
      offset += read.bytesRead;
    }
    const extra = Buffer.allocUnsafe(1);
    if ((await handle.read(extra, 0, 1, offset)).bytesRead !== 0) {
      throw new Error(`Audio input changed size while it was being read: ${path}`);
    }
    return validateCanonicalWav(path, bytes);
  } finally {
    await handle.close();
  }
}

function validateCanonicalWav(path: string, bytes: Buffer): ValidatedWav {
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WAVE') {
    throw new Error(`Invalid WAV RIFF header: ${path}`);
  }
  if (bytes.readUInt32LE(4) !== bytes.length - 8) throw new Error(`Invalid WAV RIFF size: ${path}`);
  if (ascii(bytes, 12, 16) !== 'fmt ' || bytes.readUInt32LE(16) !== 16) {
    throw new Error(`WAV must have a canonical 16-byte fmt chunk: ${path}`);
  }
  if (bytes.readUInt16LE(20) !== 1) throw new Error(`WAV encoding must be PCM: ${path}`);
  if (bytes.readUInt16LE(22) !== CHANNELS) throw new Error(`WAV must be stereo: ${path}`);
  if (bytes.readUInt32LE(24) !== SAMPLE_RATE) throw new Error(`WAV sample rate must be ${SAMPLE_RATE}Hz: ${path}`);
  if (bytes.readUInt32LE(28) !== BYTE_RATE) throw new Error(`Invalid WAV byte rate: ${path}`);
  if (bytes.readUInt16LE(32) !== BLOCK_ALIGN) throw new Error(`Invalid WAV block alignment: ${path}`);
  if (bytes.readUInt16LE(34) !== BITS_PER_SAMPLE) throw new Error(`WAV samples must be signed 16-bit: ${path}`);
  if (ascii(bytes, 36, 40) !== 'data') throw new Error(`WAV must have a canonical data chunk at byte 36: ${path}`);

  const dataBytes = bytes.readUInt32LE(40);
  if (dataBytes !== bytes.length - HEADER_BYTES) throw new Error(`Truncated or trailing WAV data: ${path}`);
  if (dataBytes % BLOCK_ALIGN !== 0) throw new Error(`WAV data is not frame-aligned: ${path}`);
  const frames = dataBytes / BLOCK_ALIGN;
  if (frames === 0 || frames % FRAMES_PER_MS !== 0) {
    throw new Error(`WAV duration must be a positive integer number of milliseconds: ${path}`);
  }
  const durationMs = frames / FRAMES_PER_MS;
  if (durationMs > MAX_DURATION_MS) throw new Error(`WAV duration exceeds ${MAX_DURATION_MS}ms: ${path}`);
  return { path, bytes, frames, durationMs };
}

function ascii(bytes: Buffer, from: number, to: number): string {
  return bytes.toString('latin1', from, to);
}

function interval(
  request: AudioAnalysisRequest,
  durationMs: number,
): { fromMs: number; toMs: number; fromFrame: number; toFrame: number } {
  const fromMs = request.fromMs ?? 0;
  const toMs = request.toMs ?? durationMs;
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs)) {
    throw new Error('Audio interval bounds must be integer milliseconds');
  }
  if (fromMs < 0 || toMs > durationMs || fromMs >= toMs) {
    throw new Error(`Audio interval [${fromMs},${toMs}) is outside [0,${durationMs})`);
  }
  return {
    fromMs,
    toMs,
    fromFrame: fromMs * FRAMES_PER_MS,
    toFrame: toMs * FRAMES_PER_MS,
  };
}

function levels(bytes: Buffer, fromFrame: number, toFrame: number): AudioLevels {
  let peakSample = 0;
  let squareSum = 0;
  const firstSample = fromFrame * CHANNELS;
  const endSample = toFrame * CHANNELS;
  for (let index = firstSample; index < endSample; index += 1) {
    const sample = pcmSample(bytes, index);
    const magnitude = Math.abs(sample);
    if (magnitude > peakSample) peakSample = magnitude;
    const normalized = sample / 32_768;
    squareSum += normalized * normalized;
  }
  const peak = peakSample / 32_768;
  const rms = Math.sqrt(squareSum / (endSample - firstSample));
  return {
    peak,
    rms,
    peakDbfs: decibels(peak),
    rmsDbfs: decibels(rms),
  };
}

function decibels(value: number): number | null {
  return value === 0 ? null : 20 * Math.log10(value);
}

function pcmSample(bytes: Buffer, sampleIndex: number): number {
  return bytes.readInt16LE(HEADER_BYTES + sampleIndex * 2);
}

async function writeUniqueSibling(
  source: string,
  kind: 'slice' | 'spectrum',
  extension: '.wav' | '.png',
  bytes: Uint8Array,
): Promise<string> {
  const sourceExtension = extname(source);
  const stem = basename(source, sourceExtension);
  const path = join(dirname(source), `${stem}.${kind}-${randomUUID()}${extension}`);
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  return path;
}

function renderSpectrum(
  bytes: Buffer,
  fromFrame: number,
  toFrame: number,
  silent: boolean,
): { image: PNG; dominantHz: number | null } {
  const frameCount = toFrame - fromFrame;
  const width = Math.min(
    MAX_SPECTROGRAM_COLUMNS,
    Math.max(1, Math.ceil(frameCount / SPECTROGRAM_HOP_FRAMES)),
  );
  const image = new PNG({ width, height: FFT_BINS });
  if (silent) {
    image.data.fill(Buffer.from([0, 0, 0, 255]));
    return { image, dominantHz: null };
  }
  const window = hannWindow();
  const real = new Float64Array(FFT_SIZE);
  const imaginary = new Float64Array(FFT_SIZE);
  const power = new Float64Array(FFT_BINS);
  const aggregate = new Float64Array(FFT_BINS);

  for (let column = 0; column < width; column += 1) {
    const centerFrame = fromFrame + (column + 0.5) * frameCount / width;
    const windowSum = channelPower(bytes, fromFrame, toFrame, centerFrame, 0, window, real, imaginary, power, false);
    channelPower(bytes, fromFrame, toFrame, centerFrame, 1, window, real, imaginary, power, true);

    for (let bin = 0; bin < FFT_BINS; bin += 1) {
      const singleSidedFactor = bin === 0 || bin === FFT_SIZE / 2 ? 1 : 2;
      const meanPower = power[bin]! / 2;
      const amplitude = windowSum === 0 ? 0 : singleSidedFactor * Math.sqrt(meanPower) / windowSum;
      aggregate[bin] = aggregate[bin]! + amplitude * amplitude;
      const dbfs = amplitude === 0 ? Number.NEGATIVE_INFINITY : 20 * Math.log10(amplitude);
      const shade = Math.round(255 * Math.max(0, Math.min(1, (dbfs - MIN_DBFS) / (MAX_DBFS - MIN_DBFS))));
      const row = FFT_BINS - 1 - bin;
      const pixel = (row * width + column) * 4;
      image.data[pixel] = shade;
      image.data[pixel + 1] = shade;
      image.data[pixel + 2] = shade;
      image.data[pixel + 3] = 255;
    }
  }

  let dominant = 0;
  for (let bin = 1; bin < aggregate.length; bin++) {
    if (aggregate[bin]! > aggregate[dominant]!) dominant = bin;
  }
  // Interpolate the spectral peak between adjacent bins in log-power space.
  if (dominant > 0 && dominant + 1 < aggregate.length) {
    const left = Math.log(Math.max(aggregate[dominant - 1]!, Number.MIN_VALUE));
    const center = Math.log(aggregate[dominant]!);
    const right = Math.log(Math.max(aggregate[dominant + 1]!, Number.MIN_VALUE));
    const curvature = left - 2 * center + right;
    if (curvature !== 0) dominant += 0.5 * (left - right) / curvature;
  }
  return { image, dominantHz: dominant * SAMPLE_RATE / FFT_SIZE };
}

function hannWindow(): Float64Array {
  const window = new Float64Array(FFT_SIZE);
  for (let index = 0; index < FFT_SIZE; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos(2 * Math.PI * index / FFT_SIZE);
  }
  return window;
}

function channelPower(
  bytes: Buffer,
  fromFrame: number,
  toFrame: number,
  centerFrame: number,
  channel: 0 | 1,
  window: Float64Array,
  real: Float64Array,
  imaginary: Float64Array,
  power: Float64Array,
  add: boolean,
): number {
  real.fill(0);
  imaginary.fill(0);
  const firstFrame = Math.round(centerFrame - FFT_SIZE / 2);
  let windowSum = 0;
  for (let index = 0; index < FFT_SIZE; index += 1) {
    const frame = firstFrame + index;
    if (frame < fromFrame || frame >= toFrame) continue;
    const coefficient = window[index]!;
    real[index] = pcmSample(bytes, frame * CHANNELS + channel) / 32_768 * coefficient;
    windowSum += coefficient;
  }
  fft(real, imaginary);
  for (let bin = 0; bin < FFT_BINS; bin += 1) {
    const magnitudeSquared = real[bin]! * real[bin]! + imaginary[bin]! * imaginary[bin]!;
    power[bin] = add ? power[bin]! + magnitudeSquared : magnitudeSquared;
  }
  return windowSum;
}

function fft(real: Float64Array, imaginary: Float64Array): void {
  const size = real.length;
  for (let index = 1, reversed = 0; index < size; index += 1) {
    let bit = size >> 1;
    while ((reversed & bit) !== 0) {
      reversed ^= bit;
      bit >>= 1;
    }
    reversed ^= bit;
    if (index < reversed) {
      const realValue = real[index]!;
      real[index] = real[reversed]!;
      real[reversed] = realValue;
      const imaginaryValue = imaginary[index]!;
      imaginary[index] = imaginary[reversed]!;
      imaginary[reversed] = imaginaryValue;
    }
  }

  for (let length = 2; length <= size; length <<= 1) {
    const angle = -2 * Math.PI / length;
    const stepReal = Math.cos(angle);
    const stepImaginary = Math.sin(angle);
    for (let start = 0; start < size; start += length) {
      let twiddleReal = 1;
      let twiddleImaginary = 0;
      const half = length >> 1;
      for (let offset = 0; offset < half; offset += 1) {
        const even = start + offset;
        const odd = even + half;
        const oddReal = real[odd]! * twiddleReal - imaginary[odd]! * twiddleImaginary;
        const oddImaginary = real[odd]! * twiddleImaginary + imaginary[odd]! * twiddleReal;
        const evenReal = real[even]!;
        const evenImaginary = imaginary[even]!;
        real[even] = evenReal + oddReal;
        imaginary[even] = evenImaginary + oddImaginary;
        real[odd] = evenReal - oddReal;
        imaginary[odd] = evenImaginary - oddImaginary;
        const nextReal = twiddleReal * stepReal - twiddleImaginary * stepImaginary;
        twiddleImaginary = twiddleReal * stepImaginary + twiddleImaginary * stepReal;
        twiddleReal = nextReal;
      }
    }
  }
}
