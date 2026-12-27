import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jarMetadata } from './intelligence.js';
import { runDoctor } from './doctor.js';

vi.mock('./intelligence.js', () => ({ jarMetadata: vi.fn() }));

const temporaryDirectories: string[] = [];
const mockedJarMetadata = vi.mocked(jarMetadata);

afterEach(async () => {
  mockedJarMetadata.mockReset();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('runDoctor mod preflight', () => {
  it('turns loader requirements and missing runtime mods into actionable errors', async () => {
    const directory = await fixture();
    const mod = join(directory, 'verticality.jar');
    await writeFile(mod, 'jar');
    mockedJarMetadata.mockImplementation(async (path) => [
      {
        path: `${path}!/META-INF/neoforge.mods.toml`,
        content: `
[[mods]]
modId = "verticality"
[[dependencies.verticality]]
modId = "neoforge"
type = "required"
versionRange = "[26.3.0.119,)"
side = "CLIENT"
[[dependencies.verticality]]
modId = "cloth_config"
type = "required"
versionRange = "[26.3.172,)"
side = "CLIENT"
`,
      },
    ]);
    const config = await projectConfig(directory, ['verticality.jar']);

    const checks = await runDoctor(config);

    expect(checks).toContainEqual(
      expect.objectContaining({
        name: 'Mod compatibility',
        status: 'error',
        detail: expect.stringContaining(
          'requires neoforge [26.3.0.119,), but the adapter provides 26.3.0.76',
        ),
      }),
    );
    expect(checks).toContainEqual(
      expect.objectContaining({
        name: 'Mod compatibility',
        status: 'error',
        detail: expect.stringContaining('requires mod "cloth_config" [26.3.172,)'),
      }),
    );
  });

  it('reports explicit JARs for another loader', async () => {
    const directory = await fixture();
    await writeFile(join(directory, 'fabric-mod.jar'), 'jar');
    mockedJarMetadata.mockImplementation(async (path) => [
      {
        path: `${path}!/fabric.mod.json`,
        content: '{"id":"fabric-mod"}',
      },
    ]);
    const config = await projectConfig(directory, ['fabric-mod.jar']);

    const checks = await runDoctor(config);

    expect(checks).toContainEqual(
      expect.objectContaining({
        name: 'Mod compatibility',
        status: 'error',
        detail: expect.stringMatching(/fabric-mod\.jar is for fabric .* runtime uses neoforge/),
      }),
    );
  });

  it('gives the bundled module mapping when the adapter is not configured', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mchd-doctor-'));
    temporaryDirectories.push(directory);
    const config = join(directory, 'mchd.config.yaml');
    await writeFile(
      config,
      `
schemaVersion: 1
projectRoot: .
runtime:
  adapter: minecraft-java/26.3/neoforge
  backend: native
endpoint: {}
adapters: {}
`,
    );

    const checks = await runDoctor(config);

    expect(checks).toContainEqual(
      expect.objectContaining({
        name: 'Adapter',
        status: 'error',
        detail: expect.stringContaining(
          'Set adapters["minecraft-java/26.3/neoforge"] to "@mc-headless-debug/adapter-minecraft-java-26.3/neoforge"',
        ),
      }),
    );
  });
});

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mchd-doctor-'));
  temporaryDirectories.push(directory);
  const adapter = join(directory, 'adapter.mjs');
  await writeFile(
    adapter,
    `
export function createAdapter() {
  return {
    manifest: {
      schemaVersion: 1,
      id: 'minecraft-java/26.3/neoforge',
      displayName: 'Test NeoForge',
      engineApi: 1,
      target: {
        game: 'minecraft-java',
        gameVersion: '26.3',
        loader: 'neoforge',
        loaderVersion: '26.3.0.76'
      },
      capabilities: [],
      requirements: {}
    },
    async detect() { return { score: 100, reason: 'Explicit mod artifacts are configured' }; },
    async prepare() { throw new Error('not used'); },
    async launch() { throw new Error('not used'); }
  };
}
`,
  );
  return directory;
}

async function projectConfig(directory: string, mods: string[]): Promise<string> {
  const config = join(directory, 'mchd.config.yaml');
  await writeFile(
    config,
    `
schemaVersion: 1
projectRoot: .
runtime:
  adapter: minecraft-java/26.3/neoforge
  backend: native
  options:
    mods:
${mods.map((mod) => `      - ${basename(mod)}`).join('\n')}
endpoint: {}
adapters:
  minecraft-java/26.3/neoforge: ./adapter.mjs
`,
  );
  return config;
}
