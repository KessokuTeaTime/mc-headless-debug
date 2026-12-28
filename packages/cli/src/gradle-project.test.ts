import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectGradle } from './gradle-project.js';
import { readProjectConfig, readScenario } from './config.js';
import { onboard, probe } from './probe.js';

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(catalog = 'minecraft = "26.3"'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mchd-gradle-'));
  roots.push(root);
  await put(root, 'gradle.properties', 'org.gradle.caching=true\n');
  await put(root, 'gradle/libs.versions.toml', `[versions]\n${catalog}\n`);
  return root;
}

async function put(root: string, path: string, content: string | Uint8Array): Promise<void> {
  const target = join(root, path);
  await mkdir(join(target, '..'), { recursive: true });
  await writeFile(target, content);
}

async function jar(root: string, path: string, metadataPath: string, content: string): Promise<void> {
  await put(root, path, zip(metadataPath, Buffer.from(content)));
}

describe('detectGradle', () => {
  it('selects the built Fabric mod and a required local dependency', async () => {
    const root = await fixture();
    const primary = JSON.stringify({
      schemaVersion: 1,
      id: 'demo',
      version: '1.0.0',
      depends: { minecraft: '26.3', fabricloader: '*', 'cloth-config': '*' },
    });
    await put(root, 'fabric/src/main/resources/fabric.mod.json', primary);
    await jar(root, 'build/libs/demo-1.0.0-fabric.jar', 'fabric.mod.json', primary);
    await jar(
      root,
      'mods/cloth-config.jar',
      'fabric.mod.json',
      JSON.stringify({ schemaVersion: 1, id: 'cloth-config', version: '1.0.0' }),
    );

    await expect(detectGradle(root, 'fabric')).resolves.toEqual({
      version: '26.3',
      loader: 'fabric',
      mods: ['build/libs/demo-1.0.0-fabric.jar', 'mods/cloth-config.jar'],
      dependencies: ['cloth-config'],
      missing: [],
    });
  });

  it.each(['26.1.2', '26.2'])('preserves the pinned Minecraft release version %s', async (version) => {
    const root = await fixture(`minecraft = "${version}"`);
    await put(
      root,
      'src/main/resources/fabric.mod.json',
      JSON.stringify({ schemaVersion: 1, id: 'demo', version: '1.0.0' }),
    );

    await expect(detectGradle(root, 'fabric')).resolves.toMatchObject({ version });
  });

  it('keeps build mode mods empty while reporting unresolved required mods', async () => {
    const root = await fixture();
    await put(
      root,
      'src/main/resources/fabric.mod.json',
      JSON.stringify({
        schemaVersion: 1,
        id: 'demo',
        version: '1.0.0',
        depends: { 'required-library': '*' },
      }),
    );

    await expect(detectGradle(root)).resolves.toEqual({
      version: '26.3',
      loader: 'fabric',
      mods: [],
      dependencies: ['required-library'],
      missing: ['required-library'],
    });
  });

  it('resolves Fabric API from its version-catalog-pinned Gradle cache coordinate', async () => {
    const root = await fixture(`minecraft = "26.3"
fabric-api = "0.170.0+26.3"

[libraries]
fabric-api = { group = "net.fabricmc.fabric-api", name = "fabric-api", version.ref = "fabric-api" }`);
    vi.stubEnv('GRADLE_USER_HOME', join(root, 'gradle-home'));
    const primary = JSON.stringify({
      schemaVersion: 1,
      id: 'demo',
      version: '1.0.0',
      depends: { 'fabric-api': '*' },
    });
    await put(root, 'src/main/resources/fabric.mod.json', primary);
    await jar(root, 'build/libs/demo.jar', 'fabric.mod.json', primary);
    await jar(
      root,
      'gradle-home/caches/modules-2/files-2.1/net.fabricmc.fabric-api/fabric-api/0.170.0+26.3/hash/fabric-api-0.170.0+26.3.jar',
      'fabric.mod.json',
      JSON.stringify({ schemaVersion: 1, id: 'fabric-api', version: '0.170.0+26.3' }),
    );

    const result = await detectGradle(root, 'fabric');

    expect(result.mods).toEqual([
      'build/libs/demo.jar',
      'gradle-home/caches/modules-2/files-2.1/net.fabricmc.fabric-api/fabric-api/0.170.0+26.3/hash/fabric-api-0.170.0+26.3.jar',
    ]);
    expect(result.dependencies).toEqual(['fabric-api']);
    expect(result.missing).toEqual([]);
  });

  it('selects only the requested artifact when both loader outputs exist', async () => {
    const root = await fixture();
    const fabric = JSON.stringify({ schemaVersion: 1, id: 'demo', version: '1.0.0' });
    const neoForge = 'modLoader="javafml"\n[[mods]]\nmodId="demo"\nversion="1.0.0"\n';
    await put(root, 'fabric/src/main/resources/fabric.mod.json', fabric);
    await put(root, 'neoforge/src/main/resources/META-INF/neoforge.mods.toml', neoForge);
    await jar(root, 'build/libs/demo-fabric.jar', 'fabric.mod.json', fabric);
    await jar(root, 'build/libs/demo-neoforge.jar', 'META-INF/neoforge.mods.toml', neoForge);

    await expect(detectGradle(root, 'fabric')).resolves.toMatchObject({
      loader: 'fabric',
      mods: ['build/libs/demo-fabric.jar'],
    });
    await expect(detectGradle(root, 'neoforge')).resolves.toMatchObject({
      loader: 'neoforge',
      mods: ['build/libs/demo-neoforge.jar'],
    });
  });

  it('requires an explicit loader for a multi-loader project', async () => {
    const root = await fixture();
    await put(
      root,
      'fabric/src/main/resources/fabric.mod.json',
      JSON.stringify({ schemaVersion: 1, id: 'demo', version: '1.0.0' }),
    );
    await put(
      root,
      'neoforge/src/main/resources/META-INF/neoforge.mods.toml',
      'modLoader="javafml"\n[[mods]]\nmodId="demo"\nversion="1.0.0"\n',
    );

    await expect(detectGradle(root)).rejects.toThrow('pass loader');
  });

  it('rejects inconsistent Minecraft pins and ambiguous primary JARs', async () => {
    const root = await fixture();
    await put(root, 'gradle.properties', 'minecraft_version=26.2\n');
    await put(
      root,
      'src/main/resources/fabric.mod.json',
      JSON.stringify({ schemaVersion: 1, id: 'demo', version: '1.0.0' }),
    );
    await expect(detectGradle(root, 'fabric')).rejects.toThrow('Ambiguous Minecraft versions');

    await put(root, 'gradle.properties', 'minecraft_version=26.3\n');
    const metadata = JSON.stringify({ schemaVersion: 1, id: 'demo', version: '1.0.0' });
    await jar(root, 'build/libs/demo-a.jar', 'fabric.mod.json', metadata);
    await jar(root, 'fabric/build/libs/demo-b.jar', 'fabric.mod.json', metadata);
    await expect(detectGradle(root, 'fabric')).rejects.toThrow('Multiple built fabric JARs');
  });
});

