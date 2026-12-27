import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import type { DebugRequest } from './debug.js';

export async function debugNames(config: ProjectConfig) {
  const options = z
    .object({
      debugSources: z.array(z.string()).default(['src/main/java', 'src/client/java']),
      debugMappings: z.string().optional(),
      debugNamespace: z.string().default('intermediary'),
    })
    .parse(config.runtime.options);
  const classes = new Map<string, string>(),
    named = new Map<string, string>();
  const methods = new Map<string, Set<string>>(),
    fields = new Map<string, Set<string>>(),
    methodDisplay = new Map<string, string>(),
    fieldDisplay = new Map<string, string>();
  if (options.debugMappings) {
    const [header, ...lines] = (
      await readFile(resolve(config.projectRoot, options.debugMappings), 'utf8')
    ).split(/\r?\n/);
    const namespaces = header!.split('\t').slice(3);
    const runtime = namespaces.indexOf(options.debugNamespace),
      human = namespaces.indexOf('named');
    if (!header!.startsWith('tiny\t2\t') || runtime < 0 || human < 0)
      throw new Error('Expected Tiny v2 with named and runtime namespaces');
    let owner = '';
    for (const line of lines) {
      if (line.startsWith('c\t')) {
        const row = line.split('\t');
        owner = row[1 + runtime]?.replaceAll('/', '.') ?? '';
        const name = row[1 + human]?.replaceAll('/', '.');
        if (name && owner) {
          classes.set(name, owner);
          named.set(owner, name);
        }
      } else if (owner && line.startsWith('\tm\t')) {
        const row = line.split('\t'),
          method = row[3 + runtime],
          name = row[3 + human];
        if (!name || !method) continue;
        const key = `${owner}.${name}`;
        if (!methods.has(key)) methods.set(key, new Set());
        methods.get(key)!.add(method);
        methodDisplay.set(`${owner}.${method}`, name);
      } else if (owner && line.startsWith('\tf\t')) {
        const row = line.split('\t'),
          field = row[3 + runtime],
          name = row[3 + human];
        if (!name || !field) continue;
        const key = `${owner}.${name}`;
        if (!fields.has(key)) fields.set(key, new Set());
        fields.get(key)!.add(field);
        fieldDisplay.set(`${owner}.${field}`, name);
      }
    }
  }
  function location(item: Record<string, unknown>) {
    if (typeof item.className !== 'string') return;
    const owner = item.className;
    const name = named.get(owner) ?? owner;
    if (name !== owner) {
      item.runtimeClass = owner;
      item.className = name;
    }
    const method = methodDisplay.get(`${owner}.${item.method}`);
    if (method && method !== item.method) {
      item.runtimeMethod = item.method;
      item.method = method;
    }
    const field = fieldDisplay.get(`${owner}.${item.field}`);
    if (field && field !== item.field) {
      item.runtimeField = item.field;
      item.field = field;
    }
    if (typeof item.method !== 'string' && typeof item.line !== 'number') return;
    if (!/^[\w$]+(?:\.[\w$]+)*$/.test(name)) return;
    const file = name.split('$')[0]!.replaceAll('.', '/') + '.java';
    for (const root of options.debugSources) {
      const path = resolve(config.projectRoot, root, file);
      if (existsSync(path)) {
        item.source = path;
        break;
      }
    }
  }
  return {
    bind(request: DebugRequest) {
      if (!request.className) return;
      request.className = classes.get(request.className) ?? request.className;
      if (request.method) {
        const candidates = methods.get(`${request.className}.${request.method}`);
        if (candidates && candidates.size > 1)
          throw new Error('Ambiguous mapped method; specify the runtime method name');
        if (candidates) request.method = candidates.values().next().value!;
      }
      if (request.field) {
        const candidates = fields.get(`${request.className}.${request.field}`);
        if (candidates && candidates.size > 1)
          throw new Error('Ambiguous mapped field; specify the runtime field name');
        if (candidates) request.field = candidates.values().next().value!;
      }
    },
    translate(result: Record<string, unknown>) {
      if (result.hit) location(result.hit as Record<string, unknown>);
      if (result.write) location(result.write as Record<string, unknown>);
      for (const rows of [result.stack, result.breakpoints]) if (Array.isArray(rows)) rows.forEach(location);
      if (Array.isArray(result.events))
        for (const event of result.events as Record<string, unknown>[]) {
          if (event.hit) location(event.hit as Record<string, unknown>);
          if (event.write) location(event.write as Record<string, unknown>);
          if (Array.isArray(event.stack)) event.stack.forEach(location);
        }
    },
  };
}
