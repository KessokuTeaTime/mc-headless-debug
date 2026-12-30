import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gameCacheDirectory } from '@mc-headless-debug/engine';
import { issueCheck } from './doctor.js';
import { jarMetadata } from './intelligence.js';
import { checkModRequirements, parseModMetadata, type ModRuntimeTarget, type ParsedModMetadata } from './mod-requirements.js';
import { exclusive } from './sessions.js';

const exec = promisify(execFile);

export async function replayMods(runtime: ModRuntimeTarget, shared: string[], original: string, candidate?: string) {
  const read = async (file: string) => parseModMetadata(await jarMetadata(file));
  const common: ParsedModMetadata[] = [];
  for (const file of shared) common.push(...await read(file));
  const warnings = new Set<string>();
  const subject = await read(original);
  function check(branch: string, mods: ParsedModMetadata[]) {
    for (const issue of checkModRequirements(mods, runtime)) {
      const detail = `${branch}: ${issueCheck(issue).detail}`;
      if (issue.kind !== 'missing-dependency') throw new Error(detail);
      if (mods === common && subject.some(mod => mod.ids.includes(issue.id) || mod.provides.includes(issue.id))) {
        throw new Error(`${branch}: ${issue.requiredBy} requires ${issue.id}. Choose a suspect that the other mods can run without.`);
      }
      // A nested JAR can supply an ID absent from the top-level descriptors.
      if (!mods.some(mod => mod.bundlesDependencies)) throw new Error(detail);
      warnings.add(detail);
    }
  }
  check('Original', [...common, ...subject]);
  check('Control without the suspect JAR', common);
  const ids = (mods: ParsedModMetadata[]) => mods.filter(mod => mod.loader === runtime.loader).flatMap(mod => mod.ids);
  const modIds = ids(subject);
  if (!modIds.length) throw new Error(`No ${runtime.loader} client mod ID found in ${original}`);
  if (candidate) {
    const replacement = await read(candidate);
    check('Candidate', [...common, ...replacement]);
    const provided = ids(replacement);
    const missing = modIds.filter(id => !provided.includes(id));
    if (missing.length) throw new Error(`Candidate must retain the original mod IDs: ${missing.join(', ')}`);
  }
  return { ...runtime, modIds, sharedModIds: ids(common), warnings: [...warnings] };
}

// Admission estimate, not a Docker memory limit. Count only managed game containers.
export function replayCapacity(totalBytes: number, names: string[]) {
  const clients = names.filter(name => /^mchd-[a-f0-9]{12}$/.test(name)).length;
  const servers = names.filter(name => /^mchd-dedicated-[a-f0-9]{24}$/.test(name)).length;
  const availableMiB = Math.floor(totalBytes / 2 ** 20);
  const estimatedMiB = (clients + 2) * 2048 + (servers + 1) * 1024;
  if (clients + servers && estimatedMiB > availableMiB) {
    throw new Error(`Docker has ${availableMiB} MiB; replay with ${clients} running client(s) and ${servers} server(s) ` +
      `would need about ${estimatedMiB} MiB. Stop unused mchd sessions or increase Docker memory.`);
  }
  return { clients, servers, availableMiB, estimatedMiB };
}

export async function withReplayCapacity<T>(run: (capacity: ReturnType<typeof replayCapacity>) => Promise<T>) {
  const root = gameCacheDirectory();
  await mkdir(root, { recursive: true });
  return exclusive(join(root, '.replay.lock'), async () => {
    const [memory, running] = await Promise.all([
      exec('docker', ['info', '--format', '{{.MemTotal}}'], { timeout: 10000 }),
      exec('docker', ['ps', '--filter', 'name=mchd-', '--format', '{{.Names}}'], { timeout: 10000 }),
    ]);
    return run(replayCapacity(Number(memory.stdout), running.stdout.trim().split(/\s+/)));
  }, false);
}
