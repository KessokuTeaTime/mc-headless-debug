import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { scenarioTargetSchema as id } from '@mc-headless-debug/protocol';
import { PNG } from 'pngjs';
import { inquiry } from './inquiry-budget.js';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { survivalSteps } from './assist.js';
import { inferBehavior } from './behavior-source.js';
import { readProjectConfig } from './config.js';
import { minimizeConflict, type ConflictClassification } from './conflict.js';
import { detectHud } from './hud-vision.js';
import { lab } from './lab.js';
import { writeJson } from './sessions.js';

const path = z.string().min(1);
const check = z.enum(['vertical-hotbar', 'hud-fade']);
const manifest = z.strictObject({
  schemaVersion: z.literal(1),
  config: path,
  capacity: z.int().min(1).max(8).default(1),
  budget: z.int().min(0).max(64).default(8),
  frames: z.int().min(2).max(32).default(8),
  durationMs: z.int().min(1).max(300_000).optional(),
  mods: z
    .array(
      z.strictObject({ name: id, jar: path, source: path.optional(), checks: z.array(check).optional() }),
    )
    .min(1)
    .max(32),
});
export const behaviorSchema = z.strictObject({ action: z.enum(['locate', 'plan', 'run']), file: path });

type Analysis = Awaited<ReturnType<typeof inferBehavior>>;
type Mod = Analysis & { name: string; jar: string };
type Variant = { name: string; members: string[]; config: string; suite: string };
type Observation = {
  name: string;
  members: string[];
  passed: boolean;
  errors: string[];
  report?: string;
  signature?: string;
  hud?: string;
  diagnosis?: string;
};

function sharedMethods(mods: Mod[]) {
  const methods = new Map<string, Array<Analysis['injections'][number] & { mod: string }>>();
  for (const mod of mods)
    for (const site of mod.injections) {
      const key = `${site.className}.${site.method}`;
      const group = methods.get(key) ?? [];
      group.push({ mod: mod.name, ...site });
      methods.set(key, group);
    }
  return [...methods]
    .filter(([, sites]) => new Set(sites.map((s) => s.mod)).size > 1)
    .map(([method, sites]) => ({ method, sites }));
}

