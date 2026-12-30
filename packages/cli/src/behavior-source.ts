import { readdir, readFile } from 'node:fs/promises';
import { basename, extname, resolve, sep } from 'node:path';

export type BehaviorCheck = 'vertical-hotbar' | 'hud-fade';

export interface BehaviorEvidence {
  check: BehaviorCheck;
  source: string;
  line: number;
  reason: string;
}

export interface BehaviorInjection {
  selector?: string;
  annotation?: string;
  injector?: string;
  handler?: string;
  className: string;
  method: string;
  source: string;
  line: number;
}

export interface BehaviorInference {
  checks: BehaviorCheck[];
  evidence: BehaviorEvidence[];
  injections: BehaviorInjection[];
}

interface SourceFile {
  path: string;
  code: string;
  className: string;
  simpleName: string;
  mixinTarget?: string;
}

const SOURCE_EXTENSION = /\.(?:java|kt)$/;
const GRADLE_SOURCE = /(?:^|\/)src\/(?:main|client|server)\/(?:java|kotlin)\//;
const SKIPPED_DIRECTORY = /^(?:build|dist|node_modules|out|run|target|generated|artifacts)$/;
const INJECTOR = /@(Inject|Redirect|WrapMethod|WrapOperation|Modify[A-Za-z0-9_$]*)\s*\(/g;
const QUARTER_TURN =
  /(?:\b(?:Math\.)?PI\s*(?:\*\s*(?:0?\.5(?:[fFdD])?|1(?:\.0)?(?:[fFdD])?\s*\/\s*2)|\/\s*2(?:\.0)?(?:[fFdD])?)|(?:toRadians|radians|rotationDegrees)\s*\(\s*90(?:\.0)?(?:[fFdD])?\s*\))/;
const POSE_ROTATION = /(?:\.\s*rotate(?:Local|Z)?\s*\(|\.\s*mulPose\s*\()/;

/** Infer concrete HUD behavior from production Gradle Java and Kotlin sources. */
export async function inferBehavior(root: string): Promise<BehaviorInference> {
  return analyzeSources(await loadSources(root));
}

export async function loadSources(root: string): Promise<SourceFile[]> {
  const sources: SourceFile[] = [];
  for (const path of await discoverSources(resolve(root))) {
    const code = maskComments(await readFile(path, 'utf8'));
    const className = declaredClass(path, code);
    const target = mixinTarget(code);
    sources.push({
      path,
      code,
      className,
      simpleName: className.split('.').at(-1)!,
      ...(target ? { mixinTarget: resolveType(code, target) } : {}),
    });
  }
  return sources;
}

export function analyzeSources(sources: SourceFile[]): BehaviorInference {
  const injections = sources.flatMap(parseInjections);
  const evidence: BehaviorEvidence[] = [];
  const checks: BehaviorCheck[] = [];

  const rotations = sources.filter(
    (source) => QUARTER_TURN.test(source.code) && POSE_ROTATION.test(source.code),
  );
  const verticalSite = injections.find((injection) => {
    if (!/hotbar/i.test(injection.method)) return false;
    const source = sources.find((candidate) => candidate.path === injection.source);
    return source !== undefined && rotations.some((rotation) => references(source, rotation));
  });
  if (verticalSite) {
    const injectionSource = sources.find((source) => source.path === verticalSite.source)!;
    const rotation = rotations.find((candidate) => references(injectionSource, candidate))!;
    checks.push('vertical-hotbar');
    evidence.push(
      {
        check: 'vertical-hotbar',
        source: verticalSite.source,
        line: verticalSite.line,
        reason: `Mixin transforms injected hotbar rendering in ${verticalSite.className}.${verticalSite.method}`,
      },
      {
        check: 'vertical-hotbar',
        source: rotation.path,
        line: lineOf(rotation.code, QUARTER_TURN),
        reason: 'Hotbar transform applies a quarter-turn pose rotation',
      },
    );
  }

  const animations = sources.filter(isFadeAnimation);
  const toggleSite = injections.find((injection) => {
    if (injection.method !== 'toggle' || !/(?:Hud|Gui)(?:\b|$)/i.test(injection.className)) return false;
    const source = sources.find((candidate) => candidate.path === injection.source);
    return source !== undefined && animations.some((animation) => references(source, animation));
  });
  if (toggleSite) {
    const toggleSource = sources.find((source) => source.path === toggleSite.source)!;
    const animation = animations.find((candidate) => references(toggleSource, candidate))!;
    checks.push('hud-fade');
    evidence.push(
      {
        check: 'hud-fade',
        source: toggleSite.source,
        line: toggleSite.line,
        reason: `Mixin intercepts the HUD visibility toggle in ${toggleSite.className}.${toggleSite.method}`,
      },
      {
        check: 'hud-fade',
        source: animation.path,
        line: fadeLine(animation.code),
        reason: 'HUD visibility is animated through time-based fade and opacity state',
      },
    );
  }

  return { checks, evidence, injections: uniqueInjections(injections) };
}

async function discoverSources(root: string): Promise<string[]> {
  const found: string[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const path = resolve(directory, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRECTORY.test(entry.name) && !entry.name.startsWith('.')) await visit(path);
        } else if (entry.isFile() && SOURCE_EXTENSION.test(entry.name)) {
          const relative = path
            .slice(root.length + 1)
            .split(sep)
            .join('/');
          if (GRADLE_SOURCE.test(relative)) found.push(path);
        }
      }),
    );
  }
  await visit(root);
  return found.sort();
}

