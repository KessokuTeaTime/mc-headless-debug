import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { selectors } from './bridge-hooks.mjs';

const root = resolve(import.meta.dirname, '../..');
const read = file => readFile(file, 'utf8');
const layers = ['26.2/bridge', '26.3/bridge', 'ports/26.4'];
const memberName = id => id.split('(')[0];

async function sourceIndex(game) {
  const files = new Map();
  for (const layer of layers.slice(0, Number(game.split('.')[1]) >= 4 ? 3 : 2)) {
    const dir = join('adapters/minecraft-java', layer, 'common/src/main/java');
    for (const name of await readdir(join(root, dir), { recursive: true })) {
      if (!name.endsWith('.java')) continue;
      const path = join(dir, name);
      const text = await read(join(root, path));
      const type = text.match(/@Mixin\((\w+)\.class\)/)?.[1];
      const owner = [...text.matchAll(/^import ([\w.$]+);/gm)].find(m => m[1].endsWith(`.${type}`))?.[1];
      const sites = [];
      if (owner && !text.includes('@Pseudo')) {
        const annotations = [...text.matchAll(/@(?:Inject|Redirect|Invoker|Accessor)\(/g)];
        for (const [index, match] of annotations.entries()) {
          for (const group of selectors(text.slice(match.index, annotations[index + 1]?.index))) {
            sites.push({ owner, ...group, line: text.slice(0, match.index).split('\n').length });
          }
        }
      }
      const history = files.get(name) ?? [];
      history.push({ path, sites, lines: text.split('\n') });
      files.set(name, history);
    }
  }
  return files;
}

function guidance(subject, game) {
  const checks = /Container|Slot|Screen|Widget/.test(subject) ? ['gui.inspect', 'gui.hover', 'screenshot.capture'] :
    /Mouse|Keyboard|Input/.test(subject) ? ['input.dispatch', 'input.state'] :
    /Audio|Channel|Sound|Library/.test(subject) ? ['audio.inspect', 'audio.record'] :
    /Gui|Hud|Render/.test(subject) ? ['gui.trace', 'screenshot.capture'] :
    /Command/.test(subject) ? ['command.execute'] : ['bridge-smoke'];
  return { checks, scenario: `examples/scenarios/${checks.includes('gui.hover') ? 'gui-debug' : 'bridge-smoke'}.yaml`,
    target: game, strategy: 'Reproduce in the candidate first. Isolate changed Minecraft contracts in a version overlay; change shared code only if the baseline also fails.' };
}

export async function diagnose(api, log = '') {
  const { game, baseline, hooks, changes, added } = api;
  const files = await sourceIndex(game);
  const tasks = [];
  const matches = (group, change) => group.owner === change.owner && group.field === !change.descriptor.startsWith('(') &&
    group.choices.some(id => id === change.id || id === change.id + change.descriptor);
  const locations = change => {
    const sites = [];
    for (const history of files.values()) for (const file of history) {
      for (const site of file.sites.filter(s => matches(s, change))) {
        sites.push({ path: file.path, line: site.line, active: file === history.at(-1) });
      }
    }
    return sites;
  };
  const candidates = change => {
    const getter = 'get' + change.id[0].toUpperCase() + change.id.slice(1);
    return added.filter(m => (m.owner === change.owner && (m.id === change.id || m.id === getter)) ||
      (m.id === change.id && m.descriptor === change.descriptor));
  };
  for (const group of hooks.missing) {
    const member = changes.find(c => matches(group, c));
    const history = [...files.values()].find(h => basename(h.at(-1).path) === `${group.mixin}.java`);
    const current = history?.at(-1);
    const site = current?.sites.find(s => s.field === group.field && s.choices.some(id => group.choices.includes(id)));
    tasks.push({ kind: 'missing-hook', blocking: true, group, member,
      source: current && { path: current.path, line: site?.line },
      candidates: member ? candidates(member) : group.choices.flatMap(id => candidates({ owner: group.owner, id: memberName(id) })),
      ...guidance(group.owner, game) });
  }
  for (const member of changes) {
    if (hooks.missing.some(g => matches(g, member))) continue;
    const sites = locations(member);
    if (!sites.length) continue;
    tasks.push({ kind: sites.some(s => s.active) ? 'review-selector' : 'overridden-selector', blocking: false,
      member, sites, candidates: candidates(member), ...guidance(member.owner, game) });
  }
  const errors = [...log.matchAll(/^([^\r\n]+\.java):(\d+):(?:\d+:)?\s*(?:error|错误|エラー)\s*[:：]\s*(.*)$/gm)];
  for (const error of errors) {
    const path = error[1].replaceAll('\\', '/');
    const line = Number(error[2]);
    const file = [...files].find(([name]) => path.endsWith(`/common/src/main/java/${name}`))?.[1].at(-1);
    const excerpt = log.slice(error.index, error.index + 1200).split(/\r?\n/).slice(1, 5).join('\n').split(/\n[^\n]+\.java:\d+:/)[0];
    const related = changes.filter(m => (excerpt + error[3]).includes(m.id) && (excerpt + error[3]).includes(m.owner.split('.').at(-1)));
    tasks.push({ kind: 'compile-error', blocking: true, message: error[3], excerpt,
      source: { path: file?.path ?? path, line, code: file?.lines[line - 1]?.trim() },
      related, candidates: related.flatMap(candidates), ...guidance(`${basename(path)} ${error[3]} ${excerpt}`, game) });
  }
  return { schemaVersion: 1, game, baseline, checked: hooks.checked, blockers: tasks.filter(t => t.blocking).length, tasks };
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { log: { type: 'string' } } });
  const dir = positionals[0] ?? 'artifacts/upstream';
  const result = await diagnose(JSON.parse(await read(join(dir, 'api.json'))), values.log ? await read(values.log) : '');
  const json = JSON.stringify(result, null, 2) + '\n';
  await writeFile(join(dir, 'diagnosis.json'), json);
  process.stdout.write(json);
}
