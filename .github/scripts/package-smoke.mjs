import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const packagesRoot = join(repositoryRoot, 'packages');
const scratch = await mkdtemp(join(tmpdir(), 'mchd-package-smoke-'));
const tarballDirectory = join(scratch, 'tarballs');
const consumerDirectory = join(scratch, 'consumer');
const packageDirectories = (await readdir(packagesRoot, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(packagesRoot, entry.name));

try {
  await mkdir(tarballDirectory, { recursive: true });
  await mkdir(consumerDirectory, { recursive: true });

  const packed = new Map();
  for (const directory of packageDirectories) {
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    if (manifest.private) continue;

    const before = new Set(await readdir(tarballDirectory));
    await run('pnpm', ['--config.ignore-scripts=true', 'pack', '--pack-destination', tarballDirectory], {
      cwd: directory,
    });
    const created = (await readdir(tarballDirectory)).filter((file) => !before.has(file));
    assert.equal(created.length, 1, `${manifest.name}: pnpm pack did not create exactly one tarball`);
    packed.set(manifest.name, {
      manifest,
      tarball: join(tarballDirectory, created[0]),
    });
  }

  assert.ok(packed.size > 0, 'No publishable workspace packages were found');

  for (const [name, { tarball }] of packed) {
    const entries = (await capture('tar', ['-tzf', tarball])).trim().split('\n');
    const packedManifestText = await capture('tar', ['-xOzf', tarball, 'package/package.json']);
    const packedManifest = JSON.parse(packedManifestText);
    assert.ok(
      !packedManifestText.includes('workspace:'),
      `${name}: workspace protocol leaked into package.json`,
    );
    assert.ok(
      !entries.some((entry) => /(^|\/)(?:__tests__|tests?)(?:\/|$)|\.(?:test|spec)\.[^/]+$/.test(entry)),
      `${name}: test files were included in ${basename(tarball)}`,
    );
    assert.equal(packedManifest.name, name, `${name}: packed manifest has the wrong name`);
  }

  await requireEntries(packed, '@mc-headless-debug/cli', [
    'package/debug/Jdi.java',
    'package/dist/SKILL.md',
    'package/dist/scripts/bootstrap.mjs',
    'package/viewer/index.html',
    'package/viewer/viewer.css',
    'package/viewer/viewer.js',
  ]);
  await requireEntries(packed, '@mc-headless-debug/adapter-minecraft-java-runtime', [
    'package/runtime/docker/Dockerfile',
    'package/runtime/docker/entrypoint.sh',
  ]);

  const versions = ['1.21.1', '26.1.2', '26.2', '26.3', '26.4.1'];
  for (const version of versions) {
    await requireEntries(packed, `@mc-headless-debug/adapter-minecraft-java-${version}`, [
      'package/bridge/fabric.jar',
      'package/bridge/neoforge.jar',
    ]);
  }

  const dependencies = Object.fromEntries(
    [...packed].map(([name, value]) => [name, `file:${value.tarball}`]),
  );
  await writeFile(
    join(consumerDirectory, 'package.json'),
    JSON.stringify(
      {
        name: 'mc-headless-debug-package-consumer',
        version: '0.0.0',
        private: true,
        type: 'module',
        dependencies,
      },
      null,
      2,
    ),
  );

  await run(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--package-lock=false'],
    { cwd: consumerDirectory },
  );
  await run('npm', ['ls', '--all'], { cwd: consumerDirectory });

  const cli = join(
    consumerDirectory,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'mchd.cmd' : 'mchd',
  );
  const cliHelp = await capture(cli, ['--help'], { cwd: consumerDirectory });
  assert.match(cliHelp, /Usage: mchd\b/, 'Packaged CLI did not print its help');
  assert.match(cliHelp, /\blab\b/, 'Packaged CLI is missing lab commands');
  const skill = await capture(cli, ['skill'], { cwd: consumerDirectory });
  assert.equal(
    skill,
    await readFile(join(repositoryRoot, 'skills/minecraft-headless-debug/SKILL.md'), 'utf8'),
  );
  const sample = join(consumerDirectory, 'sample project');
  await mkdir(sample);
  const args = ['init', '--bridge-only', '--adapter', 'minecraft-java/26.3/fabric', '--backend', 'docker'];
  const preview = JSON.parse(await capture(cli, [...args, '--preview'], { cwd: sample }));
  assert.equal(preview.config.runtime.adapter, 'minecraft-java/26.3/fabric');
  assert.deepEqual(await readdir(sample), []);
  await capture(cli, args, { cwd: sample });
  await capture(cli, ['scenario', 'validate', 'scenarios/smoke.yaml'], { cwd: sample });
  assert.match(await capture(cli, ['adapter', 'list'], { cwd: sample }), /minecraft-java\/26.3\/fabric/);

  for (const version of versions) {
    for (const loader of ['fabric', 'neoforge']) {
      const specifier = `@mc-headless-debug/adapter-minecraft-java-${version}/${loader}`;
      await importFromConsumer(specifier);
    }
  }

  const mcp = join(
    consumerDirectory,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'mchd-mcp.cmd' : 'mchd-mcp',
  );
  const tools = await listMcpTools(mcp);
  assert.ok(tools.length > 0, 'Packaged MCP server returned no tools');
  for (const name of [
    'minecraft_init',
    'minecraft_onboard',
    'minecraft_probe',
    'minecraft_smoke',
    'minecraft_focus',
    'minecraft_service',
    'minecraft_iterate',
    'minecraft_session',
    'minecraft_environment',
    'minecraft_burst',
    'minecraft_audio',
    'minecraft_regress',
    'minecraft_explain',
    'minecraft_conflict',
    'minecraft_verify_conflict',
    'minecraft_assist',
    'minecraft_lab',
    'minecraft_behavior',
    'minecraft_clock',
    'minecraft_animation',
    'minecraft_investigate',
    'minecraft_cause',
    'minecraft_inquire',
  ]) {
    assert.ok(
      tools.some((tool) => tool.name === name),
      `Packaged MCP tool missing: ${name}`,
    );
  }

  await bundle(packed, versions, tools);
  console.log(`Package smoke passed for ${packed.size} tarballs and ${tools.length} MCP tools.`);
} finally {
  if (process.env.MCHD_SMOKE_KEEP === '1') console.log(`Consumer directory: ${consumerDirectory}`);
  else await rm(scratch, { recursive: true, force: true });
}

async function requireEntries(packages, name, required) {
  const item = packages.get(name);
  assert.ok(item, `${name}: package was not packed`);
  const entries = new Set((await capture('tar', ['-tzf', item.tarball])).trim().split('\n'));
  for (const entry of required) assert.ok(entries.has(entry), `${name}: missing ${entry}`);
}

async function importFromConsumer(specifier) {
  const resolveScript = `import(${JSON.stringify(specifier)})`;
  await run(process.execPath, ['--input-type=module', '--eval', resolveScript], { cwd: consumerDirectory });
}

async function bundle(packed, versions, tools) {
  // This is a real npm installation of the publishable tarballs, not pnpm's linked workspace.
  // Keep its dependency tree but replace all file: references before packing the outer package.
  const { name, version, engines } = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8'));
  const bin = {};
  const dependencies = {};
  await mkdir(join(consumerDirectory, 'bin'));
  for (const [id, { manifest }] of packed) {
    dependencies[id] = manifest.version;
    for (const [command, entry] of Object.entries(manifest.bin ?? {})) {
      const target = `bin/${command}.js`;
      bin[command] = target;
      const specifier = `${id}/${entry.replace(/^\.\//, '')}`;
      await writeFile(join(consumerDirectory, target), `#!/usr/bin/env node\nimport '${specifier}';\n`, { mode: 0o755 });
    }
  }
  const manifest = {
    name, version, engines, type: 'module', license: 'GPL-3.0-only',
    description: 'Isolated Minecraft Java debugging for developers and coding agents',
    repository: { type: 'git', url: 'git+https://github.com/KessokuTeaTime/mc-headless-debug.git' },
    homepage: 'https://github.com/KessokuTeaTime/mc-headless-debug#readme',
    bugs: { url: 'https://github.com/KessokuTeaTime/mc-headless-debug/issues' },
    keywords: ['minecraft', 'fabric', 'neoforge', 'debugging', 'mcp'],
    bin, files: ['bin'], dependencies, bundleDependencies: Object.keys(dependencies),
  };
  await writeFile(join(consumerDirectory, 'package.json'), JSON.stringify(manifest, null, 2));
  for (const file of ['README.md', 'LICENSE']) {
    await copyFile(join(repositoryRoot, file), join(consumerDirectory, file));
  }
  const filename = `${name}-${version}.tgz`;
  const archive = join(scratch, filename);
  await run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', scratch], { cwd: consumerDirectory });

  // Neither project nor prefix may inherit the staging node_modules. Even a warm npm cache can hide an incomplete bundle.
  const prefix = join(scratch, 'global prefix');
  const project = join(scratch, 'external mod');
  await mkdir(project);
  await run('npm', ['install', '--global', '--prefix', prefix, '--offline', '--cache', join(scratch, 'empty-cache'),
    '--ignore-scripts', '--no-audit', '--no-fund', archive], { cwd: project });
  const windows = process.platform === 'win32';
  const binaries = windows ? prefix : join(prefix, 'bin');
  const cli = join(binaries, windows ? 'mchd.cmd' : 'mchd');
  const modules = join(windows ? prefix : join(prefix, 'lib'), 'node_modules', name, 'node_modules', '@mc-headless-debug');
  const invoke = (...args) => capture(cli, args, { cwd: project });
  assert.equal((await invoke('--version')).trim(), version);
  assert.match(await invoke(), /mchd onboard/);
  assert.equal(await invoke('skill'), await readFile(join(repositoryRoot, 'skills/minecraft-headless-debug/SKILL.md'), 'utf8'));
  const adapters = (await invoke('adapter', 'list', '--bundled')).trim().split('\n').map(line => line.split('\t')[0]);
  for (const game of versions) {
    for (const loader of ['fabric', 'neoforge']) {
      assert.ok(adapters.includes(`minecraft-java/${game}/${loader}`));
      await access(join(modules, `adapter-minecraft-java-${game}`, 'bridge', `${loader}.jar`));
    }
  }
  for (const file of ['cli/debug/Jdi.java', 'cli/viewer/index.html', 'adapter-minecraft-java-runtime/runtime/docker/Dockerfile',
    'adapter-minecraft-java-runtime/runtime/docker/entrypoint.sh']) await access(join(modules, file));
  const id = 'minecraft-java/26.3/fabric';
  const output = join(scratch, 'probe output');
  const staged = JSON.parse(await invoke('probe', '--prepare-only', '--bridge-only', '--adapter', id, '--output', output));
  assert.deepEqual(await readdir(project), []);
  assert.equal(JSON.parse(await invoke('adapter', 'inspect', id, '-c', staged.config)).id, id);
  await invoke('init', '--bridge-only', '--adapter', id, '--backend', 'docker');
  assert.equal(JSON.parse(await invoke('adapter', 'inspect', id)).id, id);
  assert.deepEqual((await readdir(project)).sort(), ['mchd.config.yaml', 'scenarios']);
  for (const commands of [[cli, 'mcp'], [join(binaries, windows ? 'mchd-mcp.cmd' : 'mchd-mcp')]]) {
    const [command, ...args] = commands;
    const installed = await listMcpTools(command, args, project);
    assert.deepEqual(installed.map(tool => tool.name).sort(), tools.map(tool => tool.name).sort());
  }

  const directory = join(repositoryRoot, 'artifacts', 'distribution');
  await mkdir(directory, { recursive: true });
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const digest = hash.digest('hex');
  const checksum = `${digest}  ${filename}\n`;
  const skill = 'minecraft-headless-debug';
  const skillDir = join(scratch, skill);
  await mkdir(join(skillDir, 'scripts'), { recursive: true });
  await mkdir(join(skillDir, 'assets'));
  for (const file of ['SKILL.md', 'scripts/bootstrap.mjs']) {
    await copyFile(join(modules, 'cli/dist', file), join(skillDir, file));
  }
  await copyFile(archive, join(skillDir, 'assets', filename));
  await writeFile(join(skillDir, 'assets', `${filename}.sha256`), checksum);
  const portable = `${skill}-${version}.tar.gz`;
  await run('tar', ['-czf', join(scratch, portable), '-C', scratch, skill]);
  await checkBootstrap(portable, skill, project, binaries, digest, version);
  await copyFile(archive, join(directory, filename));
  await writeFile(join(directory, `${filename}.sha256`), checksum);
  await copyFile(join(scratch, portable), join(directory, portable));
  console.log(`Offline installation passed: ${join(directory, filename)}`);
}

async function checkBootstrap(portable, skill, project, binaries, digest, version) {
  const root = join(scratch, 'independent agent');
  await mkdir(root);
  await run('tar', ['-xzf', join(scratch, portable), '-C', root]);
  const script = join(root, skill, 'scripts/bootstrap.mjs');
  const home = join(root, 'tools');
  const env = { ...process.env, MCHD_AGENT_HOME: home };
  const ensure = async (...args) => JSON.parse(await capture(process.execPath, [script, '--ensure', '--offline', ...args], { cwd: project, env }));
  const bootstrap = (...args) => capture(process.execPath, [script, ...args], { cwd: project, env });
  const help = await bootstrap('--help');
  assert.match(help, /-- onboard .* --run/);
  assert.equal(await bootstrap('-h'), help);
  assert.equal((await bootstrap('--version')).trim(), version);
  assert.equal((await bootstrap('-V')).trim(), version);
  await assert.rejects(bootstrap('--run'), /Pass CLI arguments after --/);
  await assert.rejects(bootstrap('--ensure', '--', 'mcp'), /Remove it/);
  await assert.rejects(bootstrap('--archive', join(root, 'missing.tgz')), /--sha256 HEX/);
  await assert.rejects(access(home), { code: 'ENOENT' });
  const pathTool = await capture(process.execPath, [script, '--ensure', '--offline'], {
    cwd: project, env: { ...env, PATH: `${binaries}${delimiter}${env.PATH}` },
  });
  assert.equal(JSON.parse(pathTool).source, 'PATH');
  await assert.rejects(access(home), { code: 'ENOENT' });
  const installed = await ensure('--sha256', digest);
  assert.equal(installed.version, version);
  assert.equal(installed.source, 'installed');
  assert.match(await bootstrap('--offline', '--', '--help'), /mchd onboard/);
  assert.match(await bootstrap('--offline', '--', 'onboard', '--help'), /--bridge-only/);
  assert.equal((await bootstrap('--offline', '--version', version, '--', '--version')).trim(), version);
  assert.deepEqual((await ensure()).args, installed.args);
  await assert.rejects(ensure('--update', '--sha256', '0'.repeat(64)), /SHA-256 mismatch/);
  assert.deepEqual((await ensure()).args, installed.args);
  await rm(installed.args[0]);
  const repaired = await ensure('--sha256', digest);
  assert.equal(repaired.source, 'replaced');
  assert.notDeepEqual(repaired.args, installed.args);
  assert.equal((await capture(process.execPath, [script, '--offline', '--', '--version'], { cwd: project, env })).trim(), version);
  assert.deepEqual((await readdir(project)).sort(), ['mchd.config.yaml', 'scenarios']);
}

async function listMcpTools(command, args = [], cwd = consumerDirectory) {
  const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'package-smoke', version: '1.0.0' },
      },
    })}\n`,
  );
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);

  const response = await new Promise((resolveResponse, reject) => {
    const timeout = setTimeout(() => reject(new Error(`MCP tools/list timed out\n${stderr}`)), 10_000);
    const inspect = () => {
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 2) {
          clearTimeout(timeout);
          resolveResponse(message);
          return;
        }
      }
    };
    child.stdout.on('data', inspect);
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`MCP server exited with ${code}\n${stderr}`));
      }
    });
  });
  child.stdin.end();
  child.kill();
  assert.ok(!response.error, `MCP tools/list failed: ${JSON.stringify(response.error)}`);
  return response.result?.tools ?? [];
}

async function run(command, args, options = {}) {
  await new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolveRun();
      else reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code})`));
    });
  });
}

async function capture(command, args, options = {}) {
  return await new Promise((resolveCapture, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolveCapture(stdout);
      else reject(new Error(`${command} ${args.join(' ')} failed (${signal ?? code})\n${stderr}`));
    });
  });
}
