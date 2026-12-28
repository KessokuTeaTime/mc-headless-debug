import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { scenarioTargetSchema } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { parseFrames } from './intelligence.js';
import { inspectTargets } from './injection-check.js';
import { rejectSymlinkPath } from './sessions.js';
import { indexSources, type CallSite, type Location } from './source-locations.js';
import { compareCases, type CompatibilityCase, type Observation } from './compatibility.js';

export const explainSchema = z.strictObject({
  files: z.array(z.string().min(1)).min(1).max(32),
  source: z.array(z.string().min(1)).default([]),
  mod: z.string().min(1).optional(),
  compact: z.boolean().optional(),
  jar: z.string().min(1).optional(),
  dependencies: z.array(z.string().min(1)).optional(), mappings: z.string().optional(), namespace: z.string().optional(),
});

const summary = z.object({ name: z.string(), text: z.array(z.string()), truncated: z.boolean() });
const report = z.object({
  schemaVersion: z.literal(1), fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(), target: scenarioTargetSchema,
  updateBaselines: z.literal(false), rows: z.array(z.object({
    name: scenarioTargetSchema, adapter: z.string().optional(), environment: z.string().optional(),
    errors: z.array(z.string()), mods: z.record(z.string(), z.string()).optional(),
    traces: z.array(summary).default([]),
  })).min(1),
});
const trace = z.object({
  width: z.number(), height: z.number(), truncated: z.boolean(),
  draws: z.array(z.object({
    kind: z.enum(['text', 'item', 'texture']), item: z.string().optional(), count: z.number().optional(),
    text: z.string().optional(), texture: z.string().optional(), color: z.string().optional(), shadow: z.boolean().optional(),
    x: z.number(), y: z.number(), width: z.number(), height: z.number(),
    source: z.string().optional(), method: z.string().optional(), line: z.number().optional(),
    mod: z.string().optional(), mixin: z.string().optional(), handler: z.string().optional(), mixinMod: z.string().optional(),
  })).max(512),
});
const diagnosis = z.object({
  frames: z.array(z.object({ className: z.string(), method: z.string(), line: z.number().optional(), file: z.string().optional() })).default([]),
  findings: z.array(z.object({ kind: z.string(), title: z.string(), action: z.string(), hints: z.array(z.string()).default([]) })),
});

interface Site extends CallSite {
  id: number;
  mod?: string | undefined;
  mixinMod?: string | undefined;
  locations: Location[];
}

function readTrace(data: unknown, name: string, mod: string | undefined, register: (site: Omit<Site, 'locations' | 'id'>) => number): Observation {
  const { width, height, draws, truncated } = trace.parse(data);
  const entries: Observation['entries'] = [];
  for (const draw of draws) {
    if (mod && draw.mod !== mod && draw.mixinMod !== mod) continue;
    const { source, method, line, mixin, handler, mixinMod, kind, x, y } = draw;
    const value = kind === 'text' ? draw.text : kind === 'item' ? draw.item : draw.texture;
    if (value === undefined) throw new Error(`Missing ${kind} value in ${name}`);
    const site = source && method ? register({ className: source, method, line, mod: draw.mod, mixin, handler, mixinMod }) : undefined;
    entries.push({ kind, value, count: draw.count, color: draw.color, shadow: draw.shadow,
      bounds: [x, y, draw.width, draw.height], site });
  }
  return { name, width, height, truncated, entries };
}

async function adjacentEvidence(directory: string, name: string) {
  // Never follow config, directory or file URLs supplied by a report. Only read
  // regular, conventionally named sidecars in the report's own case directory.
  const folder = join(directory, `case-${name}`);
  await rejectSymlinkPath(directory, folder);
  const files = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return new Set(files.filter(file => file.isFile()).map(file => file.name));
}

