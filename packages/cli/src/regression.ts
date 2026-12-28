import { createHash, randomUUID } from 'node:crypto';
import { installedMods, runtimeIdentity } from './comparison.js';
import { temporal, temporalSchema } from './temporal.js';
import { checkHud, hudSchema } from './hud.js';
import { animation, animationSchema } from './animation.js';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarioTargetSchema as target, type ProjectConfig } from '@mc-headless-debug/protocol';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { readProjectConfig, readScenario } from './config.js';
import { consistency, consistencySchema } from './consistency.js';
import { diagnose } from './diagnosis.js';
import { observe, waitForGame } from './interaction.js';
import { consumeClient, createLabSession, releaseClient } from './lab-pool.js';
import { network, networkSchema } from './network.js';
import { runScenarioFile, type TraceSummary } from './scenario-runner.js';
import { createSession, destroySession, listSessions, startClient, stopClient } from './sessions.js';
import { readTargetConfig } from './target.js';
import { readTimeline } from './timeline.js';
import { visual, visualSchema } from './visual.js';

const path = z.string().min(1);
export const suiteSchema = z.strictObject({
  schemaVersion: z.literal(1),
  name: path,
  matrix: z
    .array(z.strictObject({ name: target, config: path }))
    .min(1)
    .optional(),
  steps: z
    .array(
      z.union([
        z.strictObject({ scenario: path, target: target.optional() }),
        z.strictObject({ visual: visualSchema, target: target.optional() }),
        z.strictObject({ hud: hudSchema, target: target.optional() }),
        z.strictObject({ animation: animationSchema, target: target.optional() }),
        z.strictObject({ temporal: temporalSchema, target: target.optional() }),
        z.strictObject({ network: networkSchema, target: target.optional() }),
        z.strictObject({ compare: consistencySchema }),
      ]),
    )
    .min(1),
});
export const regressionSchema = z.strictObject({
  offline: z.boolean().optional(),
  file: path,
  config: path.optional(),
  session: target.optional(),
  target: target.default('alice'),
  updateBaselines: z.boolean().default(false),
});

type Result = {
  name: string;
  config: string;
  session: string;
  adapter?: string;
  environment?: string;
  connectedDuringRun?: boolean;
  traces?: TraceSummary[];
  mods?: Record<string, string>;
  reused?: boolean;
  exitCode?: number;
  directory: string;
  durationMs: number;
  errors: string[];
  steps: unknown[];
};
const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
const json = (file: string, value: unknown) => writeFile(file, JSON.stringify(value, null, 2) + '\n');

async function evidence(project: ProjectConfig, row: Result) {
  const { config, session, directory } = row;
  const clients = (await listSessions(project)).find((s) => s.session === session)?.clients ?? [];
  const tasks = clients.flatMap((client) => {
    const options = { config, session, target: client.target };
    const prefix = join(directory, client.target);
    const files = [
      copyFile(client.log, `${prefix}.log`),
      diagnose(options).then(async (report) => {
        await json(`${prefix}.diagnosis.json`, report);
        const crash = report.inspected.find((file) => file.startsWith('crash-reports/'));
        if (crash) await copyFile(join(dirname(client.config), 'game', crash), `${prefix}.crash.txt`);
      }),
      readTimeline(options, 250).then((records) => json(`${prefix}.timeline.json`, records)),
    ];
    if (client.status === 'ready' && client.role !== 'server')
      files.push(
        observe({ ...options, screenshot: true }).then(async (frame) => {
          await copyFile(frame.screenshot!, `${prefix}.png`);
          await json(`${prefix}.observation.json`, frame);
        }),
      );
    return files;
  });
  for (const result of await Promise.allSettled(tasks))
    if (result.status === 'rejected') row.errors.push(`Evidence: ${message(result.reason)}`);
}

const xml = (s: string) =>
  s
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
function junit(name: string, rows: Result[]) {
  const cases = rows.map(
    (row) =>
      `  <testcase name="${xml(row.name)}" classname="${xml(row.adapter ?? name)}" time="${row.durationMs / 1000}">${row.errors.length ? `<failure message="${xml(row.errors[0]!)}">${xml(row.errors.join('\n'))}</failure>` : ''}</testcase>`,
  );
  return `<testsuite name="${xml(name)}" tests="${rows.length}" failures="${rows.filter((r) => r.errors.length).length}">\n${cases.join('\n')}\n</testsuite>\n`;
}

