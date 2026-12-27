import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { stageInstallation } from './cache.js';

let root: string;
let cache: string;
const signal = new AbortController().signal;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mchd-cache-'));
  cache = join(root, 'cache');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('prepares one template for concurrent clients but isolates their mutable files', async () => {
  let installs = 0;
  async function install(base: string) {
    installs++;
    await mkdir(join(base, 'minecraft'));
    await writeFile(join(base, 'minecraft', 'library'), 'original');
  }
  const [alice, bob] = await Promise.all(['alice', 'bob'].map(name =>
    stageInstallation(cache, ['fabric', '1'], join(root, name), signal, install)
  ));
  expect(installs).toBe(1);
  await writeFile(join(alice!, 'library'), 'modified');
  expect(await readFile(join(bob!, 'library'), 'utf8')).toBe('original');
  const next = await stageInstallation(cache, ['fabric', '1'], join(root, 'next'), signal, install);
  expect(await readFile(join(next, 'library'), 'utf8')).toBe('original');
  const restart = await stageInstallation(cache, ['fabric', '1'], join(root, 'alice'), signal, install);
  expect(await readFile(join(restart, 'library'), 'utf8')).toBe('modified');
  await stageInstallation(cache, ['fabric', '2'], join(root, 'alice'), signal, install);
  expect(installs).toBe(2);
});

it('never publishes an interrupted install and retries without sharing partial data', async () => {
  const state = join(root, 'client');
  const abort = new AbortController();
  await expect(stageInstallation(cache, ['test'], state, abort.signal, async base => {
    await mkdir(join(base, 'minecraft'));
    await writeFile(join(base, 'minecraft', 'profile'), 'incomplete');
    abort.abort();
  })).rejects.toThrow();
  const destination = await stageInstallation(cache, ['test'], state, signal, async base => {
    await writeFile(join(base, 'minecraft', 'profile'), 'ready');
  });
  expect(await readFile(join(destination, 'profile'), 'utf8')).toBe('ready');
});
