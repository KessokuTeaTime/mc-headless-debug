import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { planPort, verifyClient } from './adapter-metadata.mjs';
import { checkHooks } from './bridge-hooks.mjs';

const repository = resolve(import.meta.dirname, '../..');
const bridges = join(repository, 'adapters/minecraft-java');
const base = join(bridges, '26.2/bridge');
const template = join(bridges, '26.3/bridge');
const read = file => readFile(file, 'utf8');
const json = value => JSON.stringify(value, null, 2) + '\n';

function adapter(plan, loader) {
  const version = plan.loaders[loader];
  const fabric = loader === 'fabric';
  const profile = fabric ? `fabric-loader-${version}-${plan.game}` : `neoforge-${version}`;
  const spec = {
    id: loader, displayName: fabric ? 'Fabric' : 'NeoForge', version, installCommand: loader,
    profileRegex: `.*${profile.replaceAll('.', '\\.')}(?:$|[^0-9.].*)`,
    metadata: fabric ? 'fabric.mod.json' : 'META-INF/neoforge.mods.toml',
    bridgeArtifact: `${loader}.jar`, bridgeTask: `:${loader}:shadowJar`,
    installerUrl: fabric ? undefined : `https://maven.neoforged.net/releases/net/neoforged/neoforge/${version}/neoforge-${version}-installer.jar`,
  };
  const runtime = pathToFileURL(join(repository, 'packages/adapter-minecraft-java-runtime/dist/index.js'));
  return `import { createMinecraftJavaAdapter } from ${JSON.stringify(runtime.href)};
export function createAdapter() {
  return createMinecraftJavaAdapter({
    gameVersion: '${plan.game}', javaVersion: ${plan.java}, dockerPlatform: 'linux/amd64',
    packageDirectory: import.meta.dirname, bridgeSourceDirectory: import.meta.dirname + '/bridge',
    loaders: ${JSON.stringify({ [loader]: spec }, null, 2)}
  }, '${loader}');
}
`;
}

