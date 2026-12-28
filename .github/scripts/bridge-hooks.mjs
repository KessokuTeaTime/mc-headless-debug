import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export function selectors(source) {
  const groups = [];
  for (const match of source.matchAll(/@(Invoker|Accessor)\("([\w$]+)"\)/g)) {
    groups.push({ field: match[1] === 'Accessor', choices: [match[2]] });
  }
  for (const match of source.matchAll(/@(?:Inject|Redirect)\(\s*method\s*=\s*(\{[^}]+\}|"[^"]+")/g)) {
    groups.push({ field: false, choices: [...match[1].matchAll(/"([^"]+)"/g)].map(item => item[1]) });
  }
  return groups;
}

export async function checkHooks(client, roots, signatures) {
  const config = JSON.parse(await readFile(join(roots[0], 'common/src/main/resources/mchd-bridge-common.mixins.json'), 'utf8'));
  const entries = new Map();
  for (const mixin of config.client) {
    let source;
    for (const root of roots.toReversed()) {
      try {
        source = await readFile(join(root, 'common/src/main/java', config.package.replaceAll('.', '/'), `${mixin}.java`), 'utf8');
        break;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!source) throw new Error(`Missing Mixin source: ${mixin}`);
    if (source.includes('@Pseudo')) continue;
    const name = source.match(/@Mixin\(([\w$]+)\.class\)/)?.[1];
    const owner = [...source.matchAll(/^import ([\w.$]+);/gm)].map(row => row[1]).find(id => id.endsWith(`.${name}`));
    const groups = selectors(source);
    if (!owner || !groups.length) throw new Error(`Unrecognized hook definition in ${mixin}`);
    const members = entries.get(owner) ?? [];
    members.push(...groups.map(group => ({ mixin, ...group })));
    entries.set(owner, members);
  }
  const tool = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'javap') : 'javap';
  const args = ['-J-Duser.language=en', '-p', '-s', '-classpath', resolve(client), ...entries.keys()];
  let text;
  try { text = execFileSync(tool, args, { encoding: 'utf8', maxBuffer: 8 << 20, stdio: 'pipe' }); }
  catch (error) {
    if (!error.stderr?.trim().split(/\r?\n/).every(line => line.startsWith('Error: class not found: '))) throw error;
    text = error.stdout;
  }
  const missing = [];
  let checked = 0;
  for (const [owner, groups] of entries) {
    const body = text.split('\n}').find(block => block.includes(`class ${owner} `) || block.includes(`class ${owner}<`) || block.includes(`interface ${owner} `));
    const fields = new Set(), methods = new Set();
    for (const member of (body ?? '').matchAll(/^  (\S[^\n]+);\r?\n\s+descriptor: (\S+)/gm)) {
      const id = member[1].split('(')[0].split(' ').at(-1);
      if (signatures) signatures.push({ owner, id, descriptor: member[2] });
      if (member[2].startsWith('(')) {
        methods.add(id);
        methods.add(id + member[2]);
      } else fields.add(id);
    }
    for (const group of groups) {
      checked++;
      const candidates = group.field ? fields : methods;
      if (!group.choices.some(id => candidates.has(id))) missing.push({ owner, ...group });
    }
  }
  return { checked, missing };
}
