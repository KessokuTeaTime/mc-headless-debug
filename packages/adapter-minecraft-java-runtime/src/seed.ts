import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { downloadIfMissing } from './download.js';

type Artifact = { sha1: string; size: number; url: string };
type Metadata = {
  downloads: { client: Artifact };
  assetIndex: Artifact & { id: string };
  libraries: { name: string; downloads?: { artifact?: Artifact & { path: string } } }[];
};

async function valid(path: string, file: Artifact, signal: AbortSignal) {
  try {
    if ((await stat(path)).size !== file.size) return false;
    const hash = createHash('sha1');
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
    return hash.digest('hex') === file.sha1;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// The installer owns the destination exclusively. Never link a mutable game
// installation to Gradle or rely on filenames as a content identity.
async function reuse(source: string, destination: string, file: Artifact, signal: AbortSignal) {
  if (!(await valid(source, file, signal))) return false;
  await mkdir(dirname(destination), { recursive: true });
  const part = `${destination}.${randomUUID()}.tmp`;
  try {
    await copyFile(source, part, constants.COPYFILE_FICLONE);
    await rename(part, destination);
    return true;
  } finally {
    await rm(part, { force: true });
  }
}

async function ensure(source: string, destination: string, file: Artifact, signal: AbortSignal) {
  if ((await valid(destination, file, signal)) || (await reuse(source, destination, file, signal))) return;
  await mkdir(dirname(destination), { recursive: true });
  await rm(destination, { force: true });
  await downloadIfMissing(file.url, destination, basename(destination), signal);
  if (!(await valid(destination, file, signal))) {
    await rm(destination);
    throw new Error(`${basename(destination)} does not match the Minecraft manifest`);
  }
}

export async function seedMinecraft(
  mc: string,
  version: string,
  signal: AbortSignal,
  caches = join(process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle'), 'caches'),
) {
  const base = join(mc, 'versions', version, version);
  const metadata: Metadata = JSON.parse(await readFile(`${base}.json`, 'utf8'));
  const loom = join(caches, 'fabric-loom');
  const index = metadata.assetIndex;
  if (!/^\d+$/.test(index.id)) throw new Error('Invalid Minecraft asset index');
  const indexPath = join(mc, 'assets', 'indexes', `${index.id}.json`);
  await ensure(join(loom, 'assets', 'indexes', `${version}-${index.id}.json`), indexPath, index, signal);
  await ensure(join(loom, version, 'minecraft-client.jar'), `${base}.jar`, metadata.downloads.client, signal);
  const objects: Record<string, { hash: string; size: number }> = JSON.parse(
    await readFile(indexPath, 'utf8'),
  ).objects;
  const jobs: (() => Promise<unknown>)[] = [];
  const installations: string[] = [];
  const cache = dirname(dirname(mc));
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue;
    const root = join(cache, entry.name);
    if (
      await stat(join(root, '.installed')).then(
        () => true,
        () => false,
      )
    ) {
      installations.push(join(root, 'minecraft'));
    }
  }
  for (const { name, downloads } of metadata.libraries) {
    const file = downloads?.artifact;
    // Preserve the classifier and exact manifest path. HeadlessMC still selects
    // the platform at launch; never substitute a native based on its name alone.
    if (!file || !/^[\w.+/-]+$/.test(file.path) || file.path.includes('..')) continue;
    const [group, artifact, release] = name.split(':');
    if (
      !group ||
      !artifact ||
      !release ||
      !/^[\w.+:-]+$/.test(name) ||
      name.includes('..') ||
      !/^[a-f0-9]{40}$/.test(file.sha1)
    )
      continue;
    const source = join(
      caches,
      'modules-2',
      'files-2.1',
      group,
      artifact,
      release,
      file.sha1,
      basename(file.path),
    );
    jobs.push(async () => {
      const path = join('libraries', file.path);
      const destination = join(mc, path);
      if (await valid(destination, file, signal)) return;
      if (await reuse(source, destination, file, signal)) return;
      for (const root of installations) {
        if (await reuse(join(root, path), destination, file, signal)) return;
      }
    });
  }
  const assetRoots = [loom, ...installations];
  const seen = new Set<string>();
  for (const { hash, size } of Object.values(objects)) {
    if (!/^[a-f0-9]{40}$/.test(hash) || seen.has(hash)) continue;
    seen.add(hash);
    const path = join('assets', 'objects', hash.slice(0, 2), hash);
    jobs.push(async () => {
      const destination = join(mc, path);
      const file = { sha1: hash, size, url: '' };
      if (await valid(destination, file, signal)) return;
      for (const source of assetRoots) if (await reuse(join(source, path), destination, file, signal)) return;
    });
  }
  const queue = jobs.values();
  const workers = await Promise.allSettled(
    Array.from({ length: 8 }, async () => {
      for (const job of queue) {
        signal.throwIfAborted();
        await job();
      }
    }),
  );
  for (const result of workers) if (result.status === 'rejected') throw result.reason;
}
