import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { scenarioTargetSchema as id } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { assist } from './assist.js';
import { latestRegression, recordRegression } from './lab-history.js';
import { jobInputs, readLab, type Job } from './lab-manifest.js';
import { poolStatus, releaseClient, warmClient } from './lab-pool.js';
import { schedule } from './lab-queue.js';
import { runLabRegression } from './regression.js';
import { exclusive, rejectSymlinkPath, writeJson } from './sessions.js';

export const labSchema = z.strictObject({
  action: z.enum(['status', 'warm', 'run', 'stop']),
  file: z.string().min(1),
  jobs: z.array(id).default([]),
  changed: z.boolean().default(false),
  failed: z.boolean().default(false),
});
const lastSchema = z.object({
  signature: z.string(),
  passed: z.boolean(),
  errors: z.array(z.string()),
  report: z.string().optional(),
});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Row = {
  name: string;
  slots: number;
  config: string;
  state: 'queued' | 'running' | 'warm' | 'passed' | 'failed' | 'unchanged' | 'skipped';
  errors: string[];
  session?: string;
  reused?: boolean;
  log?: string;
  report?: string;
  status?: string;
  previous?: string;
  comparison?: string;
  durationMs?: number;
};

async function optionalJson(path: string) {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function suiteFor(job: Job) {
  if (job.suite) return job.suite;
  const plan = await assist({
    action: 'plan',
    config: job.config,
    feature: job.feature,
    label: job.label,
    temporal: job.temporal,
  });
  if (!('feature' in plan)) throw new Error(`Missing generated suite for ${job.name}`);
  return plan.file;
}

export async function lab(input: z.input<typeof labSchema>) {
  const options = labSchema.parse(input);
  const { action, changed, failed } = options;
  if ((changed || failed) && (action !== 'run' || (changed && failed)))
    throw new Error('Choose either --changed or --failed for run');
  const file = await realpath(options.file);
  const state = join(dirname(file), '.mchd');
  const root = join(state, 'labs', createHash('sha256').update(file).digest('hex').slice(0, 24));
  const jobsDir = join(root, 'jobs');
  const dirFor = (name: string) => join(jobsDir, name.toLowerCase());
  await rejectSymlinkPath(state, jobsDir);
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  const activity = join(root, 'active.json');
  const spec = action === 'stop' && !options.jobs.length ? { jobs: [], capacity: 0 } : await readLab(file);
  const selected = spec.jobs.filter((job) => !options.jobs.length || options.jobs.includes(job.name));
  for (const name of options.jobs)
    if (!selected.some((job) => job.name === name)) throw new Error(`Unknown lab job: ${name}`);
  for (const job of selected) await rejectSymlinkPath(jobsDir, dirFor(job.name));
  const lastRun = async (dir: string) =>
    lastSchema.optional().parse(await optionalJson(join(dir, 'last.json')));
  if (action === 'status') {
    const rows = await Promise.all(
      selected.map(async ({ name, slots, config }) => {
        const dir = dirFor(name);
        const last = await lastRun(dir);
        return {
          name,
          slots,
          config,
          pool: await poolStatus(dir),
          latest: await latestRegression(dir),
          errors: last?.errors,
        };
      }),
    );
    return { action, file, capacity: spec.capacity, active: await optionalJson(activity), rows };
  }
  return exclusive(
    join(root, 'scheduler.lock'),
    async () => {
      const existing = (await readdir(jobsDir, { withFileTypes: true })).filter((item) => item.isDirectory());
      await rm(activity, { force: true });
      if (action === 'stop') {
        const names = options.jobs.length ? options.jobs : existing.map((item) => item.name);
        const rows = await Promise.all(
          names.map(async (name) => {
            try {
              await releaseClient(dirFor(name));
              return { name, errors: [] };
            } catch (error) {
              return { name, errors: [message(error)] };
            }
          }),
        );
        return { action, file, passed: rows.every((row) => !row.errors.length), rows };
      }
      if (action === 'warm' && selected.reduce((sum, job) => sum + job.slots, 0) > spec.capacity)
        throw new Error('Warm clients must fit together within capacity; select fewer jobs');
      const rows: Row[] = [];
      const tasks = [];
      for (const job of selected) {
        const dir = dirFor(job.name);
        const last = await lastRun(dir);
        const row: Row = {
          name: job.name,
          config: job.config,
          slots: job.slots,
          state: 'queued',
          errors: [],
        };
        rows.push(row);
        if (failed && last?.passed !== false) {
          row.state = 'skipped';
          continue;
        }
        let signature = '',
          group = job.group;
        try {
          ({ signature, group } = await jobInputs(job, changed));
        } catch (error) {
          row.errors.push(message(error));
          signature = JSON.stringify([job, row.errors]);
        }
        if (
          changed &&
          last?.signature === signature &&
          (!last.report ||
            (await access(last.report).then(
              () => true,
              () => false,
            )))
        ) {
          row.state = 'unchanged';
          row.errors = last.errors;
          if (last.report) row.report = last.report;
          continue;
        }
        tasks.push({ job, dir, row, signature, slots: job.slots, group, reserved: action === 'warm' });
      }
      const summary = { schemaVersion: 1, action, file, capacity: spec.capacity, rows } as const;
      if (!tasks.length) return { ...summary, passed: rows.every((row) => !row.errors.length), peakSlots: 0 };
      // Reserve idle clients before dispatch. Removed jobs and unused warmups
      // cannot invisibly consume capacity in later invocations.
      let remaining = spec.capacity;
      for (const item of existing) {
        const dir = join(jobsDir, item.name);
        const task = tasks.find((task) => task.dir === dir);
        if (task && task.slots <= remaining && (await poolStatus(dir))?.status === 'ready') {
          task.reserved = true;
          remaining -= task.slots;
        } else await releaseClient(dir);
      }
      const runDir = await mkdtemp(join(root, 'run-'));
      const report = join(runDir, 'summary.json');
      const startedAt = new Date().toISOString();
      const publish = () => writeJson(activity, { ...summary, report, pid: process.pid, startedAt });
      let updates = Promise.resolve();
      const update = () => (updates = updates.then(publish));
      try {
        const peakSlots = await schedule(spec.capacity, tasks, async ({ job, dir, row, signature }) => {
          const start = Date.now();
          row.state = 'running';
          await update();
          await mkdir(dir, { recursive: true, mode: 0o700 });
          try {
            if (!row.errors.length) {
              if (action === 'warm') {
                Object.assign(row, await warmClient(dir, job.config));
              } else {
                const result = await runLabRegression(dir, job.config, await suiteFor(job));
                const sample = result.rows[0]!;
                row.session = sample.session;
                row.reused = sample.reused === true;
                row.report = join(result.directory, 'report.json');
                row.errors.push(...sample.errors);
                const evidence = await recordRegression(dir, result, job.baseline);
                row.status = evidence.status;
                if (evidence.comparison) row.comparison = evidence.comparison;
                if (evidence.previous) row.previous = evidence.previous;
              }
            }
          } catch (error) {
            row.errors.push(message(error));
          }
          if (action === 'run' || row.errors.length) await releaseClient(dir);
          row.durationMs = Date.now() - start;
          row.state = row.errors.length ? 'failed' : action === 'warm' ? 'warm' : 'passed';
          if (action === 'run')
            await writeJson(join(dir, 'last.json'), {
              signature,
              passed: !row.errors.length,
              errors: row.errors,
              report: row.report,
            });
          await update();
        });
        const result = {
          ...summary,
          report,
          startedAt,
          peakSlots,
          passed: rows.every((row) => !row.errors.length),
        };
        await writeJson(report, result);
        return result;
      } finally {
        await rm(activity, { force: true });
      }
    },
    false,
  );
}
