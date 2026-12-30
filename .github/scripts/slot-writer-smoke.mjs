import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, watch } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTargetConfig } from '../../packages/cli/dist/index.js';

const source = fileURLToPath(new URL('../fixtures/slot-writer/', import.meta.url));

// Only Bob gets the diagnostic Mixin. Keep the same project/session paths as Alice.
export async function writerConfig(config, mixinJar, debug, intermittent = false) {
  const project = await readTargetConfig({ config });
  const modern = project.runtime.adapter === 'minecraft-java/26.3/fabric';
  if (!modern || intermittent) assert.equal(project.runtime.adapter, 'minecraft-java/1.21.1/fabric');
  const mixin = modern ? 'ModernCountMixin' : intermittent ? 'IntermittentCountMixin' : 'CountMixin';
  const shared = project.runtime.options.mods ?? [];
  assert(project.runtime.options.bridgeOnly || (Array.isArray(shared) && shared.length));
  const out = await mkdtemp(join(dirname(resolve(config)), 'slot-writer-'));
  const classes = join(out, 'classes');
  await mkdir(classes);
  execFileSync('javac', ['--release', '21', '-proc:none', '-g', '-cp', resolve(mixinJar), '-d', classes,
    join(source, `src/main/java/dev/mchd/fixture/${mixin}.java`)]);
  await writeFile(join(classes, 'fabric.mod.json'), JSON.stringify({ schemaVersion: 1, id: 'slot_writer',
    version: '1.0.0', environment: 'client', mixins: ['slot-writer.mixins.json'] }));
  await writeFile(join(classes, 'slot-writer.mixins.json'), JSON.stringify({ required: true, minVersion: '0.8',
    package: 'dev.mchd.fixture', compatibilityLevel: 'JAVA_21', client: [mixin], injectors: { defaultRequire: 1 } }));
  const jar = join(out, 'writer.jar');
  execFileSync('jar', ['cf', jar, '-C', classes, '.']);
  const path = join(out, 'config.json');
  Object.assign(project.runtime.options, { debug, bridgeOnly: false, mods: [...shared, jar] });
  await writeFile(path, JSON.stringify(project));
  return path;
}

async function afterBaseline(dir, marker, change, signal) {
  for await (const { filename } of watch(dir, { signal })) {
    if (!filename?.match(/^container-.*\.ndjson$/)) continue;
    // Directory watchers on macOS can report creation but not later appends.
    const path = join(dir, filename);
    const updates = watch(path, { signal });
    try {
      const lines = await readFile(path, 'utf8');
      if (lines.includes(marker)) return change();
      for await (const _ of updates) {
        if ((await readFile(path, 'utf8')).includes(marker)) return change();
      }
    } finally { await updates.return(); }
  }
}

export async function verifySplit(config, session, control, monitor) {
  const { artifacts } = await readTargetConfig({ config, session, target: 'alice' });
  const abort = new AbortController();
  const [, report] = await Promise.all([
    afterBaseline(artifacts, '"event":"sample"', async () => {
      await control('item replace block 0 65 0 container.2 with stone 6');
      await control('item replace block 0 65 0 container.0 with diamond 13');
      await control('item replace block 1 65 0 container.26 with diamond 13');
    }, abort.signal).catch(error => { if (error.code !== 'ABORT_ERR') throw error; }),
    monitor('--second-block', '1,65,0', '--duration-ms', '12000').finally(() => abort.abort())
  ]);
  console.log('Double chest evidence:', report.evidence);
  const plan = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url)),
    'repro', 'plan', report.evidence, '--observed'], { encoding: 'utf8' }));
  assert.deepEqual(plan.mismatches.map(m => [m.slot, m.expected.count, m.actual.count]), [[0, 13, 14], [53, 13, 14]]);
  assert.equal(plan.flow.control.itemNet['minecraft:diamond'], 0);
  assert.equal(plan.flow.difference.itemNet['minecraft:diamond'], 2);
  assert.deepEqual(plan.flow.control.changes.find(c => c.item === 'minecraft:diamond').destinations, [{ index: 53, count: 13 }]);
}

