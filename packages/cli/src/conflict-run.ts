import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readProjectConfig } from './config.js';
import { jarMetadata } from './intelligence.js';
import { checkModRequirements, parseModMetadata, type ParsedModMetadata } from './mod-requirements.js';
import { regress } from './regression.js';
import { explain } from './explain.js';
import { minimizeConflict } from './conflict.js';

interface Trial { ids:number[]; config:string; report:string; passed:boolean; signature?:string | undefined; errors:string[] }

export async function failureSignature(row: { directory: string; errors: string[] }) {
  const log = await readFile(join(row.directory, 'alice.log'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return log.match(/(?:InjectionError|InvalidInjectionException|InvalidMixinException): ([^\r\n]+)/)?.[1]
    ?? row.errors.find(error => error.includes('Scenario assertion failed'));
}

interface Options {
  config: string; mods: string[]; scenario: string; budget: number; offline?: boolean;
  source?: string[]; jar?: string;
}

export async function conflict(options: Options) {
  const project = await readProjectConfig(options.config);
  const [, minecraftVersion, loader] = project.runtime.adapter.split('/');
  if (!minecraftVersion || (loader !== 'fabric' && loader !== 'neoforge')) throw new Error('Expected Fabric or NeoForge');
  if (!Number.isSafeInteger(options.budget) || options.budget < 2) throw new Error('Budget must allow baseline and verification');
  const names = options.mods.map(file => basename(file));
  if (names.length < 2 || new Set(names.map(name => name.toLowerCase())).size !== names.length) throw new Error('Provide at least two uniquely named JARs');
  await mkdir(project.artifacts, {recursive:true});
  const directory = await mkdtemp(join(project.artifacts, 'conflict-'));
  const suite = join(directory, 'suite.yaml');
  await copyFile(options.scenario, join(directory,'scenario.yaml'));
  await writeFile(suite, JSON.stringify({schemaVersion:1,name:'Conflict',steps:[{scenario:'scenario.yaml'}]}));
  const jars: {id:number; path:string; metadata:ParsedModMetadata[]}[] = [];
  for (const [id,file] of options.mods.entries()) {
    const path = join(directory, 'mods', names[id]!);
    if (!id) await mkdir(join(directory,'mods'));
    await copyFile(file,path);
    const metadata = parseModMetadata(await jarMetadata(path)).map(record => ({...record, source:path}));
    jars.push({id,path,metadata});
  }
  const issues = checkModRequirements(jars.flatMap(jar => jar.metadata), {loader,minecraftVersion});
  if (issues.length) throw new Error(JSON.stringify(issues));
  const providers = new Map<string, number>();
  for (const jar of jars) for (const record of jar.metadata) if (record.loader === loader) {
    for (const id of [...record.ids,...record.provides]) providers.set(id,jar.id);
  }
  function closure(ids: number[]) {
    const result = new Set(ids);
    for (const id of result) for (const record of jars[id]!.metadata) {
      if (record.loader !== loader) continue;
      for (const dep of record.dependencies) {
        const owner = providers.get(dep.id);
        if (!dep.optional && !dep.serverOnly && owner !== undefined) result.add(owner);
      }
    }
    return [...result].sort((a,b)=>a-b);
  }
  const trials: Trial[] = [];
  async function launch(ids: number[]) {
    const config = join(directory, `case-${trials.length}.yaml`);
    const runtime = project.runtime;
    await writeFile(config,JSON.stringify({...project,runtime:{...runtime, options:{...runtime.options,build:false,bridgeOnly:false,mods:ids.map(id=>jars[id]!.path)}}}));
    const report = await regress({file:suite,config,offline:options.offline});
    const row = report.rows[0]!;
    const signature = await failureSignature(row);
    const trial = { ids, config, report:join(report.directory,'report.json'), passed:report.passed, signature, errors:row.errors };
    trials.push(trial);
    await writeFile(join(directory,'trials.json'),JSON.stringify(trials,null,2));
    return trial;
  }
  let ids = jars.map(jar=>jar.id);
  const baseline = await launch(ids);
  const result = {directory,names,trials,suite};
  if (baseline.passed || !baseline.signature) return {...result,outcome:baseline.passed?'not-reproduced':'unclassified'};
  const same = (trial:Trial) => !trial.passed && trial.signature===baseline.signature;
  const minimum = await minimizeConflict(names, async subset => {
    const candidate = closure(subset.map(name => names.indexOf(name)));
    const trial = trials.find(t => t.ids.join() === candidate.join()) ?? await launch(candidate);
    return same(trial) ? 'fail' : trial.passed ? 'pass' : 'inconclusive';
  }, options.budget - 2);
  ids = closure(minimum.members.map(name => names.indexOf(name)));
  const complete = minimum.minimal;
  const verification = await launch(ids);
  const diagnosis = await explain({files:[verification.report],source:options.source,jar:options.jar});
  await writeFile(join(directory,'diagnosis.json'),JSON.stringify(diagnosis,null,2));
  return {...result,outcome:!same(verification)?'unstable':complete?'verified':'partial',
    retained:ids.map(id=>names[id]),config:verification.config,diagnosis:join(directory,'diagnosis.json')};
}
