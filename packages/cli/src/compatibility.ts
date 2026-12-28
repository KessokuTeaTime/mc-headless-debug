import { sameEnvironment } from './comparison.js';

export interface Entry {
  kind: string;
  value: string;
  count?: number | undefined;
  color?: string | undefined;
  shadow?: boolean | undefined;
  bounds?: number[];
  site?: number | undefined;
}

export interface Observation {
  name: string;
  width?: number;
  height?: number;
  truncated: boolean;
  summaryOnly?: boolean;
  entries: Entry[];
}

export interface CompatibilityCase {
  id: number;
  file: string;
  name: string;
  adapter: string | undefined;
  version: string | undefined;
  loader: string | undefined;
  environment: string | undefined;
  mods: Record<string, string> | undefined;
  passed: boolean;
  errors: string[];
  traces: Observation[];
  diagnoses: { file: string; findings: { kind: string; title: string; action: string; hints: string[] }[];
    stack: number[]; firstLocalSite: number | undefined }[];
}

// Compare multisets, not submission indices. Preserve duplicate labels, but never
// infer a disappearance from a missing, filtered-out or truncated capture.
function compareTrace(left: Observation | undefined, right: Observation | undefined, mod?: string) {
  if (!left || !right || left.name !== right.name) return { unavailable: 'unpaired' };
  if (left.truncated || right.truncated) return { unavailable: 'truncated' };
  if (left.summaryOnly || right.summaryOnly) return { unavailable: mod ? 'no-mod-attribution' : 'summary-only' };
  const sameSize = left.width === right.width && left.height === right.height;
  const groups = new Map<string, { before: Entry[]; after: Entry[] }>();
  for (const side of ['before', 'after'] as const) {
    for (const entry of (side === 'before' ? left : right).entries) {
      const key = JSON.stringify([entry.kind, entry.value]);
      let group = groups.get(key);
      if (!group) { group = { before: [], after: [] }; groups.set(key, group); }
      group[side].push(entry);
    }
  }
  const changes = [];
  const callerChanges = [];
  for (const { before, after } of groups.values()) {
    const signature = (e: Entry) => JSON.stringify([e.count, e.color, e.shadow, sameSize ? e.bounds : null]);
    // The same item may appear in the hotbar and an animated toast. Pair sites
    // only when a complete signature occurs exactly once on each side.
    const buckets = new Map<string, { left: Entry[]; right: Entry[] }>();
    for (const side of ['left', 'right'] as const) {
      for (const entry of (side === 'left' ? before : after)) {
        const key = signature(entry);
        let bucket = buckets.get(key);
        if (!bucket) { bucket = { left: [], right: [] }; buckets.set(key, bucket); }
        bucket[side].push(entry);
      }
    }
    const added: Entry[] = [], removed: Entry[] = [];
    for (const { left, right } of buckets.values()) {
      if (left.length === 1 && right.length === 1) {
        const a = left[0]!, b = right[0]!;
        if (a.site !== undefined && b.site !== undefined && a.site !== b.site) {
          callerChanges.push({ kind: a.kind, value: a.value, count: a.count, bounds: sameSize ? a.bounds : undefined,
            before: a.site, after: b.site });
        }
      }
      for (let i = right.length; i < left.length; i++) removed.push(left[i]!);
      for (let i = left.length; i < right.length; i++) added.push(right[i]!);
    }
    if (added.length || removed.length) changes.push({ before: removed, after: added });
  }
  return { sameSize, changes, callerChanges };
}

function axis(a: CompatibilityCase, b: CompatibilityCase) {
  if (!a.version || !b.version || !a.environment || !b.environment) return 'unknown';
  if (!sameEnvironment(a.environment, b.environment)) return 'environment';
  if (a.version === b.version) return a.loader === b.loader ? 'same-runtime' : 'loader';
  return a.loader === b.loader ? 'version' : 'mixed';
}

export function compareCases(cases: CompatibilityCase[], mod?: string) {
  const comparisons = [];
  const counts = { loader: 0, version: 0, 'same-runtime': 0, mixed: 0, environment: 0, unknown: 0 };
  // Keep known-good controls first, retaining input order for same-outcome pairs.
  for (let i = 0; i < cases.length; i++) {
    for (let j = i + 1; j < cases.length; j++) {
      let a = cases[i]!, b = cases[j]!;
      if (!a.passed && b.passed) [a, b] = [b, a];
      const dimension = axis(a, b);
      const split = a.passed !== b.passed;
      if (split) counts[dimension]++;
      const changedJars = a.mods && b.mods
        ? [...new Set([...Object.keys(a.mods), ...Object.keys(b.mods)])].filter(name => a.mods![name] !== b.mods![name]).sort()
        : null;
      const traces = [];
      for (let n = 0; n < Math.max(a.traces.length, b.traces.length); n++) {
        const delta = compareTrace(a.traces[n], b.traces[n], mod);
        if (delta.unavailable || !delta.sameSize || delta.changes?.length || delta.callerChanges?.length) {
          traces.push({ index: n, ...delta });
        }
      }
      comparisons.push({ before: a.id, after: b.id, axis: dimension, split, changedJars, traces });
    }
  }
  const failures = [];
  for (const row of cases) {
    if (row.passed) continue;
    const controls = comparisons.filter(pair => pair.split && pair.after === row.id);
    const same = controls.filter(pair => pair.axis === 'same-runtime');
    const identical = same.filter(pair => pair.changedJars?.length === 0);
    const single = controls.filter(pair => pair.axis === 'version' || pair.axis === 'loader');
    const best = identical.length ? identical : same.length ? same : single;
    const finding = row.diagnoses.flatMap(item => item.findings)[0];
    const firstLocalSite = row.diagnoses.find(item => item.firstLocalSite !== undefined)?.firstLocalSite;
    const signal = identical.length ? 'inconsistent-repeat' : same.length ? 'same-runtime-split'
      : single.length ? 'cross-runtime-split' : 'no-matched-control';
    const action = finding?.action ?? (firstLocalSite !== undefined ? 'Inspect the first local stack location before changing the runtime.'
      : identical.length ? 'Repeat with fixed inputs and timing. The recorded runtime and JARs also passed.'
      : same.length ? 'Check changed JARs against the passing case on this runtime before blaming the loader or game version.'
      : single.length ? 'Compare the first divergent step, changed JARs and draw sites. The runtime contrast alone does not establish a cause.'
      : 'Collect a passing control with matching settings and only one runtime dimension changed.');
    failures.push({ case: row.id, signal, controls: best.map(pair => pair.before), finding: finding?.kind, firstLocalSite, action });
  }
  return { failures, outcomeSplits: counts, comparisons };
}
