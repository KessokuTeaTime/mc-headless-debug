import { copyFile, lstat, mkdir, rename, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { rejectSymlinkPath } from './sessions.js';

const captureSchema = z.object({
  path: z.string(), durationMs: z.int().min(1).max(60_000), sampleRate: z.literal(48000), channels: z.literal(2)
});

// Guest paths (especially WSL) are not host paths. Only accept a generated file in this game.
export async function persistAudio(result: unknown, game: string, artifacts: string, saveAs?: string) {
  const capture = captureSchema.parse(result);
  const name = basename(capture.path);
  if (!/^mchd-audio-[0-9a-f-]{36}\.wav$/.test(name)) throw new Error('Invalid recording name');
  const source = join(game, name);
  await rejectSymlinkPath(game, source);
  const stat = await lstat(source);
  if (!stat.isFile() || stat.size !== 44 + capture.durationMs * 192) throw new Error('Incomplete game audio recording');
  const path = join(artifacts, saveAs ? `${saveAs}.wav` : name);
  await rejectSymlinkPath(artifacts, path);
  await mkdir(artifacts, { recursive: true });
  try {
    await rename(source, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyFile(source, path);
    await unlink(source);
  }
  return { ...capture, path };
}
