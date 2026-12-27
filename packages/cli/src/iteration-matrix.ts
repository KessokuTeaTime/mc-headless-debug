import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { scenarioSchema } from '@mc-headless-debug/protocol';
import { parse } from 'yaml';
import { z } from 'zod';
import { sha256 } from './comparison.js';

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const axes = z.strictObject({ matrix: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/), z.array(scalar).min(1)) });
type Params = Record<string, z.infer<typeof scalar>>;

function substitute(value: unknown, row: Params, used: Set<string>): unknown {
  if (Array.isArray(value)) return value.map(item => substitute(item, row, used));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, row, used)]));
  }
  if (typeof value !== 'string') return value;
  const lookup = (key: string) => {
    if (!Object.hasOwn(row, key)) throw new Error(`Unknown matrix parameter: ${key}`);
    used.add(key);
    return row[key]!;
  };
  const exact = /^\$\{([^{}]+)\}$/.exec(value);
  return exact ? lookup(exact[1]!) : value.replace(/\$\{([^{}]+)\}/g, (_, key) => String(lookup(key)));
}

export async function matrixCases(scenario: string, file: string) {
  const { matrix } = axes.parse(parse(await readFile(file, 'utf8')));
  const keys = Object.keys(matrix);
  if (!keys.length || keys.length > 16) throw new Error('Expected 1–16 matrix axes');
  let rows: Params[] = [{}];
  for (const key of keys) {
    const values = matrix[key]!;
    if (new Set(values).size !== values.length) throw new Error(`Duplicate matrix value: ${key}`);
    if (rows.length * values.length > 128) throw new Error('Matrix exceeds 128 cases');
    rows = rows.flatMap(row => values.map(value => ({ ...row, [key]: value })));
  }
  const template = parse(await readFile(scenario, 'utf8'));
  const used = new Set<string>();
  const cases = rows.map(params => ({ params, scenario: scenarioSchema.parse(substitute(template, params, used)) }));
  for (const key of keys) if (!used.has(key)) throw new Error(`Unused matrix parameter: ${key}`);
  return cases;
}

// Compare copied PNGs, not screenshot metadata containing per-run absolute paths.
export async function evidenceHashes(directory: string) {
  const files = await readdir(directory);
  const names = files.filter(name => name.endsWith('.png') || (name.endsWith('.json') && !files.includes(`${name.slice(0, -5)}.png`)));
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await sha256(join(directory, name))])));
}
