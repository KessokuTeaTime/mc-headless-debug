import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { jarMetadata } from './intelligence.js';
import { parseModMetadata, type ModLoader, type ParsedModMetadata } from './mod-requirements.js';

export interface GradleDetection {
  version: string;
  loader: ModLoader;
  mods: string[];
  dependencies: string[];
  missing: string[];
}

type CatalogLibrary = { group: string; name: string; version?: string; versionRef?: string };
type Catalog = { versions: Map<string, string>; libraries: CatalogLibrary[] };
type JarInspection = { path: string; metadata: ParsedModMetadata[] };

const PLATFORM_MODS: Record<string, true> = {
  fabricloader: true,
  'fabric-loader': true,
  forge: true,
  fml: true,
  java: true,
  javafml: true,
  minecraft: true,
  neoforge: true,
  quilt_loader: true,
};
const SOURCE_METADATA = [
  'src/main/resources/fabric.mod.json',
  'fabric/src/main/resources/fabric.mod.json',
  'src/main/resources/META-INF/neoforge.mods.toml',
  'src/main/resources/META-INF/mods.toml',
  'neoforge/src/main/resources/META-INF/neoforge.mods.toml',
  'neoforge/src/main/resources/META-INF/mods.toml',
] as const;
const OUTPUT_DIRECTORIES = ['build/libs', 'fabric/build/libs', 'neoforge/build/libs'] as const;

/** Detect a Gradle Minecraft mod project without invoking Gradle. */
export async function detectGradle(root: string, requestedLoader?: ModLoader, sourceOnly = false): Promise<GradleDetection> {
  const projectRoot = resolve(root);
  const properties = parseProperties(await optionalText(join(projectRoot, 'gradle.properties')));
  const catalog = parseCatalog(await optionalText(join(projectRoot, 'gradle/libs.versions.toml')));
  const version = detectMinecraftVersion(properties, catalog);

  const sourceInputs = (
    await Promise.all(
      SOURCE_METADATA.map(async (path) => {
        const content = await optionalText(join(projectRoot, path));
        return content === undefined
          ? undefined
          : { path: join(projectRoot, path).split(sep).join('/'), content };
      }),
    )
  ).filter((input): input is { path: string; content: string } => input !== undefined);
  const sourceMetadata = parseModMetadata(sourceInputs);
  const outputJars = sourceOnly ? [] : await inspectOutputJars(projectRoot);
  const availableLoaders = new Set<ModLoader>([
    ...sourceMetadata.map((metadata) => metadata.loader),
    ...outputJars.flatMap((jar) => jar.metadata.map((metadata) => metadata.loader)),
  ]);
  const loader = chooseLoader(availableLoaders, requestedLoader);
  const loaderSources = sourceMetadata.filter((metadata) => metadata.loader === loader);
  const primaryId = choosePrimaryId(loader, loaderSources, outputJars, catalog);

  const matchingOutputs = outputJars.filter((jar) =>
    jar.metadata.some(
      (metadata) =>
        metadata.loader === loader &&
        (metadata.ids.includes(primaryId) || metadata.provides.includes(primaryId)),
    ),
  );
  const universalOutputs = matchingOutputs.filter(
    (jar) => new Set(jar.metadata.map((metadata) => metadata.loader)).size > 1,
  );
  if (universalOutputs.length)
    throw new Error(
      `Built JAR must target one loader, but ${universalOutputs.map((jar) => projectPath(projectRoot, jar.path)).join(', ')} contains both Fabric and NeoForge metadata.`,
    );
  const primaryCandidates = matchingOutputs;
  if (primaryCandidates.length > 1) {
    const paths = primaryCandidates.map((candidate) => projectPath(projectRoot, candidate.path)).join(', ');
    throw new Error(
      `Multiple built ${loader} JARs provide ${primaryId}: ${paths}. Remove stale build outputs so exactly one primary JAR remains.`,
    );
  }
  const primary = primaryCandidates[0];
  const sourceDescriptors = loaderSources.filter(
    (metadata) => metadata.ids.includes(primaryId) || metadata.provides.includes(primaryId),
  );
  const descriptors = primary
    ? sourceDescriptors.concat(
        primary.metadata.filter(
          (metadata) =>
            metadata.loader === loader &&
            (metadata.ids.includes(primaryId) || metadata.provides.includes(primaryId)),
        ),
      )
    : sourceDescriptors;
  const dependencies = unique(
    descriptors
      .flatMap((metadata) => metadata.dependencies)
      .filter(
        (dependency) =>
          !dependency.optional && !dependency.serverOnly && !Object.hasOwn(PLATFORM_MODS, dependency.id),
      )
      .map((dependency) => dependency.id),
  );

  const resolvedDependencies: string[] = [];
  const missing: string[] = [];
  for (const dependency of dependencies) {
    const path = await resolveDependency(projectRoot, dependency, loader, properties, catalog);
    if (path) resolvedDependencies.push(path);
    else missing.push(dependency);
  }

  return {
    version,
    loader,
    mods: primary
      ? [
          projectPath(projectRoot, primary.path),
          ...resolvedDependencies.map((path) => projectPath(projectRoot, path)),
        ]
      : [],
    dependencies,
    missing,
  };
}

