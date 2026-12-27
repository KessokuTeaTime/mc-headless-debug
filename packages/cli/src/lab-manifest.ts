import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { scenarioTargetSchema as id } from '@mc-headless-debug/protocol';
import { parse } from 'yaml';
import { z } from 'zod';
import { readProjectConfig } from './config.js';
import { suiteSchema } from './regression.js';
import { temporalSchema } from './temporal.js';

const path = z.string().min(1);
const jobSchema = z.strictObject({
  name: id,
  config: path,
  suite: path.optional(),
  feature: z.enum(['hud', 'vertical-hotbar', 'inventory', 'world', 'config']).optional(),
  label: path.optional(),
  temporal: temporalSchema.optional(),
  slots: z.int().positive().default(1),
  group: id.optional(),
  baseline: path.optional(),
  inputs: z.array(path).default([]),
});
const manifest = z.strictObject({
  schemaVersion: z.literal(1),
  capacity: z.int().min(1).max(64).default(1),
  jobs: z.array(jobSchema).min(1),
});
export type Job = z.output<typeof jobSchema>;

export async function readLab(file: string) {
  const spec = manifest.parse(parse(await readFile(file, 'utf8')));
  const seen = new Set<string>();
  for (const job of spec.jobs) {
    if (seen.has(job.name.toLowerCase())) throw new Error(`Duplicate lab job: ${job.name}`);
    seen.add(job.name.toLowerCase());
    if (job.slots > spec.capacity) throw new Error(`${job.name} exceeds lab capacity`);
    if (!!job.suite === !!job.feature) throw new Error(`${job.name}: choose either suite or feature`);
    if ((job.feature === 'config') !== !!job.label)
      throw new Error(`${job.name}: label is required only for config`);
    if (job.temporal && job.feature !== 'hud') throw new Error(`${job.name}: temporal requires hud`);
    const base = dirname(file);
    job.config = resolve(base, job.config);
    if (job.suite) job.suite = resolve(base, job.suite);
    if (job.baseline) job.baseline = resolve(base, job.baseline);
  }
  return spec;
}

// Change detection is a scheduling hint, not proof of what the JVM loaded. The pool
// and regression report independently hash the actual JAR bytes.
export async function jobInputs(job: Job, incremental: boolean) {
  const project = await readProjectConfig(job.config);
  const { options } = project.runtime;
  if (incremental && !options.bridgeOnly && !options.mods && !job.inputs.length)
    throw new Error(
      'Set inputs to the source or build output directories for change detection without explicit mods',
    );
  const paths = new Set([job.config, ...job.inputs.map((input) => resolve(project.projectRoot, input))]);
  if (job.baseline) paths.add(job.baseline);
  if (Array.isArray(options.mods))
    for (const mod of options.mods) paths.add(resolve(project.projectRoot, mod));
  if (job.suite) {
    paths.add(job.suite);
    const suite = suiteSchema.parse(parse(await readFile(job.suite, 'utf8')));
    if (suite.matrix) throw new Error('Use one lab job per matrix case');
    for (const step of suite.steps) {
      if ('scenario' in step) paths.add(resolve(dirname(job.suite), step.scenario));
      if ('animation' in step && step.animation.curve?.background)
        paths.add(resolve(project.projectRoot, step.animation.curve.background));
      if ('visual' in step)
        paths.add(resolve(project.projectRoot, step.visual.baseline.replaceAll('{case}', 'default')));
    }
  }
  const digest = createHash('sha256').update(JSON.stringify(job));
  async function track(file: string) {
    const info = await stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info?.isDirectory()) {
      const entries = await readdir(file, { withFileTypes: true });
      for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (item.name === '.git' || item.name === '.mchd' || item.isSymbolicLink()) continue;
        const child = join(file, item.name);
        if (child !== project.artifacts) await track(child);
      }
    } else
      digest.update(
        JSON.stringify([file, info && `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`]),
      );
  }
  for (const file of paths) await track(file);
  const builds = !options.bridgeOnly && !options.mods && options.build !== false;
  return { signature: digest.digest('hex'), group: job.group ?? (builds ? project.projectRoot : undefined) };
}
