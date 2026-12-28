import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { downloadIfMissing } from './download.js';

type Artifact = { sha1: string; size: number; url: string };
type Metadata = {
  downloads: { client: Artifact };
  assetIndex: Artifact & { id: string };
  libraries: { name: string; rules?: { action: string; os?: { name?: string } }[]; downloads?: { artifact?: Artifact & { path: string } } }[];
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

function launcherRoots() {
  const home = homedir();
  const data = process.platform === 'darwin' ? join(home, 'Library/Application Support')
    : process.platform === 'win32' ? process.env.APPDATA ?? join(home, 'AppData/Roaming')
    : process.env.XDG_DATA_HOME ?? join(home, '.local/share');
  const official = process.platform === 'darwin' ? join(data, 'minecraft')
    : join(process.platform === 'win32' ? data : home, '.minecraft');
  const launchers = ['HMCL', 'PCL', 'PCL2', 'MultiMC', 'PrismLauncher', 'PolyMC', 'PollyMC', 'UltimMC', 'ATLauncher'];
  return [ ...(process.env.MCHD_RESOURCE_ROOTS?.split(delimiter).filter(Boolean) ?? []), official,
    join(home, '.hmcl'), join(home, '.multimc'), join(home, 'MultiMC'),
    ...launchers.map(name => join(data, name)),
    ...(process.platform === 'win32' && process.env.LOCALAPPDATA
      ? launchers.map(name => join(process.env.LOCALAPPDATA!, name)) : []),
    ...(process.platform === 'linux' ? ['org.prismlauncher.PrismLauncher', 'org.polymc.PolyMC']
      .map(id => join(home, '.var/app', id, 'data', id.split('.')[2]!)) : []) ];
}

async function resourceDirectories(roots: string[]) {
  const directories = new Set<string>();
  for (const root of new Set(roots)) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (['assets', 'libraries', 'versions'].includes(entry.name)) directories.add(root);
      if (['.minecraft', 'minecraft'].includes(entry.name)) directories.add(join(root, entry.name));
    }
  }
  return [...directories];
}

// HMCL and PCL often name the vanilla client after the user's custom profile.
async function profileClients(roots: string[], version: string) {
  const clients: string[] = [];
  for (const root of roots) {
    const versions = join(root, 'versions');
    for (const entry of await readdir(versions, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && entry.name !== version) clients.push(join(versions, entry.name, `${entry.name}.jar`));
    }
  }
  return clients;
}

// Observations live for this preparation only. Sample untried sources first.
class SourceOrder {
  readonly strategy = process.env.MCHD_DOWNLOAD_STRATEGY ?? 'fallback';
  readonly speeds = new Map<string, number>();
  constructor() {
    if (!['official', 'fallback', 'mirror-first', 'auto'].includes(this.strategy)) {
      throw new Error('Expected MCHD_DOWNLOAD_STRATEGY=official, fallback, mirror-first or auto');
    }
  }
}

function downloadSources(url: string, order: SourceOrder) {
  if (order.strategy === 'official' || !process.env.MCHD_MIRRORS) return [url];
  const mirrors: string[] = [];
  const origin = new URL(url);
  const prefix: Record<string, string> = {
    'resources.download.minecraft.net': '/assets', 'libraries.minecraft.net': '/maven',
    'piston-data.mojang.com': '', 'launcher.mojang.com': '',
  };
  if (!Object.hasOwn(prefix, origin.hostname)) return [url];
  for (const value of process.env.MCHD_MIRRORS.split(',')) {
    if (!value.trim()) continue;
    const mirror = new URL(value.trim());
    if (mirror.protocol !== 'https:' || mirror.username || mirror.password || mirror.search || mirror.hash) {
      throw new Error('Expected HTTPS mirror base URL');
    }
    mirror.pathname = mirror.pathname.replace(/\/$/, '') + prefix[origin.hostname] + origin.pathname;
    mirrors.push(mirror.href);
  }
  if (order.strategy === 'mirror-first') return [...mirrors, url];
  const candidates = [url, ...mirrors];
  if (order.strategy === 'auto') {
    const score = (candidate: string) => order.speeds.get(new URL(candidate).origin) ?? Infinity;
    candidates.sort((a, b) => score(b) - score(a));
    const key = new URL(candidates[0]!).origin;
    if (!order.speeds.has(key)) order.speeds.set(key, 0);
  }
  return candidates;
}

