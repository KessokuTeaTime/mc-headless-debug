export type ModLoader = 'fabric' | 'neoforge';

export interface ModMetadataInput {
  path: string;
  content: string;
}

export interface ModDependency {
  id: string;
  version?: string | undefined;
  optional: boolean;
  serverOnly: boolean;
}

export interface ParsedModMetadata {
  source: string;
  loader: ModLoader;
  ids: string[];
  provides: string[];
  dependencies: ModDependency[];
  bundlesDependencies: boolean;
}

export interface ModRuntimeTarget {
  loader?: string | undefined;
  minecraftVersion?: string | undefined;
  loaderVersion?: string | undefined;
}

export type ModRequirementIssue =
  | { kind: 'wrong-loader'; source: string; expected: string; actual: ModLoader[] }
  | { kind: 'duplicate-id'; id: string; sources: string[] }
  | { kind: 'missing-dependency'; id: string; requiredBy: string; version?: string | undefined }
  | { kind: 'incompatible-version'; id: string; requiredBy: string; required: string; actual: string };

const PLATFORM_IDS: Record<string, true> = {
  fabricloader: true,
  forge: true,
  fml: true,
  java: true,
  javafml: true,
  minecraft: true,
  neoforge: true,
  quilt_loader: true,
};

/** Parse the metadata entries extracted from one or more mod JARs. Unknown formats are ignored. */
export function parseModMetadata(inputs: readonly ModMetadataInput[]): ParsedModMetadata[] {
  const bundledSources = new Set(
    inputs
      .filter((input) => /(?:^|\/)META-INF\/jarjar\/metadata\.json$/i.test(input.path))
      .map((input) => metadataSource(input.path)),
  );
  const parsed: ParsedModMetadata[] = [];
  for (const input of inputs) {
    const source = metadataSource(input.path);
    if (/(?:^|\/)fabric\.mod\.json$/i.test(input.path)) {
      const mod = parseFabric(input.content, source);
      if (mod) parsed.push(mod);
    } else if (/(?:^|\/)META-INF\/(?:neo)?forge\.mods\.toml$/i.test(input.path)) {
      const mod = parseNeoForge(input.content, source);
      if (mod) parsed.push(mod);
    }
  }
  return parsed.map((mod) => ({
    ...mod,
    bundlesDependencies: mod.bundlesDependencies || bundledSources.has(mod.source),
  }));
}

/** Check explicit mod metadata against a configured Minecraft runtime. */
export function checkModRequirements(
  mods: readonly ParsedModMetadata[],
  target: ModRuntimeTarget,
): ModRequirementIssue[] {
  const issues: ModRequirementIssue[] = [];
  const bySource = Map.groupBy(mods, (mod) => mod.source);
  const active: ParsedModMetadata[] = [];
  for (const [source, records] of bySource) {
    const matching = target.loader ? records.filter((record) => record.loader === target.loader) : records;
    if (target.loader && matching.length === 0) {
      issues.push({
        kind: 'wrong-loader',
        source,
        expected: target.loader,
        actual: [...new Set(records.map((record) => record.loader))],
      });
    } else {
      active.push(...matching);
    }
  }

  const owners = new Map<string, Set<string>>([['mchd_bridge', new Set(['bundled MCHD bridge'])]]);
  for (const mod of active) {
    for (const id of new Set([...mod.ids, ...mod.provides])) {
      const sources = owners.get(id) ?? new Set<string>();
      sources.add(mod.source);
      owners.set(id, sources);
    }
  }
  for (const [id, sources] of owners) {
    if (sources.size > 1) issues.push({ kind: 'duplicate-id', id, sources: [...sources] });
  }

  const installed = new Set(owners.keys());
  for (const mod of active) {
    const requiredBy = mod.ids[0] ?? mod.source;
    for (const dependency of mod.dependencies) {
      if (dependency.optional || dependency.serverOnly) continue;
      const actual = platformVersion(dependency.id, target);
      if (actual !== undefined && dependency.version) {
        const compatible = satisfiesVersion(actual, dependency.version);
        if (compatible === false) {
          issues.push({
            kind: 'incompatible-version',
            id: dependency.id,
            requiredBy,
            required: dependency.version,
            actual,
          });
        }
        continue;
      }
      if (Object.hasOwn(PLATFORM_IDS, dependency.id)) continue;
      if (!installed.has(dependency.id) && !mod.bundlesDependencies) {
        issues.push({
          kind: 'missing-dependency',
          id: dependency.id,
          requiredBy,
          ...(dependency.version ? { version: dependency.version } : {}),
        });
      }
    }
  }
  return uniqueIssues(issues);
}

