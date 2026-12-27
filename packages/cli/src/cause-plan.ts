import { basename, resolve } from 'node:path';
import type { ProjectConfig, Scenario, ScenarioCallStep } from '@mc-headless-debug/protocol';
import { inferBehavior, type BehaviorInjection } from './behavior-source.js';
import { planInvestigation } from './investigate.js';
import { watchField } from './investigation-trace.js';

export type CauseBreakpoint = {
  action: 'watch' | 'method';
  className: string;
  field?: string;
  method?: string;
  reason: string;
};

export type InjectionCorrelation = BehaviorInjection & {
  relation: 'direct-handler' | 'possible-method-overlap';
  reason: string;
};

type MethodBreakpoint = CauseBreakpoint & { action: 'method'; method: string };
type InputEvidence = { call: string; terms: Set<string> };

const INVENTORY = 'net.minecraft.world.entity.player.Inventory';
const LIVING_ENTITY = 'net.minecraft.world.entity.LivingEntity';
const MINECRAFT = 'net.minecraft.client.Minecraft';
const GUI = 'net.minecraft.client.gui.Gui';
const MAX_BREAKPOINTS = 8;
const MAX_INJECTIONS = 12;
const HOT_METHOD = /^(?:tick$|render|draw|extract)/i;
const TERM_STOPWORDS: Record<string, true> = {
  call: true,
  client: true,
  false: true,
  get: true,
  minecraft: true,
  player: true,
  runtime: true,
  true: true,
  with: true,
};

const FIELD_TERMS: Readonly<Record<string, readonly string[]>> = {
  selectedSlot: ['selectedslot', 'slot', 'hotbar', 'inventory', 'scroll', 'pick'],
  health: ['health', 'heal', 'hurt', 'damage', 'respawn'],
  screen: ['screen', 'menu', 'open', 'close'],
  overlay: ['overlay', 'loading', 'progress'],
  phase: ['phase', 'load', 'level', 'world', 'connect', 'disconnect', 'ready'],
  worldReady: ['load', 'level', 'world', 'connect', 'ready'],
  worldLoaded: ['load', 'level', 'world', 'connect'],
  inWorld: ['load', 'level', 'world', 'connect'],
  menuReady: ['screen', 'menu', 'load', 'ready'],
  gameReady: ['game', 'load', 'ready'],
};

/**
 * Select a small set of write/method breakpoints that can explain the final scenario assertion.
 * Source-derived entries always target the Mixin's runtime target class, never its normally-unloaded
 * Mixin declaration class.
 */
export async function planCause(
  project: ProjectConfig,
  scenario: Scenario,
  roots: string[],
): Promise<{ field: string; breakpoints: CauseBreakpoint[]; injections: BehaviorInjection[] }> {
  const final = scenario.steps.at(-1);
  if (final === undefined || !('call' in final))
    throw new Error('Cause planning requires one final asserted call');
  const investigation = planInvestigation(scenario, final.target ?? '', project);
  const field = watchField(investigation.probe);
  const inputs = investigation.actions.map((action) => action.input);
  const sourceRoots = [
    ...new Set((roots.length ? roots : [project.projectRoot]).map((root) => resolve(root))),
  ];
  const analyses = await Promise.all(sourceRoots.map((root) => inferBehavior(root)));
  const allInjections = uniqueInjections(analyses.flatMap((analysis) => analysis.injections));
  const evidence = inputEvidence(inputs);
  const version = minecraftVersion(scenario.runtime?.adapter ?? project.runtime.adapter);
  const core = coreBreakpoints(field, version);
  const selected = selectInjections(field, evidence, core, allInjections);
  const sourceMethods = methodBreakpoints(field, evidence, selected);
  const breakpoints = mergeBreakpoints([...core, ...sourceMethods]).slice(0, MAX_BREAKPOINTS);
  const allowedMethods = new Set(
    breakpoints
      .filter((breakpoint): breakpoint is MethodBreakpoint => breakpoint.action === 'method')
      .map((breakpoint) => `${breakpoint.className}\0${breakpoint.method}`),
  );
  // Keep all declarations for watched methods: truncating a collision could make
  // an ambiguous handler appear unique in a trace.
  const injections = allInjections.filter((site) => allowedMethods.has(`${site.className}\0${site.method}`));
  return { field, breakpoints, injections };
}