async function generate(output, plan, roots) {
  // Never overlay a checkout or erase hand-edited fixes from a previous attempt.
  await mkdir(output);
  await writeFile(join(output, 'port.json'), json(plan));
  const root = join(output, 'bridge');
  const put = (file, body) => writeFile(join(root, file), body);
  await mkdir(join(root, 'common'), { recursive: true });
  for (const file of ['gradlew', 'gradlew.bat', 'gradle/wrapper']) {
    await cp(join(base, file), join(root, file), { recursive: true });
  }
  for (const file of ['build.gradle.kts', 'gradle.properties']) await cp(join(template, file), join(root, file));
  // Flatten the 26.2 shared sources and 26.3 overrides. The candidate can be
  // edited independently without changing code used by any supported client.
  for (const dir of roots) await cp(join(dir, 'common/src/main'), join(root, 'common/src/main'), { recursive: true });
  await put('common/build.gradle.kts', 'architectury { common("fabric") }\n\ndependencies { add("implementation", libs.fabric.loader) }\n');
  const loaders = Object.keys(plan.loaders);
  const settings = await read(join(template, 'settings.gradle.kts'));
  const modules = ['common', ...loaders].map(name => `include("${name}")`).join('\n');
  await put('settings.gradle.kts', settings.replace('26.3', plan.game).replace(/^include\([\s\S]+/m, `${modules}\n`));
  const catalog = await read(join(template, 'gradle/libs.versions.toml'));
  await put('gradle/libs.versions.toml', catalog.replace(/^minecraft = ".*"$/m, `minecraft = "${plan.game}"`)
    .replace(/^architectury-loom = ".*"$/m, `architectury-loom = "${plan.loom}"`)
    .replace(/^fabric-loader = ".*"$/m, `fabric-loader = "${plan.loaders.fabric}"`)
    .replace(/^neoforge = ".*"$/m, `neoforge = "${plan.loaders.neoforge ?? 'unused'}"`));
  const suite = { schemaVersion: 1, name: `Bridge ${plan.game}`, matrix: [], steps: [{ scenario: 'smoke.yaml' }] };
  for (const loader of loaders) {
    const name = loader === 'fabric' ? 'Fabric' : 'NeoForge';
    const id = `minecraft-java/${plan.game}/${loader}`;
    const src = `${loader}/src/main`;
    await cp(join(template, src), join(root, src), { recursive: true });
    await cp(join(template, loader, 'build.gradle.kts'), join(root, loader, 'build.gradle.kts'));
    const entry = `${src}/java/dev/mchd/bridge/${loader}/MchdBridge${name}.java`;
    await put(entry, (await read(join(template, entry))).replace('minecraft-java/26.3/', `minecraft-java/${plan.game}/`));
    if (loader === 'fabric') {
      const file = `${src}/resources/fabric.mod.json`;
      const mod = JSON.parse(await read(join(template, file)));
      mod.depends.minecraft = plan.game;
      mod.depends.fabricloader = `>=${plan.loaders.fabric}`;
      mod.description = mod.description.replace('26.3', plan.game);
      await put(file, json(mod));
    } else {
      await cp(join(template, loader, 'gradle.properties'), join(root, loader, 'gradle.properties'));
      const file = `${src}/resources/META-INF/neoforge.mods.toml`;
      const mod = await read(join(template, file));
      await put(file, mod.replace(/(modId = "neoforge"\s+type = "required"\s+versionRange = )".*"/, `$1"[${plan.loaders.neoforge},)"`)
        .replace(/(modId = "minecraft"\s+type = "required"\s+versionRange = )".*"/, `$1"[${plan.game}]"`)
        .replace('Minecraft 26.3.', `Minecraft ${plan.game}.`));
    }
    await writeFile(join(output, `${loader}.mjs`), adapter(plan, loader));
    const config = `${loader}.yaml`;
    await writeFile(join(output, config), json({ schemaVersion: 1, adapters: { [id]: `./${loader}.mjs` },
      runtime: { adapter: id, backend: 'docker', options: { build: false, bridgeOnly: true } }, endpoint: {} }));
    suite.matrix.push({ name: loader, config });
  }
  const smoke = await read(join(repository, 'examples/scenarios/bridge-smoke.yaml'));
  const anchor = '  - name: Open the inventory';
  if (!smoke.includes(anchor)) throw new Error('Missing inventory step in bridge smoke scenario');
  await writeFile(join(output, 'smoke.yaml'), smoke.replace(anchor, `  - call: command.execute
    with: {command: 'item replace entity @s hotbar.0 with diamond 2'}
    assert: {path: result, equals: 1}
  - call: wait.ticks
    with: {ticks: 10}
  - call: input.state
    assert: {path: leftPressed, equals: false}
  - call: gui.trace
    with: {item: 'minecraft:diamond', screenshot: true}
    saveAs: hotbar
    assert: {path: draws, where: {item: 'minecraft:diamond', count: 2}, equals: 1}
${anchor}`));
  await writeFile(join(output, 'suite.yaml'), json(suite));
}

async function main() {
  const { values } = parseArgs({ options: {
    game: { type: 'string', default: 'latest' }, loader: { type: 'string', default: 'both' },
    fabric: { type: 'string' }, neoforge: { type: 'string' }, client: { type: 'string' },
    output: { type: 'string' }, build: { type: 'boolean' },
    smoke: { type: 'boolean' },
  } });
  if (!['both', 'fabric'].includes(values.loader) || (values.loader === 'fabric' && values.neoforge)) throw new Error('Use --loader both or --loader fabric');
  if (values.smoke) values.build = true;
  if (values.build && !values.output) throw new Error('--build requires --output <new directory>');
  const plan = await planPort(values);
  if (plan.blocked) { console.log(json(plan)); process.exitCode = 1; return; }
  if (values.client) await verifyClient(values.client, plan.client);
  const output = values.output && resolve(values.output);
  const roots = [base, template];
  if (plan.overlay) roots.push(join(bridges, 'ports', plan.overlay));
  if (output) await generate(output, plan, roots);
  const hooks = values.client && await checkHooks(values.client, roots);
  if (output && hooks) await writeFile(join(output, 'hooks.json'), json(hooks));
  if (hooks?.missing.length || !values.build) {
    console.log(json({ ...plan, output, hooks, status: hooks?.missing.length ? 'incompatible' : output ? 'generated' : 'planned' }));
    if (hooks?.missing.length) process.exitCode = 1;
    return;
  }
  const cwd = join(output, 'bridge');
  const win = process.platform === 'win32';
  execFileSync(win ? 'gradlew.bat' : './gradlew', ['build', '--console=plain'],
    { cwd, shell: win, stdio: ['ignore', 2, 2] });
  const libs = join(cwd, 'build/libs');
  const files = await readdir(libs);
  for (const loader of Object.keys(plan.loaders)) {
    const jars = files.filter(file => file.endsWith(`-${loader}.${plan.game}.jar`));
    if (jars.length !== 1) throw new Error(`Expected one ${loader} bridge; found ${jars.length}`);
    await cp(join(libs, jars[0]), join(cwd, `${loader}.jar`));
  }
  if (!values.smoke) {
    console.log(json({ ...plan, output, hooks, status: 'built' }));
    return;
  }
  const cli = join(repository, 'packages/cli/dist/cli.js');
  function launch(args, file) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: output, stdio: ['ignore', 'pipe', 2], encoding: 'utf8', maxBuffer: 32 << 20,
    });
    if (result.error) throw result.error;
    if (!result.stdout) throw new Error(`mchd ${args[0]} did not produce ${file}`);
    return { success: result.status === 0, text: result.stdout };
  }
  for (const loader of Object.keys(plan.loaders)) {
    const file = `prefetch-${loader}.json`;
    const run = launch(['prefetch', '-c', `${loader}.yaml`], file);
    await writeFile(join(output, file), run.text);
    if (!run.success) throw new Error(`Failed to prepare ${loader}`);
  }
  const run = launch(['regress', 'suite.yaml', '--offline', '-c', 'fabric.yaml'], 'report.json');
  const report = JSON.parse(run.text);
  // Keep the report in its case directory. explain deliberately ignores absolute evidence URLs.
  const reportFile = join(report.directory, 'report.json');
  const passed = run.success && report.passed && Object.keys(plan.loaders).every(loader =>
    report.rows.some(row => row.name === loader && row.connectedDuringRun && !row.errors.length));
  const acceptance = { ...plan, output, hooks, status: passed ? 'smoke-passed' : 'smoke-failed', report: reportFile };
  await writeFile(join(output, 'acceptance.json'), json(acceptance));
  console.log(json(acceptance));
  if (!passed) process.exitCode = 1;
}

main().catch(error => { console.error(error.message, error.cause?.message ?? ''); process.exitCode = 1; });
