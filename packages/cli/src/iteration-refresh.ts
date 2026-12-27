import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import yauzl from 'yauzl';
import { z } from 'zod';
import { debugJvm } from './debug.js';
import { RpcClient } from './rpc-client.js';
import { assertLease } from './service-lease.js';
import { exclusive, rejectSymlinkPath } from './sessions.js';
import { readTargetConfig } from './target.js';

export type IterationRefreshResult = {
  mode: 'unchanged' | 'resources' | 'hotswap' | 'restart';
  reason?: string;
};

type Options = { config: string; session: string; target: string };
type Stamp = z.infer<typeof stampSchema>;
type JarSnapshot = z.infer<typeof jarSnapshotSchema>;
type RefreshState = z.infer<typeof stateSchema>;

type InspectedJar = {
  source: string;
  snapshot: JarSnapshot;
  stamp: Stamp;
};

type OverlayEntry = {
  jar: number;
  hash: string;
};

const stampSchema = z.strictObject({
  dev: z.string(),
  ino: z.string(),
  size: z.string(),
  mtimeNs: z.string(),
  ctimeNs: z.string(),
});
const jarSnapshotSchema = z.strictObject({
  entries: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
  mixins: z.array(z.string()),
  unknownMixins: z.boolean(),
});
const stateSchema = z.strictObject({
  version: z.literal(1),
  mods: z.array(
    z.strictObject({
      source: z.string(),
      staged: z.string(),
      stagedStamp: stampSchema,
      baseline: jarSnapshotSchema,
      applied: jarSnapshotSchema,
      appliedStamp: stampSchema,
    }),
  ),
});

const RESOURCE_PREFIX = 'assets/';
const PACK_NAME = 'mchd-iteration';
const STATE_NAME = '.iteration-refresh.json';
const JSON_LIMIT = 1024 * 1024;

function restart(reason: string): IterationRefreshResult {
  return { mode: 'restart', reason };
}

function sameStamp(a: Stamp, b: Stamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function fileStamp(path: string): Promise<Stamp> {
  const value = await stat(path, { bigint: true });
  if (!value.isFile()) throw new Error(`Mod artifact is not a regular file: ${path}`);
  return {
    dev: String(value.dev),
    ino: String(value.ino),
    size: String(value.size),
    mtimeNs: String(value.mtimeNs),
    ctimeNs: String(value.ctimeNs),
  };
}

function safeEntryName(name: string): string {
  if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/'))
    throw new Error(`Unsafe JAR entry path: ${JSON.stringify(name)}`);
  const directory = name.endsWith('/');
  const parts = name.slice(0, directory ? -1 : undefined).split('/');
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error(`Unsafe JAR entry path: ${JSON.stringify(name)}`);
  return name;
}

function readArchive(path: string): Promise<JarSnapshot> {
  const { promise, resolve: done, reject } = Promise.withResolvers<JarSnapshot>();
  let settled = false;
  const fail = (error: unknown, zip?: yauzl.ZipFile) => {
    if (settled) return;
    settled = true;
    zip?.close();
    reject(error);
  };
  yauzl.open(path, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openError, zip) => {
    if (openError || !zip) return fail(openError ?? new Error(`Cannot open JAR: ${path}`));
    const entries: Record<string, string> = Object.create(null) as Record<string, string>;
    const json = new Map<string, string>();
    zip.once('error', (error) => fail(error, zip));
    zip.once('end', () => {
      if (settled) return;
      try {
        const parsed = parseMixins(entries, json);
        settled = true;
        done({ entries, ...parsed });
      } catch (error) {
        fail(error, zip);
      }
    });
    zip.on('entry', (entry) => {
      let name: string;
      try {
        name = safeEntryName(entry.fileName);
        if (entry.generalPurposeBitFlag & 1) throw new Error(`Encrypted JAR entry is unsupported: ${name}`);
      } catch (error) {
        fail(error, zip);
        return;
      }
      if (name.endsWith('/')) {
        zip.readEntry();
        return;
      }
      if (entries[name] !== undefined) {
        fail(new Error(`Duplicate JAR entry: ${name}`), zip);
        return;
      }
      zip.openReadStream(entry, (streamError, stream) => {
        if (streamError || !stream) return fail(streamError ?? new Error(`Cannot read ${name}`), zip);
        const digest = createHash('sha256');
        const keepJson = entry.uncompressedSize <= JSON_LIMIT &&
          (name === 'fabric.mod.json' ||
            (!name.startsWith('assets/') && !name.startsWith('data/') && name.endsWith('.json')));
        const chunks: Buffer[] = [];
        stream.on('data', (chunk: Buffer) => {
          digest.update(chunk);
          if (keepJson) chunks.push(chunk);
        });
        stream.once('error', (error) => fail(error, zip));
        stream.once('end', () => {
          if (settled) return;
          entries[name] = digest.digest('hex');
          if (keepJson) json.set(name, Buffer.concat(chunks).toString('utf8'));
          zip.readEntry();
        });
      });
    });
    zip.readEntry();
  });
  return promise;
}

