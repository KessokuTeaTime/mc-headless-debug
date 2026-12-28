import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { basename, relative, resolve, sep } from 'node:path';
import { analyzeSources, loadSources, type BehaviorInference } from './behavior-source.js';
import { promisify } from 'node:util';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import yauzl from 'yauzl';
import { debugNames } from './debug-names.js';

const exec = promisify(execFile);
const FEATURE_WORDS: Record<string, RegExp> = {
  hud: /(?:hud|overlay|gui.?renderer)/i,
  inventory: /(?:inventory|container|screenhandler|slot)/i,
  network: /(?:network|packet|payload|channel|receiver)/i,
  config: /(?:config|option|settings?)/i,
  world: /(?:world|level|chunk|biome|dimension|block|entity)/i,
};

export interface ModInfo {
  id: string;
  name?: string | undefined;
  loader: 'fabric' | 'neoforge';
  source: string;
  entrypoints: string[];
  mixins: string[];
}

export interface InspectionTarget {
  className: string;
  kind: 'exception' | 'injection' | 'mixin' | 'entrypoint' | 'config' | 'network' | 'changed';
  source?: string | undefined;
  line?: number | undefined;
  method?: string | undefined;
  changed: boolean;
  reason: string;
}

export interface InspectionFrame {
  className: string;
  method: string;
  file?: string | undefined;
  line?: number | undefined;
  source?: string | undefined;
  changed: boolean;
}

export interface ModInspection {
  behavior: Pick<BehaviorInference, 'checks' | 'evidence'>;
  mods: ModInfo[];
  targets: InspectionTarget[];
  frames: InspectionFrame[];
  features: string[];
  changed: string[];
  sources: string[];
}

type Metadata = { path: string; content: string };
type Candidate = Omit<InspectionTarget, 'changed'>;

