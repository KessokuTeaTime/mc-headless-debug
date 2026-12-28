import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = resolve(process.argv[2]);
const read = path => readFile(path, 'utf8');
const acceptance = JSON.parse(await read(join(root, 'acceptance.json')));
const {game, loaders, hooks} = acceptance;
assert.match(game, /^26\.\d+(?:\.\d+)?$/);
assert.equal(acceptance.status, 'smoke-passed');
assert.equal(acceptance.overlay, '26.4');
assert(hooks.checked > 0 && !hooks.missing.length);
const report = JSON.parse(await read(acceptance.report));
assert(report.passed && report.rows.length === 2);
for (const loader of ['fabric','neoforge']) {
  assert.match(loaders[loader], /^\d+(?:\.\d+)+(?:-beta)?$/);
  const row = report.rows.find(r => r.adapter === `minecraft-java/${game}/${loader}`);
  assert(row?.connectedDuringRun && row.exitCode === 0 && !row.errors.length && row.traces.some(t => t.name === 'hotbar'));
}
const pkg = `packages/adapter-minecraft-java-${game}`;
const bridge = `adapters/minecraft-java/${game}/bridge`;
const versionDir = `adapters/minecraft-java/${game}`;
assert(!existsSync(pkg) && !existsSync(versionDir), 'Adapter already exists');
const edits = new Map();
async function change(file, pattern, replacement) {
  const before = await read(file);
  const after = before.replace(pattern, replacement);
  assert.notEqual(after, before, `Review registration in ${file}`);
  edits.set(file, after);
}
const registry = 'packages/cli/src/adapters.ts';
const count = JSON.parse((await read(registry)).match(/minecraftVersions = (\[.*\]);/)[1].replaceAll("'", '"')).length * 2;
for (const file of [registry,'.github/scripts/package-smoke.mjs']) {
  await change(file, /('26\.3'[^\]]*)\];/, `$1, '${game}'];`);
}
await change('.github/scripts/npm-release.mjs', `inventory.adapters.length, ${count}`, `inventory.adapters.length, ${count+2}`);
await change('skills/minecraft-headless-debug/scripts/bootstrap.mjs', `length >= ${count}`, `length >= ${count+2}`);
await change('.github/workflows/bridge-smoke.yml', '          - "26.3"', `$&\n          - "${game}"`);
await change('README.md', /^\| 26\.3 .*$/m, `$&\n| ${game} | 25 | ${loaders.fabric} | ${loaders.neoforge} |`);
await change('docs/adapters.md', /^minecraft-java\/26\.4\.1\/neoforge$/m, `$&\nminecraft-java/${game}/fabric\nminecraft-java/${game}/neoforge`);
const manifest = JSON.parse(await read('package.json'));
const name = `@mc-headless-debug/adapter-minecraft-java-${game}`;
manifest.devDependencies[name] = 'workspace:*';
manifest.scripts['build:bridges'] = manifest.scripts['build:bridges'].replace(' run build:bridge', ` --filter ${name} run build:bridge`);
edits.set('package.json', JSON.stringify(manifest,null,2)+'\n');
const escaped = s => s.replaceAll('.', '\\\\.');
for (const file of ['package.json','tsconfig.json','scripts/build-bridge.mjs','src/shared.ts','src/shared.test.ts','src/fabric.ts','src/neoforge.ts']) {
  const text = await read(`packages/adapter-minecraft-java-26.3/${file}`);
  edits.set(`${pkg}/${file}`, text.replaceAll('Minecraft263', `Minecraft${game.replaceAll('.','')}`)
    .replaceAll(escaped('26.3.0.119'), escaped(loaders.neoforge)).replaceAll(escaped('26.3'),escaped(game))
    .replaceAll(escaped('0.20.1'),escaped(loaders.fabric)).replaceAll('0.20.1',loaders.fabric)
    .replaceAll('26.3.0.119',loaders.neoforge).replaceAll('26.3',game));
}
edits.set(`${bridge}/common/build.gradle.kts`, `architectury { common("fabric") }

sourceSets.main {
    java.srcDir("../../../ports/26.4/common/src/main/java")
    java.source(objects.sourceDirectorySet("base", "base").apply {
        srcDir("../../../26.2/bridge/common/src/main/java")
        exclude("**/AbstractContainerScreenAccessor.java", "**/MouseHandlerInvoker.java", "**/MouseMovement.java", "**/LanPublisher.java", "**/NativeInput.java", "**/BridgeApi.java")
    })
    java.source(objects.sourceDirectorySet("sdl", "sdl").apply {
        srcDir("../../../26.3/bridge/common/src/main/java")
        exclude("**/MouseHandlerInvoker.java")
    })
    resources.srcDir("../../../26.2/bridge/common/src/main/resources")
}

dependencies { add("implementation", libs.fabric.loader) }
`);
const originals = new Map();
for (const path of [...edits.keys(), 'pnpm-lock.yaml']) {
  if (!path.startsWith(`${pkg}/`) && !path.startsWith(`${bridge}/`)) originals.set(path, await readFile(path));
}
const created = [];
const written = [];
try {
  for (const dir of [pkg, versionDir]) {
    await mkdir(dir);
    created.push(dir);
  }
  for (const file of ['build.gradle.kts','settings.gradle.kts','gradle.properties','gradle/libs.versions.toml','fabric/build.gradle.kts','neoforge/build.gradle.kts','neoforge/gradle.properties','fabric/src/main','neoforge/src/main']) {
    await cp(join(root,'bridge',file),join(bridge,file),{recursive:true});
  }
  for (const file of ['gradlew','gradlew.bat']) await cp(`adapters/minecraft-java/26.3/bridge/${file}`,join(bridge,file));
  for (const [path, body] of edits) {
    await mkdir(resolve(path,'..'), {recursive:true});
    if (originals.has(path)) written.push(path);
    await writeFile(path,body);
  }
  written.push('pnpm-lock.yaml');
  execFileSync('pnpm', ['install', '--no-frozen-lockfile', '--prefer-offline'], { stdio: 'inherit' });
} catch (error) {
  const results = await Promise.allSettled([
    ...written.map(path => writeFile(path, originals.get(path))),
    ...created.map(dir => rm(dir, { recursive: true, force: true })),
  ]);
  const failures = results.filter(r => r.status === 'rejected');
  if (failures.length) throw new AggregateError([error, ...failures.map(r => r.reason)], 'Promotion rollback incomplete');
  throw error;
}