function parseMixins(
  entries: Record<string, string>,
  json: Map<string, string>,
): Pick<JarSnapshot, 'mixins' | 'unknownMixins'> {
  const configs = new Set([...Object.keys(entries)].filter((name) => name.toLowerCase().endsWith('.mixins.json')));
  let unknownMixins = false;
  const fabric = json.get('fabric.mod.json');
  if (fabric) {
    try {
      const metadata = JSON.parse(fabric) as Record<string, unknown>;
      if (Array.isArray(metadata.mixins))
        for (const item of metadata.mixins) {
          const name = typeof item === 'string'
            ? item
            : item && typeof item === 'object' && 'config' in item && typeof item.config === 'string'
              ? item.config
              : undefined;
          if (name) configs.add(name);
          else unknownMixins = true;
        }
    } catch {
      unknownMixins = true;
    }
  }
  const classes = new Set<string>();
  for (const config of configs) {
    const content = json.get(config);
    if (!content) {
      unknownMixins = true;
      continue;
    }
    try {
      const value = JSON.parse(content) as Record<string, unknown>;
      const packageName = typeof value.package === 'string' ? value.package : '';
      for (const field of ['mixins', 'client', 'server']) {
        const names = value[field];
        if (!Array.isArray(names)) continue;
        for (const item of names) {
          if (typeof item !== 'string') {
            unknownMixins = true;
            continue;
          }
          const name = !packageName || item === packageName || item.startsWith(`${packageName}.`)
            ? item
            : `${packageName}.${item}`;
          classes.add(`${name.replaceAll('.', '/')}.class`);
        }
      }
    } catch {
      unknownMixins = true;
    }
  }
  return { mixins: [...classes].sort(), unknownMixins };
}

async function inspectJar(path: string, initial?: Stamp): Promise<InspectedJar> {
  const before = initial ?? await fileStamp(path);
  const snapshot = await readArchive(path);
  const after = await fileStamp(path);
  if (!sameStamp(before, after)) throw new Error(`JAR changed while it was being read: ${path}`);
  return { source: path, snapshot, stamp: after };
}
async function jarsUnchanged(jars: InspectedJar[]): Promise<boolean> {
  try {
    const stamps = await Promise.all(jars.map((jar) => fileStamp(jar.source)));
    return stamps.every((stamp, index) => sameStamp(stamp, jars[index]!.stamp));
  } catch {
    return false;
  }
}


function changedEntries(previous: JarSnapshot[], current: JarSnapshot[]) {
  const changes: { jar: number; name: string; before: string | undefined; after: string | undefined }[] = [];
  for (let jar = 0; jar < current.length; jar += 1) {
    const before = previous[jar]!.entries;
    const after = current[jar]!.entries;
    const names = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const name of names)
      if (before[name] !== after[name]) changes.push({ jar, name, before: before[name], after: after[name] });
  }
  return changes;
}

function isMixinClass(name: string, before: JarSnapshot, after: JarSnapshot): boolean {
  const lower = name.toLowerCase();
  return lower.includes('mixin') || before.unknownMixins || after.unknownMixins ||
    before.mixins.includes(name) || after.mixins.includes(name);
}