function declaredClass(path: string, code: string): string {
  const packageName = code.match(/^\s*package\s+([\w.]+)/m)?.[1];
  const declaration = code.match(/\b(?:class|interface|record|object)\s+([A-Za-z_$][\w$]*)/)?.[1];
  const simpleName = declaration ?? basename(path, extname(path));
  return packageName ? `${packageName}.${simpleName}` : simpleName;
}

function mixinTarget(code: string): string | undefined {
  const start = code.search(/@Mixin\s*\(/);
  if (start < 0) return undefined;
  const open = code.indexOf('(', start);
  const end = matchingDelimiter(code, open, '(', ')');
  if (end < 0) return undefined;
  const body = code.slice(open + 1, end);
  return (
    body.match(/\b(?:value\s*=\s*)?([\w.$]+)\s*(?:\.class|::class)\b/)?.[1] ??
    body.match(/\btargets?\s*=\s*"([\w.$/]+)"/)?.[1]?.replaceAll('/', '.')
  );
}

function resolveType(code: string, type: string): string {
  if (type.includes('.')) return type;
  const imported = [...code.matchAll(/^\s*import\s+([\w.$]+)(?:\s+as\s+\w+)?\s*;?\s*$/gm)]
    .map((match) => match[1]!)
    .find((name) => name.split('.').at(-1) === type);
  if (imported) return imported;
  const packageName = code.match(/^\s*package\s+([\w.]+)/m)?.[1];
  return packageName ? `${packageName}.${type}` : type;
}

function parseInjections(source: SourceFile): BehaviorInjection[] {
  if (!source.mixinTarget) return [];
  const rows: BehaviorInjection[] = [];
  INJECTOR.lastIndex = 0;
  for (let match = INJECTOR.exec(source.code); match; match = INJECTOR.exec(source.code)) {
    const open = source.code.indexOf('(', match.index);
    const end = matchingDelimiter(source.code, open, '(', ')');
    if (end < 0) continue;
    const body = source.code.slice(open + 1, end);
    const handler = source.code
      .slice(end + 1, end + 512)
      .match(
        /^\s*(?:(?:public|private|protected|internal|static|final|suspend|abstract|open)\s+)*(?:fun|[\w.$<>[\]?,]+)\s+([A-Za-z_$][\w$]*)\s*\(/,
      )?.[1];
    for (const selector of annotationMethods(body)) {
      const method = selector.split('(')[0]!;
      const row: BehaviorInjection = {
        className: source.mixinTarget,
        method,
        source: source.path,
        line: lineAt(source.code, match.index),
        ...(handler ? { handler } : {}),
      };
      Object.defineProperties(row, { selector: { value: selector }, annotation: { value: body }, injector: { value: match[1] } });
      rows.push(row);
    }
    INJECTOR.lastIndex = end + 1;
  }
  return rows;
}

function annotationMethods(body: string): string[] {
  const assignment = body.match(/\bmethod\s*=/);
  if (!assignment || assignment.index === undefined) return [];
  let start = assignment.index + assignment[0].length;
  while (/\s/.test(body[start] ?? '')) start++;
  let value: string;
  if (body[start] === '"') {
    const end = quotedEnd(body, start);
    value = body.slice(start, end + 1);
  } else if (body[start] === '{') {
    const end = matchingDelimiter(body, start, '{', '}');
    value = end < 0 ? body.slice(start) : body.slice(start, end + 1);
  } else if (body.startsWith('arrayOf', start)) {
    const open = body.indexOf('(', start);
    const end = matchingDelimiter(body, open, '(', ')');
    value = end < 0 ? body.slice(start) : body.slice(start, end + 1);
  } else {
    value = body.slice(start).split(',')[0]!;
  }
  return [...value.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)]
    .map(match => match[1]!)
    .filter(selector => /^(?:[\w$]+|<init>|<clinit>)$/.test(selector.split('(')[0]!));
}

function isFadeAnimation(source: SourceFile): boolean {
  const code = source.code;
  return (
    /\b(?:fade|fading|opacity|alpha)\w*\b/i.test(code) &&
    /\b(?:elapsed|duration|nano(?:time|s)?|milli(?:time|s)?|delta|progress|lerp)\w*\b/i.test(code) &&
    /(?:Math\s*\.\s*(?:clamp|cos|sin)|\bclamp\s*\(|\blerp\s*\(|\bprogress\s*[+\-*/]?=)/i.test(code) &&
    /(?:1(?:\.0)?[fFdD]?\s*-\s*\w*(?:fade|progress)|\bopacity\s*\(|\balpha\s*\()/i.test(code)
  );
}

function references(source: SourceFile, target: SourceFile): boolean {
  if (source.path === target.path) return true;
  return new RegExp(`\\b${escapeRegExp(target.simpleName)}\\b`).test(source.code);
}

function fadeLine(code: string): number {
  const patterns = [
    /\b(?:public|private|protected|internal)?\s*(?:static\s+)?(?:float|double|Float|Double)\s+(?:opacity|fading|fade)\s*\(/i,
    /\bprogress\s*[+\-*/]?=/i,
    /Math\s*\.\s*(?:clamp|cos|sin)/,
  ];
  for (const pattern of patterns) {
    const match = code.match(pattern);
    if (match?.index !== undefined) return lineAt(code, match.index);
  }
  return 1;
}

function lineOf(code: string, pattern: RegExp): number {
  const match = code.match(pattern);
  return match?.index === undefined ? 1 : lineAt(code, match.index);
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor++) if (text.charCodeAt(cursor) === 10) line++;
  return line;
}

function uniqueInjections(rows: BehaviorInjection[]): BehaviorInjection[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.className}\0${row.method}\0${row.source}\0${row.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function matchingDelimiter(text: string, start: number, open: string, close: string): number {
  if (start < 0 || text[start] !== open) return -1;
  let depth = 0;
  let quote = '';
  for (let index = start; index < text.length; index++) {
    const character = text[index]!;
    if (quote) {
      if (character === '\\') index++;
      else if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") quote = character;
    else if (character === open) depth++;
    else if (character === close && --depth === 0) return index;
  }
  return -1;
}

function quotedEnd(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === '"') return index;
  }
  return text.length - 1;
}

function maskComments(text: string): string {
  let output = '';
  let state: 'code' | 'line' | 'block' | 'string' | 'character' = 'code';
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    const next = text[index + 1];
    if (state === 'code') {
      if (character === '/' && next === '/') {
        output += '  ';
        index++;
        state = 'line';
      } else if (character === '/' && next === '*') {
        output += '  ';
        index++;
        state = 'block';
      } else {
        output += character;
        if (character === '"') state = 'string';
        else if (character === "'") state = 'character';
      }
    } else if (state === 'line') {
      output += character === '\n' ? '\n' : ' ';
      if (character === '\n') state = 'code';
    } else if (state === 'block') {
      if (character === '*' && next === '/') {
        output += '  ';
        index++;
        state = 'code';
      } else output += character === '\n' ? '\n' : ' ';
    } else {
      output += character;
      if (character === '\\') {
        output += next ?? '';
        index++;
      } else if ((state === 'string' && character === '"') || (state === 'character' && character === "'")) {
        state = 'code';
      }
    }
  }
  return output;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
