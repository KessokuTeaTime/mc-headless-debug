import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { gameCacheDirectory } from '@mc-headless-debug/engine';

const services = [
  'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
  'https://resources.download.minecraft.net/', 'https://libraries.minecraft.net/',
  'https://meta.fabricmc.net/v2/versions/loader', 'https://maven.fabricmc.net/',
  'https://maven.neoforged.net/releases/', 'https://repo.maven.apache.org/maven2/',
];

export async function checkUpstreams() {
  const urls = [...services, ...(process.env.MCHD_MIRRORS?.split(',').filter(Boolean) ?? [])];
  return Promise.all(urls.map(async url => {
    const target = new URL(url.trim());
    if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Expected HTTPS mirror base URL');
    const start = performance.now();
    try {
      const response = await fetch(target, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(8000) });
      return { host: target.host, reachable: true, status: response.status, ms: Math.round(performance.now() - start) };
    } catch (error) {
      const failure = error as Error & { cause?: NodeJS.ErrnoException };
      return { host: target.host, reachable: false, error: failure.cause?.code ?? failure.name, ms: Math.round(performance.now() - start) };
    }
  }));
}

async function digest(root: string) {
  const tree = createHash('sha256');
  let files = 0, bytes = 0;
  async function walk(relative: string) {
    const path = join(root, relative);
    const info = await lstat(path);
    if (info.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await walk(relative ? `${relative}/${child}` : child);
    } else {
      if (!info.isFile()) throw new Error(`Not a regular cache file: ${relative}`);
      const hash = createHash('sha256');
      for await (const data of createReadStream(path)) hash.update(data);
      tree.update(JSON.stringify([relative, hash.digest('hex')]));
      files++;
      bytes += info.size;
    }
  }
  await walk('');
  return { sha256: tree.digest('hex'), files, bytes };
}

export async function transferCache(action: string, directory: string, expected?: string) {
  if (action !== 'export' && action !== 'import') throw new Error('Choose cache export or import');
  const importing = action === 'import';
  if (importing && !expected?.match(/^[a-f0-9]{64}$/)) throw new Error('Provide the trusted export digest with --sha256');
  const cache = gameCacheDirectory(), folder = resolve(directory);
  const [source, destination] = importing ? [folder, cache] : [cache, folder];
  if (destination === source || destination.startsWith(source + sep)) throw new Error('Destination must be outside the source');
  if (await lstat(destination).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) {
    throw new Error('Destination already exists. Select a new folder or set MCHD_CACHE_DIR to an unused path.');
  }
  await mkdir(dirname(destination), { recursive: true });
  const tmp = await mkdtemp(join(dirname(destination), '.mchd-import-'));
  try {
    const templates: string[] = [];
    async function copy(path: string) {
      await cp(join(source, path), join(tmp, path), { recursive: true, mode: constants.COPYFILE_FICLONE,
        filter: async file => {
          const info = await lstat(file);
          if (!info.isDirectory() && !info.isFile()) throw new Error(`Unsupported cache entry: ${file}`);
          return true;
        } });
    }
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'launcher') {
        for (const jar of await readdir(join(source, 'launcher'))) {
          if (/^(?:headlessmc-launcher|asm)-[\d.]+\.jar$/.test(jar)) await copy(join('launcher', jar));
        }
      } else if (/^[a-f0-9]{24}$/.test(entry.name)) {
        const marker = join(entry.name, '.installed');
        if (!await stat(join(source, marker)).then(s => s.isFile(), () => false)) continue;
        await copy(join(entry.name, 'minecraft'));
        await copy(marker);
        templates.push(entry.name);
      }
    }
    if (!templates.length) throw new Error('No completed game templates');
    const result = await digest(tmp);
    if (importing && expected !== result.sha256) throw new Error('Cache SHA-256 mismatch');
    await rename(tmp, destination);
    return { destination, templates, ...result };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
