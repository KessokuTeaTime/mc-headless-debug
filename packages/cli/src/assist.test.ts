import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { assist } from './assist.js';
import { compareReports } from './comparison.js';
import { readScenario } from './config.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mchd-assist-'));
  roots.push(root);
  const config = join(root, 'config.json');
  await writeFile(
    config,
    JSON.stringify({ schemaVersion: 1, runtime: { adapter: 'minecraft-java/26.3/fabric' }, endpoint: {} }),
  );
  return { root, config };
}

it('turns a changed HUD mixin into a repeatable survival scenario without launching the game', async () => {
  const { root, config } = await fixture();
  const path = 'src/main/java/test/HudMixin.java';
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), 'package test; @Mixin(Hud.class) class HudMixin {}');
  const result = await assist({ config, action: 'plan', changed: [path] });
  if (!('feature' in result)) throw new Error('Missing plan');
  expect(result.feature).toBe('hud');
  const suite = parse(await readFile(result.file, 'utf8'));
  const scenario = await readScenario(join(dirname(result.file), suite.steps[0].scenario));
  expect(scenario.steps[0]).toMatchObject({
    call: 'world.create',
    with: { gameMode: 'survival', seed: '1' },
  });
  expect(suite.steps[1]).toHaveProperty('temporal');
  await expect(assist({ config, action: 'verify', feature: 'network' })).rejects.toThrow(
    'multiplayer session',
  );
  await expect(assist({ config, action: 'plan', feature: 'config' })).rejects.toThrow('--label');
});

it('compares matching probes without mistaking a different assertion or a reset baseline for a fix', async () => {
  const { root } = await fixture();
  const before = join(root, 'before.json'),
    after = join(root, 'after.json');
  const base = {
    schemaVersion: 1,
    name: 'HUD',
    fingerprint: 'a'.repeat(64),
    target: 'alice',
    updateBaselines: false,
  };
  const row = {
    name: 'default',
    adapter: 'minecraft-java/26.3/fabric',
    environment: 'docker',
    durationMs: 123,
  };
  const step = (n: number) => ({ step: 2, progress: [], result: { metrics: { returnDistance: n } } });
  const original = {
    ...base,
    rows: [{ ...row, mods: { 'example.jar': 'v1' }, errors: ['missing transition'], steps: [step(0.25)] }],
  };
  const next = { ...base, rows: [{ ...row, mods: { 'example.jar': 'v2' }, errors: [], steps: [step(0)] }] };
  await writeFile(before, JSON.stringify(original));
  await writeFile(after, JSON.stringify(next));
  const change = await compareReports(before, after);
  expect(change.rows[0]).toMatchObject({
    status: 'now-passing',
    changedJars: ['example.jar'],
    steps: [{ delta: { 'metrics.returnDistance': -0.25 } }],
  });
  expect((await compareReports(after, before)).rows[0]?.status).toBe('regressed');
  await writeFile(after, JSON.stringify({ ...next, fingerprint: 'b'.repeat(64) }));
  await expect(compareReports(before, after)).rejects.toThrow('same scenario');
  await writeFile(after, JSON.stringify({ ...next, updateBaselines: true }));
  await expect(compareReports(before, after)).rejects.toThrow();
});