async function ensure(sources: string[], destination: string, file: Artifact, signal: AbortSignal, order: SourceOrder) {
  if (await valid(destination, file, signal)) return false;
  for (const source of sources) if (await reuse(source, destination, file, signal)) return true;
  await mkdir(dirname(destination), { recursive: true });
  await rm(destination, { force: true });
  let failure: unknown;
  for (const url of downloadSources(file.url, order)) {
    const started = performance.now();
    // Never resume a different origin's partial content or trust its validators.
    const target = url === file.url ? destination : `${destination}.${createHash('sha256').update(url).digest('hex').slice(0, 16)}`;
    try {
      if (process.env.MCHD_PROGRESS === 'json') {
        const offset = await stat(`${target}.part`).then(s => s.size, () => 0);
        if (offset) console.error(JSON.stringify({ event: 'minecraft.resume', file: basename(destination), offset }));
      }
      await downloadIfMissing(url, target, basename(destination), signal);
      if (!await valid(target, file, signal)) {
        await rm(target);
        throw new Error(`${basename(destination)} does not match the Minecraft manifest`);
      }
      if (order.strategy === 'auto') {
        const key = new URL(url).origin;
        const sample = file.size / Math.max(1, performance.now() - started);
        const previous = order.speeds.get(key);
        order.speeds.set(key, previous ? previous * 0.6 + sample * 0.4 : sample);
      }
      if (target !== destination) {
        await rename(target, destination);
        await rm(`${destination}.part`, { force: true });
        await rm(`${destination}.part.meta`, { force: true });
      }
      return false;
    } catch (error) {
      signal.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code) throw error;
      if (order.strategy === 'auto') order.speeds.set(new URL(url).origin, 0);
      failure = error;
    }
  }
  throw failure;
}

export interface ResourcePlan {
  platform: string;
  architecture: string;
  loaderManaged: string[];
  checkOnly: boolean;
  missing: { path: string; bytes: number }[];
  bytes: number;
}

export interface SeedStats {
  index: boolean;
  client: boolean;
  libraries: number;
  assets: number;
}

