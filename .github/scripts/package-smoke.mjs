import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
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
    'package/viewer/index.html',
    'package/viewer/viewer.css',
    'package/viewer/viewer.js',
  ]);
  await requireEntries(packed, '@mc-headless-debug/adapter-minecraft-java-runtime', [
    'package/runtime/docker/Dockerfile',
    'package/runtime/docker/entrypoint.sh',
  ]);

  const versions = ['1.21.1', '26.1.2', '26.2', '26.3'];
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
    'minecraft_smoke',
    'minecraft_focus',
    'minecraft_service',
    'minecraft_session',
    'minecraft_environment',
    'minecraft_burst',
    'minecraft_audio',
    'minecraft_regress',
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

async function listMcpTools(command) {
  const child = spawn(command, [], { cwd: consumerDirectory, stdio: ['pipe', 'pipe', 'pipe'] });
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
