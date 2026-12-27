#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

// The Skill and the distribution are versioned together. Never install a floating latest.
const pinned = '0.1.0';
const home = resolve(process.env.MCHD_AGENT_HOME || join(homedir(), '.mchd', 'tools'));
const windows = process.platform === 'win32';
const packageName = 'mc-headless-debug';
const releaseApi = 'https://api.github.com/repos/KessokuTeaTime/mc-headless-debug/releases/tags';
const maxBytes = 64 * 1024 * 1024;

function healthy(tool, version) {
  try {
    // Older builds also report 0.1.0. Ask for the bundled bridge inventory rather than trusting --version.
    const report = execFileSync(tool.command, [...tool.args, 'adapter', 'list', '--bundled', '--json'], {
      encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const installed = JSON.parse(report);
    return installed.version === version && installed.adapters?.length >= 8;
  } catch {
    return false;
  }
}

function privateTool(root) {
  return { command: process.execPath, args: [join(root, 'node_modules', packageName, 'bin', 'mchd.js')] };
}

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}. Use a trusted offline Skill or --archive.`);
  if (response.url.startsWith('http:') && !url.startsWith('http:')) throw new Error('Refusing an insecure redirect');
  return response;
}

async function sourceFor(options, version, filename, current) {
  let source = options.archive;
  let checksum = options.sha256;
  const bundled = join(import.meta.dirname, '..', 'assets', filename);
  if (!source && existsSync(bundled)) source = bundled;
  if (!source && current && !options.update && (!checksum || checksum.toLowerCase() === current.sha256) && existsSync(current.archive)) {
    source = current.archive;
    checksum ??= current.sha256;
  }
  if (!source) {
    if (options.offline) throw new Error(`No offline ${filename} available. Provide --archive or use the offline Skill.`);
    const release = await (await download(`${releaseApi}/v${version}`)).json();
    const asset = release.assets?.find(item => item.name === filename);
    if (release.tag_name !== `v${version}` || !asset?.digest?.startsWith('sha256:')) {
      throw new Error(`Release v${version} has no ${filename} with a SHA-256 digest`);
    }
    source = asset.browser_download_url;
    checksum ??= asset.digest.slice(7);
  }
  const remote = /^https?:/i.test(source);
  if (remote) {
    const url = new URL(source);
    if (options.offline) throw new Error('--offline forbids downloading an archive');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Archive downloads require HTTPS');
    }
  } else {
    source = resolve(source);
    checksum ??= (await readFile(`${source}.sha256`, 'utf8')).trim().split(/\s+/)[0];
  }
  if (!/^[a-f0-9]{64}$/i.test(checksum ?? '')) throw new Error('A trusted --sha256 digest is required');
  return { source, remote, sha256: checksum.toLowerCase() };
}

async function stageArchive(input, destination) {
  const hash = createHash('sha256');
  let bytes = 0;
  const stream = input.remote ? (await download(input.source)).body : createReadStream(input.source);
  await pipeline(stream, new Transform({
    transform(chunk, _, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) return done(new Error('Installer exceeds 64 MiB'));
      hash.update(chunk);
      done(null, chunk);
    },
  }), createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  if (hash.digest('hex') !== input.sha256) throw new Error('Installer SHA-256 mismatch; nothing was activated');
}

async function ensure(options) {
  const version = options.version ?? pinned;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected --version X.Y.Z');
  if (options.sha256 && !/^[0-9a-f]{64}$/i.test(options.sha256)) throw new Error('Invalid --sha256');
  const filename = `${packageName}-${version}.tgz`;
  const pointer = join(home, `${version}.json`);
  let current;
  if (existsSync(pointer)) {
    const text = await readFile(pointer, 'utf8');
    let record;
    try { record = JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (record && /^install-[a-zA-Z0-9]+$/.test(record.directory) && /^[a-f0-9]{64}$/.test(record.sha256)) {
      const root = join(home, record.directory);
      current = { archive: join(root, filename), sha256: record.sha256, tool: privateTool(root) };
    }
  }
  if (!options.update && !options.archive) {
    if (current && (!options.sha256 || current.sha256 === options.sha256.toLowerCase()) && healthy(current.tool, version)) {
      return { ...current.tool, version, source: 'private', sha256: current.sha256 };
    }
    if (!options.sha256) {
      // npm creates .cmd shims on Windows. Run the corresponding JS entry without a shell.
      const pathTool = windows
        ? process.env.PATH?.split(';').filter(Boolean).map(dir => join(dir, 'node_modules', packageName, 'bin', 'mchd.js'))
          .find(file => existsSync(file))
        : undefined;
      const tool = pathTool ? { command: process.execPath, args: [pathTool] } : { command: 'mchd', args: [] };
      if (healthy(tool, version)) return { ...tool, version, source: 'PATH' };
    }
  }

  const input = await sourceFor(options, version, filename, current);
  if (options.archive && !options.update && current?.sha256 === input.sha256 && healthy(current.tool, version)) {
    return { ...current.tool, version, source: 'private', sha256: current.sha256 };
  }
  await mkdir(home, { recursive: true, mode: 0o700 });
  const disk = await statfs(home);
  if (disk.bavail * disk.bsize < 128 * 1024 * 1024) throw new Error(`Need 128 MiB free for installation in ${home}`);
  const stage = await mkdtemp(join(home, 'install-'));
  const archive = join(stage, filename);
  try {
    await stageArchive(input, archive);
    const npm = windows ? [process.execPath, join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')] : ['npm'];
    const cache = join(stage, 'npm-cache');
    execFileSync(npm[0], [...npm.slice(1), 'install', '--global=false', '--prefix', stage, '--offline', '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-save', '--no-package-lock', '--cache', cache, archive], {
      cwd: stage, stdio: ['ignore', 'ignore', 'pipe'], timeout: 180_000, windowsHide: true,
    });
    await rm(cache, { recursive: true, force: true });
    const tool = privateTool(stage);
    if (!healthy(tool, version)) throw new Error(`Installer does not provide a complete mchd ${version} with onboard support`);
    // Only switch after verification. Previously returned paths may still be serving MCP or a game.
    const next = join(stage, 'ready.json');
    await writeFile(next, JSON.stringify({ directory: basename(stage), sha256: input.sha256 }), { mode: 0o600 });
    await rename(next, pointer);
    return { ...tool, version, source: current ? 'replaced' : 'installed', sha256: input.sha256 };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const split = args.indexOf('--');
  const { values } = parseArgs({ args: split < 0 ? args : args.slice(0, split), options: {
    archive: { type: 'string' }, sha256: { type: 'string' }, version: { type: 'string' },
    offline: { type: 'boolean' }, update: { type: 'boolean' }, ensure: { type: 'boolean' },
  } });
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error(`Node.js 24+ required (found ${process.version})`);
  const tool = await ensure(values);
  if (values.ensure) {
    console.log(JSON.stringify(tool));
    return;
  }
  const command = split < 0 ? ['onboard'] : args.slice(split + 1);
  const child = spawn(tool.command, [...tool.args, ...command], { stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
  child.once('exit', code => { process.exitCode = code ?? 1; });
  child.once('error', fail);
}

function fail(error) {
  console.error(`mchd bootstrap: ${error.message}`);
  process.exitCode = 1;
}

main().catch(fail);
