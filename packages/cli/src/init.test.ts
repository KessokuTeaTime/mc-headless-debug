import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { readProjectConfig, readScenario } from './config.js';
import { initializeProject, smoke } from './init.js';
import { onboard } from './probe.js';

const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'mchd setup '));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it('does not initialize the wrong directory when a positional argument follows the mod list', async () => {
  const root = await project();
  await expect(initializeProject(root, { mods: ['example.jar', 'corrected'] })).rejects.toThrow('directory first');
  expect(await readdir(root)).toEqual([]);
});

it('previews the detected single loader without executing Gradle or leaving files', async () => {
  const dir = await project();
  const resources = join(dir, 'src/main/resources');
  await mkdir(resources, { recursive: true });
  await writeFile(
    join(resources, 'fabric.mod.json'),
    JSON.stringify({ id: 'test', depends: { unavailable: '*' } }),
  );
  await writeFile(join(dir, 'gradle.properties'), 'minecraft_version=26.1.2');
  const before = await readdir(dir);
  const result = await initializeProject(dir, { detect: true, preview: true });
  expect(result.config.runtime.adapter).toBe('minecraft-java/26.1.2/fabric');
  expect(result.detected?.missing).toContain('unavailable');
  await expect(initializeProject(dir, { detect: true })).rejects.toThrow('unavailable');
  await expect(initializeProject(dir, { loader: 'fabric', bridgeOnly: true })).rejects.toThrow('Choose');
  expect(await readdir(dir)).toEqual(before);
});

it('keeps an existing suite intact and rolls back the other files', async () => {
  const root = await project();
  await mkdir(join(root, 'scenarios'));
  const file = join(root, 'scenarios', 'smoke-suite.yaml');
  await writeFile(file, 'project suite');
  await expect(initializeProject(root)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readdir(root)).toEqual(['scenarios']);
  expect(await readdir(join(root, 'scenarios'))).toEqual(['smoke-suite.yaml']);
  expect(await readFile(file, 'utf8')).toBe('project suite');
});

it('refuses to write through a linked scenarios directory', async () => {
  const root = await project(),
    other = await project();
  await symlink(other, join(root, 'scenarios'), 'junction');
  await expect(initializeProject(root)).rejects.toThrow('symlink');
  expect(await readdir(other)).toEqual([]);
});

it('keeps an existing configuration authoritative and does not launch a failed preflight', async () => {
  const directory = await project();
  await initializeProject(directory, { adapter: 'minecraft-java/26.3/fabric', backend: 'native', mods: ['gone.jar'] });
  const before = await readdir(directory, { recursive: true });
  const result = await onboard({ directory, run: true });
  expect(result).toMatchObject({ route: 'smoke', ready: false, config: join(directory, 'mchd.config.yaml') });
  expect(result.checks).toContainEqual(expect.objectContaining({ name: 'Mod', status: 'error', detail: expect.stringContaining('gone.jar') }));
  await expect(onboard({ directory, loader: 'neoforge' })).rejects.toThrow('Use --probe');
  expect(await readdir(directory, { recursive: true })).toEqual(before);
  await rm(join(directory, 'scenarios/smoke-suite.yaml'));
  const missing = await onboard({ directory });
  expect(missing.checks).toContainEqual(expect.objectContaining({ name: 'Smoke suite', status: 'error' }));
});

it('never silently replaces an invalid config with a probe, and permits an explicit external run', async () => {
  const directory = await project();
  const output = join(await project(), 'runs');
  await writeFile(join(directory, 'mchd.config.yaml'), 'invalid config');
  await expect(onboard({ directory })).rejects.toThrow();
  const planned = await onboard({ directory, probe: true, output, adapter: 'minecraft-java/26.3/fabric', bridgeOnly: true });
  expect(planned).toMatchObject({ route: 'probe', backend: 'docker', adapter: 'minecraft-java/26.3/fabric' });
  expect(await readdir(directory)).toEqual(['mchd.config.yaml']);
  await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('writes a debug-ready project but refuses to launch when preflight fails', async () => {
  const root = await project();
  await initializeProject(root, {
    adapter: 'minecraft-java/26.3/neoforge',
    mods: ['missing.jar'],
    backend: 'native',
    debug: true,
  });
  const config = join(root, 'mchd.config.yaml');
  const data = await readProjectConfig(config);
  expect(data.runtime.options).toEqual({ build: false, mods: ['missing.jar'], debug: true });
  const scenario = await readScenario(join(root, 'scenarios/smoke.yaml'));
  expect(scenario.steps).toContainEqual(
    expect.objectContaining({ call: 'runtime.lifecycle', assert: { path: 'worldReady', equals: true } }),
  );
  const result = await smoke(config);
  expect(result.passed).toBe(false);
  expect(result.checks.some((c) => c.status === 'error' && c.detail.includes('missing.jar'))).toBe(true);
  expect(await readdir(root)).not.toContain('.mchd');
});
