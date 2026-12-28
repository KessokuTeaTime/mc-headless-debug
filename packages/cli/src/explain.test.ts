import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { explain } from './explain.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'explain-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function put(name: string, value: unknown) {
  const file = join(root, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const draw = { kind: 'text', text: 'Stone', x: 4, y: 8, width: 20, height: 9, source: 'lib.Render', method: 'paint',
  mod: 'library', mixinMod: 'demo', mixin: 'demo.HudMixin', handler: 'md123$demo$lambda$demo$label$1$0' };
const trace = { width: 400, height: 240, truncated: false, draws: [draw] };
const row = { name: 'base', adapter: 'minecraft-java/26.3/fabric', errors: [] as string[], environment: '{"backend":"docker"}',
  mods: { 'example.jar': 'abc' }, traces: [{ name: 'hud', text: ['Stone'], truncated: false }] };
const report = { schemaVersion: 1, fingerprint: 'a'.repeat(64), target: 'alice', updateBaselines: false, rows: [row] };

it('distinguishes the Kotlin renderer from its Java injector and resolves a transformed exception method', async () => {
  const mixin = await put('common/src/main/java/demo/HudMixin.java', `package demo;
import game.Hud;
@Mixin(Hud.class)
class HudMixin {
  @Inject(method="head", at=@At("HEAD"))
  void demo$other() {}
  @WrapMethod(method="draw")
  void demo$label() {}
}`);
  const caller = await put('client/src/main/kotlin/lib/Render.kt', 'package lib\nobject Render {\n fun paint() {}\n}');
  const files = [await put('draw.json', trace), await put('crash.txt',
    'at java.base/java.lang.Thread.run(Thread.java:80)\n at TRANSFORMER/mc@26.3/game.Hud.handler$xy$demo$label(Hud.java:2000)')];
  const result = await explain({ source: [root], files, mod: 'demo' });
  expect(result.sites[0]?.locations).toEqual([
    expect.objectContaining({ file: caller, line: 3, kind: 'declaration' }),
    expect.objectContaining({ file: mixin, line: 7, kind: 'injection', target: 'game.Hud.draw' }),
  ]);
  expect(result.diagnostics[1]).toMatchObject({ firstLocalSite: 2 });
  expect(result.sites[2]?.locations).toEqual([expect.objectContaining({ line: 7, file: mixin })]);
});

it('compares only matching suites, distinguishing axes, changed binaries and evidence gaps', async () => {
  const rows = [row, { ...row, name: 'neo', adapter: 'minecraft-java/26.3/neoforge', errors: ['failed'], mods: { 'example.jar': 'def' } },
    { ...row, name: 'legacy', adapter: 'minecraft-java/1.21.1/fabric', errors: ['failed'] },
    { ...row, name: 'other', environment: '{"backend":"host"}', errors: ['failed'] }];
  const file = await put('report.json', { ...report, rows });
  await put('case-base/trace-1.json', { ...trace, draws: [draw, draw] });
  await put('case-neo/trace-1.json', trace);
  await put('case-legacy/trace-1.json', { ...trace, truncated: true });
  await put('case-neo/alice.diagnosis.json', { findings: [{ kind: 'mixin-failure', title: 'Injection', action: 'Inspect target' }] });
  const result = await explain({ files: [file] });
  expect(result.outcomeSplits).toMatchObject({ loader: 1, version: 1, environment: 1 });
  expect(result.comparisons[0]).toMatchObject({ changedJars: ['example.jar'], traces: [{ changes: [
    { before: [{ value: 'Stone', site: 0 }], after: [] },
  ] }] });
  expect(result.cases[1]?.diagnoses[0]?.findings[0]?.kind).toBe('mixin-failure');
  expect(result.comparisons[1]?.traces).toEqual([{ index: 0, unavailable: 'truncated' }]);
  expect(result.comparisons[2]?.traces).toEqual([{ index: 0, unavailable: 'summary-only' }]);
  const unrelated = await put('other.json', { ...report, fingerprint: 'f'.repeat(64) });
  await expect(explain({ files: [file, unrelated] })).rejects.toThrow('fingerprints');
});

it('ignores submission order and avoids comparing GUI bounds across resolutions', async () => {
  const files = [];
  for (const [i, draws] of [[draw, { ...draw, x: 9 }], [{ ...draw, x: 9 }, draw], [draw, draw]].entries()) {
    files.push(await put(`${i}/report.json`, report));
    await put(`${i}/case-base/trace-1.json`, { ...trace, draws, width: i === 2 ? 800 : 400 });
  }
  const result = await explain({ files });
  expect(result.comparisons[0]?.traces).toEqual([]);
  expect(result.comparisons[1]?.traces).toEqual([{ index: 0, sameSize: false, changes: [], callerChanges: [] }]);
});

it('prefers repeated controls over coincidental loader splits and separates caller changes from pixels', async () => {
  const other = { ...row, name: 'neo', adapter: 'minecraft-java/26.3/neoforge' };
  const rows = [row, other, { ...other, name: 'failed', errors: ['failure'] }];
  const file = await put('report.json', { ...report, rows });
  await put('case-base/trace-1.json', trace);
  await put('case-neo/trace-1.json', { ...trace, draws: [{ ...draw, method: 'render' }] });
  const result = await explain({ files: [file] });
  expect(result.failures).toMatchObject([{ signal: 'inconsistent-repeat', controls: [1] }]);
  expect(result.comparisons[0]?.traces[0]).toMatchObject({ changes: [], callerChanges: [{ value: 'Stone', before: 0, after: 1 }] });
});

it('separates a moving toast from an unchanged slot even when both draw diamonds', async () => {
  const item = { ...draw, kind: 'item', item: 'minecraft:diamond', count: 2, method: 'renderSlot' };
  const toast = { ...item, count: 1, method: 'toast' };
  const file = await put('report.json', { ...report, rows: [row, { ...row, name: 'modern' }] });
  await put('case-base/trace-1.json', { ...trace, draws: [item, toast] });
  await put('case-modern/trace-1.json', { ...trace, draws: [{ ...toast, x: 300 }, { ...item, method: 'extractSlot' }] });
  const result = await explain({ files: [file] });
  expect(result.comparisons[0]?.traces[0]).toMatchObject({
    changes: [{ before: [{ count: 1 }], after: [{ count: 1 }] }],
    callerChanges: [{ count: 2, before: 0, after: 2 }],
  });
});

it('reads historical single-case diagnoses without silently comparing unknown scenarios', async () => {
  const file = await put('legacy/report.json', { ...report, fingerprint: undefined });
  await put('legacy/case-base/alice.diagnosis.json', { findings: [{ kind: 'incompatible-mod', title: 'Loader', action: 'Check loader' }] });
  expect((await explain({ files: [file] })).cases[0]?.diagnoses[0]?.findings[0]?.action).toBe('Check loader');
  await expect(explain({ files: [file, file] })).rejects.toThrow('fingerprints');
});

it('keeps historical lines separate when the current declaration moved', async () => {
  await put('src/main/java/lib/Render.java', 'package lib;\nclass Render {\n\n void paint() {}\n}');
  const file = await put('old.log', 'at lib.Render.paint(Render.java:2)');
  const result = await explain({ files: [file], source: [root], compact: true });
  expect(result.sourceEvidence?.buildMatch).toBe('unverified');
  expect(result.sites[0]).toMatchObject({ line: 2, locations: [{ line: 4, kind: 'declaration' }] });
});

it('rejects a case directory that links outside the report', async () => {
  const file = await put('run/report.json', report);
  await symlink(root, join(root, 'run/case-base'), 'dir');
  await expect(explain({ files: [file] })).rejects.toThrow('symlinks');
});