describe('external mod probes', () => {
  it('resolves missing IDs from an external JAR and rejects ambiguous snapshots', async () => {
    const directory = await fixture(), other = await fixture();
    const helper = join(other, 'helper.jar');
    await jar(directory, 'build/libs/demo.jar', 'fabric.mod.json', JSON.stringify({ id: 'demo', depends: { helper: '*' } }));
    await jar(other, 'helper.jar', 'fabric.mod.json', JSON.stringify({ id: 'helper' }));
    const request = { directory, dependencies: [helper], output: join(other, 'out'), prepareOnly: true };
    const result = await probe(request);
    if (result.mode !== 'prepared') throw new Error('Expected snapshot');
    expect(await readFile(join(result.workspace, 'mods/helper.jar'))).toEqual(await readFile(helper));
    await expect(probe({ ...request, preview: true, dependencies: [helper, helper] })).rejects.toThrow('Duplicate');
    await expect(probe({ ...request, dependencies: [join(other, 'absent.jar')] })).rejects.toThrow('ENOENT');
    await expect(probe({ ...request, bridgeOnly: true })).rejects.toThrow('bridge-only');
  });

  it('stages an independent snapshot and test without reading or replacing project state', async () => {
    const directory = await fixture();
    const output = join(await fixture(), 'runs');
    vi.stubEnv('MCHD_CACHE_DIR', '');
    const primary = JSON.stringify({ id: 'demo', depends: { helper: '*' } });
    await jar(directory, 'build/libs/demo.jar', 'fabric.mod.json', primary);
    await jar(directory, 'mods/helper.jar', 'fabric.mod.json', JSON.stringify({ id: 'helper' }));
    await put(directory, 'mchd.config.yaml', 'not a configuration');
    await put(directory, 'scenarios/smoke.yaml', 'existing scenario');
    await put(directory, '.mchd/token', 'untouched');
    await put(directory, 'check.yaml', 'schemaVersion: 1\nname: health\nsteps: [{call: player.get}]');
    const before = (await readdir(directory, { recursive: true })).sort();
    const request = { directory, output, scenario: 'check.yaml', prepareOnly: true, audio: true };
    const [a, b] = await Promise.all([probe(request), probe(request)]);
    if (a.mode !== 'prepared' || b.mode !== 'prepared') throw new Error('Expected prepared workspaces');
    expect(a.workspace).not.toBe(b.workspace);
    expect((await readdir(directory, { recursive: true })).sort()).toEqual(before);
    expect(await readFile(join(directory, '.mchd/token'), 'utf8')).toBe('untouched');
    expect(await readFile(join(directory, 'mchd.config.yaml'), 'utf8')).toBe('not a configuration');
    expect(await readFile(join(directory, 'scenarios/smoke.yaml'), 'utf8')).toBe('existing scenario');
    const config = await readProjectConfig(a.config);
    expect(config.projectRoot).toBe(await realpath(a.workspace));
    expect(config.runtime).toMatchObject({ backend: 'docker', options: {
      build: false, audioCapture: true, mods: ['mods/demo.jar', 'mods/helper.jar'],
      cacheDirectory: join(await realpath(homedir()), '.mchd', 'probes', 'cache'),
    } });
    const copied = await readScenario(join(a.workspace, 'scenarios/probe.yaml'));
    expect(copied.steps).toMatchObject([{ call: 'player.get' }]);
    const jarBytes = await readFile(join(directory, 'build/libs/demo.jar'));
    await put(directory, 'build/libs/demo.jar', 'new build');
    expect(await readFile(join(a.workspace, 'mods/demo.jar'))).toEqual(jarBytes);
  });

  it('blocks an agent launch before staging when the runtime JAR or build JDK is missing', async () => {
    const directory = await fixture();
    const output = join(await fixture(), 'agent-runs');
    await put(directory, 'src/main/resources/fabric.mod.json', '{"id":"demo"}');
    await put(directory, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew', '');
    const result = await onboard({ directory, output, run: true });
    expect(result).toMatchObject({ route: 'probe', ready: false, needsBuild: true });
    expect(result.checks).toContainEqual(expect.objectContaining({ name: 'Build', status: 'error' }));
    vi.stubEnv('JAVA_HOME', join(directory, 'missing-jdk'));
    const build = await onboard({ directory, output, build: true, run: true });
    expect(build.checks).toContainEqual(expect.objectContaining({ name: 'Build Java', status: 'error' }));
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not build on preview or silently run Gradle when no JAR exists', async () => {
    const directory = await fixture();
    const output = join(await fixture(), 'preview');
    await put(directory, 'src/main/resources/fabric.mod.json', '{"id":"sample"}');
    await expect(probe({ directory, output, build: true, preview: true })).resolves.toMatchObject({
      mode: 'preview', build: true, adapter: 'minecraft-java/26.3/fabric',
    });
    await expect(probe({ directory, output })).rejects.toThrow('--build');
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects output and cache paths routed into the source through a directory link', async () => {
    const directory = await fixture();
    const base = await fixture();
    const alias = join(base, 'alias');
    await symlink(directory, alias, 'junction');
    const options = { directory, adapter: 'minecraft-java/26.3/fabric', bridgeOnly: true, prepareOnly: true };
    await expect(probe({ ...options, output: directory })).rejects.toThrow('outside');
    await expect(probe({ ...options, output: join(alias, 'subdir', 'runs') })).rejects.toThrow('outside');
    vi.stubEnv('MCHD_CACHE_DIR', join(alias, 'cache'));
    await expect(probe({ ...options, output: join(base, 'out') })).rejects.toThrow('outside');
    expect((await readdir(directory)).sort()).toEqual(['gradle', 'gradle.properties']);
  });

  it('rejects duplicate mod filenames before creating the workspace', async () => {
    const directory = await fixture();
    const output = join(await fixture(), 'runs');
    await put(directory, 'old/test.jar', 'one');
    await put(directory, 'new/test.jar', 'two');
    await expect(probe({ directory, output, adapter: 'minecraft-java/26.3/fabric',
      mods: ['old/test.jar', 'new/test.jar'], prepareOnly: true })).rejects.toThrow('Duplicate');
    await expect(readdir(output)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

function zip(name: string, content: Buffer): Buffer {
  const fileName = Buffer.from(name);
  const checksum = crc32(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(content.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(fileName.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(checksum, 16);
  central.writeUInt32LE(content.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(fileName.length, 28);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fileName.length, 12);
  end.writeUInt32LE(local.length + fileName.length + content.length, 16);
  return Buffer.concat([local, fileName, content, central, fileName, end]);
}

function crc32(content: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of content) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
