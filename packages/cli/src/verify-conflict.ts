import { copyFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { sha256 } from './comparison.js';
import { readProjectConfig } from './config.js';
import { failureSignature } from './conflict-run.js';
import { jarMetadata } from './intelligence.js';
import { parseModMetadata } from './mod-requirements.js';
import { regress } from './regression.js';

const trial = z.object({ passed: z.boolean(), signature: z.string().optional(), report: z.string(), ids: z.array(z.int().nonnegative()).min(1) });

export async function verifyConflict(options: { conflict: string; replace: string; offline?: boolean; guards?: string[] }) {
  const root = resolve(options.conflict);
  const trials = z.array(trial).min(2).parse(JSON.parse(await readFile(join(root, 'trials.json'), 'utf8')));
  const first = trials[0]!, last = trials.at(-1)!;
  if (!first.signature || first.passed || last.passed || first.signature !== last.signature) throw new Error('No stable failure signature');
  const project = await readProjectConfig(join(root, 'case-0.yaml'));
  const files = z.array(z.string()).parse(project.runtime.options.mods);
  const pair = /^([^/\\=]+\.jar)=(.+\.jar)$/i.exec(options.replace);
  if (!pair) throw new Error('Expected original.jar=path/to/replacement.jar');
  const id = files.findIndex(file => basename(file) === pair[1]);
  if (!last.ids.includes(id)) throw new Error('Replacement must target a retained JAR');
  const loader = project.runtime.adapter.split('/')[2];
  async function ids(path: string) {
    return parseModMetadata(await jarMetadata(path)).filter(m => m.loader === loader).flatMap(m => m.ids).sort();
  }
  const before = await sha256(files[id]!);
  const directory = await mkdtemp(join(root, 'verify-'));
  const replacement = join(directory, pair[1]!);
  await copyFile(pair[2]!, replacement);
  const after = await sha256(replacement);
  if (before === after) throw new Error('Replacement is identical');
  const original = await ids(files[id]!);
  if (!original.length || JSON.stringify(original) !== JSON.stringify(await ids(replacement))) throw new Error('Replacement mod IDs differ');
  const fingerprint = JSON.parse(await readFile(first.report, 'utf8')).fingerprint;
  const runs: { name: string; passed: boolean; signature?: string | undefined; report: string; errors: string[] }[] = [];
  async function finish(outcome: string) {
    const result = { outcome, directory, before, after, original, runs };
    await writeFile(join(directory, 'verification.json'), JSON.stringify(result, null, 2));
    return result;
  }
  async function run(name: string, members: number[], fixed: boolean, guard?: string) {
    const config = join(directory, `${name}.yaml`);
    const mods = members.map(i => fixed && i === id ? replacement : files[i]!);
    const runtime = project.runtime;
    await writeFile(config, JSON.stringify({ ...project, runtime: { ...runtime, options: { ...runtime.options, mods } } }));
    let file = join(root, 'suite.yaml');
    if (guard) {
      file = join(directory, `${name}-suite.yaml`);
      await writeFile(file, JSON.stringify({ schemaVersion: 1, name, steps: [{ scenario: resolve(guard) }] }));
    }
    const report = await regress({ config, file, offline: options.offline });
    const row = report.rows[0]!;
    const signature = await failureSignature(row);
    runs.push({ name, passed: report.passed, signature, report: join(report.directory, 'report.json'), errors: row.errors });
    if (!guard && report.fingerprint !== fingerprint) throw new Error('Original scenario fingerprint changed');
    return fixed ? report.passed && !signature : !report.passed && signature === first.signature;
  }
  const reduced = last.ids.length !== first.ids.length;
  if (!await run('original-full', first.ids, false)) return finish('baseline-changed');
  if (reduced && !await run('original-reduced', last.ids, false)) return finish('baseline-changed');
  if (reduced && !await run('fixed-reduced', last.ids, true)) return finish('reduced-failed');
  if (!await run('fixed-full', first.ids, true)) return finish('full-failed');
  for (const [i, guard] of (options.guards ?? []).entries()) {
    if (!await run(`guard-${i + 1}`, first.ids, true, guard)) return finish('guard-failed');
  }
  return finish('verified');
}