export function regress(input: z.input<typeof regressionSchema>) {
  return executeRegression(input);
}

export function runLabRegression(directory: string, config: string, file: string) {
  return executeRegression({ config, file }, directory);
}

async function executeRegression(input: z.input<typeof regressionSchema>, lab?: string) {
  const options = regressionSchema.parse(input);
  if (options.offline && (options.session || lab)) throw new Error('Offline tests require a fresh private session');
  const base = dirname(resolve(options.file));
  const suite = suiteSchema.parse(parse(await readFile(options.file, 'utf8')));
  if (suite.matrix && options.session) throw new Error('Use a matrix or an existing session, not both');
  if (suite.matrix && lab) throw new Error('Use one lab job per matrix case');
  const matrix = suite.matrix?.map((row) => ({ ...row, config: resolve(base, row.config) })) ?? [
    { name: 'default', config: resolve(options.config ?? 'mchd.config.yaml') },
  ];
  if (new Set(matrix.map((row) => row.name.toLowerCase())).size !== matrix.length)
    throw new Error('Matrix names must be unique');
  if (
    options.updateBaselines &&
    matrix.length > 1 &&
    suite.steps.some((step) => 'visual' in step && !step.visual.baseline.includes('{case}'))
  ) {
    throw new Error('Matrix baseline updates require {case} in each baseline path');
  }
  const root = join(
    suite.matrix && !options.config
      ? resolve('artifacts')
      : (await readProjectConfig(options.config)).artifacts,
    'regression',
  );
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'run-'));
  const rows: Result[] = [];
  const scenarios = new Map<string, string>();
  const invalid = new Map<string, string>();
  const steps = structuredClone(suite.steps);
  const digest = createHash('sha256');
  for (const step of steps)
    if ('scenario' in step) {
      const source = resolve(base, step.scenario);
      if (!scenarios.has(source)) {
        const file = `scenario-${scenarios.size + 1}.yaml`;
        try {
          await copyFile(source, join(directory, file));
          digest.update(JSON.stringify(await readScenario(join(directory, file))));
        } catch (error) {
          invalid.set(source, message(error));
        }
        scenarios.set(source, file);
      }
      step.scenario = scenarios.get(source)!;
    }
  await writeFile(
    join(directory, 'reproduce.yaml'),
    stringify({ schemaVersion: 1, name: suite.name, ...(suite.matrix ? { matrix } : {}), steps }),
  );
  for (const { name, config } of matrix) {
    const start = Date.now();
    let session = options.session ?? `test-${randomUUID()}`;
    const row: Result = {
      name,
      config,
      session,
      directory: join(directory, `case-${name}`),
      durationMs: 0,
      steps: [],
      errors: [],
    };
    rows.push(row);
    await mkdir(row.directory);
    let project: ProjectConfig | undefined;
    let owned = false;
    const shaped = new Set<string>();
    try {
      if (invalid.size) throw new Error([...invalid].map(([file, error]) => `${file}: ${error}`).join('\n'));
      project = await readProjectConfig(config);
      if (options.offline) project.runtime.options.offline = true;
      row.adapter = project.runtime.adapter;
      row.environment = runtimeIdentity(project.runtime);
      if (!options.session) {
        if (lab) {
          const warm = await consumeClient(lab, config);
          row.reused = warm !== undefined;
          session = row.session = warm ?? (await createLabSession(lab, project));
        } else {
          await createSession(project, session, project.runtime.backend);
        }
        owned = true;
        if (!row.reused) {
          await startClient(project, session, options.target);
          await waitForGame({ config, session, target: options.target }, 'menuReady');
          row.connectedDuringRun = true;
        }
      }
      const instance = await readTargetConfig({ config, session, target: options.target });
      row.adapter = instance.runtime.adapter;
      row.environment = runtimeIdentity(instance.runtime);
      row.mods = await installedMods(instance);
      for (const [index, step] of steps.entries()) {
        const selected = {
          config,
          session,
          target: 'target' in step && step.target ? step.target : options.target,
        };
        const entry: { step: number; result?: unknown; artifacts?: string; progress: string[] } = {
          step: index + 1,
          progress: [],
        };
        row.steps.push(entry);
        if ('scenario' in step) {
          const traces = row.traces ??= [];
          const first = traces.length;
          try {
            entry.artifacts = await runScenarioFile(join(directory, step.scenario), selected, (line) => {
              row.connectedDuringRun = true;
              entry.progress.push(line);
            }, traces);
          } finally {
            // Snapshot before a later scenario reuses the same saveAs, including on assertion failure.
            for (let i = first; i < traces.length; i++) {
              const url = traces[i]!.evidence;
              if (!url) continue;
              try {
                await copyFile(fileURLToPath(url), join(row.directory, `trace-${i + 1}.json`));
              } catch (error) {
                row.errors.push(`Trace evidence: ${message(error)}`);
              }
            }
          }
        } else if ('animation' in step) {
          const curve = step.animation.curve;
          const result = await animation(
            selected,
            {
              action: 'capture',
              samples: step.animation.samples,
              curve: curve?.background
                ? { ...curve, background: resolve(project.projectRoot, curve.background) }
                : curve,
            },
            join(row.directory, `animation-${index + 1}`),
          );
          entry.result = result;
          if ('equal' in result && !result.equal)
            throw new Error(`Step ${index + 1}: ${result.reasons.join('; ')}`);
        } else if ('hud' in step) {
          const result = await checkHud(selected, step.hud, join(row.directory, `hud-${index + 1}`));
          entry.result = result;
          if (!result.equal) throw new Error(`Step ${index + 1}: ${result.failures.join('; ')}`);
        } else if ('temporal' in step) {
          const result = await temporal(
            selected,
            step.temporal,
            join(row.directory, `temporal-${index + 1}`),
          );
          entry.result = result;
          if (!result.equal) throw new Error(`Step ${index + 1}: ${result.reasons.join('; ')}`);
        } else if ('network' in step) {
          const action = step.network.action;
          entry.result = await network(selected, step.network);
          if (action === 'apply') shaped.add(selected.target);
          else shaped.delete(selected.target);
        } else {
          const result =
            'visual' in step
              ? await visual(
                  selected,
                  { ...step.visual, baseline: step.visual.baseline.replaceAll('{case}', name) },
                  join(row.directory, `visual-${index + 1}`),
                  options.updateBaselines,
                )
              : await consistency(selected, step.compare);
          if ('baselineSha256' in result && result.baselineSha256) {
            digest.update(JSON.stringify([name, index, result.baselineSha256]));
          }
          entry.result = result;
          if (!result.equal)
            throw new Error(`Step ${index + 1}: ${'visual' in step ? 'visual' : step.compare.kind} mismatch`);
        }
      }
    } catch (error) {
      row.errors.push(message(error));
    } finally {
      for (const target of shaped) {
        try {
          await network({ config, session, target }, { action: 'reset' });
        } catch (error) {
          row.errors.push(`Network reset: ${message(error)}`);
        }
      }
      if (owned && project && !row.errors.length) {
        try {
          const stopped = await stopClient(project, session, options.target);
          if (stopped.exitCode !== undefined) row.exitCode = stopped.exitCode;
          if (stopped.status !== 'stopped' || stopped.exitCode !== 0) {
            row.errors.push(
              `Unclean client shutdown: ${stopped.status}, exit ${stopped.exitCode ?? 'unknown'}`,
            );
          }
        } catch (error) {
          row.errors.push(`Client shutdown: ${message(error)}`);
        }
      }
      if (row.errors.length && project && (options.session || owned)) {
        try {
          await evidence(project, row);
        } catch (error) {
          row.errors.push(`Evidence: ${message(error)}`);
        }
      }
      if (owned && project) {
        try {
          if (lab) await releaseClient(lab);
          else await destroySession(project, session);
        } catch (error) {
          row.errors.push(`Session cleanup: ${message(error)}`);
        }
      }
      row.durationMs = Date.now() - start;
    }
  }
  const report = {
    schemaVersion: 1,
    name: suite.name,
    fingerprint: digest.update(JSON.stringify(steps)).digest('hex'),
    directory,
    target: options.target,
    updateBaselines: options.updateBaselines,
    passed: rows.every((row) => !row.errors.length),
    rows,
  };
  await Promise.all([
    json(join(directory, 'report.json'), report),
    writeFile(join(directory, 'junit.xml'), junit(suite.name, rows)),
  ]);
  return report;
}
