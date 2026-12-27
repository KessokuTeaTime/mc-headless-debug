import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { detectGradle } from './gradle-project.js';
import { runDoctor } from './doctor.js';
import { regress } from './regression.js';
import { rejectSymlinkPath } from './sessions.js';
import { stringify } from 'yaml';

const versions = ['1.21.1', '26.1.2', '26.2', '26.3'];
const adapters = Object.fromEntries(
  versions.flatMap((version) =>
    ['fabric', 'neoforge'].map((loader) => [
      `minecraft-java/${version}/${loader}`,
      `@mc-headless-debug/adapter-minecraft-java-${version}/${loader}`,
    ]),
  ),
);

export const initSchema = z.strictObject({
  adapter: z.string().optional(),
  backend: z.enum(['docker', 'native', 'macos', 'actions', 'wsl']).optional(),
  mods: z.array(z.string().min(1)).min(1).optional(),
  bridgeOnly: z.boolean().optional(),
  detect: z.boolean().optional(),
  loader: z.enum(['fabric', 'neoforge']).optional(),
  preview: z.boolean().optional(),
  debug: z.boolean().optional(),
});

export async function initializeProject(directory: string, input: z.input<typeof initSchema> = {}) {
  const options = initSchema.parse(input);
  const root = resolve(directory);
  if (options.mods && options.bridgeOnly) throw new Error('Choose --mods or --bridge-only');
  if (options.mods?.some(file => !file.toLowerCase().endsWith('.jar'))) {
    throw new Error('Expected only JAR files after --mods. Put the project directory first: mchd init <directory> --mods <jar...>');
  }
  if ((options.detect || options.loader) && (options.adapter || options.bridgeOnly || options.mods))
    throw new Error('Choose Gradle detection or explicit --adapter / --mods / --bridge-only');
  const detected = options.detect || options.loader ? await detectGradle(root, options.loader) : undefined;
  const adapter = detected
    ? `minecraft-java/${detected.version}/${detected.loader}`
    : (options.adapter ?? 'minecraft-java/26.2/fabric');
  if (!Object.hasOwn(adapters, adapter))
    throw new Error(`Unsupported adapter ${adapter}. Supported Minecraft versions: ${versions.join(', ')}`);
  const mods = detected?.mods.length ? detected.mods : options.mods;
  const config = {
    schemaVersion: 1,
    projectRoot: '.',
    artifacts: 'artifacts',
    runtime: {
      adapter,
      backend: options.backend ?? (process.platform === 'linux' ? 'native' : 'docker'),
      options: {
        ...(options.bridgeOnly ? { bridgeOnly: true, build: false } : mods ? { mods, build: false } : {}),
        ...(options.debug ? { debug: true } : {}),
      },
    },
    endpoint: { host: '127.0.0.1', port: 25570, tokenFile: '.mchd/token' },
    adapters: { [adapter]: adapters[adapter] },
  };
  const result = {
    directory: root,
    config,
    detected,
    install: `npm install -D ${adapters[adapter]!.split('/').slice(0, 2).join('/')}`,
  };
  if (options.preview) return result;
  if (detected?.missing.length)
    throw new Error(
      `Missing required mods: ${detected.missing.join(', ')}. Supply them in mods/ or pass --adapter and --mods explicitly.`,
    );
  if (detected?.dependencies.length && !mods)
    throw new Error('Build the mod first so its dependencies can be staged alongside the JAR');
  const scenarioDirectory = join(root, 'scenarios');
  await rejectSymlinkPath(root, scenarioDirectory);
  await mkdir(scenarioDirectory, { recursive: true });
  const files: [string, unknown][] = [
    [join(root, 'mchd.config.yaml'), config],
    [
      join(scenarioDirectory, 'smoke.yaml'),
      {
        schemaVersion: 1,
        name: 'Join a test world and capture the HUD',
        steps: [
          {
            call: 'world.create',
            with: { name: 'mchd-smoke', seed: '1', gameMode: 'creative' },
            timeoutMs: 240000,
          },
          { call: 'wait.until', with: { condition: 'worldReady' }, timeoutMs: 120000 },
          { call: 'wait.until', with: { condition: 'noScreen' }, timeoutMs: 120000 },
          { call: 'wait.ticks', with: { ticks: 20 } },
          { call: 'runtime.lifecycle', assert: { path: 'worldReady', equals: true } },
          { call: 'screenshot.capture', with: { name: 'smoke-hud' }, saveAs: 'smoke-hud' },
        ],
      },
    ],
    [
      join(scenarioDirectory, 'smoke-suite.yaml'),
      { schemaVersion: 1, name: 'Client smoke', steps: [{ scenario: 'smoke.yaml' }] },
    ],
  ];
  const created: string[] = [];
  try {
    for (const [file, value] of files) {
      await writeFile(file, stringify(value), { flag: 'wx' });
      created.push(file);
    }
  } catch (error) {
    await Promise.all(created.map((file) => rm(file, { force: true })));
    throw error;
  }
  return result;
}

