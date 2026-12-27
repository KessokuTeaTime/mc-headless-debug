import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { scenarioTargetSchema as id } from '@mc-headless-debug/protocol';
import { behavior } from './behavior.js';
import { cause } from './cause.js';
import { readProjectConfig, readScenario } from './config.js';
import { consistency, consistencySchema } from './consistency.js';
import { diagnose } from './diagnosis.js';
import { InquiryBudget, limits } from './inquiry-budget.js';
import { investigate, planInvestigation } from './investigate.js';
import { writeJson } from './sessions.js';

const path = z.string().min(1);
export const inquirySchema = z.strictObject({ file: path, run: z.boolean().default(false) });
const spec = z.strictObject({
  schemaVersion: z.literal(1),
  config: path,
  budget: limits.prefault({}),
  session: id.optional(),
  target: id.default('alice'),
  compare: consistencySchema.optional(),
  experiment: path.optional(),
  scenario: path.optional(),
  setup: path.optional(),
  from: path.optional(),
  source: z.array(path).default([]),
  reduce: z.int().min(0).max(64).default(0),
  fix: z.strictObject({ replace: path, candidate: path, guards: path }).optional(),
});
const eventLog = z.object({
  chain: z.array(
    z.object({
      step: z.number(),
      events: z.array(
        z.object({
          hit: z.object({ className: path, method: path, line: z.number() }),
          write: z.unknown().optional(),
          injections: z.array(z.object({ source: path, line: z.number(), relation: path })),
        }),
      ),
    }),
  ),
});
export async function inquire(input: z.input<typeof inquirySchema>, recovery?:{from?:string|undefined;save:(report:string)=>Promise<void>}) {
  const { file, run } = inquirySchema.parse(input);
  const s = spec.parse(parse(await readFile(file, 'utf8')));
  const relative = (v: string) => resolve(dirname(file), v);
  const config = relative(s.config),
    project = await readProjectConfig(config);
  if (!s.session && !s.scenario && !s.experiment) throw new Error('Supply a session, scenario or experiment');
  if (s.compare && !s.session) throw new Error('Comparison requires a session');
  if (!s.scenario && (s.setup || s.from || s.fix || s.reduce || s.source.length))
    throw new Error('Scenario options require a scenario');
  if (s.from && (s.setup || s.reduce)) throw new Error('A retained checkpoint replaces setup and reduction');
  const actions: string[] = [];
  if (s.session) actions.push('diagnose');
  if (s.compare) actions.push('compare', 'recheck mismatch');
  if (s.experiment) actions.push('visual controls', 'isolate combination-only failure');
  const common = {
    file: s.scenario ? relative(s.scenario) : '',
    target: s.target,
    source: s.source.map(relative),
  };
  let probes;
  if (s.scenario) {
    const scenario = await readScenario(common.file);
    const { actions: steps } = planInvestigation(scenario, s.target, project);
    actions.push(steps.some((a) => /^(input|gui)\./.test(a.input.call)) ? 'input' : 'logic');
    if (!s.from) actions.push('replay', ...(s.reduce ? ['reduce'] : []));
    actions.push(s.fix ? 'verify' : 'trace');
    probes = await cause(config, { action: 'plan', ...common });
  }
  const plan = { actions, probes, budget: s.budget };
  if (!run) return plan;
  const root = join(project.artifacts, 'inquiries');
  await mkdir(root, { recursive: true });
  const report = join(await mkdtemp(join(root, 'run-')), 'report.json');
  const resource = new InquiryBudget(s.budget);
  const facts: Record<string, unknown> = {};
  const hypotheses: { category: string; finding: string }[] = [];
  const locations: unknown[] = [];
  let outcome = 'clear';
  const finding = (category: string, detail: string) => {
    hypotheses.push({ category, finding: detail });
    outcome = 'findings';
  };
  const reproduce = ['mchd', 'inquire', resolve(file), '--run'];
  return InquiryBudget.scope.run(resource, async () => {
    try {
      const options = { config, session: s.session, target: s.target };
      if (s.session) {
        const d = await diagnose(options);
        facts.diagnosis = d;
        for (const f of d.findings) finding(f.kind === 'mixin-failure' ? 'mixin' : 'startup', f.action);
        if (d.status !== 'ready') {
          finding('startup', 'Resolve the offline target before live comparisons');
          return finish();
        }
      }
      if (s.compare) {
        resource.check();
        const first = await consistency(options, { ...s.compare, timeoutMs: 0 });
        facts.initialComparison = first;
        if (!first.equal) {
          resource.check();
          const second = await consistency(options, { ...s.compare, timeoutMs: s.compare.timeoutMs || 1500 });
          facts.recheck = second;
          finding(
            'network',
            second.equal ? 'Transient mismatch; converged on recheck' : 'Mismatch persisted through recheck',
          );
        }
      }
      if (s.experiment) {
        resource.check();
        const result = await behavior({ action: 'run', file: relative(s.experiment) });
        facts.visual = result;
        if ('outcome' in result && !result.passed) {
          finding('visual', result.outcome);
          if (result.conflict) locations.push(...result.conflict.sharedMethods);
        }
      }
      if (s.scenario) {
        let from = recovery?.from ?? (s.from ? relative(s.from) : undefined);
        if (!from) {
          resource.check();
          if (s.budget.launches - resource.used.launches < 3) {
            resource.exhausted = 'launches';
            resource.check();
          }
          const replay = await investigate(config, {
            action: 'run',
            file: common.file,
            target: s.target,
            setup: s.setup ? relative(s.setup) : undefined,
            budget: s.reduce,
          });
          facts.replay = replay;
          if (!('outcome' in replay) || replay.outcome !== 'reproduced') {
            outcome = 'not-confirmed';
            return finish();
          }
          from = replay.report;
          if(!s.experiment&&!s.session)await recovery?.save(from);
        }
        if(s.from&&from&&!s.experiment&&!s.session)await recovery?.save(from);
        if (!s.budget.events) resource.exhausted = 'events';
        if (s.budget.launches - resource.used.launches < (s.fix ? 2 : 1)) resource.exhausted = 'launches';
        resource.check();
        const result = await cause(
          config,
          s.fix
            ? {
                ...common,
                from,
                action: 'verify',
                replace: s.fix.replace,
                candidate: relative(s.fix.candidate),
                guards: relative(s.fix.guards),
              }
            : { ...common, from, action: 'trace' },
        );
        facts.cause = result;
        if ('outcome' in result) {
          outcome = result.outcome;
          if ('runs' in result)
            for (const branch of result.runs) {
              const log = eventLog.parse(JSON.parse(await readFile(branch.eventsFile, 'utf8')));
              for (const row of log.chain)
                for (const event of row.events)
                  if (event.write)
                    locations.push({
                      session: branch.session,
                      step: row.step,
                      writer: event.hit,
                      write: event.write,
                      handlers: event.injections.filter((site) => site.relation === 'direct-handler'),
                    });
            }
          if (result.outcome === 'reproduced')
            finding(
              actions.includes('input') ? 'input' : 'logic',
              locations.length
                ? 'Inspect captured writers; correlation alone is not causation'
                : 'Failure reproduced without an attributed write',
            );
        }
      }
      resource.check();
    } catch (error) {
      outcome = 'inconclusive';
      facts.error = error instanceof Error ? error.message : String(error);
    }
    return finish();
    async function finish() {
      if (resource.exhausted) outcome = 'budget-exhausted';
      const summary = {
        schemaVersion: 1,
        report,
        plan,
        outcome,
        passed: !hypotheses.length && ['clear', 'verified'].includes(outcome),
        facts,
        hypotheses,
        locations,
        reproduce,
        usage: {
          ...resource.used,
          elapsedMs: Math.round(performance.now() - resource.start),
          exhausted: resource.exhausted,
        },
      };
      await writeJson(report, summary);
      return summary;
    }
  });
}
