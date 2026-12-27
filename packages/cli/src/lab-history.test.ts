import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { latestRegression, recordRegression, type RegressionReport } from './lab-history.js';

const roots: string[] = [];
const fingerprint = 'a'.repeat(64);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-lab-history-'));
  roots.push(directory);
  return directory;
}

async function makeReport(
  directory: string,
  id: string,
  options: {
    passed: boolean;
    config: string;
    fingerprint?: string;
    target?: string;
    adapter?: string;
    environment?: string;
    durationMs?: number;
  },
): Promise<RegressionReport> {
  const run = join(directory, id);
  const evidence = join(run, 'case-default');
  await mkdir(evidence, { recursive: true });
  const report: RegressionReport = {
    schemaVersion: 1,
    name: 'check',
    fingerprint: options.fingerprint ?? fingerprint,
    directory: run,
    target: options.target ?? 'alice',
    updateBaselines: false,
    passed: options.passed,
    rows: [
      {
        name: 'default',
        config: options.config,
        session: `test-${id}`,
        adapter: options.adapter ?? 'test/client',
        environment: options.environment ?? '{"backend":"process"}',
        directory: evidence,
        durationMs: options.durationMs ?? 10,
        errors: options.passed ? [] : ['broken'],
        steps: [],
      },
    ],
  };
  await writeFile(join(run, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

it('selects the latest compatible project evidence across interleaved jobs', async () => {
  const directory = await root();
  const state = join(directory, 'state');
  const projectA = join(directory, 'a.yaml');
  const projectB = join(directory, 'b.yaml');
  const firstA = await makeReport(directory, 'a-1', {
    passed: false,
    config: projectA,
    durationMs: 17,
  });
  const originalEvidence = await readFile(join(firstA.directory, 'report.json'), 'utf8');

  const first = await recordRegression(state, firstA);
  expect(first).toMatchObject({ status: 'first-failure', durationMs: 17, passed: false });
  expect(first.previous).toBeUndefined();

  const unrelated = await makeReport(directory, 'b-1', { passed: false, config: projectB });
  expect((await recordRegression(state, unrelated)).status).toBe('first-failure');

  const fixed = await makeReport(directory, 'a-2', { passed: true, config: projectA });
  const result = await recordRegression(state, fixed);
  expect(result).toMatchObject({
    status: 'now-passing',
    previous: join(firstA.directory, 'report.json'),
    comparison: join(fixed.directory, 'comparison.json'),
    report: join(fixed.directory, 'report.json'),
  });
  expect(Date.parse(result.timestamp)).not.toBeNaN();
  expect(JSON.parse(await readFile(result.comparison!, 'utf8')).rows[0].status).toBe('now-passing');
  expect(await readFile(join(firstA.directory, 'report.json'), 'utf8')).toBe(originalEvidence);
  expect(await latestRegression(state)).toEqual(result);
});

it('falls back past deleted compatible evidence without losing history', async () => {
  const directory = await root();
  const state = join(directory, 'state');
  const config = join(directory, 'project.yaml');
  const oldest = await makeReport(directory, 'oldest', { passed: false, config });
  await recordRegression(state, oldest);
  const missing = await makeReport(directory, 'missing', { passed: false, config });
  expect((await recordRegression(state, missing)).status).toBe('still-failing');
  await rm(missing.directory, { recursive: true, force: true });

  const current = await makeReport(directory, 'current', { passed: true, config });
  const result = await recordRegression(state, current);
  expect(result.status).toBe('now-passing');
  expect(result.previous).toBe(join(oldest.directory, 'report.json'));
});

it('accepts an explicit negative-control baseline but exposes incompatibility errors', async () => {
  const directory = await root();
  const baseline = await makeReport(directory, 'control', {
    passed: true,
    config: join(directory, 'control-project.yaml'),
  });
  const current = await makeReport(directory, 'subject', {
    passed: false,
    config: join(directory, 'subject-project.yaml'),
  });
  const result = await recordRegression(
    join(directory, 'state'),
    current,
    join(baseline.directory, 'report.json'),
  );
  expect(result.status).toBe('regressed');
  expect(result.previous).toBe(join(baseline.directory, 'report.json'));

  const incompatible = await makeReport(directory, 'incompatible', {
    passed: true,
    config: join(directory, 'third-project.yaml'),
    fingerprint: 'b'.repeat(64),
  });
  await expect(
    recordRegression(join(directory, 'other-state'), incompatible, join(baseline.directory, 'report.json')),
  ).rejects.toThrow('same scenario');
  expect(await latestRegression(join(directory, 'other-state'))).toBeUndefined();
  await expect(recordRegression(join(directory, 'other-state'), incompatible, 'report.json')).rejects.toThrow(
    'absolute report.json',
  );
});

it('rejects matrix, baseline-update and duplicate report evidence', async () => {
  const directory = await root();
  const state = join(directory, 'state');
  const config = join(directory, 'project.yaml');
  const matrix = await makeReport(directory, 'matrix', { passed: true, config });
  matrix.rows[0]!.name = 'fabric';
  await expect(recordRegression(state, matrix)).rejects.toThrow('one default row');

  const updating = await makeReport(directory, 'updating', { passed: true, config });
  updating.updateBaselines = true;
  await expect(recordRegression(state, updating)).rejects.toThrow('updateBaselines');

  const report = await makeReport(directory, 'once', { passed: true, config });
  await recordRegression(state, report);
  await expect(recordRegression(state, report)).rejects.toThrow('already recorded');
});