export async function smoke(config: string) {
  const checks = await runDoctor(config);
  if (checks.some((check) => check.status === 'error')) return { passed: false, checks };
  const file = resolve(dirname(config), 'scenarios', 'smoke-suite.yaml');
  const report = await regress({ config, file });
  return { passed: report.passed, checks, report: join(report.directory, 'report.json'), rows: report.rows };
}

export interface AdapterTemplate {
  id: string;
  game: string;
  gameVersion: string;
  loader?: string;
}

export async function initializeAdapter(directory: string, template: AdapterTemplate): Promise<void> {
  const root = resolve(directory);
  const sourceDirectory = join(root, 'src');
  await mkdir(sourceDirectory, { recursive: true });
  const packageName = `mchd-adapter-${template.id.replaceAll(/[^a-z0-9]+/g, '-')}`;
  const displayName =
    `${template.game} ${template.gameVersion}` + (template.loader ? ` + ${template.loader}` : '');

  await writeFile(
    join(root, 'package.json'),
    `${JSON.stringify(
      {
        name: packageName,
        version: '0.1.0',
        type: 'module',
        main: './dist/index.js',
        types: './dist/index.d.ts',
        files: ['dist'],
        scripts: {
          build: 'tsc -b',
          check: 'tsc -b --pretty false',
          prepack: 'pnpm build',
        },
        peerDependencies: {
          '@mc-headless-debug/engine': '^0.1.0',
        },
        devDependencies: {
          '@mc-headless-debug/engine': '0.1.0',
          '@types/node': '24.10.13',
          typescript: '7.0.2',
        },
        publishConfig: {
          access: 'public',
        },
      },
      null,
      2,
    )}\n`,
    { flag: 'wx' },
  );

  await writeFile(
    join(root, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2024',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          declaration: true,
          sourceMap: true,
          outDir: 'dist',
          rootDir: 'src',
          types: ['node'],
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    )}\n`,
    { flag: 'wx' },
  );

  const loaderLine = template.loader ? `\n        loader: ${JSON.stringify(template.loader)},` : '';
  await writeFile(
    join(sourceDirectory, 'index.ts'),
    `\
import type { RuntimeAdapter } from '@mc-headless-debug/engine';

export function createAdapter(): RuntimeAdapter {
  return {
    manifest: {
      schemaVersion: 1,
      id: ${JSON.stringify(template.id)},
      displayName: ${JSON.stringify(displayName)},
      engineApi: 1,
      target: {
        game: ${JSON.stringify(template.game)},
        gameVersion: ${JSON.stringify(template.gameVersion)},${loaderLine}
      },
      capabilities: [],
      requirements: {}
    },
    async detect() {
      return {
        score: 0,
        reason: 'Implement project detection'
      };
    },
    async prepare() {
      throw new Error('Implement adapter preparation');
    },
    async launch() {
      throw new Error('Implement adapter launch');
    }
  };
}
`,
    { flag: 'wx' },
  );
}