async function prepare(file: string) {
  const base = dirname(resolve(file));
  const spec = manifest.parse(parse(await readFile(file, 'utf8')));
  const budget=inquiry();
  if(budget) spec.capacity=Math.min(spec.capacity,budget.max.parallel);
  const project = await readProjectConfig(resolve(base, spec.config));
  const { options } = project.runtime;
  if (options.server || options.dedicated)
    throw new Error('Behavior experiments require a local singleplayer client');
  const shared = z
    .array(path)
    .parse(options.mods ?? [])
    .map((jar) => resolve(project.projectRoot, jar));
  if (options.bridgeOnly && shared.length)
    throw new Error('Do not combine bridgeOnly and shared dependencies');
  const names = new Set<string>();
  const mods: Mod[] = [];
  for (const item of spec.mods) {
    if (names.has(item.name.toLowerCase())) throw new Error(`Duplicate mod name: ${item.name}`);
    names.add(item.name.toLowerCase());
    const source = item.source ? await realpath(resolve(base, item.source)) : undefined;
    if (source && !(await stat(source)).isDirectory())
      throw new Error(`Expected source directory: ${source}`);
    const analysis: Analysis = source
      ? await inferBehavior(source)
      : { checks: [], evidence: [], injections: [] };
    if (!source && !item.checks) throw new Error(`${item.name}: supply source or explicit checks`);
    mods.push({
      ...analysis,
      name: item.name,
      jar: resolve(base, item.jar),
      checks: item.checks ?? analysis.checks,
    });
  }
  const filenames = new Set(['mchd-bridge.jar']);
  for (const jar of [...shared, ...mods.map((m) => m.jar)]) {
    const name = basename(jar).toLowerCase();
    if (filenames.has(name)) throw new Error(`Duplicate JAR filename: ${name}`);
    filenames.add(name);
    const info = await stat(jar);
    if (!jar.endsWith('.jar') || !info.isFile() || !info.size)
      throw new Error(`Expected prebuilt JAR: ${jar}`);
  }
  const probes = new Set(mods.flatMap((m) => m.checks));
  if (!probes.size) throw new Error('No behavior inferred. Specify vertical-hotbar or hud-fade in checks.');
  const root = join(project.artifacts, 'behavior');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'experiment-'));
  await writeFile(
    join(directory, 'prepare.yaml'),
    stringify({
      schemaVersion: 1,
      name: 'Seeded survival HUD',
      // A fixed floor keeps clouds, foliage and moving entities out of the measured pixels.
      // Wait out the chat overlay from the setup commands before testing the left edge.
      steps: [
        ...survivalSteps(false),
        { call: 'command.execute', with: { command: 'fill ~-6 200 ~-6 ~6 200 ~6 minecraft:gray_concrete' } },
        { call: 'command.execute', with: { command: 'tp @s ~ 201 ~ 0 90' } },
        { call: 'wait.ticks', with: { ticks: 220 }, timeoutMs: 120000 },
      ],
    }),
  );
  async function variant(name: string, members: string[], vanilla = false): Promise<Variant> {
    const selected = mods.filter((m) => members.includes(m.name));
    const jars = vanilla ? [] : [...shared, ...selected.map((m) => m.jar)];
    const expected = new Set(selected.flatMap((m) => m.checks));
    const vertical = expected.has('vertical-hotbar');
    const hud = {
      orientation: vertical ? 'vertical' : 'horizontal',
      toggle: probes.has('vertical-hotbar'),
      minHearts: 10,
      ...(probes.has('hud-fade')
        ? {
            transition: expected.has('hud-fade') ? 'fade' : 'instant',
            frames: spec.frames,
            durationMs: spec.durationMs,
          }
        : {}),
    };
    const config = join(directory, `${name}.json`),
      suite = join(directory, `${name}.yaml`);
    const runtime = {
      ...project.runtime,
      options: { ...options, build: false, bridgeOnly: !jars.length, mods: jars.length ? jars : undefined },
    };
    await writeJson(config, { ...project, runtime, artifacts: join(directory, 'artifacts', name) });
    await writeFile(
      suite,
      stringify({ schemaVersion: 1, name: 'Survival HUD', steps: [{ scenario: 'prepare.yaml' }, { hud }] }),
    );
    return { name, members, config, suite };
  }
  const cases = [await variant('vanilla', [], true)];
  if (shared.length) cases.push(await variant('shared', []));
  for (const [i, mod] of mods.entries()) cases.push(await variant(`single-${i + 1}`, [mod.name]));
  if (mods.length > 1)
    cases.push(
      await variant(
        'combined',
        mods.map((m) => m.name),
      ),
    );
  async function batch(name: string, variants: Variant[]) {
    const target = join(directory, `${name}.yaml`);
    const jobs = variants.map(({ name, config, suite }) => ({
      name,
      config: basename(config),
      suite: basename(suite),
    }));
    await writeFile(target, stringify({ schemaVersion: 1, capacity: spec.capacity, jobs }));
    return target;
  }
  const labFile = await batch('lab', cases);
  const plan = { directory, labFile, budget: spec.budget, mods, cases, sharedMethods: sharedMethods(mods) };
  await writeJson(join(directory, 'plan.json'), plan);
  return { plan, variant, batch };
}

const caseReport = z.object({
  rows: z
    .array(
      z.object({
        directory: path,
        mods: z.record(z.string(), z.string()).optional(),
        steps: z.array(
          z.object({ result: z.object({ failures: z.array(z.string()), report: path }).optional() }),
        ),
      }),
    )
    .length(1),
});
const diagnosis = z.object({ findings: z.array(z.object({ kind: z.string(), hints: z.array(z.string()) })) });