function buildOverlay(baseline: JarSnapshot[], current: JarSnapshot[]):
  { entries?: Map<string, OverlayEntry>; reason?: string } {
  const entries = new Map<string, OverlayEntry>();
  const baselineOwners = new Map<string, number>();
  const currentOwners = new Map<string, number>();
  for (const snapshots of [baseline, current] as const) {
    const owners = snapshots === baseline ? baselineOwners : currentOwners;
    for (const snapshot of snapshots)
      for (const name of Object.keys(snapshot.entries))
        if (name.startsWith(RESOURCE_PREFIX)) owners.set(name, (owners.get(name) ?? 0) + 1);
  }
  for (let jar = 0; jar < current.length; jar += 1) {
    const base = baseline[jar]!.entries;
    const next = current[jar]!.entries;
    for (const [name, hash] of Object.entries(next)) {
      if (!name.startsWith(RESOURCE_PREFIX) || hash === base[name]) continue;
      if ((baselineOwners.get(name) ?? 0) > 1 || (currentOwners.get(name) ?? 0) > 1)
        return { reason: `Resource ${name} is supplied by multiple mod JARs` };
      entries.set(name, { jar, hash });
    }
    for (const name of Object.keys(base))
      if (name.startsWith(RESOURCE_PREFIX) && next[name] === undefined)
        return { reason: `Resource deletion requires restart: ${name}` };
  }
  return { entries };
}

async function hashFile(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

async function overlayMatches(pack: string, expected: Map<string, OverlayEntry>): Promise<boolean> {
  let root;
  try {
    root = await lstat(pack);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return expected.size === 0;
    throw error;
  }
  if (!root.isDirectory() || root.isSymbolicLink() || expected.size === 0) return false;
  const found = new Set<string>();
  async function walk(directory: string, prefix = ''): Promise<boolean> {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (item.isSymbolicLink()) return false;
      const name = prefix ? `${prefix}/${item.name}` : item.name;
      const path = join(directory, item.name);
      if (item.isDirectory()) {
        if (!(await walk(path, name))) return false;
      } else if (item.isFile()) {
        if (name === 'pack.mcmeta') continue;
        const wanted = expected.get(name);
        if (!wanted || (await hashFile(path)) !== wanted.hash) return false;
        found.add(name);
      } else return false;
    }
    return true;
  }
  return (await walk(pack)) && found.size === expected.size;
}

function openZip(path: string): Promise<yauzl.ZipFile> {
  const { promise, resolve: resolveZip, reject: rejectZip } = Promise.withResolvers<yauzl.ZipFile>();
  yauzl.open(path, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (error, zip) => {
    if (error || !zip) rejectZip(error ?? new Error(`Cannot open JAR: ${path}`));
    else resolveZip(zip);
  });
  return promise;
}

async function extractSelected(
  path: string,
  expectedStamp: Stamp,
  selected: Map<string, OverlayEntry>,
  output: string,
): Promise<void> {
  if (!selected.size) return;
  if (!sameStamp(await fileStamp(path), expectedStamp)) throw new Error(`JAR changed before extraction: ${path}`);
  const zip = await openZip(path);
  const remaining = new Set(selected.keys());
  const { promise, resolve: complete, reject } = Promise.withResolvers<void>();
  let settled = false;
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    zip.close();
    reject(error);
  };
  zip.once('error', fail);
  zip.once('end', () => {
    if (settled) return;
    if (remaining.size) return fail(new Error(`JAR changed before resource extraction: ${path}`));
    settled = true;
    complete();
  });
  zip.on('entry', (entry) => {
    let name: string;
    try {
      name = safeEntryName(entry.fileName);
    } catch (error) {
      fail(error);
      return;
    }
    const wanted = selected.get(name);
    if (!wanted) {
      zip.readEntry();
      return;
    }
    zip.openReadStream(entry, async (error, stream) => {
      if (error || !stream) return fail(error ?? new Error(`Cannot read ${name}`));
      try {
        const destination = join(output, ...name.split('/'));
        const rel = relative(output, destination);
        if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(output, rel) !== destination)
          throw new Error(`Unsafe resource path: ${name}`);
        await mkdir(dirname(destination), { recursive: true });
        const digest = createHash('sha256');
        await pipeline(
          stream,
          new Transform({
            transform(chunk, _encoding, callback) {
              digest.update(chunk);
              callback(null, chunk);
            },
          }),
          createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
        );
        if (digest.digest('hex') !== wanted.hash) throw new Error(`JAR changed during extraction: ${path}`);
        remaining.delete(name);
        zip.readEntry();
      } catch (streamError) {
        fail(streamError);
      }
    });
  });
  zip.readEntry();
  await promise;
  if (!sameStamp(await fileStamp(path), expectedStamp)) throw new Error(`JAR changed during extraction: ${path}`);
}

