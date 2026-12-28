import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { planPort, upstream, verifyClient } from './adapter-metadata.mjs';
import { checkHooks } from './bridge-hooks.mjs';

const { values } = parseArgs({ options: { smoke: { type: 'boolean' },
  output: { type: 'string', default: 'artifacts/upstream' }, compare: { type: 'boolean' } } });
const out = values.output;
const save = (file, data) => writeFile(join(out, file), JSON.stringify(data, null, 2) + '\n');
const manifest = JSON.parse(await readFile('package.json', 'utf8'));
const versions = Object.keys(manifest.devDependencies).filter(name => /adapter-minecraft-java-\d/.test(name))
  .map(name => name.split('-').at(-1)).sort((a,b) => a.localeCompare(b, 'en', { numeric: true }));
const channels = await upstream();
const [{ game, fabric, neoforge }] = channels;
const bundled = versions.includes(game);
const baseline = versions.filter(id => id.localeCompare(game, 'en', { numeric: true }) < 0).at(-1);
const target = await planPort({ game, metadataOnly: true });
const status = bundled ? 'bundled' : target.blocked ? 'unsupported' : !fabric ? 'waiting-fabric' : !neoforge ? 'fabric-only' : 'candidate';
const report = { channels, baseline, status, reason: target.blocked };
await mkdir(out, { recursive: true });
await save('upstream.json', report);
console.log(JSON.stringify(report, null, 2));
if (target.blocked || (bundled && !values.compare)) process.exit(0);

async function inspect(plan, dir, roots) {
  const path = join(dir, `${plan.game}.jar`);
  const response = await fetch(plan.client.url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`Client ${plan.game}: HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(path, { flags: 'wx' }));
  await verifyClient(path, plan.client);
  const members = [];
  const hooks = await checkHooks(path, roots, members);
  return { path, hooks, members };
}

function difference(left, right) {
  const key = m => `${m.owner}#${m.id}:${m.descriptor}`;
  const present = new Set(right.map(key));
  return left.filter(m => !present.has(key(m)));
}

const dir = await mkdtemp(join(tmpdir(), 'mchd-upstream-'));
try {
  const roots = ['26.2/bridge', '26.3/bridge'];
  if (Number(game.split('.')[1]) >= 4) roots.push('ports/26.4');
  const sources = roots.map(root => join('adapters/minecraft-java', root));
  const previous = await inspect(await planPort({ game: baseline, metadataOnly: true }), dir, sources);
  const current = await inspect(target, dir, sources);
  const added = difference(current.members, previous.members);
  const removed = difference(previous.members, current.members);
  const changes = removed.map(member => {
    const replacements = added.filter(m => m.owner === member.owner && m.id === member.id);
    if (replacements.length) return { ...member, kind: 'signature', replacements };
    const moves = added.filter(m => m.id === member.id && m.descriptor === member.descriptor);
    return { ...member, kind: moves.length ? 'possible-move' : 'removed', moves };
  });
  await save('api.json', { baseline, game, hooks: current.hooks, changes, added });
  if (current.hooks.missing.length) throw new Error('Required hooks missing; see api.json');
  if (!bundled && fabric && values.smoke) {
    const candidate = join(out, 'candidate');
    execFileSync(process.execPath, [join(import.meta.dirname, 'adapter-port.mjs'), '--game', game,
      '--client', current.path, '--output', candidate, '--smoke', '--fabric', fabric,
      ...(neoforge ? ['--neoforge', neoforge] : ['--loader', 'fabric'])], { stdio: 'inherit' });
    if (neoforge && process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `candidate=${game}\n`);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
