#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

// The Skill and the distribution are versioned together. Never install a floating latest.
const pinned = '0.5.0';
const home = resolve(process.env.MCHD_AGENT_HOME || join(homedir(), '.mchd', 'tools'));
const windows = process.platform === 'win32';
const packageName = 'mc-headless-debug';
const repository = 'KessokuTeaTime/mc-headless-debug';
const maxBytes = 64 * 1024 * 1024;

const help = `Usage: node bootstrap.mjs [options] [-- <mchd command> [args...]]

Prepare mchd ${pinned} privately, then run onboard in the current project.
Preflight does not launch Minecraft. Requires Node.js 24+ with npm.

  -h, --help         Show this help without installing or downloading
  -V, --version      Print the Skill's pinned version without installing
  --version X.Y.Z    Select a different version for this invocation
  --ensure           Print JSON command and args without running mchd
  --offline          Forbid installer downloads (not game downloads)
  --archive PATH|URL Use a local .tgz with .sha256 sidecar or an HTTPS URL
  --sha256 HEX       Supply the trusted installer digest (required for URLs)
  --update           Reinstall the selected version, even if already healthy

Set MCHD_AGENT_HOME to override ~/.mchd/tools. Pass CLI options after --:
  node bootstrap.mjs -- onboard ../my-mod --loader fabric
  node bootstrap.mjs -- onboard ../my-mod --loader fabric --run
  node bootstrap.mjs -- mcp
  node bootstrap.mjs -- --help`;