/** Evaluate the simple numeric Fabric and Maven-style ranges used by supported loaders. */
export function satisfiesVersion(actual: string, requirement: string): boolean | undefined {
  const alternatives = requirement.split(/\s*\|\|\s*/).filter(Boolean);
  let unknown = false;
  for (const alternative of alternatives) {
    const result = satisfiesAlternative(actual, alternative.trim());
    if (result === true) return true;
    if (result === undefined) unknown = true;
  }
  return unknown || alternatives.length === 0 ? undefined : false;
}

function parseFabric(content: string, source: string): ParsedModMetadata | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const value = parsed as {
      id?: unknown;
      environment?: unknown;
      provides?: unknown;
      depends?: unknown;
      jars?: unknown;
    };
    if (typeof value.id !== 'string' || !value.id) return undefined;
    if (typeof value.environment === 'string' && value.environment.toLowerCase() === 'server')
      return undefined;
    const provides = Array.isArray(value.provides)
      ? value.provides.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const dependencies: ModDependency[] = [];
    if (typeof value.depends === 'object' && value.depends !== null && !Array.isArray(value.depends)) {
      for (const [id, version] of Object.entries(value.depends)) {
        const constraint = dependencyConstraint(version);
        dependencies.push({
          id,
          ...(constraint ? { version: constraint } : {}),
          optional: false,
          serverOnly: false,
        });
      }
    }
    return {
      source,
      loader: 'fabric',
      ids: [value.id],
      provides,
      dependencies,
      bundlesDependencies: Array.isArray(value.jars) && value.jars.length > 0,
    };
  } catch {
    return undefined;
  }
}

function parseNeoForge(content: string, source: string): ParsedModMetadata | undefined {
  const ids: string[] = [];
  const dependencies: ModDependency[] = [];
  let section: { kind: 'mod' | 'dependency'; lines: string[] } | undefined;
  const commit = () => {
    if (!section) return;
    const text = section.lines.join('\n');
    if (section.kind === 'mod') {
      const id = tomlString(text, 'modId');
      if (id) ids.push(id);
    } else {
      const id = tomlString(text, 'modId');
      if (!id) return;
      const type = tomlString(text, 'type')?.toLowerCase();
      const mandatory = tomlBoolean(text, 'mandatory');
      const side = tomlString(text, 'side')?.toLowerCase();
      const version = tomlString(text, 'versionRange');
      dependencies.push({
        id,
        ...(version ? { version } : {}),
        optional: type !== undefined ? type !== 'required' : mandatory === false,
        serverOnly: side === 'server' || side === 'dedicated_server',
      });
    }
  };
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*\[\[mods\]\]\s*(?:#.*)?$/.test(line)) {
      commit();
      section = { kind: 'mod', lines: [] };
    } else if (/^\s*\[\[dependencies\.[^\]]+\]\]\s*(?:#.*)?$/.test(line)) {
      commit();
      section = { kind: 'dependency', lines: [] };
    } else if (/^\s*\[/.test(line)) {
      commit();
      section = undefined;
    } else {
      section?.lines.push(line);
    }
  }
  commit();
  if (ids.length === 0) return undefined;
  return {
    source,
    loader: 'neoforge',
    ids: [...new Set(ids)],
    provides: [],
    dependencies,
    bundlesDependencies: false,
  };
}

function metadataSource(path: string): string {
  const marker = path.indexOf('!/');
  return marker === -1 ? path : path.slice(0, marker);
}

function dependencyConstraint(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const alternatives = value.filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0,
    );
    return alternatives.length ? alternatives.join(' || ') : undefined;
  }
  return undefined;
}

function tomlString(section: string, key: string): string | undefined {
  return section.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm'))?.[1];
}

