import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { investigate } from './investigate.js';
import { forkSnapshot } from './snapshot.js';

export async function viewerReports(config: string, artifacts: string) {
  const files = new Set<string>();
  for (const type of ['causes', 'investigations', 'regression']) {
    const root = join(artifacts, type);
    const dirs = await readdir(root, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return [];
    });
    for (const dir of dirs)
      if (dir.isDirectory() && dir.name.startsWith('run-')) {
        const path = join(root, dir.name);
        if (type !== 'regression') files.add(join(path, 'report.json'));
        else
          for (const row of await readdir(path, { withFileTypes: true }))
            if (row.isDirectory() && row.name.startsWith('case-'))
              for (const step of await readdir(join(path, row.name), { withFileTypes: true }))
                if (step.isDirectory() && step.name.startsWith('animation-'))
                  files.add(join(path, row.name, step.name, 'curve-report.json'));
      }
  }
  const reports: { path: string; curve: boolean; data: ReturnType<typeof JSON.parse>; modified: number }[] =
    [];
  const allowed = await realpath(artifacts).catch(() => resolve(artifacts));
  async function local(path: string, root = allowed) {
    const actual = await realpath(path);
    if (!actual.startsWith(root + sep) || (await stat(actual)).size > 16 * 1024 * 1024)
      throw new Error('Evidence outside project or too large');
    return actual;
  }
  const load = async (path: string) => JSON.parse(await readFile(await local(path), 'utf8'));
  for (const path of files) {
    try {
      const curve = basename(path) === 'curve-report.json';
      const data = await load(path);
      if (!curve && !data.base) continue;
      reports.push({ path, curve, data, modified: (await stat(path)).mtimeMs });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  reports.sort((a, b) => b.modified - a.modified);
  const get = (i: number) => {
    const item = reports[i];
    if (!item) throw new Error('Unknown report');
    return item;
  };
  return {
    list: reports.map(({ path, curve, data, modified }, id) => ({
      id,
      modified,
      label: `${curve ? 'Animation' : data.runs ? 'Repair' : 'Investigation'} · ${data.outcome ?? (data.equal ? 'passed' : 'failed')} · ${basename(curve ? dirname(dirname(dirname(path))) : dirname(path))}`,
      curve,
      steps: data.checkpoints?.map((p: string) => basename(p)) ?? [],
      branch: !!data.base,
    })),
    async branch(id: number, branch: string, step?: number) {
      const { data, path } = get(id);
      if (step !== undefined) {
        const name = basename(data.checkpoints[step]);
        if (!/^before-\d+\.json$/.test(name)) throw new Error('Invalid checkpoint');
        return investigate(config, {
          action: 'recover',
          file: await local(join(dirname(path), name)),
          branch,
        });
      }
      return forkSnapshot({ config, session: data.base.source }, data.base.snapshot, branch);
    },
    async detail(id: number, step: number) {
      const { data, path, curve } = get(id);
      if (curve) {
        const samples = data.metrics.samples;
        const folder = await realpath(dirname(path));
        const capture = JSON.parse(await readFile(await local(data.captureManifest, folder), 'utf8'));
        const image = await local(capture.samples[step].screenshot, folder);
        if (!image.endsWith('.png')) throw new Error('Expected PNG');
        return { samples, image: 'data:image/png;base64,' + (await readFile(image, 'base64')) };
      }
      const runs = [];
      for (const run of data.runs ?? []) {
        const { chain } = await load(run.eventsFile);
        const item = chain[step];
        if (!item) throw new Error('Unknown step');
        const image = await local(item.image.file);
        if (!image.endsWith('.png')) throw new Error('Expected PNG');
        runs.push({
          steps: chain.length,
          call: item.call,
          observed: item.observed,
          events: item.events,
          guards: run.guards,
          image: 'data:image/png;base64,' + (await readFile(image, 'base64')),
        });
      }
      return {
        runs,
        location: data.location,
        regressions: data.regressions,
        review: data.review,
        steps: data.trials?.[0]?.steps,
      };
    },
  };
}