function healthy(tool, version) {
  try {
    // Older builds also report 0.1.0. Ask for the bundled bridge inventory rather than trusting --version.
    const report = execFileSync(tool.command, [...tool.args, 'adapter', 'list', '--bundled', '--json'], {
      encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const installed = JSON.parse(report);
    return installed.version === version && installed.adapters?.length >= 10;
  } catch {
    return false;
  }
}

function privateTool(root) {
  return { command: process.execPath, args: [join(root, 'node_modules', packageName, 'bin', 'mchd.js')] };
}

class Interrupted extends Error {}

async function download(url, offset = 0) {
  let response;
  try {
    const headers = { 'Accept-Encoding': 'identity' };
    if (offset) headers.Range = `bytes=${offset}-`;
    response = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    throw new Interrupted(`Could not reach ${new URL(url).host} (${error.cause?.code ?? error.name}). Use the portable Skill with --offline or a local --archive.`, { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (offset && response.status === 416) return null;
    const Failure = [408, 502, 503, 504, 500].includes(response.status) ? Interrupted : Error;
    throw new Failure(`HTTP ${response.status} fetching from ${new URL(url).host}. Use a trusted offline Skill or --archive.`);
  }
  if (response.url.startsWith('http:') && !url.startsWith('http:')) throw new Error('Refusing an insecure redirect');
  return response;
}

async function sourceFor(options, version, filename, current) {
  let source = options.archive;
  let checksum = options.sha256;
  const bundled = join(import.meta.dirname, '..', 'assets', filename);
  if (!source && existsSync(bundled)) source = bundled;
  // The online release carries its own checksum, so first use needs no GitHub API quota.
  if (!source && !checksum && existsSync(`${bundled}.sha256`)) {
    checksum = (await readFile(`${bundled}.sha256`, 'utf8')).trim().split(/\s+/)[0];
  }
  if (!source && current && !options.update && (!checksum || checksum.toLowerCase() === current.sha256) && existsSync(current.archive)) {
    source = current.archive;
    checksum ??= current.sha256;
  }
  if (!source) {
    if (options.offline) throw new Error(`No offline ${filename} available. Provide --archive or use the offline Skill.`);
    if (!checksum) {
      // A Skill installed directly from source has no release-specific sidecar.
      const url = `https://api.github.com/repos/${repository}/releases/tags/v${version}`;
      const release = await (await download(url)).json();
      const asset = release.assets?.find(item => item.name === filename);
      if (release.tag_name !== `v${version}` || !asset?.digest?.startsWith('sha256:')) {
        throw new Error(`Release v${version} has no ${filename} with a SHA-256 digest`);
      }
      checksum = asset.digest.slice(7);
    }
    source = `https://github.com/${repository}/releases/download/v${version}/${filename}`;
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
    if (!checksum && !existsSync(`${source}.sha256`)) {
      throw new Error(`Missing ${source}.sha256. Download the matching checksum or pass --sha256 HEX.`);
    }
    checksum ??= (await readFile(`${source}.sha256`, 'utf8')).trim().split(/\s+/)[0];
  }
  if (!/^[a-f0-9]{64}$/i.test(checksum ?? '')) throw new Error('A trusted --sha256 digest is required');
  return { source, remote, sha256: checksum.toLowerCase() };
}

async function transfer(input, destination, offset) {
  const response = input.remote ? await download(input.source, offset) : undefined;
  if (response === null) {
    await rm(destination, { force: true });
    throw new Interrupted('Server rejected the saved offset');
  }
  let total;
  if (response?.status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (!range || Number(range[1]) !== offset || Number(range[2]) < offset || Number(range[2]) + 1 !== Number(range[3])) {
      await response.body?.cancel();
      throw new Error('Invalid installer Content-Range');
    }
    total = Number(range[3]);
  } else if (response) {
    // Mirrors without byte ranges return the entire archive.
    if (response.status !== 200) throw new Error(`Unexpected installer status ${response.status}`);
    offset = 0;
  }
  const hash = createHash('sha256');
  if (offset) for await (const chunk of createReadStream(destination)) hash.update(chunk);
  let bytes = offset;
  const stream = response ? response.body : createReadStream(input.source);
  await pipeline(stream, new Transform({
    transform(chunk, _, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) return done(new Error('Installer exceeds 64 MiB'));
      hash.update(chunk);
      done(null, chunk);
    },
  }), createWriteStream(destination, { flags: offset ? 'a' : 'w', mode: 0o600 })).catch(error => {
    if (response && (error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'ECONNRESET' || error.cause?.code?.startsWith?.('UND_ERR_'))) {
      throw new Interrupted('Installer transfer interrupted. Run again to resume or use the portable Skill.', { cause: error });
    }
    throw error;
  });
  if (total !== undefined && bytes !== total) throw new Error('Installer length does not match Content-Range');
  if (hash.digest('hex') !== input.sha256) throw new Error('Installer SHA-256 mismatch; nothing was activated');
}

async function stageArchive(input, destination) {
  if (!input.remote) return transfer(input, destination, 0);
  // Claim a partial file atomically. Concurrent installers never append to the same inode.
  const partial = join(home, `${input.sha256}.part`);
  try { await rename(partial, destination); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (let attempt = 0; ; attempt++) {
    const file = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file && (!file.isFile() || file.nlink !== 1 || file.size > maxBytes)) throw new Error('Invalid partial installer');
    try {
      return await transfer(input, destination, file?.size ?? 0);
    } catch (error) {
      if (!(error instanceof Interrupted)) throw error;
      if (attempt === 2) {
        if (existsSync(destination)) await rename(destination, partial);
        throw error;
      }
      await delay(300 * (2 ** attempt));
    }
  }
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
  const flags = split < 0 ? args : args.slice(0, split);
  if (flags.includes('--help') || flags.includes('-h')) {
    console.log(help);
    return;
  }
  if (flags.length === 1 && ['--version', '-V'].includes(flags[0])) {
    console.log(pinned);
    return;
  }
  const { values } = parseArgs({ args: flags, options: {
    archive: { type: 'string' }, sha256: { type: 'string' }, version: { type: 'string' },
    offline: { type: 'boolean' }, update: { type: 'boolean' }, ensure: { type: 'boolean' },
  } });
  if (values.ensure && split >= 0) throw new Error('--ensure only prepares the tool. Remove it to run a command after --.');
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
  if (error.name === 'TimeoutError') {
    console.error('mchd bootstrap: download timed out. Use the portable Skill with --offline or a local --archive.');
  } else if (typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')) {
    console.error(`mchd bootstrap: ${error.message}\nPass CLI arguments after --, e.g. node bootstrap.mjs -- onboard . --run. See node bootstrap.mjs --help.`);
  } else if (error.code === 'ENOENT' && error.path === 'npm') {
    console.error('mchd bootstrap: npm not found. Install Node.js 24+ with npm and check PATH.');
  } else {
    console.error(`mchd bootstrap: ${error.message}`);
  }
  process.exitCode = 1;
}

main().catch(fail);
