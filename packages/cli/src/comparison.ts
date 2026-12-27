import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { ProjectConfig } from '@mc-headless-debug/protocol';

export function runtimeIdentity({ backend, options }: ProjectConfig['runtime']) {
  const { language, guiScale, dockerImage, dockerPlatform, java, server } = options;
  return JSON.stringify({
    backend,
    language,
    guiScale,
    dockerImage,
    dockerPlatform,
    java,
    serverConfigured: !!server,
  });
}

// Up to 0.2.0 this config flag was labelled connected, not a bridge observation.
export function sameEnvironment(a: string, b: string) {
  return a === b || a.replace(/"connected":(true|false)}$/, '"serverConfigured":$1}') ===
    b.replace(/"connected":(true|false)}$/, '"serverConfigured":$1}');
}

export async function sha256(path: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

export function installedMods(project: ProjectConfig) {
  return jarHashes(join(dirname(project.endpoint.tokenFile), 'game', 'mods'));
}

export async function jarHashes(directory: string) {
  const names = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const mods: Record<string, string> = {};
  for (const file of names) {
    if (!file.isFile() || !file.name.endsWith('.jar')) continue;
    mods[file.name] = await sha256(join(directory, file.name));
  }
  return mods;
}

const result = z.object({
  schemaVersion: z.literal(1),
  name: z.string(),
  fingerprint: z.string().length(64),
  updateBaselines: z.literal(false),
  target: z.string(),
  rows: z
    .array(
      z.object({
        name: z.string(),
        adapter: z.string(),
        errors: z.array(z.string()),
        durationMs: z.number(),
        environment: z.string(),
        mods: z.record(z.string(), z.string()).optional(),
        steps: z.array(
          z.object({ step: z.int(), progress: z.array(z.string()), result: z.unknown().optional() }),
        ),
      }),
    )
    .min(1),
});

function numbers(value: unknown, path = '', metrics: Record<string, number> = {}) {
  if (typeof value === 'number') metrics[path] = value;
  else if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [field, n] of Object.entries(value)) numbers(n, path ? `${path}.${field}` : field, metrics);
  }
  return metrics;
}

export async function compareReports(before: string, after: string) {
  const [a, b] = await Promise.all(
    [before, after].map(async (file) => result.parse(JSON.parse(await readFile(file, 'utf8')))),
  );
  if (!a || !b || a.fingerprint !== b.fingerprint || a.target !== b.target || a.rows.length !== b.rows.length)
    throw new Error('Comparison requires the same scenario contents, assertions, targets and matrix');
  const rows = b.rows.map((current) => {
    const original = a.rows.find((candidate) => candidate.name === current.name);
    if (!original || original.adapter !== current.adapter || !sameEnvironment(original.environment, current.environment))
      throw new Error(`Incompatible runtime for ${current.name}`);
    const status = original.errors.length
      ? current.errors.length
        ? 'still-failing'
        : 'now-passing'
      : current.errors.length
        ? 'regressed'
        : 'still-passing';
    const modNames = new Set([...Object.keys(original.mods ?? {}), ...Object.keys(current.mods ?? {})]);
    const changedJars =
      original.mods && current.mods
        ? [...modNames].filter((name) => original.mods![name] !== current.mods![name])
        : null;
    const indices = new Set([...original.steps, ...current.steps].map((s) => s.step));
    const steps = [...indices].map((index) => {
      const step = current.steps.find((item) => item.step === index);
      const prior = original.steps.find((item) => item.step === index);
      const old = numbers(prior?.result),
        fresh = numbers(step?.result);
      const delta = Object.fromEntries(
        Object.entries(fresh)
          .filter(([name]) => old[name] !== undefined)
          .map(([name, value]) => [name, value - old[name]!]),
      );
      return { step: index, before: prior ?? null, after: step ?? null, delta };
    });
    return {
      name: current.name,
      adapter: current.adapter,
      status,
      changedJars,
      errors: { before: original.errors, after: current.errors },
      durationDeltaMs: current.durationMs - original.durationMs,
      steps,
    };
  });
  const file = join(dirname(resolve(after)), 'comparison.json');
  const report = {
    before: resolve(before),
    after: resolve(after),
    name: b.name,
    passed: rows.every((row) => !row.errors.after.length),
    rows,
  };
  if ([resolve(before), resolve(after)].includes(file))
    throw new Error('Comparison output overlaps an input');
  await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  return { ...report, file };
}