/** Correlate stopped stack frames without claiming that target-method overlap proves handler execution. */
export function correlate(
  stack: { className: string; method: string; source?: string | undefined; line?: number | undefined }[],
  injections: BehaviorInjection[],
): InjectionCorrelation[] {
  const handlerCounts = new Map<string, number>();
  for (const site of injections) {
    const { handler } = site;
    if (handler) {
      const key = `${site.className}\0${handler}`;
      handlerCounts.set(key, (handlerCounts.get(key) ?? 0) + 1);
    }
  }
  const rows: InjectionCorrelation[] = [];
  for (const site of injections) {
    const { handler } = site;
    const handlerFrame = handler
      ? stack.find(
          (frame) =>
            frame.className === site.className &&
            (frame.method === handler || frame.method.endsWith(`$${handler}`)),
        )
      : undefined;
    if (handler && handlerFrame && handlerCounts.get(`${site.className}\0${handler}`) === 1) {
      rows.push({
        ...site,
        relation: 'direct-handler',
        reason: `Runtime method ${handlerFrame.method} uniquely identifies Mixin handler ${handler} on the target class.`,
      });
      continue;
    }
    const targetOverlap = stack.some(
      (frame) => frame.className === site.className && frame.method === site.method,
    );
    const annotationOverlap = stack.some(
      (frame) =>
        frame.source !== undefined &&
        frame.line === site.line &&
        basename(normalizePath(frame.source)) === basename(normalizePath(site.source)),
    );
    if (targetOverlap || annotationOverlap || handlerFrame) {
      rows.push({
        ...site,
        relation: 'possible-method-overlap',
        reason: handlerFrame
          ? `Runtime handler name ${handler} is shared by multiple source injections, so its source is ambiguous.`
          : `Stack overlap with ${site.className}.${site.method} or its annotation does not prove that the handler ran.`,
      });
    }
  }
  return rows;
}

function minecraftVersion(adapter: string | undefined): string | undefined {
  return adapter?.match(/(?:^|\/)minecraft-java\/([^/]+)/)?.[1];
}

function modernGui(version: string | undefined): boolean | undefined {
  if (version === undefined) return undefined;
  const match = version.match(/^(\d+)\.(\d+)/);
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 26 || (major === 26 && minor >= 2);
}

function coreBreakpoints(field: string, version: string | undefined): CauseBreakpoint[] {
  const exact263 = version === '26.3';
  const guiLayout = modernGui(version);
  const finalAssertion = `The final assertion observes ${field}.`;
  const method = (className: string, name: string, reason: string): CauseBreakpoint => ({
    action: 'method',
    className,
    method: name,
    reason: `${finalAssertion} ${reason}`,
  });
  const watch = (className: string, name: string, reason: string): CauseBreakpoint => ({
    action: 'watch',
    className,
    field: name,
    reason: `${finalAssertion} ${reason}`,
  });

  if (field === 'selectedSlot')
    return [
      watch(
        INVENTORY,
        'selected',
        exact263
          ? 'Minecraft 26.3 stores the selected hotbar index in the verified named Inventory.selected field.'
          : 'Inventory.selected is the stable named field on supported 1.21.1 and 26.x layouts; a watchpoint avoids assuming a setter exists.',
      ),
      ...(version?.startsWith('26.')
        ? [
            method(
              INVENTORY,
              'setSelectedSlot',
              'The 26.x named setter identifies the operation surrounding the write.',
            ),
          ]
        : []),
    ];
  if (field === 'health')
    return [
      method(
        LIVING_ENTITY,
        'setHealth',
        'Health is synchronized entity data rather than a stable instance field, so stop at its named mutation method.',
      ),
    ];

  const screenOwner = guiLayout === true ? GUI : MINECRAFT;
  const screenClass = guiLayout === undefined ? undefined : screenOwner;
  const screenRows = (name: 'screen' | 'overlay'): CauseBreakpoint[] => {
    if (screenClass !== undefined)
      return [
        watch(
          screenClass,
          name,
          `The ${version ?? 'selected'} named layout stores current ${name} state on ${screenClass}.`,
        ),
        method(screenClass, `set${capitalize(name)}`, `Stop where the current ${name} is replaced.`),
      ];
    return [
      method(MINECRAFT, `set${capitalize(name)}`, `Candidate setter for pre-26.2 named layouts.`),
      method(GUI, `set${capitalize(name)}`, `Candidate setter for 26.2-and-newer named layouts.`),
    ];
  };

  if (field === 'screen') return screenRows('screen');
  if (field === 'overlay') return screenRows('overlay');
  if (field === 'worldLoaded' || field === 'inWorld' || field === 'worldReady')
    return [
      ...(exact263
        ? [
            watch(
              MINECRAFT,
              'level',
              'Minecraft 26.3 changes this field when the client enters or leaves a world.',
            ),
          ]
        : []),
      method(
        MINECRAFT,
        'setLevel',
        'The named level transition is a stable fallback when field layout is not verified.',
      ),
    ];
  if (field === 'gameReady')
    return [
      ...(exact263
        ? [
            watch(
              MINECRAFT,
              'gameLoadFinished',
              'Minecraft 26.3 sets this named field after initial game loading.',
            ),
          ]
        : []),
      method(
        MINECRAFT,
        'onGameLoadFinished',
        'Stop at the named completion transition instead of a hot render or tick method.',
      ),
    ];
  if (field === 'menuReady')
    return [
      ...screenRows('screen'),
      ...(exact263
        ? [
            watch(
              MINECRAFT,
              'gameLoadFinished',
              'Minecraft 26.3 menu readiness also depends on initial loading completing.',
            ),
          ]
        : []),
      method(MINECRAFT, 'onGameLoadFinished', 'Stop at the initial loading completion transition.'),
    ];
  return [
    ...(exact263
      ? [
          watch(
            MINECRAFT,
            'level',
            'Minecraft 26.3 lifecycle phase changes include entering or leaving a level.',
          ),
          watch(
            MINECRAFT,
            'gameLoadFinished',
            'Minecraft 26.3 lifecycle phase changes include initial loading completion.',
          ),
        ]
      : []),
    method(MINECRAFT, 'setLevel', 'A level transition is a bounded lifecycle phase boundary.'),
    method(
      MINECRAFT,
      'onGameLoadFinished',
      'Initial loading completion is a bounded lifecycle phase boundary.',
    ),
  ];
}

