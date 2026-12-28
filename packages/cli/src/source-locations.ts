import { basename, resolve } from 'node:path';
import { analyzeSources, loadSources, type BehaviorInjection } from './behavior-source.js';

export interface CallSite {
  className: string;
  method: string;
  line?: number | undefined;
  file?: string | undefined;
  mixin?: string | undefined;
  handler?: string | undefined;
}

export interface Location {
  file: string;
  line: number;
  kind: 'stack-line' | 'declaration' | 'injection';
  className: string;
  method: string;
  target?: string;
}

interface Unit {
  path: string;
  className: string;
  lines: string[];
  injections: BehaviorInjection[];
}

function handlerMatches(runtime: string, name: string) {
  // MixinExtras lambda handlers can end in $0$24 rather than in the original method name.
  const stem = runtime.replace(/(?:\$\d+)+$/, '');
  return runtime === name || stem === name || stem.endsWith(`$${name}`);
}

function declarations(unit: Unit, method: string): number[] {
  if (!/^[\w$]+$/.test(method)) return [];
  const name = method.replaceAll('$', '\\$');
  const pattern = new RegExp(`^\\s*(?:(?:public|protected|private|internal|static|abstract|final|default|open|synchronized|override|suspend|inline|native)\\s+)*(?:fun|[\\w.$<>[\\]?,]+)\\s+${name}\\s*\\(`);
  const matches: number[] = [];
  unit.lines.forEach((text, index) => {
    if (!/^\s*(?:return|throw|new|yield)\b/.test(text) && pattern.test(text)) matches.push(index + 1);
  });
  return matches;
}

export async function indexSources(roots: string[]) {
  const classes = new Map<string, Unit[]>();
  const targets = new Map<string, Unit[]>();
  const visited = new Set<string>();
  function add(index: Map<string, Unit[]>, key: string, unit: Unit) {
    const values = index.get(key);
    if (values) values.push(unit);
    else index.set(key, [unit]);
  }
  for (const root of new Set(roots.map(path => resolve(path)))) {
    const sources = await loadSources(root);
    const units = new Map<string, Unit>();
    for (const { path, className, code, mixinTarget } of sources) {
      if (visited.has(path)) continue;
      visited.add(path);
      const unit: Unit = { path, className, lines: code.split('\n'), injections: [] };
      units.set(path, unit);
      add(classes, className, unit);
      if (mixinTarget) add(targets, mixinTarget, unit);
      if (path.endsWith('.kt')) {
        const facade = className.slice(0, className.lastIndexOf('.') + 1) + basename(path, '.kt') + 'Kt';
        if (facade !== className) add(classes, facade, unit);
      }
    }
    for (const injection of analyzeSources(sources).injections) units.get(injection.source)?.injections.push(injection);
  }

  const cache = new Map<string, Location[]>();
  function locate(site: CallSite) {
    const key = JSON.stringify([site.className, site.method, site.file, site.line, site.mixin, site.handler]);
    const previous = cache.get(key);
    if (previous) return previous;
    const locations: Location[] = [];
    cache.set(key, locations);
    const { className, method, line, file, mixin, handler } = site;
    const owners = classes.get(className.split('$')[0]!);
    for (const unit of owners ?? []) {
      if (file && basename(unit.path) !== file) continue;
      const candidates = declarations(unit, method);
      if (line && line > 0 && line <= unit.lines.length && (!candidates.length || candidates.some(start => start <= line))) {
        locations.push({ kind: 'stack-line', file: unit.path, line, className, method });
      }
      for (const declaration of candidates) {
        if (declaration !== line) locations.push({ kind: 'declaration', file: unit.path, line: declaration, className, method });
      }
    }
    const injected = mixin ? classes.get(mixin) : method.includes('$') ? targets.get(className) : undefined;
    for (const unit of injected ?? []) {
      for (const injection of unit.injections) {
        if (!injection.handler || !handlerMatches(handler ?? method, injection.handler)) continue;
        locations.push({ kind: 'injection', file: unit.path, line: injection.line, className: unit.className,
          method: injection.handler, target: `${injection.className}.${injection.method}` });
      }
    }
    return locations;
  }
  const injectionOverlaps = [];
  for (const [owner, units] of targets) {
    const methods = new Map<string, BehaviorInjection[]>();
    for (const unit of units) {
      for (const site of unit.injections) {
        const peers = methods.get(site.method);
        if (peers) peers.push(site);
        else methods.set(site.method, [site]);
      }
    }
    for (const [method, sites] of methods) {
      if (new Set(sites.map(site => site.source)).size < 2) continue;
      injectionOverlaps.push({ owner, method, sites: sites.map(site => {
        const unit = units.find(candidate => candidate.path === site.source)!;
        const priority = unit.lines.join('\n').match(/@Mixin\s*\([^)]*?\bpriority\s*=\s*(\d+)\b/)?.[1];
        return { file: site.source, line: site.line, mixin: unit.className, handler: site.handler,
          injector: unit.lines[site.line - 1]?.match(/@(\w+)/)?.[1], declaredPriority: priority ? Number(priority) : null };
      }) });
    }
  }
  const injections = [...classes.values()].flat().filter(unit => unit.injections.length).flatMap(unit => unit.injections);
  return { files: visited.size, locate, injectionOverlaps, injections: [...new Set(injections)] };
}