async function stageOverlay(
  workspace: string,
  pack: string,
  overlay: Map<string, OverlayEntry>,
  current: InspectedJar[],
) {
  const temporary = join(workspace, `.${PACK_NAME}.${randomUUID()}.tmp`);
  const backup = join(workspace, `.${PACK_NAME}.${randomUUID()}.old`);
  let backedUp = false;
  let installed = false;
  try {
    await mkdir(dirname(pack), { recursive: true, mode: 0o700 });
    if (overlay.size) {
      await mkdir(temporary, { mode: 0o700 });
      for (let jar = 0; jar < current.length; jar += 1) {
        const selected = new Map([...overlay].filter(([, item]) => item.jar === jar));
        await extractSelected(current[jar]!.source, current[jar]!.stamp, selected, temporary);
      }
    }
    try {
      await rename(pack, backup);
      backedUp = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (overlay.size) {
      await rename(temporary, pack);
      installed = true;
    }
    return {
      async commit() {
        if (backedUp) await rm(backup, { recursive: true, force: true });
      },
      async rollback() {
        if (installed) await rm(pack, { recursive: true, force: true });
        if (backedUp) await rename(backup, pack);
      },
    };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    if (installed) await rm(pack, { recursive: true, force: true });
    if (backedUp) await rename(backup, pack).catch(() => undefined);
    throw error;
  }
}

async function writeState(path: string, state: RefreshState): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600, flag: 'wx' });
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readState(path: string): Promise<RefreshState | undefined | 'invalid'> {
  try {
    return stateSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return 'invalid';
  }
}