function selectInjections(
  field: string,
  inputs: InputEvidence[],
  core: CauseBreakpoint[],
  injections: BehaviorInjection[],
): BehaviorInjection[] {
  const coreMethods = new Set(
    core
      .filter((breakpoint): breakpoint is MethodBreakpoint => breakpoint.action === 'method')
      .map((breakpoint) => `${breakpoint.className}\0${breakpoint.method}`),
  );
  const fieldTerms = FIELD_TERMS[field] ?? [];
  return injections
    .map((site, index) => {
      const method = normalizeWord(site.method);
      const coreMatch = coreMethods.has(`${site.className}\0${site.method}`);
      const fieldMatch = fieldTerms.some((term) => method.includes(normalizeWord(term)));
      const inputMatches = inputs.filter((input) => inputMatchesMethod(method, fieldTerms, input));
      if (HOT_METHOD.test(site.method) && !coreMatch) return undefined;
      const score = (coreMatch ? 100 : 0) + (fieldMatch ? 20 : 0) + inputMatches.length * 5;
      return score ? { site, score, index } : undefined;
    })
    .filter((row): row is { site: BehaviorInjection; score: number; index: number } => row !== undefined)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((row) => row.site)
    .slice(0, MAX_INJECTIONS);
}

function methodBreakpoints(
  field: string,
  inputs: InputEvidence[],
  injections: BehaviorInjection[],
): CauseBreakpoint[] {
  return injections.map((site) => {
    const normalized = normalizeWord(site.method);
    const calls = inputs
      .filter((input) => inputMatchesMethod(normalized, FIELD_TERMS[field] ?? [], input))
      .map((input) => input.call);
    const inputReason = calls.length
      ? ` Its method name overlaps concrete scenario input ${[...new Set(calls)].join(', ')}.`
      : ` Its method name is specific to the asserted ${field} transition.`;
    return {
      action: 'method',
      className: site.className,
      method: site.method,
      reason:
        `A production Mixin annotation at ${site.source}:${site.line} targets this runtime method.` +
        inputReason,
    };
  });
}

function inputMatchesMethod(method: string, fieldTerms: readonly string[], input: InputEvidence): boolean {
  if ([...input.terms].some((term) => method.includes(normalizeWord(term)))) return true;
  return (
    fieldTerms.some((term) => method.includes(normalizeWord(term))) &&
    fieldTerms.some((term) => input.terms.has(normalizeWord(term)))
  );
}

function inputEvidence(inputs: ScenarioCallStep[]): InputEvidence[] {
  return inputs.map((step) => {
    const terms = new Set<string>();
    collectTerms(step.call, terms, 0);
    collectTerms(step.with, terms, 0);
    return { call: step.call, terms };
  });
}

function collectTerms(value: unknown, terms: Set<string>, depth: number): void {
  if (depth > 3 || terms.size >= 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    for (const term of value.split(/[^A-Za-z0-9]+/)) {
      const normalized = normalizeWord(term);
      if (normalized.length >= 4 && !Object.hasOwn(TERM_STOPWORDS, normalized)) terms.add(normalized);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 16)) collectTerms(item, terms, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value).slice(0, 16)) {
      collectTerms(key, terms, depth + 1);
      collectTerms(item, terms, depth + 1);
    }
  }
}

function uniqueInjections(injections: BehaviorInjection[]): BehaviorInjection[] {
  const seen = new Set<string>();
  return injections.filter((site) => {
    const key = `${site.className}\0${site.method}\0${site.source}\0${site.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function mergeBreakpoints(breakpoints: CauseBreakpoint[]): CauseBreakpoint[] {
  const merged = new Map<string, CauseBreakpoint>();
  for (const breakpoint of breakpoints) {
    const key = `${breakpoint.action}\0${breakpoint.className}\0${breakpoint.field ?? ''}\0${breakpoint.method ?? ''}`;
    const previous = merged.get(key);
    if (previous === undefined) merged.set(key, breakpoint);
    else if (!previous.reason.includes(breakpoint.reason))
      merged.set(key, { ...previous, reason: `${previous.reason} ${breakpoint.reason}` });
  }
  return [...merged.values()];
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/');
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replaceAll(/[^a-z0-9]/g, '');
}

function capitalize(word: string): string {
  return `${word[0]!.toUpperCase()}${word.slice(1)}`;
}
