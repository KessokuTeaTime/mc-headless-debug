import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, cp, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { downloadIfMissing } from './download.js';

async function present(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

// Publish a nonempty directory atomically. Reapers remove only the dead owner's
// unique file, never a replacement lock acquired by another waiting process.
async function populate(path: string, signal: AbortSignal, produce: () => Promise<void>) {
  if (await present(path)) return;
  const lock = `${path}.lock`;
  const owner = `${process.pid}-${randomUUID()}`;
  const pending = `${lock}.${owner}`;
  await mkdir(pending, { recursive: true });
  await writeFile(join(pending, owner), '');
  try {
    for (;;) {
      signal.throwIfAborted();
      try {
        await rename(pending, lock);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST' && code !== 'ENOTEMPTY' && code !== 'EPERM') throw error;
      }
      try {
        const [entry] = await readdir(lock);
        if (entry) {
          try {
            process.kill(Number(entry.split('-')[0]), 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
            await rm(join(lock, entry));
            await rmdir(lock);
          }
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
      if (await present(path)) return;
      await delay(150, undefined, { signal });
    }
    try {
      if (!await present(path)) await produce();
    } finally {
      await rm(join(lock, owner));
      // Another waiter may already have replaced the now-empty directory.
      await rmdir(lock).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
      });
    }
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

export async function stageJar(cache: string, url: string, destination: string, name: string, signal: AbortSignal) {
  const source = join(cache, basename(destination));
  await populate(source, signal, () => downloadIfMissing(url, source, name, signal));
  await copyFile(source, destination, constants.COPYFILE_FICLONE);
}

export function templateKey(identity: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
}

export async function stageInstallation(
  cache: string,
  identity: readonly unknown[],
  stateDirectory: string | undefined,
  signal: AbortSignal,
  install: (root: string) => Promise<void>
): Promise<string> {
  const key = templateKey(identity);
  const destination = stateDirectory && join(stateDirectory, `minecraft-${key}`);
  if (destination && await present(destination)) return destination;
  const root = join(cache, key);
  const source = join(root, 'minecraft');
  const marker = join(root, '.installed');
  await populate(marker, signal, async () => {
    await install(root);
    signal.throwIfAborted();
    await writeFile(marker, '');
  });
  if (!destination) return source;
  // Only the installer sees the shared cache. A running client can modify its
  // own libraries without altering another session or poisoning the template.
  const staging = `${destination}.partial`;
  await rm(staging, { recursive: true, force: true });
  await cp(source, staging, { recursive: true, mode: constants.COPYFILE_FICLONE });
  signal.throwIfAborted();
  await rename(staging, destination);
  return destination;
}