export async function seedMinecraft(
  mc: string,
  version: string,
  signal: AbortSignal,
  caches = join(process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle'), 'caches'),
  roots = launcherRoots(),
  plan?: ResourcePlan,
) {
  const order = new SourceOrder();
  const base = join(mc, 'versions', version, version);
  const metadata: Metadata = JSON.parse(await readFile(`${base}.json`, 'utf8'));
  const loom = join(caches, 'fabric-loom');
  const index = metadata.assetIndex;
  if (!/^\d+$/.test(index.id)) throw new Error('Invalid Minecraft asset index');
  const indexPath = join(mc, 'assets', 'indexes', `${index.id}.json`);
  const jobs: (() => Promise<unknown>)[] = [];
  const installations = plan?.checkOnly ? [] : await resourceDirectories(roots);
  const cache = dirname(dirname(mc));
  for (const entry of plan?.checkOnly ? [] : await readdir(cache, { withFileTypes: true })) {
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
  const stats: SeedStats = { index: false, client: false, libraries: 0, assets: 0 };
  const downloads: { path: string; file: Artifact }[] = [];
  async function missing(path: string, file: Artifact) {
    if (!plan) return;
    plan.missing.push({ path, bytes: file.size });
    plan.bytes += file.size;
    if (!plan.checkOnly) downloads.push({ path, file });
  }
  if (plan?.checkOnly) {
    if (!await valid(`${base}.jar`, metadata.downloads.client, signal)) {
      await missing(`versions/${version}/${version}.jar`, metadata.downloads.client);
    }
    if (!await valid(indexPath, index, signal)) {
      await missing(`assets/indexes/${index.id}.json`, index);
      return stats;
    }
  } else {
    stats.index = await ensure([join(loom, 'assets', 'indexes', `${version}-${index.id}.json`),
      ...installations.map(root => join(root, 'assets', 'indexes', `${index.id}.json`))], indexPath, index, signal, order);
    stats.client = await ensure([join(loom, version, 'minecraft-client.jar'), ...installations.flatMap(root => [
      join(root, 'versions', version, `${version}.jar`),
      join(root, 'libraries/com/mojang/minecraft', version, `minecraft-${version}-client.jar`),
      join(root, 'libraries/com/mojang/minecraft', version, `minecraft-${version}.jar`),
    ]), ...await profileClients(installations, version)], `${base}.jar`, metadata.downloads.client, signal, order);
  }
  const objects: Record<string, { hash: string; size: number }> = JSON.parse(await readFile(indexPath, 'utf8')).objects;
  for (const { name, downloads, rules } of metadata.libraries) {
    if (plan && rules) {
      let allowed = false;
      for (const rule of rules) if (!rule.os?.name || rule.os.name === plan.platform) allowed = rule.action === 'allow';
      if (!allowed) continue;
    }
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
      // HeadlessMC substitutes ARM natives at the vanilla x86 path. Never overwrite
      // the platform-specific result with a manifest-matching x86 binary.
      if (plan?.platform === 'linux' && plan.architecture === 'arm64' && name.startsWith('org.lwjgl:') && name.endsWith(':natives-linux')) {
        plan.loaderManaged.push(path);
        if (plan.checkOnly && !await stat(destination).then(s => s.isFile() && s.size > 0, () => false)) await missing(path, file);
        return;
      }
      if (await valid(destination, file, signal)) return;
      if (plan?.checkOnly) return missing(path, file);
      if (await reuse(source, destination, file, signal)) { stats.libraries++; return; }
      for (const root of installations) {
        if (await reuse(join(root, path), destination, file, signal)) { stats.libraries++; return; }
      }
      await missing(path, file);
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
      const file = { sha1: hash, size, url: `https://resources.download.minecraft.net/${hash.slice(0, 2)}/${hash}` };
      if (await valid(destination, file, signal)) return;
      if (plan?.checkOnly) return missing(path, file);
      for (const source of assetRoots) if (await reuse(join(source, path), destination, file, signal)) { stats.assets++; return; }
      await missing(path, file);
    });
  }
  async function parallel(tasks: (() => Promise<unknown>)[]) {
    const queue = tasks.values();
    let failed = false;
    const workers = await Promise.allSettled(Array.from({ length: Math.min(tasks.length, 8) }, async () => {
      for (const job of queue) {
        if (failed) return;
        signal.throwIfAborted();
        try { await job(); }
        catch (error) { failed = true; throw error; }
      }
    }));
    for (const result of workers) if (result.status === 'rejected') throw result.reason;
  }
  await parallel(jobs);
  if (plan && downloads.length) {
    const start = performance.now();
    let completed = 0, bytes = 0, last = 0;
    function progress() {
      if (process.env.MCHD_PROGRESS !== 'json') return;
      const now = performance.now();
      if (completed && completed !== downloads.length && now - last < 500) return;
      last = now;
      console.error(JSON.stringify({ event: 'minecraft.resources', completed, files: downloads.length,
        bytes, totalBytes: plan!.bytes, percent: Math.floor(100 * completed / downloads.length),
        bytesPerSecond: Math.round(bytes * 1000 / Math.max(1, now - start)),
        etaSeconds: bytes ? Math.ceil((plan!.bytes - bytes) * (now - start) / (bytes * 1000)) : null }));
    }
    progress();
    const timer = process.env.MCHD_PROGRESS === 'json' ? setInterval(progress, 5000).unref() : undefined;
    try {
      await parallel(downloads.map(({path, file}) => async () => {
        await ensure([], join(mc, path), file, signal, order);
        completed++;
        bytes += file.size;
        progress();
      }));
    } finally { clearInterval(timer); }
  }
  return stats;
}