async function inspectOutputJars(root: string): Promise<JarInspection[]> {
  const paths = new Set<string>();
  for (const directory of OUTPUT_DIRECTORIES) {
    const absolute = join(root, directory);
    for (const entry of await readdir(absolute, { withFileTypes: true }).catch(() => []))
      if (entry.isFile() && entry.name.endsWith('.jar') && !isAuxiliaryJar(entry.name))
        paths.add(join(absolute, entry.name));
  }
  return Promise.all(
    [...paths].map(async (path) => ({ path, metadata: parseModMetadata(await jarMetadata(path)) })),
  );
}

function chooseLoader(available: Set<ModLoader>, requested?: ModLoader): ModLoader {
  if (requested) {
    if (!available.has(requested))
      throw new Error(
        `No ${requested} mod metadata was found. Add its source descriptor or choose a loader present in the project.`,
      );
    return requested;
  }
  if (available.size === 0)
    throw new Error('No Fabric or NeoForge mod metadata was found in the Gradle project.');
  if (available.size > 1)
    throw new Error('Both Fabric and NeoForge metadata were found; pass loader as "fabric" or "neoforge".');
  return [...available][0]!;
}

function choosePrimaryId(
  loader: ModLoader,
  source: ParsedModMetadata[],
  outputs: JarInspection[],
  catalog: Catalog,
): string {
  const sourceIds = unique(source.flatMap((metadata) => metadata.ids));
  const archiveName = catalog.versions.get('archives-name') ?? catalog.versions.get('archives_name');
  if (archiveName && sourceIds.includes(archiveName)) return archiveName;
  if (sourceIds.length === 1) return sourceIds[0]!;
  if (sourceIds.length > 1)
    throw new Error(
      `Ambiguous ${loader} primary mod IDs in source metadata: ${sourceIds.join(', ')}. Keep one primary descriptor per loader.`,
    );

  const outputIds = unique(
    outputs.flatMap((jar) =>
      jar.metadata.filter((metadata) => metadata.loader === loader).flatMap((metadata) => metadata.ids),
    ),
  );
  if (archiveName && outputIds.includes(archiveName)) return archiveName;
  if (outputIds.length === 1) return outputIds[0]!;
  throw new Error(
    outputIds.length
      ? `Ambiguous ${loader} primary mod IDs in built JARs: ${outputIds.join(', ')}. Add source metadata identifying the primary mod.`
      : `No ${loader} primary mod descriptor was found in source or built JARs.`,
  );
}

function detectMinecraftVersion(properties: Map<string, string>, catalog: Catalog): string {
  const candidates: Array<{ source: string; value: string }> = [];
  for (const [key, value] of properties)
    if (normalizeKey(key) === 'minecraftversion')
      candidates.push({ source: `gradle.properties:${key}`, value });
  for (const [key, value] of catalog.versions)
    if (normalizeKey(key) === 'minecraft' || normalizeKey(key) === 'minecraftversion')
      candidates.push({ source: `libs.versions.toml:${key}`, value });
  const versions = unique(candidates.map((candidate) => candidate.value));
  if (versions.length === 0)
    throw new Error(
      'Minecraft version is not pinned; set minecraft_version in gradle.properties or minecraft in gradle/libs.versions.toml.',
    );
  if (versions.length > 1)
    throw new Error(
      `Ambiguous Minecraft versions: ${candidates.map(({ source, value }) => `${source}=${value}`).join(', ')}. Pin one consistent version.`,
    );
  return versions[0]!;
}

async function resolveDependency(
  root: string,
  id: string,
  loader: ModLoader,
  properties: Map<string, string>,
  catalog: Catalog,
): Promise<string | undefined> {
  const local = await matchingJars(join(root, 'mods'), id, loader);
  if (local.length > 1)
    throw new Error(
      `Multiple local JARs provide required mod ${id}: ${local.map((path) => projectPath(root, path)).join(', ')}. Keep one.`,
    );
  if (local[0]) return local[0];

  const coordinate = dependencyCoordinate(id, loader, properties, catalog);
  if (!coordinate) return undefined;
  if (
    ![coordinate.group, coordinate.name, coordinate.version].every((value) => /^[\w+-][\w.+-]*$/.test(value))
  )
    return undefined;
  const gradleHome = process.env.GRADLE_USER_HOME
    ? resolve(process.env.GRADLE_USER_HOME)
    : join(homedir(), '.gradle');
  const cacheDirectory = join(
    gradleHome,
    'caches/modules-2/files-2.1',
    coordinate.group,
    coordinate.name,
    coordinate.version,
  );
  const cached = await matchingJars(
    cacheDirectory,
    id,
    loader,
    `${coordinate.name}-${coordinate.version}.jar`,
    true,
  );
  if (cached.length > 1)
    throw new Error(
      `Multiple pinned Gradle cache JARs provide required mod ${id}: ${cached.join(', ')}. Remove duplicate cache entries.`,
    );
  return cached[0];
}