export async function verifyComponents(config, session, control, monitor) {
  const { artifacts } = await readTargetConfig({ config, session, target: 'alice' });
  const abort = new AbortController();
  try {
    const [_, report] = await Promise.all([
      afterBaseline(artifacts, '"event":"sample"', async () => {
        await control('item replace block 0 65 0 container.2 with stone 6');
        await control('item replace block 0 65 0 container.1 with diamond_sword[damage=37]');
      }, abort.signal).catch(error => { if (error.code !== 'ABORT_ERR') throw error; }),
      monitor('--component-data', '--duration-ms', '12000').finally(() => abort.abort())
    ]);
    console.log('Component evidence:', report.evidence);
    const plan = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url)),
      'repro', 'plan', report.evidence, '--observed'], { encoding: 'utf8' }));
    assert.deepEqual([plan.subject, plan.slot, plan.expected.count, plan.actual.count], ['bob', 1, 1, 1]);
    assert.deepEqual(plan.changedComponents, ['minecraft:damage']);
    assert.equal(plan.expected.components['minecraft:damage'], '37');
    assert.equal(plan.actual.components['minecraft:damage'], '39');
    assert.ok(plan.initial[3].components['minecraft:custom_name']);
    assert.ok(plan.initial[3].components['minecraft:enchantments']);
    assert.match(plan.initial[3].components['minecraft:custom_data'], /9007199254740993L/);
  } finally {
    abort.abort();
    for (const i of [1, 2, 3]) await control(`item replace block 0 65 0 container.${i} with air`);
  }
}

export async function verifyWriter(config, session, target, control, monitor, observed) {
  const { artifacts } = await readTargetConfig({ config, session, target: 'alice' });
  const state = observed ? undefined : await target('bob', 'debug', 'watch', '--trace', '--class-name', 'net.minecraft.class_1799', '--field', 'field_8031');
  const probe = state?.breakpoints.at(-1);
  const abort = new AbortController();
  try {
    if (!observed) assert.ok(probe.bound);
    const args = observed ? [] : ['--trace-target', 'bob', '--trace-slot', '0', '--source', source];
    const [_, report] = await Promise.all([
      afterBaseline(artifacts, observed ? '"event":"sample"' : '"slotObject":', async () => {
        await control('item replace block 0 65 0 container.2 with stone 6');
        await control('item replace block 0 65 0 container.0 with diamond 13');
      }, abort.signal)
        .catch(error => { if (error.code !== 'ABORT_ERR') throw error; }),
      monitor(...args, '--duration-ms', '12000')
        .finally(() => abort.abort()),
    ]);
    console.log(observed ? 'Observed evidence:' : 'JDI slot evidence:', report.evidence);
    assert.equal(report.reason, 'duration');
    if (observed) {
      assert.equal(report.trace, undefined);
      const plan = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../../packages/cli/dist/cli.js', import.meta.url)),
        'repro', 'plan', report.evidence, '--observed'], { encoding: 'utf8' }));
      assert.deepEqual([plan.subject, plan.slot, plan.expected.count, plan.actual.count], ['bob', 0, 13, 14]);
      assert.equal(plan.evidence.kind, 'observed');
      assert.deepEqual(plan.hits, []);
      return;
    }
    assert.equal(report.trace.overflow, false);
    const rows = (await readFile(report.evidence, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const mismatch = rows.find(r => r.event === 'sample' && r.slots.alice[0].count === 13 && r.slots.bob[0].count === 14);
    assert.ok(mismatch, 'Expected the Bob-only Mixin to diverge');
    assert.equal(mismatch.server.differences.find(d => d.index === 0).expected.count, 13);
    const window = rows.find(r => r.event === 'jvm' && r.sample === mismatch.sample);
    const writer = window.writers.find(w => w.relation === 'direct-write' && w.injections.some(site =>
      site.relation === 'direct-handler' && site.handler === 'changeTestCount' && site.source.endsWith('CountMixin.java')));
    assert.ok(writer, 'Expected the sampled stack to be written by CountMixin');
    assert.equal(writer.object, window.slotObject);
    const events = rows.flatMap(row => row.events ?? []);
    const change = events.find(e => e.id === writer.id).write;
    assert.deepEqual([change.before, change.after], ['13', '14']);
    const noise = events.find(e => e.write?.after === '6');
    assert.ok(noise && report.trace.excluded > 0);
    assert.ok(!rows.some(row => row.writers?.some(w => w.id === noise.id)));
    console.log('JDI writer:', JSON.stringify(writer));
  } finally {
    abort.abort();
    if (probe) await target('bob', 'debug', 'clear', '--id', probe.id);
    await control('item replace block 0 65 0 container.0 with diamond 12');
    await control('item replace block 0 65 0 container.2 with air');
  }
}
