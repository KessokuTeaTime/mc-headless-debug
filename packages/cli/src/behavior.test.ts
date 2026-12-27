import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parse } from 'yaml';
import { assist } from './assist.js';
import { behavior, isolate } from './behavior.js';
import { readProjectConfig } from './config.js';
import { readLab } from './lab-manifest.js';
import { suiteSchema } from './regression.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mchd-behavior-plan-'));
  roots.push(root);
  const file = join(root, 'experiment.yaml'),
    config = join(root, 'project.json');
  await writeFile(
    config,
    JSON.stringify({
      schemaVersion: 1,
      runtime: { adapter: 'test/client', options: { mods: ['support.jar'], build: true } },
      endpoint: {},
    }),
  );
  for (const jar of ['support.jar', 'one.jar', 'two.jar']) await writeFile(join(root, jar), jar);
  const source = 'one/src/main/java/dev';
  await mkdir(join(root, source), { recursive: true });
  await writeFile(
    join(root, source, 'Render.java'),
    `package dev;
import net.minecraft.client.gui.Hud;
@Mixin(Hud.class) class Render {
  @WrapMethod(method="extractItemHotbar") void render() { pose.rotate(Math.PI/2); }
}`,
  );
  await mkdir(join(root, 'two/src/main/java/dev'), { recursive: true });
  await writeFile(
    join(root, 'two/src/main/java/dev/Second.java'),
    `package dev;
import net.minecraft.client.gui.Hud;
@Mixin(Hud.class) class Second {
  @Inject(method="extractItemHotbar") void effect() {}
}`,
  );
  const input = {
    schemaVersion: 1,
    config: 'project.json',
    mods: [
      { name: 'one', source: 'one', jar: 'one.jar' },
      { name: 'two', source: 'two', jar: 'two.jar', checks: ['hud-fade'] },
    ],
  };
  await writeFile(file, JSON.stringify(input));
  return { file, input, root, config, source };
}

it('keeps the stimulus fixed while isolating shared libraries and changing only applicable assertions', async () => {
  const { file, config, root, source } = await fixture();
  const result = await behavior({ action: 'plan', file });
  if (!('cases' in result)) throw new Error('Missing plan');
  const jobs = (await readLab(result.labFile)).jobs;
  const runs = await Promise.all(
    jobs.map(async (job) => {
      const project = await readProjectConfig(job.config);
      const suite = suiteSchema.parse(parse(await readFile(job.suite!, 'utf8')));
      expect(project.runtime.options.build).toBe(false);
      return [job.name, project.runtime.options.mods ?? [], suite.steps[1]];
    }),
  );
  const shared = join(root, 'support.jar'),
    one = join(root, 'one.jar'),
    two = join(root, 'two.jar');
  const step = (orientation: string, transition: string) => ({
    hud: expect.objectContaining({ toggle: true, orientation, transition }),
  });
  expect(runs).toEqual([
    ['vanilla', [], step('horizontal', 'instant')],
    ['shared', [shared], step('horizontal', 'instant')],
    ['single-1', [shared, one], step('vertical', 'instant')],
    ['single-2', [shared, two], step('horizontal', 'fade')],
    ['combined', [shared, one, two], step('vertical', 'fade')],
  ]);
  expect(result.sharedMethods).toMatchObject([
    {
      method: 'net.minecraft.client.gui.Hud.extractItemHotbar',
      sites: [
        { mod: 'one', line: 4 },
        { mod: 'two', line: 4 },
      ],
    },
  ]);
  expect((await readProjectConfig(config)).runtime.options).toEqual({ mods: ['support.jar'], build: true });
  const inferred = await assist({ action: 'plan', config, changed: [`${source}/Render.java`] });
  expect(inferred).toMatchObject({ feature: 'vertical-hotbar' });
});

it('requires passing controls and a fresh matching reproduction to attribute conflicts', async () => {
  const signature = 'hud:missing-hotbar';
  const names = ['a', 'b', 'c'];
  const controls = names.map((name) => ({ name, members: [name], passed: true, errors: [] }));
  const combined = { name: 'combined', members: names, passed: false, errors: [signature], signature };
  const samples = [...controls, combined];
  const trial = async (members: string[]) =>
    members.includes('a') && members.includes('c')
      ? { ...combined, members }
      : { name: 'other', members, passed: true, errors: [] };
  expect(await isolate(samples, 8, trial)).toMatchObject({
    outcome: 'reproduced-conflict',
    conflict: { members: ['a', 'c'], minimal: true, confirmation: 'fail' },
  });
  expect(await isolate(samples, 0, trial)).toMatchObject({
    outcome: 'inconclusive',
    conflict: { launches: 0 },
  });
  expect(await isolate(samples, 1, async () => ({ ...combined, signature: 'mixin:other' }))).toMatchObject({
    outcome: 'inconclusive',
    conflict: { launches: 1 },
  });
  expect(await isolate([...samples, { ...combined, name: 'vanilla', members: [] }], 8, trial)).toEqual({
    outcome: 'control-failed',
  });
});

it('rejects aliased subjects and does not guess a behavior from a filename', async () => {
  const { file, input } = await fixture();
  input.mods[0]!.jar = 'support.jar';
  await writeFile(file, JSON.stringify(input));
  await expect(behavior({ action: 'plan', file })).rejects.toThrow('Duplicate JAR');
  await writeFile(
    file,
    JSON.stringify({ ...input, mods: [{ name: 'vertical-hotbar', source: 'two', jar: 'two.jar' }] }),
  );
  await expect(behavior({ action: 'plan', file })).rejects.toThrow('No behavior inferred');
});
