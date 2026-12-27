import { access, readFile } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { compareReports, sameEnvironment } from './comparison.js';
import type { regress } from './regression.js';
import { writeJson } from './sessions.js';

export type RegressionReport = Awaited<ReturnType<typeof regress>>;
const status = z.enum([
  'first-pass',
  'first-failure',
  'regressed',
  'now-passing',
  'still-passing',
  'still-failing',
]);
const entry = z.strictObject({
  status,
  timestamp: z.iso.datetime(),
  durationMs: z.number().nonnegative(),
  passed: z.boolean(),
  name: z.string(),
  fingerprint: z.string().length(64),
  target: z.string(),
  config: z.string(),
  adapter: z.string().optional(),
  environment: z.string().optional(),
  previous: z.string().optional(),
  comparison: z.string().optional(),
  report: z.string(),
});
export type RegressionHistoryEntry = z.infer<typeof entry>;
const history = z.strictObject({ schemaVersion: z.literal(1), entries: z.array(entry) });
const fileName = 'regression-history.json';

async function readHistory(
  directory: string,
): Promise<{ schemaVersion: 1; entries: RegressionHistoryEntry[] }> {
  try {
    return history.parse(JSON.parse(await readFile(join(directory, fileName), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, entries: [] };
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function compatible(a: RegressionHistoryEntry, b: RegressionHistoryEntry): boolean {
  return (
    a.fingerprint === b.fingerprint &&
    a.target === b.target &&
    a.adapter !== undefined &&
    a.adapter === b.adapter &&
    a.environment !== undefined &&
    b.environment !== undefined && sameEnvironment(a.environment, b.environment) &&
    a.config === b.config
  );
}

export async function recordRegression(
  dir: string,
  report: RegressionReport,
  baseline?: string,
): Promise<RegressionHistoryEntry> {
  const directory = resolve(dir);
  if (report.updateBaselines)
    throw new Error('Historical regression evidence requires updateBaselines to be false');
  if (report.rows.length !== 1 || report.rows[0]?.name !== 'default')
    throw new Error('Historical regression evidence requires one default row and does not support matrices');

  const row = report.rows[0];
  const reportPath = join(resolve(report.directory), 'report.json');
  if (!(await exists(reportPath))) throw new Error(`Regression report does not exist: ${reportPath}`);
  const passed = row.errors.length === 0;
  if (report.passed !== passed)
    throw new Error('Regression report pass state does not match its default row');

  const state = await readHistory(directory);
  if (state.entries.some((candidate) => candidate.report === reportPath))
    throw new Error(`Regression report is already recorded: ${reportPath}`);

  const base: RegressionHistoryEntry = {
    status: passed ? 'first-pass' : 'first-failure',
    timestamp: new Date().toISOString(),
    durationMs: row.durationMs,
    passed,
    name: report.name,
    fingerprint: report.fingerprint,
    target: report.target,
    config: resolve(row.config),
    ...(row.adapter === undefined ? {} : { adapter: row.adapter }),
    ...(row.environment === undefined ? {} : { environment: row.environment }),
    report: reportPath,
  };

  let previous: string | undefined;
  if (baseline !== undefined) {
    if (!isAbsolute(baseline) || basename(baseline) !== 'report.json')
      throw new Error('Regression baseline must be an absolute report.json path');
    previous = baseline;
    if (resolve(previous) === reportPath)
      throw new Error('Regression baseline and current report must differ');
  } else {
    for (let index = state.entries.length - 1; index >= 0; index--) {
      const candidate = state.entries[index]!;
      if (compatible(candidate, base) && (await exists(candidate.report))) {
        previous = candidate.report;
        break;
      }
    }
  }

  let result = base;
  if (previous !== undefined) {
    const comparison = await compareReports(previous, reportPath);
    const rowComparison = comparison.rows[0];
    if (!rowComparison) throw new Error('Regression comparison did not contain the default row');
    result = {
      ...base,
      status: status.parse(rowComparison.status),
      previous: resolve(previous),
      comparison: resolve(comparison.file),
    };
  }

  state.entries.push(result);
  await writeJson(join(directory, fileName), state);
  return result;
}

export async function latestRegression(dir: string): Promise<RegressionHistoryEntry | undefined> {
  const entries = (await readHistory(resolve(dir))).entries;
  return entries.at(-1);
}