export async function refreshIteration(options: Options, project: ProjectConfig, beforeChange?: () => Promise<void>): Promise<IterationRefreshResult> {
  const instance = await readTargetConfig(options);
  if (instance.projectRoot !== project.projectRoot) throw new Error('Managed client belongs to another project');
  const workspace = dirname(instance.endpoint.tokenFile);
  await assertLease(workspace);
  return exclusive(join(workspace, '.iteration-refresh.lock'), async () => {
    const configured = project.runtime.options.mods;
    if (!Array.isArray(configured) || !configured.length ||
        configured.some((item) => typeof item !== 'string' || !item.trim()))
      return restart('Iteration refresh requires explicit prebuilt runtime.options.mods JARs');
    if (project.runtime.adapter !== instance.runtime.adapter ||
        JSON.stringify(configured) !== JSON.stringify(instance.runtime.options.mods))
      return restart('Runtime adapter or explicit mod JARs changed since the client started');

    const sources = configured.map((item) => resolve(project.projectRoot, item as string));
    const stagedNames = configured.map((item) => basename(item as string));
    const folded = stagedNames.map((name) => name.toLowerCase());
    if (new Set(folded).size !== folded.length) return restart('Explicit mod JAR filenames must be unique');

    const game = join(workspace, 'game');
    const pack = join(game, 'resourcepacks', PACK_NAME);
    const statePath = join(workspace, STATE_NAME);
    await rejectSymlinkPath(workspace, pack);
    await rejectSymlinkPath(workspace, statePath);

    const state = await readState(statePath);
    if (state === 'invalid') return restart('Iteration refresh state is invalid');
    const stagedPaths = stagedNames.map((name) => join(game, 'mods', name));
    let baseline: JarSnapshot[];
    let previous: JarSnapshot[];
    let stagedStamps: Stamp[];
    if (state) {
      if (state.mods.length !== sources.length || state.mods.some((mod, index) =>
        mod.source !== sources[index] || mod.staged !== stagedNames[index]))
        return restart('Explicit mod JAR set changed since the last iteration refresh');
      const stamps = await Promise.all(stagedPaths.map(fileStamp));
      if (stamps.some((stamp, index) => !sameStamp(stamp, state.mods[index]!.stagedStamp)))
        return restart('A staged mod JAR changed while the client was running');
      stagedStamps = stamps;
      baseline = state.mods.map((mod) => mod.baseline);
      previous = state.mods.map((mod) => mod.applied);
    } else {
      const staged = await Promise.all(stagedPaths.map((path) => inspectJar(path)));
      stagedStamps = staged.map((item) => item.stamp);
      baseline = staged.map((item) => item.snapshot);
      previous = baseline;
    }

    const current = await Promise.all(sources.map(async (source, index) => {
      const stamp = await fileStamp(source);
      const cached = state?.mods[index];
      return cached && sameStamp(stamp, cached.appliedStamp)
        ? { source, stamp, snapshot: cached.applied }
        : inspectJar(source, stamp);
    }));
    if (current.some((item, index) =>
      item.stamp.dev === stagedStamps[index]!.dev && item.stamp.ino === stagedStamps[index]!.ino))
      return restart('A source mod JAR aliases the staged JAR in use');
    const snapshots = current.map((item) => item.snapshot);
    const overlayResult = buildOverlay(baseline, snapshots);
    if (!overlayResult.entries) return restart(overlayResult.reason!);
    const overlay = overlayResult.entries;
    const overlayReady = await overlayMatches(pack, overlay);
    const changes = changedEntries(previous, snapshots);
    if (!changes.length && overlayReady) {
      if (!state) await writeState(statePath, {
        version: 1,
        mods: sources.map((source, index) => ({
          source,
          staged: stagedNames[index]!,
          stagedStamp: stagedStamps[index]!,
          baseline: baseline[index]!,
          applied: snapshots[index]!,
          appliedStamp: current[index]!.stamp,
        })),
      });
      return { mode: 'unchanged' };
    }

    if (beforeChange) await beforeChange();
    let resourceChanges = 0;
    let classChanges = 0;
    for (const change of changes) {
      if (change.name.startsWith(RESOURCE_PREFIX)) {
        const lower = change.name.toLowerCase();
        if (lower.includes('mixin') || lower.includes('refmap'))
          return restart(`Mixin resource changed: ${change.name}`);
        if (change.after === undefined) return restart(`Resource deletion requires restart: ${change.name}`);
        resourceChanges += 1;
      } else if (change.name.endsWith('.class') && change.before !== undefined && change.after !== undefined) {
        if (isMixinClass(change.name, previous[change.jar]!, snapshots[change.jar]!))
          return restart(`Mixin class changed: ${change.name}`);
        classChanges += 1;
      } else {
        const operation = change.before === undefined ? 'added' : change.after === undefined ? 'deleted' : 'changed';
        return restart(`Non-reloadable JAR entry ${operation}: ${change.name}`);
      }
    }
    if ((resourceChanges || !overlayReady) && classChanges)
      return restart('Class and resource changes must be applied by a restart');

    const nextState: RefreshState = {
      version: 1,
      mods: sources.map((source, index) => ({
        source,
        staged: stagedNames[index]!,
        stagedStamp: stagedStamps[index]!,
        baseline: baseline[index]!,
        applied: snapshots[index]!,
        appliedStamp: current[index]!.stamp,
      })),
    };
    if (resourceChanges || !overlayReady) {
      if (!(await jarsUnchanged(current))) return restart('A source mod JAR changed during refresh');
      const stagedOverlay = await stageOverlay(workspace, pack, overlay, current);
      try {
        const client = await RpcClient.fromEndpoint(instance.endpoint);
        const response = await client.call('resources.reload', {}, 120_000);
        if (!response || typeof response !== 'object' || !('ok' in response) || response.ok !== true)
          throw new Error('Resource reload did not report success');
        if (!(await jarsUnchanged(current))) throw new Error('A source mod JAR changed during refresh');
        await stagedOverlay.commit();
      } catch (error) {
        await stagedOverlay.rollback().catch(() => undefined);
        return restart(`Resource reload failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await writeState(statePath, nextState);
      return { mode: 'resources' };
    }

    if (!instance.runtime.options.jdwpPort)
      return restart('Class changes require runtime.options.debug: true');
    if (!(await jarsUnchanged(current))) return restart('A source mod JAR changed during refresh');
    try {
      await debugJvm(options, { action: 'reload' });
      if (!(await jarsUnchanged(current))) throw new Error('A source mod JAR changed during refresh');
    } catch (error) {
      return restart(`JVM HotSwap unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    await writeState(statePath, nextState);
    return { mode: 'hotswap' };
  });
}
