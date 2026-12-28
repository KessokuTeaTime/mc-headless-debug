import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const manifest = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const fabric = 'https://meta.fabricmc.net/v2/versions/loader';
const neoforge = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';

async function request(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
}

export function selectLoaders(game, fabricRows, neoXml, pins) {
  const available = fabricRows.map(row => row.loader);
  const loader = available.find(row => pins.fabric ? row.version === pins.fabric : row.stable);
  if (!loader || !/^\d+\.\d+\.\d+$/.test(loader.version)) throw new Error(`No matching stable Fabric loader for ${game}`);
  if (pins.loader === 'fabric') return { fabric: loader.version };
  const neo = selectNeo(game, neoXml, pins.neoforge);
  if (!neo) throw new Error(`No matching NeoForge release for ${game}; try --loader fabric`);
  return { fabric: loader.version, neoforge: neo };
}

function selectNeo(game, neoXml, pin) {
  const [major, minor, patch = '0'] = game.split('.');
  const prefix = `${major}.${minor}.${patch}.`;
  const candidates = [...neoXml.matchAll(/<version>([\d.]+(?:-beta)?)<\/version>/g)].map(row => row[1])
    .filter(id => id.startsWith(prefix) && /^\d+(?:-beta)?$/.test(id.slice(prefix.length)))
    .sort((a, b) => Number(a.endsWith('-beta')) - Number(b.endsWith('-beta')) ||
      parseInt(b.slice(prefix.length), 10) - parseInt(a.slice(prefix.length), 10));
  const neo = pin ?? candidates[0];
  return candidates.includes(neo) ? neo : null;
}

export async function upstream() {
  const [index, xml] = await Promise.all([request(manifest).then(r => r.json()),
    request(`${neoforge}/maven-metadata.xml`).then(r => r.text())]);
  return Promise.all(['release', 'snapshot'].map(async channel => {
    // Mojang points both channels at the release between snapshot cycles.
    const game = channel === 'snapshot' ? index.versions.find(row => row.type === 'snapshot').id : index.latest.release;
    const rows = await request(`${fabric}/${encodeURIComponent(game)}`).then(r => r.json());
    const neo = /^26\.\d+(?:\.\d+)?$/.test(game) ? selectNeo(game, xml) : null;
    return { channel, head: index.latest[channel], game, fabric: rows.find(r => r.loader.stable)?.loader.version ?? null, neoforge: neo };
  }));
}

export async function planPort(options) {
  const index = await (await request(manifest)).json();
  const game = options.game === 'latest' ? index.latest.release : options.game;
  const row = index.versions.find(entry => entry.id === game);
  if (!row) throw new Error(`Unknown Minecraft version: ${game}`);
  const raw = Buffer.from(await (await request(row.url)).arrayBuffer());
  if (createHash('sha1').update(raw).digest('hex') !== row.sha1) throw new Error('Minecraft metadata digest mismatch');
  const version = JSON.parse(raw);
  const java = version.javaVersion?.majorVersion;
  if (version.id !== game || !version.downloads?.client?.sha1) throw new Error('Missing Minecraft client metadata');
  const base = { game, java, type: row.type, manifestSha1: row.sha1, client: version.downloads.client };
  if (!/^26\.(?:[3-9]|\d{2,})(?:\.\d+)?$/.test(game) || java !== 25 || row.type !== 'release') {
    return { ...base, blocked: 'The 26.3 bridge template requires a named Minecraft 26.3+ stable release with Java 25. No code generated.' };
  }
  if (options.metadataOnly) return base;
  const [fabricRows, neoXml] = await Promise.all([
    request(`${fabric}/${game}`).then(r => r.json()),
    options.loader === 'fabric' ? '' : request(`${neoforge}/maven-metadata.xml`).then(r => r.text()),
  ]);
  const slotWidgets = Number(game.split('.')[1]) >= 4;
  return { ...base, template: '26.3', overlay: slotWidgets ? '26.4' : undefined,
    loom: slotWidgets ? '1.17.495' : '1.17.491', loaders: selectLoaders(game, fabricRows, neoXml, options) };
}

export async function verifyClient(path, client) {
  const digest = createHash('sha1');
  let size = 0;
  for await (const data of createReadStream(path)) { digest.update(data); size += data.length; }
  if (size !== client.size || digest.digest('hex') !== client.sha1) throw new Error('Client JAR does not match the selected Mojang manifest');
}
