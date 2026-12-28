import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';
import { promisify } from 'node:util';

interface Member { owner: string; descriptor: string; instructions: string[] }
interface Type { parents: string[]; methods: Map<string, Member[]> }

export async function bytecode(paths: string[], mappings?: string, namespace = 'intermediary') {
  for (const path of paths) if (!(await stat(path)).isFile()) throw new Error(`Expected JAR: ${path}`);
  const cp = paths.map(path => resolve(path)).join(delimiter);
  const classes = new Map<string, string>(), names = new Map<string, string>(), members = new Map<string, string>();
  if (mappings) {
    const [header, ...lines] = (await readFile(mappings, 'utf8')).split(/\r?\n/);
    const columns = header!.split('\t').slice(3), runtime = columns.indexOf(namespace), named = columns.indexOf('named');
    if (!header!.startsWith('tiny\t2\t') || runtime < 0 || named < 0) throw new Error('Expected Tiny v2 with named and runtime namespaces');
    let owner = '';
    for (const line of lines) {
      if (line.startsWith('c\t')) {
        const row = line.split('\t');
        owner = row[1 + runtime] ?? '';
        const name = row[1 + named];
        if (owner && name) { classes.set(name, owner); names.set(owner, name); }
      } else if (owner && /^\t[mf]\t/.test(line)) {
        const row = line.split('\t');
        if (row[3 + named]) members.set(`${owner}.${row[3 + runtime]}`, row[3 + named]!);
      }
    }
  }
  const cache = new Map<string, Type | null>();
  const desc = (value: string) => value.replace(/L([^;]+);/g, (_, type) => `L${names.get(type) ?? type};`);
  async function load(owner: string) {
    if (cache.has(owner)) return cache.get(owner);
    const tool = process.env.JAVA_HOME ? resolve(process.env.JAVA_HOME, 'bin/javap') : 'javap';
    if (!/^[\w$/]+$/.test(owner)) throw new Error('Invalid JVM class name');
    let stdout: string;
    try {
      ({ stdout } = await promisify(execFile)(tool, ['-J-Duser.language=en', '-p', '-s', '-c', '-classpath', cp, owner.replaceAll('/', '.')], { timeout: 15000, maxBuffer: 16<<20 }));
    } catch (error) {
      if (!String(error).includes('class not found:')) throw error;
      cache.set(owner, null);
      return null;
    }
    const type: Type = { parents: [], methods: new Map() };
    let method = '', current: Member | undefined;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.endsWith('{') && !line.startsWith(' ')) {
        const parents = line.replace(/<[^<>]*>/g, '').split(/\s+(?:extends|implements)\s+/).slice(1);
        type.parents = parents.flatMap(p => p.replace(/ \{$/, '').split(/,\s*/)).filter(p => /^[\w.$]+$/.test(p) && p !== 'java.lang.Object').map(p => p.replaceAll('.', '/'));
      } else if (/^  \S/.test(line)) {
        current = undefined;
        method = line.match(/([\w$]+)\(/)?.[1] ?? '';
      } else if (method && line.trimStart().startsWith('descriptor: (')) {
        const name = members.get(`${owner}.${method}`) ?? method;
        current = { owner: (names.get(owner) ?? owner).replaceAll('/', '.'), descriptor: desc(line.split('descriptor: ')[1]!), instructions: [] };
        const list = type.methods.get(name) ?? [];
        list.push(current);
        type.methods.set(name, list);
      } else if (current) {
        const ref = line.match(/\/\/ (?:InterfaceMethod|Method|Field) (?:([\w$/]+)\.)?"?([\w$<>]+)"?:(\S+)/);
        if (!ref) continue;
        const target = ref[1] ?? owner;
        current.instructions.push(`L${names.get(target) ?? target};${members.get(`${target}.${ref[2]}`) ?? ref[2]}${ref[3]!.startsWith('(') ? '' : ':'}${desc(ref[3]!)}`);
      }
    }
    cache.set(owner, type);
    return type;
  }
  return async (className: string, method: string) => {
    const name = className.replaceAll('.', '/');
    const root = classes.get(name) ?? name;
    const pending = new Set([root]);
    const matches: Member[] = [];
    let incomplete = false;
    for (const owner of pending) {
      const type = await load(owner);
      if (!type && owner === root) return null;
      if (!type) { incomplete = true; continue; }
      for (const member of type.methods.get(method) ?? []) if (!matches.some(m => m.descriptor === member.descriptor)) matches.push(member);
      for (const parent of type.parents) pending.add(parent);
    }
    return { matches, incomplete };
  };
}