/** Inspect a Gradle mod workspace and suggest source breakpoints without running Gradle. */
export async function inspectMod(
  project: ProjectConfig,
  changed: string[] = [],
  stack = '',
  namedFrames: Omit<InspectionFrame, 'changed'>[] = [],
): Promise<ModInspection> {
  const root = resolve(project.projectRoot);
  const changedFiles = normalizeChanged(root, changed.length ? changed : await gitChanges(root));
  const sources = await loadSources(root);
  const sourceFiles = sources.map((source) => source.path);
  const sourceContents = new Map(sources.map((source) => [source.path, source.code]));
  const byClass = new Map(sources.map((source) => [source.className, source.path]));
  const { injections, ...behavior } = analyzeSources(sources);
  const metadata = await discoverMetadata(root, project.runtime.options.mods);
  const mods: ModInfo[] = [];
  const candidates: Candidate[] = [];
  for (const item of metadata) parseMetadata(item, mods, candidates);

  for (const site of injections)
    candidates.push({
      ...site,
      kind: 'injection',
      reason: `${basename(site.source)} injects into ${site.className}.${site.method}`,
    });
  for (const { path: source, code: text, className } of sources) {
    if (isBridge(className, source)) continue;
    if (/(?:ModMenuApi|ConfigScreenFactory|createConfigScreen|ConfigScreen)/.test(text))
      candidates.push({
        className,
        kind: 'config',
        source,
        line: lineOf(text, /(?:ModMenuApi|ConfigScreenFactory|createConfigScreen|ConfigScreen)/),
        reason: 'Configuration screen integration',
      });
    if (
      /(?:registerGlobalReceiver|registerReceiver|ServerPlayNetworking|ClientPlayNetworking|CustomPacketPayload|PayloadTypeRegistry)/.test(
        text,
      )
    )
      candidates.push({
        className,
        kind: 'network',
        source,
        line: lineOf(
          text,
          /(?:registerGlobalReceiver|registerReceiver|ServerPlayNetworking|ClientPlayNetworking|CustomPacketPayload|PayloadTypeRegistry)/,
        ),
        reason: 'Network payload registration or handler',
      });
    if (/@Mod\s*\(/.test(text))
      candidates.push({
        className,
        kind: 'entrypoint',
        source,
        line: lineOf(text, /@Mod\s*\(/),
        reason: 'NeoForge @Mod entrypoint',
      });
    if (/@Mixin\s*\(/.test(text)) {
      candidates.push({
        className,
        kind: 'mixin',
        source,
        line: lineOf(text, /@Mixin\s*\(/),
        reason: 'Mixin implementation',
      });
    }
  }

  const translated = parseFrames(stack);
  if (translated.length) (await debugNames(project)).translate({ stack: translated });
  const frames = namedFrames.concat(translated).map((frame) => {
    // A merged method belongs to the game class, but its line and file may refer to the mixin.
    const source =
      mixinSource(frame, candidates, sourceContents) ??
      frame.source ??
      findSource(frame.className, frame.file, byClass, sourceFiles);
    return { ...frame, source, changed: source ? changedFiles.has(normalize(root, source)) : false };
  });
  for (const frame of frames) {
    if (frame.source && !isBridge(frame.className, frame.source))
      candidates.push({
        className: frame.className,
        method: frame.method,
        kind: 'exception',
        source: frame.source,
        line: frame.line,
        reason: 'Local Java stack frame',
      });
  }
  for (const { path: source, className } of sources) {
    if (!changedFiles.has(normalize(root, source))) continue;
    if (className && !isBridge(className, source))
      candidates.push({ className, kind: 'changed', source, reason: 'Changed source file' });
  }

  const targets = uniqueTargets(candidates)
    .filter((target) => !isBridge(target.className, target.source ?? ''))
    .map((target) => ({
      ...target,
      source: target.source ?? findSource(target.className, undefined, byClass, sourceFiles),
      changed: target.source
        ? changedFiles.has(normalize(root, target.source))
        : classChanged(target.className, changedFiles),
    }))
    .sort(
      (a, b) =>
        Number(b.kind === 'exception') - Number(a.kind === 'exception') ||
        Number(b.changed) - Number(a.changed) ||
        Number(b.kind === 'injection') - Number(a.kind === 'injection'),
    );
  const inspectedMods = uniqueMods(mods).filter(
    (mod) => !/(?:^|[-_.])mchd(?:$|[-_.])|mc[-_.]?headless[-_.]?debug/i.test(mod.id),
  );
  const features = [
    ...new Set(
      [
        ...targets.filter((t) => t.kind === 'exception' || t.changed).flatMap((t) => [t.kind, t.className]),
        ...changedFiles,
        ...targets.flatMap((t) => [t.kind, t.className]),
        ...inspectedMods.flatMap((mod) => [mod.id, ...mod.entrypoints]),
      ].flatMap((value) =>
        Object.entries(FEATURE_WORDS)
          .filter(([, pattern]) => pattern.test(value))
          .map(([name]) => name),
      ),
    ),
  ];
  return {
    behavior,
    mods: inspectedMods,
    targets,
    frames,
    features,
    changed: [...changedFiles],
    sources: sourceFiles,
  };
}

async function gitChanges(root: string): Promise<string[]> {
  const [tracked, untracked] = await Promise.all([
    exec('git', ['diff', '--name-only', 'HEAD', '--'], { cwd: root }).then(
      ({ stdout }) => stdout,
      () => '',
    ),
    exec('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root }).then(
      ({ stdout }) => stdout,
      () => '',
    ),
  ]);
  return `${tracked}\n${untracked}`
    .split(/\r?\n/)
    .filter(
      (path) =>
        path &&
        !/^(?:\.github|packages|docs?|artifacts)(?:\/|$)/.test(path) &&
        !/(?:^|\/)adapters\/minecraft-java\/.*(?:bridge|mchd)/i.test(path),
    );
}

function normalizeChanged(root: string, paths: string[]): Set<string> {
  return new Set(paths.map((path) => normalize(root, resolve(root, path))));
}
function normalize(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

async function discoverMetadata(root: string, configured: unknown): Promise<Metadata[]> {
  const result: Metadata[] = [];
  const configuredPaths = Array.isArray(configured)
    ? configured
    : typeof configured === 'string'
      ? [configured]
      : [];
  for (const value of configuredPaths) {
    if (typeof value !== 'string') continue;
    const path = resolve(root, value);
    if (path.endsWith('.jar')) result.push(...(await jarMetadata(path)));
    else
      for (const entry of await readdir(path, { withFileTypes: true }).catch(() => []))
        if (entry.isFile() && entry.name.endsWith('.jar'))
          result.push(...(await jarMetadata(resolve(path, entry.name))));
  }
  async function walk(directory: string, depth: number): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.') || ['node_modules', 'dist', 'out', 'artifacts'].includes(entry.name))
        continue;
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth < 7) await walk(path, depth + 1);
        continue;
      }
      const normalized = path.split(sep).join('/');
      if (
        /\/(?:fabric\.mod\.json|[^/]+\.mixins\.json|META-INF\/(?:neo)?forge\.mods\.toml|META-INF\/mods\.toml)$/.test(
          normalized,
        )
      )
        result.push({ path, content: await readFile(path, 'utf8') });
      else if (entry.name.endsWith('.jar') && /\/(?:build\/libs|mods)\//.test(normalized))
        result.push(...(await jarMetadata(path)));
    }
  }
  await walk(root, 0);
  return result;
}

export function jarMetadata(path: string): Promise<Metadata[]> {
  const { promise, resolve: resolveResult } = Promise.withResolvers<Metadata[]>();
  yauzl.open(path, { lazyEntries: true }, (error, zip) => {
    if (error || !zip) return resolveResult([]);
    const rows: Metadata[] = [];
    zip.readEntry();
    zip.on('entry', (entry) => {
      if (
        !/^(?:fabric\.mod\.json|[^/]+\.mixins\.json|META-INF\/(?:neo)?forge\.mods\.toml|META-INF\/mods\.toml|META-INF\/jarjar\/metadata\.json)$/.test(
          entry.fileName,
        ) ||
        entry.uncompressedSize > 1024 * 1024
      )
        return zip.readEntry();
      zip.openReadStream(entry, (streamError, stream) => {
        if (streamError || !stream) return zip.readEntry();
        const chunks: Buffer[] = [];
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.once('error', () => {
          zip.close();
          resolveResult(rows);
        });
        stream.on('end', () => {
          rows.push({ path: `${path}!/${entry.fileName}`, content: Buffer.concat(chunks).toString('utf8') });
          zip.readEntry();
        });
      });
    });
    zip.on('end', () => resolveResult(rows));
    zip.on('error', () => resolveResult(rows));
  });
  return promise;
}

function parseMetadata(item: Metadata, mods: ModInfo[], targets: Candidate[]): void {
  if (item.path.endsWith('.mixins.json')) {
    try {
      const json: unknown = JSON.parse(item.content);
      if (!json || typeof json !== 'object') return;
      const packageName = 'package' in json && typeof json.package === 'string' ? json.package : '';
      for (const key of ['mixins', 'client', 'server']) {
        const values = Object.entries(json).find(([name]) => name === key)?.[1];
        if (!Array.isArray(values)) continue;
        for (const value of values)
          if (typeof value === 'string') {
            const className =
              !packageName || value === packageName || value.startsWith(`${packageName}.`)
                ? value
                : `${packageName}.${value}`;
            targets.push({ className, kind: 'mixin', reason: `Mixin declared by ${basename(item.path)}` });
          }
      }
    } catch {
      /* malformed metadata is not intelligence */
    }
    return;
  }
  if (item.path.endsWith('fabric.mod.json')) {
    try {
      const json = JSON.parse(item.content) as Record<string, unknown>;
      const entrypoints = flattenClasses(json.entrypoints);
      const mixins = Array.isArray(json.mixins)
        ? json.mixins
            .map((value) => {
              if (typeof value === 'string') return value;
              if (value && typeof value === 'object' && 'config' in value && typeof value.config === 'string')
                return value.config;
              return '';
            })
            .filter(Boolean)
        : [];
      mods.push({
        id: String(json.id ?? 'unknown'),
        name: typeof json.name === 'string' ? json.name : undefined,
        loader: 'fabric',
        source: item.path,
        entrypoints,
        mixins,
      });
      for (const className of entrypoints)
        targets.push({ className, kind: 'entrypoint', reason: 'Fabric entrypoint' });
    } catch {
      /* malformed metadata is not intelligence */
    }
    return;
  }
  const definitions = item.content
    .split(/^\s*\[\[mods\]\]\s*$/m)
    .slice(1)
    .map((section) => section.split(/^\s*\[/m)[0]!);
  const mixins = [...item.content.matchAll(/\bconfig\s*=\s*["']([^"']+\.mixins\.json)/g)].map(
    (match) => match[1]!,
  );
  for (const section of definitions) {
    const id = section.match(/^\s*modId\s*=\s*["']([^"']+)/m)?.[1];
    const name = section.match(/^\s*displayName\s*=\s*["']([^"']+)/m)?.[1];
    if (id) mods.push({ id, name, loader: 'neoforge', source: item.path, entrypoints: [], mixins });
  }
}

function flattenClasses(value: unknown): string[] {
  const result: string[] = [];
  const visit = (item: unknown): void => {
    if (typeof item === 'string') result.push(item);
    else if (Array.isArray(item)) item.forEach(visit);
    else if (item && typeof item === 'object') {
      const row = item as Record<string, unknown>;
      if (typeof row.value === 'string') result.push(row.value);
      else Object.values(row).forEach(visit);
    }
  };
  visit(value);
  return result.map((name) => name.replace(/::.*$/, ''));
}

export function parseFrames(stack: string): Array<Omit<InspectionFrame, 'changed'>> {
  const frames: Array<Omit<InspectionFrame, 'changed'>> = [];
  const pattern =
    /(?:^|\n)\s*at\s+(?:[\w.$-]+\/\/|TRANSFORMER\/[^/]+\/|[\w$-]+(?:\.[\w$-]+)+(?:@[^/\s]+)?\/)?([\w.$/]+)\.([\w$<>]+)\((?:Unknown Source|Native Method|([^():]+)(?::(\d+))?)\)/g;
  for (const match of stack.matchAll(pattern)) {
    const frame: Omit<InspectionFrame, 'changed'> = {
      className: match[1]!.replaceAll('/', '.'),
      method: match[2]!,
    };
    if (match[3]) frame.file = match[3];
    if (match[4]) frame.line = Number(match[4]);
    frames.push(frame);
  }
  return frames;
}

function mixinSource(
  frame: Omit<InspectionFrame, 'changed'>,
  targets: Candidate[],
  contents: Map<string, string>,
): string | undefined {
  if (!frame.file || !frame.method.includes('$')) return;
  const paths = new Set<string>();
  for (const target of targets) {
    if (target.kind !== 'injection' || target.className !== frame.className || !target.source) continue;
    if (basename(target.source) === frame.file) paths.add(target.source);
  }
  // Common and loader-specific mixins can share a filename. Mixin prefixes the original handler name.
  if (paths.size > 1) {
    candidate: for (const path of paths) {
      for (const match of contents.get(path)!.matchAll(/([\w$]+)\s*\(/g)) {
        if (frame.method.endsWith(`$${match[1]}`)) continue candidate;
      }
      paths.delete(path);
    }
  }
  return paths.size === 1 ? paths.values().next().value : undefined;
}

function findSource(
  className: string,
  file: string | undefined,
  byClass: Map<string, string>,
  sources: string[],
): string | undefined {
  const outer = className.split('$')[0]!;
  const direct = byClass.get(outer);
  if (direct) return direct;
  if (file)
    return sources.find(
      (source) => basename(source) === file && source.includes(outer.split('.').slice(0, -1).join(sep)),
    );
  return undefined;
}
function lineOf(text: string, pattern: RegExp): number {
  const index = text.search(pattern);
  return index < 0 ? 1 : text.slice(0, index).split('\n').length;
}
function classChanged(className: string, changed: Set<string>): boolean {
  const suffix = className.split('$')[0]!.replaceAll('.', '/');
  return [...changed].some((path) => path.replace(/\.(?:java|kt)$/, '').endsWith(suffix));
}
function isBridge(className: string, source: string): boolean {
  return /(?:^|\.)mchd(?:\.|$)|McHeadlessDebugBridge/i.test(className) || /[\\/]mchd[\\/]/i.test(source);
}
function uniqueTargets(rows: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.kind}\0${row.className}\0${row.method ?? ''}\0${row.line ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function uniqueMods(rows: ModInfo[]): ModInfo[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.loader}\0${row.id}\0${row.source}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