function tomlBoolean(section: string, key: string): boolean | undefined {
  const value = section.match(new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\b`, 'im'))?.[1];
  return value === undefined ? undefined : value.toLowerCase() === 'true';
}

function platformVersion(id: string, target: ModRuntimeTarget): string | undefined {
  if (id === 'minecraft') return target.minecraftVersion;
  if (id === 'fabricloader' && target.loader === 'fabric') return target.loaderVersion;
  if ((id === 'neoforge' || id === 'forge') && target.loader === 'neoforge') return target.loaderVersion;
  return undefined;
}

function satisfiesAlternative(actual: string, requirement: string): boolean | undefined {
  if (!requirement || requirement === '*') return true;
  const interval = requirement.match(/^([[(])\s*([^,]*)\s*,\s*(.*?)\s*([\])])$/);
  if (interval) {
    const lower = interval[2];
    const upper = interval[3];
    const lowerComparison = lower ? compareNumericVersions(actual, lower) : 1;
    const upperComparison = upper ? compareNumericVersions(actual, upper) : -1;
    if (lowerComparison === undefined || upperComparison === undefined) return undefined;
    return (
      (interval[1] === '[' ? lowerComparison >= 0 : lowerComparison > 0) &&
      (interval[4] === ']' ? upperComparison <= 0 : upperComparison < 0)
    );
  }
  const exactInterval = requirement.match(/^\[\s*([^,\]]+)\s*\]$/);
  if (exactInterval) return compareResult(actual, exactInterval[1]!, (value) => value === 0);

  const tokens = requirement.split(/\s+/).filter(Boolean);
  let sawConstraint = false;
  for (const token of tokens) {
    const wildcard = token.match(/^(\d+(?:\.\d+)*)(?:\.[xX*])$/);
    if (wildcard) {
      const actualParts = numericVersion(actual);
      const requiredParts = numericVersion(wildcard[1]!);
      if (!actualParts || !requiredParts) return undefined;
      sawConstraint = true;
      if (!requiredParts.every((part, index) => actualParts[index] === part)) return false;
      continue;
    }
    const comparator = token.match(
      /^(>=|<=|>|<|=|\^|~)?(\d+(?:\.\d+)*(?:-[0-9a-z][0-9a-z.-]*)?(?:\+[0-9a-z][0-9a-z.-]*)?)$/i,
    );
    if (!comparator) return undefined;
    sawConstraint = true;
    const operator = comparator[1] ?? '=';
    const expected = comparator[2]!;
    if (operator === '^' || operator === '~') {
      const lower = compareNumericVersions(actual, expected);
      const parts = numericVersion(expected);
      if (lower === undefined || !parts) return undefined;
      const upper = [...parts];
      const index =
        operator === '~'
          ? Math.min(1, upper.length - 1)
          : Math.max(
              0,
              upper.findIndex((part) => part !== 0),
            );
      upper[index] = (upper[index] ?? 0) + 1;
      upper.splice(index + 1);
      const upperComparison = compareNumericVersions(actual, upper.join('.'));
      if (lower < 0 || upperComparison === undefined || upperComparison >= 0) return false;
      continue;
    }
    const accepted = compareResult(actual, expected, (value) => {
      if (operator === '>=') return value >= 0;
      if (operator === '<=') return value <= 0;
      if (operator === '>') return value > 0;
      if (operator === '<') return value < 0;
      return value === 0;
    });
    if (accepted === undefined) return undefined;
    if (!accepted) return false;
  }
  return sawConstraint ? true : undefined;
}

function compareResult(
  actual: string,
  expected: string,
  accept: (value: number) => boolean,
): boolean | undefined {
  const comparison = compareNumericVersions(actual, expected);
  return comparison === undefined ? undefined : accept(comparison);
}

function compareNumericVersions(left: string, right: string): number | undefined {
  const leftVersion = versionParts(left);
  const rightVersion = versionParts(right);
  if (!leftVersion || !rightVersion) return undefined;
  const length = Math.max(leftVersion.numbers.length, rightVersion.numbers.length);
  for (let index = 0; index < length; index++) {
    const difference = (leftVersion.numbers[index] ?? 0) - (rightVersion.numbers[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  if (leftVersion.qualifier === rightVersion.qualifier) return 0;
  if (leftVersion.qualifier === undefined) return 1;
  if (rightVersion.qualifier === undefined) return -1;
  return compareQualifiers(leftVersion.qualifier, rightVersion.qualifier);
}

function numericVersion(value: string): number[] | undefined {
  return versionParts(value)?.numbers;
}

function versionParts(value: string): { numbers: number[]; qualifier?: string | undefined } | undefined {
  const normalized = value.trim().replace(/^v/, '').split('+', 1)[0]!;
  const match = normalized.match(/^(\d+(?:\.\d+)*)(?:-([0-9a-z][0-9a-z.-]*))?$/i);
  if (!match) return undefined;
  return {
    numbers: match[1]!.split('.').map(Number),
    ...(match[2] ? { qualifier: match[2].toLowerCase() } : {}),
  };
}

function compareQualifiers(left: string, right: string): number | undefined {
  const rank: Record<string, number> = { alpha: 0, beta: 1, milestone: 2, rc: 3, snapshot: 4 };
  const leftParts = left.split(/[.-]/);
  const rightParts = right.split(/[.-]/);
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index++) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === rightPart) continue;
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (/^\d+$/.test(leftPart) && /^\d+$/.test(rightPart))
      return Math.sign(Number(leftPart) - Number(rightPart));
    if (!Object.hasOwn(rank, leftPart) || !Object.hasOwn(rank, rightPart)) return undefined;
    const leftRank = rank[leftPart]!;
    const rightRank = rank[rightPart]!;
    return Math.sign(leftRank - rightRank);
  }
  return 0;
}

function uniqueIssues(issues: ModRequirementIssue[]): ModRequirementIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = JSON.stringify(issue);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
