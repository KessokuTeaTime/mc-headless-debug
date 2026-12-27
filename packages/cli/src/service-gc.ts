import { constants } from 'node:fs';
import { chmod, copyFile, lstat, open, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readProjectConfig } from './config.js';
import { getClientStatus, pruneSession, rejectSymlinkPath } from './sessions.js';
import { readTargetConfig } from './target.js';

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const SCREENSHOT = /\.png$/i;

type ScreenshotCollection = {
  files: number;
  duplicates: string[];
  reclaimableBytes: number;
  reclaimedBytes: number;
};

export type CollectionResult = {
  session: string;
  applied: boolean;
  stale: boolean;
  paths: string[];
  screenshots: ScreenshotCollection;
};

type Screenshot = { path: string; size: number; digest: string };

function checkedAge(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`olderThanMs must be a finite non-negative number: ${value}`);
  }
  return value;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function targetNames(projectRoot: string, session: string): Promise<string[]> {
  if (!NAME.test(session) || session === '.' || session === '..') {
    throw new Error(`Invalid session name: ${session}`);
  }
  const root = resolve(projectRoot, '.mchd', 'sessions');
  const directory = join(root, session);
  await rejectSymlinkPath(root, directory);
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function rejectArtifactSymlinks(projectRoot: string, artifactRoot: string): Promise<void> {
  const root = resolve(projectRoot);
  const target = resolve(artifactRoot);
  const inside = relative(root, target);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(`Artifact path must be inside the project: ${target}`);
  }
  await rejectSymlinkPath(root, target);
}

async function screenshotFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Artifact path must not contain symlinks: ${path}`);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && SCREENSHOT.test(entry.name)) result.push(path);
    }
  }
  await visit(root);
  return result;
}

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  const file = await open(path, 'r');
  try {
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
  } finally {
    await file.close();
  }
  return hash.digest('hex');
}

async function identical(firstPath: string, secondPath: string): Promise<boolean> {
  const [first, second] = await Promise.all([open(firstPath, 'r'), open(secondPath, 'r')]);
  const firstBuffer = Buffer.allocUnsafe(64 * 1024);
  const secondBuffer = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  try {
    for (;;) {
      const [left, right] = await Promise.all([
        first.read(firstBuffer, 0, firstBuffer.length, position),
        second.read(secondBuffer, 0, secondBuffer.length, position),
      ]);
      if (left.bytesRead !== right.bytesRead) return false;
      if (!firstBuffer.subarray(0, left.bytesRead).equals(secondBuffer.subarray(0, right.bytesRead))) {
        return false;
      }
      if (left.bytesRead === 0) return true;
      position += left.bytesRead;
    }
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
}

async function inspectScreenshots(roots: string[]): Promise<Screenshot[]> {
  const paths = new Set<string>();
  for (const root of roots) for (const path of await screenshotFiles(root)) paths.add(path);
  const screenshots: Screenshot[] = [];
  for (const path of [...paths].sort()) {
    const info = await stat(path);
    screenshots.push({ path, size: info.size, digest: await digest(path) });
  }
  return screenshots;
}

function unsupportedClone(error: unknown): boolean {
  return ['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '');
}

async function replaceWithClone(source: string, destination: string): Promise<boolean> {
  const temporary = join(dirname(destination), `.${randomUUID()}.mchd-clone`);
  try {
    const [sourceInfo, before] = await Promise.all([lstat(source), lstat(destination)]);
    if (!sourceInfo.isFile() || !before.isFile() || sourceInfo.isSymbolicLink() || before.isSymbolicLink()) {
      throw new Error(`Screenshot path changed while collecting: ${destination}`);
    }
    await copyFile(source, temporary, constants.COPYFILE_FICLONE_FORCE);
    const current = await stat(temporary);
    if (before.size !== current.size || !(await identical(destination, temporary))) {
      throw new Error(`Screenshot changed while collecting: ${destination}`);
    }
    await chmod(temporary, before.mode);
    await utimes(temporary, before.atime, before.mtime);
    if ((await lstat(destination)).isSymbolicLink()) {
      throw new Error(`Screenshot path changed while collecting: ${destination}`);
    }
    await rename(temporary, destination);
    return true;
  } catch (error) {
    await rm(temporary, { force: true });
    if (unsupportedClone(error)) return false;
    throw error;
  }
}

/** Safely reclaim reproducible data belonging to a stopped, stale managed session. */
export async function collect(
  config: string,
  session: string,
  olderThanMs: number,
  apply = false,
): Promise<CollectionResult> {
  const age = checkedAge(olderThanMs);
  const project = await readProjectConfig(config);
  const targets = await targetNames(project.projectRoot, session);
  if (targets.length === 0) throw new Error(`Session has no targets: ${session}`);

  const artifactRoots: string[] = [];
  let stoppedAt = Number.NEGATIVE_INFINITY;
  for (const target of targets) {
    const [record, instance] = await Promise.all([
      getClientStatus(project, session, target),
      readTargetConfig({ config, session, target }),
    ]);
    if (record.status !== 'stopped' || record.runtimePid) {
      throw new Error(`Collection requires stopped targets: ${target} (${record.status})`);
    }
    const timestamp = Date.parse(record.stoppedAt ?? '');
    if (!Number.isFinite(timestamp)) throw new Error(`Stopped target has no valid stoppedAt: ${target}`);
    stoppedAt = Math.max(stoppedAt, timestamp);
    const expected = join(project.artifacts, 'sessions', session, target);
    if (instance.artifacts !== expected) throw new Error('Unexpected artifact directory');
    await rejectArtifactSymlinks(project.artifacts, instance.artifacts);
    artifactRoots.push(instance.artifacts);
  }

  const stale = Date.now() - stoppedAt >= age;
  if (!stale) {
    return {
      session,
      applied: false,
      stale: false,
      paths: [],
      screenshots: { files: 0, duplicates: [], reclaimableBytes: 0, reclaimedBytes: 0 },
    };
  }

  // Inspect all artifact paths before applying either operation: a symlink must
  // prevent the cache prune as well as screenshot replacement.
  const screenshots = await inspectScreenshots(artifactRoots);
  const pruned = await pruneSession(project, session, apply);
  const candidates = new Map<string, Screenshot[]>();
  const duplicates: string[] = [];
  let reclaimableBytes = 0;
  let reclaimedBytes = 0;
  let cloningSupported = true;
  for (const screenshot of screenshots) {
    const key = `${screenshot.size}:${screenshot.digest}`;
    const group = candidates.get(key) ?? [];
    let canonical: Screenshot | undefined;
    for (const candidate of group) {
      if (await identical(candidate.path, screenshot.path)) {
        canonical = candidate;
        break;
      }
    }
    if (!canonical) {
      group.push(screenshot);
      candidates.set(key, group);
      continue;
    }
    duplicates.push(screenshot.path);
    reclaimableBytes += screenshot.size;
    if (apply && cloningSupported) {
      cloningSupported = await replaceWithClone(canonical.path, screenshot.path);
      if (cloningSupported) reclaimedBytes += screenshot.size;
    }
  }

  return {
    session,
    applied: apply,
    stale: true,
    paths: pruned.paths,
    screenshots: { files: screenshots.length, duplicates, reclaimableBytes, reclaimedBytes },
  };
}