export async function explain(input: z.input<typeof explainSchema>) {
  const { files, source, mod } = explainSchema.parse(input);
  const index = await indexSources(source);
  const sites: Site[] = [];
  const ids = new Map<string, number>();
  function register(site: Omit<Site, 'locations' | 'id'>) {
    const key = JSON.stringify(site);
    const known = ids.get(key);
    if (known !== undefined) return known;
    const id = sites.length;
    ids.set(key, id);
    sites.push({ ...site, id, locations: index.locate(site) });
    return id;
  }
  function inspectDiagnosis(data: unknown, file: string) {
    const { findings, frames } = diagnosis.parse(data);
    const stack = frames.map(register);
    return { file, findings, stack, firstLocalSite: stack.find(id => sites[id]!.locations.length) };
  }
  const cases: CompatibilityCase[] = [];
  const diagnostics = [];
  let fingerprint: string | undefined, target: string | undefined;
  for (const path of files) {
    const file = resolve(path);
    const text = await readFile(file, 'utf8');
    if (/\.(?:log|txt)$/i.test(file)) {
      const frames = parseFrames(text);
      if (!frames.length) throw new Error(`No Java stack frames in ${file}`);
      diagnostics.push(inspectDiagnosis({ findings: [], frames }, file));
      continue;
    }
    const data = JSON.parse(text);
    if (data?.findings) {
      diagnostics.push(inspectDiagnosis(data, file));
      continue;
    }
    if (data?.draws) {
      diagnostics.push({ file, trace: readTrace(data, 'frame', mod, register) });
      continue;
    }
    const suite = report.parse(data);
    if ((!suite.fingerprint && suite.rows.length > 1) ||
        (target !== undefined && (!fingerprint || fingerprint !== suite.fingerprint || target !== suite.target))) {
      throw new Error('Compatibility analysis requires identical scenario fingerprints and targets');
    }
    fingerprint = suite.fingerprint;
    target = suite.target;
    if (cases.length + suite.rows.length > 32) throw new Error('Compare at most 32 cases per invocation');
    for (const row of suite.rows) {
      const directory = dirname(file);
      const sidecars = await adjacentEvidence(directory, row.name);
      const folder = join(directory, `case-${row.name}`);
      const traces: Observation[] = [];
      for (const [i, saved] of row.traces.entries()) {
        const sidecar = `trace-${i + 1}.json`;
        if (sidecars.has(sidecar)) {
          traces.push(readTrace(JSON.parse(await readFile(join(folder, sidecar), 'utf8')), saved.name, mod, register));
        } else {
          traces.push({ name: saved.name, truncated: saved.truncated, summaryOnly: true,
            entries: mod ? [] : saved.text.map(value => ({ kind: 'text', value })) });
        }
      }
      const diagnoses = [];
      for (const name of [...sidecars].sort()) {
        if (!name.endsWith('.diagnosis.json')) continue;
        const path = join(folder, name);
        diagnoses.push(inspectDiagnosis(JSON.parse(await readFile(path, 'utf8')), path));
      }
      const [, version, loader] = /^minecraft-java\/([^/]+)\/([^/]+)$/.exec(row.adapter ?? '') ?? [];
      cases.push({ id: cases.length, file, name: row.name, adapter: row.adapter, version, loader,
        environment: row.environment, mods: row.mods, passed: !row.errors.length, errors: row.errors, traces, diagnoses });
    }
  }
  const analysis = compareCases(cases, mod);
  const migrationHints = [];
  for (const pair of analysis.comparisons) {
    if (pair.axis !== 'version') continue;
    for (const trace of pair.traces) {
      for (const change of trace.callerChanges ?? []) {
        const a = sites[change.before]!, b = sites[change.after]!;
        if (a.className === b.className && a.method === b.method) continue;
        migrationHints.push({ cases: [pair.before, pair.after], trace: trace.index, value: change.value,
          from: `${a.className}.${a.method}`, to: `${b.className}.${b.method}` });
      }
    }
  }
  const checked = input.compact && !input.jar ? [] : await inspectTargets(index.injections, input.jar, input.dependencies, input.mappings, input.namespace);
  const sourceEvidence = index.files ? {
    buildMatch: 'unverified',
    note: 'Site line is historical. Locations are candidates in the current checkout, not verified against the running build.',
  } : undefined;
  if (input.compact) {
    analysis.comparisons = analysis.comparisons.filter(pair => pair.split || pair.traces.length || pair.changedJars?.length);
  }
  return { fingerprint, target, indexedFiles: index.files, sourceEvidence, failures: analysis.failures,
    sites, diagnostics, cases, migrationHints, comparisons: analysis.comparisons, outcomeSplits: analysis.outcomeSplits,
    injectionChecks: checked, injectionOverlaps: index.injectionOverlaps };
}