function dependencyCoordinate(
  id: string,
  loader: ModLoader,
  properties: Map<string, string>,
  catalog: Catalog,
): { group: string; name: string; version: string } | undefined {
  const expectedName =
    id === 'fabric-api'
      ? 'fabric-api'
      : id === 'cloth-config' || id === 'cloth_config'
        ? `cloth-config-${loader}`
        : undefined;
  if (!expectedName) return undefined;
  const library = catalog.libraries.find((candidate) => candidate.name === expectedName);
  if (library) {
    const version =
      library.version ?? (library.versionRef ? catalog.versions.get(library.versionRef) : undefined);
    if (version) return { group: library.group, name: library.name, version };
  }
  const fallbackVersion =
    id === 'fabric-api'
      ? property(properties, 'fabricversion', 'fabricapiversion')
      : property(properties, 'clothconfigversion');
  if (!fallbackVersion) return undefined;
  return {
    group: id === 'fabric-api' ? 'net.fabricmc.fabric-api' : 'me.shedaniel.cloth',
    name: expectedName,
    version: fallbackVersion,
  };
}

async function matchingJars(
  directory: string,
  id: string,
  loader: ModLoader,
  exactName?: string,
  nested = false,
): Promise<string[]> {
  const candidates: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  if (nested) {
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      for (const child of await readdir(join(directory, entry.name), { withFileTypes: true }).catch(() => []))
        if (child.isFile() && child.name === exactName)
          candidates.push(join(directory, entry.name, child.name));
    }
  } else {
    for (const entry of entries)
      if (
        entry.isFile() &&
        entry.name.endsWith('.jar') &&
        !isAuxiliaryJar(entry.name) &&
        (!exactName || entry.name === exactName)
      )
        candidates.push(join(directory, entry.name));
  }
  const matches: string[] = [];
  for (const path of candidates) {
    const metadata = parseModMetadata(await jarMetadata(path));
    if (
      metadata.some(
        (record) => record.loader === loader && (record.ids.includes(id) || record.provides.includes(id)),
      )
    )
      matches.push(path);
  }
  return matches;
}

function parseProperties(content: string | undefined): Map<string, string> {
  const result = new Map<string, string>();
  for (const line of content?.split(/\r?\n/) ?? []) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const separator = trimmed.search(/[=:]/);
    if (separator < 0) continue;
    result.set(trimmed.slice(0, separator).trim(), trimmed.slice(separator + 1).trim());
  }
  return result;
}

function parseCatalog(content: string | undefined): Catalog {
  const versions = new Map<string, string>();
  const libraries: CatalogLibrary[] = [];
  let section = '';
  for (const raw of content?.split(/\r?\n/) ?? []) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    const header = line.match(/^\[([^\]]+)]$/)?.[1];
    if (header) {
      section = header;
      continue;
    }
    if (!line) continue;
    const assignment = line.match(/^([\w.-]+)\s*=\s*(.+)$/);
    if (!assignment) continue;
    const key = assignment[1]!;
    const value = assignment[2]!;
    if (section === 'versions') {
      const literal = stringValue(value);
      if (literal !== undefined) versions.set(key, literal);
    } else if (section === 'libraries' && value.startsWith('{')) {
      const group = field(value, 'group');
      const name = field(value, 'name');
      if (!group || !name) continue;
      const version = field(value, 'version');
      const versionRef = field(value, 'version.ref');
      libraries.push({
        group,
        name,
        ...(version === undefined ? {} : { version }),
        ...(versionRef === undefined ? {} : { versionRef }),
      });
    }
  }
  return { versions, libraries };
}

function field(table: string, name: string): string | undefined {
  return table.match(new RegExp(`(?:^|[,\\s])${name.replace('.', '\\.')}\\s*=\\s*"([^"]+)"`))?.[1];
}
function stringValue(value: string): string | undefined {
  return value.match(/^"([^"]*)"$/)?.[1] ?? value.match(/^'([^']*)'$/)?.[1];
}
function property(properties: Map<string, string>, ...keys: string[]): string | undefined {
  for (const [key, value] of properties) if (keys.includes(normalizeKey(key))) return value;
  return undefined;
}
function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}
function isAuxiliaryJar(path: string): boolean {
  return /-(?:sources|javadoc|dev|raw|shadow|visual-test)(?:[-.]|$)/i.test(basename(path));
}
function projectPath(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}
function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
async function optionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
