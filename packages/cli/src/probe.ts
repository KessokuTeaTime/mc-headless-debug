import { constants, existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { silentAudioEnvironment } from '@mc-headless-debug/engine';
import type { ProjectConfig, Scenario } from '@mc-headless-debug/protocol';
import { execa } from 'execa';
import { z } from 'zod';
import { readProjectConfig, readScenario } from './config.js';
import { checkProject } from './doctor.js';
import { jarMetadata } from './intelligence.js';
import { parseModMetadata } from './mod-requirements.js';
import { detectGradle, type GradleDetection } from './gradle-project.js';
import { initSchema, planProject, requireDependencies, runCheckedSuite, smoke, writeProjectFiles } from './init.js';

const path = z.string().min(1);
export const probeSchema = initSchema.omit({ detect: true }).extend({
  directory: path.default('.'),
  output: path.optional(),
  scenario: path.optional(),
  build: z.boolean().default(false),
  prepareOnly: z.boolean().default(false),
  dependencies: z.array(z.string().regex(/\.jar$/i)).min(1).optional(),
  audio: z.boolean().default(false),
  backend: initSchema.shape.backend.default('docker'),
});

// Resolve existing parents before mkdir: an external-looking path may link back into the mod.
async function externalPath(source: string, path: string) {
  const destination = resolve(path);
  let parent = destination;
  while (true) {
    try {
      await lstat(parent);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
  const canonical = resolve(await realpath(parent), relative(parent, destination));
  const rel = relative(source, canonical);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
    throw new Error(`Probe output and caches must be outside the source project: ${canonical}`);
  }
  return canonical;
}

const ignored = ['.git', '.gradle', '.mchd', '.idea', 'node_modules'];

async function copySources(source: string, destination: string, root = true, inSourceSet = false) {
  // fs.cp preserves read-only directory modes, which would block both Gradle and cleanup.
  await mkdir(destination, { mode: 0o700 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const { name } = entry;
    if (ignored.includes(name) || (!inSourceSet && name === 'build') ||
        (root && ['artifacts', 'run', 'mchd.config.yaml'].includes(name))) continue;
    const from = join(source, name);
    const to = join(destination, name);
    if (entry.isDirectory()) await copySources(from, to, false, inSourceSet || name === 'src');
    else if (entry.isFile()) await copyFile(from, to, constants.COPYFILE_FICLONE);
    else throw new Error(`Cannot isolate symlink or special file: ${from}. Use a prebuilt JAR instead.`);
  }
}

async function buildCopy(source: string, workspace: string, copy: string, gradleHome: string) {
  const wrapper = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
  const entry = join(source, wrapper);
  if (!(await lstat(entry)).isFile()) throw new Error(`Expected a regular Gradle wrapper: ${entry}`);
  await copySources(source, copy);
  const log = { file: join(workspace, 'build.log'), append: true };
  await execa(join(copy, wrapper), ['--no-daemon', 'build'], {
    cwd: copy,
    env: { ...silentAudioEnvironment, GRADLE_USER_HOME: gradleHome, PWD: copy, INIT_CWD: copy },
    stdio: ['ignore', log, log],
    buffer: false,
    timeout: 900_000,
  });
}

function checkNames(files: string[]) {
  const names = new Set(['mchd-bridge.jar']);
  for (const file of files) {
    const name = basename(file).toLowerCase();
    if (names.has(name)) throw new Error(`Duplicate mod JAR filename: ${name}`);
    names.add(name);
  }
}

async function stageMods(base: string, files: string[], workspace: string) {
  const staged: string[] = [];
  await mkdir(join(workspace, 'mods'));
  for (const file of files) {
    const src = resolve(base, file);
    if (!(await stat(src)).isFile()) throw new Error(`Expected a regular mod JAR: ${src}`);
    const dest = join('mods', basename(file));
    await copyFile(src, join(workspace, dest), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    staged.push(dest);
  }
  return staged;
}

export const onboardSchema = probeSchema.omit({ preview: true, prepareOnly: true, backend: true }).extend({
  config: path.optional(),
  probe: z.boolean().default(false),
  run: z.boolean().default(false),
});

export async function onboard(input: z.input<typeof onboardSchema>) {
  const { directory, config, probe: forceProbe, run, ...options } = onboardSchema.parse(input);
  if (forceProbe && config) throw new Error('Choose --config or --probe');
  const file = resolve(directory, config ?? 'mchd.config.yaml');
  if (!forceProbe && (config || existsSync(file))) {
    if (options.build || options.loader || options.debug || options.audio || options.output || options.scenario ||
        options.adapter || options.mods || options.dependencies || options.bridgeOnly) {
      throw new Error('An existing config controls this run. Use --probe for an independent run with overrides.');
    }
    const project = await readProjectConfig(file);
    const checks = await checkProject(project);
    const suite = join(dirname(file), 'scenarios', 'smoke-suite.yaml');
    if (!existsSync(suite)) checks.push({
      name: 'Smoke suite', status: 'error', detail: `Missing ${suite}. Use --probe or run a project regression suite.`,
    });
    const plan = {
      route: 'smoke' as const, config: file, adapter: project.runtime.adapter, backend: project.runtime.backend,
      ready: !checks.some(check => check.status === 'error'), checks,
    };
    if (!run || !plan.ready) return plan;
    return { ...plan, ...await runCheckedSuite(file, checks) };
  }
  const planned = await planProbe({ ...options, directory });
  const { plan, config: candidate } = planned;
  const checks = await checkProject({ ...candidate, projectRoot: plan.source }, plan);
  if (plan.needsBuild && !plan.build) checks.push({
    name: 'Build', status: 'error', detail: 'Missing runtime JAR. Use --build only for a trusted Gradle project.',
  });
  if (!plan.build && plan.detected?.missing.length) checks.push({
    name: 'Dependencies', status: 'error', detail: `Missing required mods: ${plan.detected.missing.join(', ')}`,
  });
  const preview = { route: 'probe' as const, ...plan, ready: !checks.some(check => check.status === 'error'), checks };
  if (!run || !preview.ready) return preview;
  return { ...preview, ...await executeProbe(planned, false) };
}

interface PlannedProbe {
  plan: {
    source: string;
    adapter: string;
    backend: string;
    build: boolean;
    mods: string[];
    dependencies: string[];
    detected: GradleDetection | undefined;
    needsBuild: boolean;
    scenario: string | undefined;
    audio: boolean;
    output: string;
    cache: string;
  };
  config: ProjectConfig;
  gradleHome: string | undefined;
  extra: Scenario | undefined;
  preview: boolean | undefined;
  prepareOnly: boolean;
}

async function addDependencies(detected: GradleDetection | undefined, files: string[]) {
  if (!detected || !files.length) return;
  const provided = new Set<string>();
  for (const file of files) {
    for (const metadata of parseModMetadata(await jarMetadata(file))) {
      if (metadata.loader !== detected.loader) continue;
      for (const id of [...metadata.ids, ...metadata.provides]) provided.add(id);
    }
  }
  detected.missing = detected.missing.filter(id => !provided.has(id));
}

async function planProbe(input: z.input<typeof probeSchema>) {
  const { directory, output, scenario, build, prepareOnly, audio, dependencies: paths = [], ...options } = probeSchema.parse(input);
  if (paths.length && options.bridgeOnly) throw new Error('Cannot combine --dependencies and --bridge-only');
  const dependencies = await Promise.all(paths.map(async file => {
    if (!(await lstat(file)).isFile()) throw new Error(`Expected a regular dependency JAR: ${file}`);
    return resolve(file);
  }));
  const source = await realpath(directory);
  if (!(await stat(source)).isDirectory()) throw new Error(`Expected a project directory: ${source}`);
  const detect = !options.adapter && !options.mods && !options.bridgeOnly;
  if (build && !detect) throw new Error('Use --build with Gradle detection, not explicit JARs or an adapter');
  if (!detect && (!options.adapter || !(options.mods || options.bridgeOnly))) {
    throw new Error('Specify --adapter with --mods or --bridge-only, or omit both to detect Gradle');
  }
  const { config, detected } = await planProject(source, { ...options, detect }, build);
  const extra = scenario ? await readScenario(resolve(source, scenario)) : undefined;
  const parent = await externalPath(source, output ?? join(homedir(), '.mchd', 'probes'));
  const cache = await externalPath(source, process.env.MCHD_CACHE_DIR || join(parent, 'cache'));
  const gradleHome = build ? await externalPath(source, process.env.GRADLE_USER_HOME || join(homedir(), '.gradle')) : undefined;
  const mods = detected?.mods ?? options.mods ?? [];
  await addDependencies(detected, dependencies);
  checkNames([...mods, ...dependencies]);
  const plan = {
    source, adapter: config.runtime.adapter, backend: options.backend, build, mods, detected, dependencies,
    needsBuild: !options.bridgeOnly && !mods.length, scenario: extra?.name, audio, output: parent, cache,
  };
  return { plan, config, gradleHome, extra, preview: options.preview, prepareOnly };
}

export async function probe(input: z.input<typeof probeSchema>) {
  const planned = await planProbe(input);
  if (planned.preview) return { mode: 'preview' as const, ...planned.plan };
  return executeProbe(planned, planned.prepareOnly);
}

async function executeProbe({ plan, config, gradleHome, extra }: PlannedProbe, prepareOnly: boolean) {
  const { build, detected, source, output: parent, cache, mods, audio } = plan;
  if (!build) {
    requireDependencies(detected);
    if (plan.needsBuild) {
      throw new Error('No runtime JAR. Pass --build to build a trusted Gradle project in a temporary copy, or supply --adapter and --mods.');
    }
  }

  await mkdir(parent, { recursive: true, mode: 0o700 });
  const workspace = await mkdtemp(join(parent, 'run-'));
  const configPath = join(workspace, 'mchd.config.yaml');
  const runtime = config.runtime.options;
  runtime.cacheDirectory = cache;
  runtime.build = false;
  if (audio) runtime.audioCapture = true;
  const copy = join(workspace, 'source');
  try {
    if (gradleHome && detected) {
      await buildCopy(source, workspace, copy, gradleHome);
      const built = await detectGradle(copy, detected.loader);
      await addDependencies(built, plan.dependencies);
      requireDependencies(built);
      if (built.version !== detected.version || !built.mods.length) {
        throw new Error(`Gradle did not produce a matching ${plan.adapter} JAR`);
      }
      const files = [...built.mods, ...plan.dependencies];
      checkNames(files);
      runtime.mods = await stageMods(copy, files, workspace);
    } else if (mods.length) {
      runtime.mods = await stageMods(source, [...mods, ...plan.dependencies], workspace);
    }
    await writeProjectFiles(workspace, config, extra);
  } catch (error) {
    // Retain only the Gradle log on a failed build; never keep the copied source or partial JARs.
    const log = join(workspace, 'build.log');
    if (build && existsSync(log)) {
      await rm(join(workspace, 'mods'), { recursive: true, force: true });
      throw new Error(`${error instanceof Error ? error.message : error} (build log: ${log})`, { cause: error });
    }
    await rm(workspace, { recursive: true, force: true });
    throw error;
  } finally {
    if (build) await rm(copy, { recursive: true, force: true });
  }
  const prepared = { source, workspace, config: configPath, adapter: plan.adapter };
  if (prepareOnly) return { mode: 'prepared' as const, ...prepared };
  return { mode: 'run' as const, ...prepared, ...await smoke(configPath) };
}