async function observeCase(
  variant: Variant,
  row: { errors: string[]; report?: string | undefined },
  hashes: Map<string, string>,
): Promise<Observation> {
  const result: Observation = {
    name: variant.name,
    members: variant.members,
    errors: [...row.errors],
    passed: !row.errors.length,
  };
  if (!row.report) return result;
  result.report = row.report;
  const data = caseReport.parse(JSON.parse(await readFile(row.report, 'utf8'))).rows[0]!;
  for (const [jar, hash] of Object.entries(data.mods ?? {})) {
    if (hashes.has(jar) && hashes.get(jar) !== hash)
      throw new Error(`Artifact changed during experiment: ${jar}`);
    hashes.set(jar, hash);
  }
  const hud = data.steps.at(-1)?.result;
  if (hud) {
    result.hud = hud.report;
    if (hud.failures.length && row.errors.length === 1) result.signature = `hud:${hud.failures.join(';')}`;
  } else if (!result.passed) {
    const file = join(data.directory, 'alice.diagnosis.json');
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (text) {
      result.diagnosis = file;
      const findings = diagnosis.parse(JSON.parse(text)).findings;
      const mixins = findings
        .filter((f) => f.kind === 'mixin-failure')
        .flatMap((f) => f.hints)
        .filter((h) => /\.mixins?\.json/.test(h));
      if (mixins.length && !findings.some((f) => f.kind === 'missing-mod-dependency'))
        result.signature = `mixin:${[...new Set(mixins)].sort().join(';')}`;
    }
  }
  return result;
}

export async function isolate(
  observations: Observation[],
  budget: number,
  run: (subset: string[]) => Promise<Observation>,
) {
  const combined = observations.find((o) => o.name === 'combined');
  const controls = observations.filter((o) => o !== combined);
  if (controls.some((o) => !o.passed)) return { outcome: 'control-failed' };
  if (!combined || combined.passed) return { outcome: 'passed' };
  const signature = combined.signature;
  if (
    !signature ||
    !combined.members.every((name) => controls.some((c) => c.members.length === 1 && c.members[0] === name))
  )
    return { outcome: 'inconclusive' };
  let launches = 0;
  async function trial(subset: string[]): Promise<ConflictClassification> {
    launches++;
    const result = await run(subset);
    return result.passed ? 'pass' : result.signature === signature ? 'fail' : 'inconclusive';
  }
  // The single-mod controls already passed. Reserve the final launch to reproduce
  // the reduced set in a new world before calling the failure a conflict.
  const minimum = await minimizeConflict(
    combined.members,
    async (subset) => {
      if (subset.length === 1) return 'pass';
      if (launches >= budget - 1) return 'inconclusive';
      return trial(subset);
    },
    budget + combined.members.length,
  );
  const confirmation = launches < budget ? await trial(minimum.members) : 'inconclusive';
  return {
    outcome: confirmation === 'fail' ? 'reproduced-conflict' : 'inconclusive',
    conflict: { ...minimum, signature, launches, confirmation },
  };
}

export async function behavior(input: z.input<typeof behaviorSchema>) {
  const { action, file } = behaviorSchema.parse(input);
  if (action === 'locate') {
    const image = PNG.sync.read(await readFile(file));
    return { file: resolve(file), width: image.width, height: image.height, ...detectHud(image) };
  }
  const { plan, variant, batch } = await prepare(file);
  if (action === 'plan') return plan;
  const observations: Observation[] = [];
  const hashes = new Map<string, string>();
  async function execute(labFile: string, cases: Variant[]) {
    const run = await lab({ action: 'run', file: labFile });
    if (!('peakSlots' in run)) throw new Error('Expected lab run');
    for (const [index, row] of run.rows.entries())
      observations.push(await observeCase(cases[index]!, row, hashes));
  }
  await execute(plan.labFile, plan.cases);
  let index = 0;
  const { outcome, conflict } = await isolate(observations, plan.budget, async (subset) => {
    const probe = await variant(`trial-${++index}`, subset);
    await execute(await batch(`batch-${index}`, [probe]), [probe]);
    return observations.at(-1)!;
  });
  const report = join(plan.directory, 'behavior.json');
  const suspects = plan.mods.filter((mod) => conflict?.members.includes(mod.name));
  const result = {
    passed: outcome === 'passed',
    outcome,
    report,
    labFile: plan.labFile,
    plan: join(plan.directory, 'plan.json'),
    observations,
    conflict: conflict && {
      ...conflict,
      sharedMethods: sharedMethods(suspects),
      sources: suspects.map(({ name, injections, evidence }) => ({ name, injections, evidence })),
    },
  };
  await writeJson(report, result);
  return result;
}
