import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { lab } from './lab.js';
import { schedule } from './lab-queue.js';
import { exclusive } from './sessions.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'mchd-lab-'));
  roots.push(root);
  const file = join(root, 'lab.yaml');
  const jobs = ['one', 'two'].map((name) => ({
    name,
    config: `${name}/project.json`,
    suite: `${name}/suite.yaml`,
    inputs: ['src'],
  }));
  for (const job of jobs) {
    await mkdir(join(root, job.name, 'src'), { recursive: true });
    await writeFile(
      join(root, job.config),
      JSON.stringify({
        schemaVersion: 1,
        runtime: { adapter: 'test', options: { mods: ['mod.jar'] } },
        endpoint: {},
      }),
    );
    await writeFile(
      join(root, job.suite),
      `schemaVersion: 1\nname: ${job.name}\nsteps: [{scenario: missing.yaml}]\n`,
    );
  }
  await writeFile(file, JSON.stringify({ schemaVersion: 1, capacity: 2, jobs }));
  return { root, file, jobs };
}

it('reserves idle clients, overlaps independent jobs and serializes a shared build group', async () => {
  const tasks = [
    { name: 'cold', slots: 2, reserved: false },
    { name: 'build', slots: 1, reserved: false, group: 'gradle' },
    { name: 'other', slots: 1, reserved: false, group: 'gradle' },
    { name: 'warm', slots: 1, reserved: true },
  ];
  const active = new Set<string>();
  const overlap: string[][] = [];
  const gate = Promise.withResolvers<void>();
  const peak = await schedule(2, tasks, async (task) => {
    active.add(task.name);
    overlap.push([...active]);
    if (task.name === 'build') await gate.promise;
    if (task.name === 'warm') gate.resolve();
    active.delete(task.name);
  });
  expect(peak).toBe(2);
  expect(overlap).toContainEqual(['build', 'warm']);
  expect(overlap).toContainEqual(['other']);
  expect(overlap).toContainEqual(['cold']);
  expect(overlap.some((names) => names.includes('build') && names.includes('other'))).toBe(false);
});

it('retains ordered failure evidence and only reruns projects whose tracked inputs change', async () => {
  const { root, file } = await fixture();
  const run = () => lab({ action: 'run', file, changed: true });
  const first = await run();
  if (!('report' in first) || typeof first.report !== 'string') throw new Error('Expected batch evidence');
  expect(first).toMatchObject({
    passed: false,
    rows: [
      { name: 'one', state: 'failed' },
      { name: 'two', state: 'failed' },
    ],
  });
  const saved = JSON.parse(await readFile(first.report, 'utf8'));
  expect(saved.rows[0].errors[0]).toContain('one/missing.yaml');
  expect(saved.rows[1].errors[0]).toContain('two/missing.yaml');
  expect(await run()).toMatchObject({
    passed: false,
    rows: [{ state: 'unchanged' }, { state: 'unchanged' }],
  });
  for (const [fileName, content] of [
    ['src/Mod.java', 'class Mod {}'],
    ['mod.jar', 'updated'],
    ['missing.yaml', 'invalid scenario'],
  ] as const) {
    await writeFile(join(root, 'two', fileName), content);
    expect(await run()).toMatchObject({ passed: false, rows: [{ state: 'unchanged' }, { state: 'failed' }] });
  }
  expect(await lab({ action: 'run', file, failed: true, jobs: ['one'] })).toMatchObject({
    rows: [{ name: 'one', state: 'failed' }],
  });
  const lock = join(dirname(dirname(first.report)), 'scheduler.lock');
  await exclusive(lock, async () => {
    await expect(lab({ action: 'stop', file })).rejects.toThrow('busy');
    expect(await lab({ action: 'status', file })).toMatchObject({ rows: [{ name: 'one' }, { name: 'two' }] });
  });
  expect(await lab({ action: 'stop', file })).toMatchObject({ passed: true });
});

it('rejects ambiguous or oversized selections before launching', async () => {
  const { file, jobs } = await fixture();
  const warm = () => lab({ action: 'warm', file });
  await expect(lab({ action: 'run', file, jobs: ['unknown'] })).rejects.toThrow('Unknown lab job');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, capacity: 1, jobs }));
  await expect(warm()).rejects.toThrow('fit together');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, jobs: [jobs[0], { ...jobs[1], name: 'ONE' }] }));
  await expect(warm()).rejects.toThrow('Duplicate');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, jobs: [{ ...jobs[0], slots: 2 }] }));
  await expect(warm()).rejects.toThrow('exceeds');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, jobs: [{ ...jobs[0], feature: 'hud' }] }));
  await expect(warm()).rejects.toThrow('either');
});
