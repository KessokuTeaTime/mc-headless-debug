import { createServer, createConnection } from 'node:net';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { grant, revoke, assertLease, brokerJob } from './service-lease.js';
import { health } from './service-health.js';
import { collect } from './service-gc.js';
import { sha256 } from './comparison.js';
import { z } from 'zod';
import { scenarioTargetSchema as id } from '@mc-headless-debug/protocol';
import { inquire } from './inquiry.js';
import { iterationSchema } from './iteration.js';
import { IterationPool } from './iteration-pool.js';
import { readProjectConfig } from './config.js';
import { getClientStatus, exclusive, writeJson } from './sessions.js';
import { readTargetConfig } from './target.js';
import { ownerState } from './ownership.js';

const path = z.string().min(1);
const resources = z.strictObject({
  jvms: z.int().positive(),
  containers: z.int().nonnegative(),
  memoryMiB: z.int().positive(),
});
const agent = { agent: id };
const lease = {
  ...agent,
  config: path,
  session: id,
  target: id.default('alice'),
  ttl: z.int().min(1).max(86400).default(900),
  token: z.string().optional(),
};
export const serviceSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('iterate'), request: iterationSchema }),
  z.strictObject({ action: z.literal('health'), config: path, session: id, target: id.default('alice') }),
  z.strictObject({
    action: z.literal('collect'),
    config: path,
    session: id,
    olderThanMs: z.int().nonnegative().default(86400000),
    apply: z.boolean().default(false),
  }),
  z.strictObject({
    action: z.literal('submit'),
    recover: z.boolean().default(false),
    ...agent,
    file: path,
    memoryMiB: z.int().positive().default(4096),
  }),
  z.strictObject({ action: z.literal('acquire'), ...lease, memoryMiB: z.int().positive().default(4096) }),
  z.strictObject({
    action: z.literal('handoff'),
    ...lease,
    to: id,
    note: path.max(2048),
    evidence: z.array(path).default([]),
  }),
  z.strictObject({ action: z.literal('release'), ...lease }),
  z.strictObject({
    action: z.literal('events'),
    after: z.int().nonnegative().default(0),
    waitMs: z.int().min(0).max(30000).default(0),
  }),
  z.strictObject({ action: z.literal('status'), job: id.optional() }),
  z.strictObject({ action: z.literal('history'), query: z.string().default('') }),
]);
type Resources = z.output<typeof resources>;
type Job = {
  id: string;
  agent: string;
  file: string;
  state: 'queued' | 'running' | 'finished' | 'error' | 'interrupted';
  cost: Resources;
  outcome?: string;
  report?: string;
  index?: string;
  fingerprint?: string;
  checkpoint?: string;
  retried?: boolean;
};
type Lease = {
  agent: string;
  session: string;
  target: string;
  config: string;
  cost: Resources;
  expires: number;
  note?: string;
  evidence?: string[];
};
type State = {
  jobs: Job[];
  leases: Record<string, Lease>;
  events: { seq: number; kind: string; subject: string; agent: string }[];
};
const root = () => resolve(process.env.MCHD_SERVICE_DIR ?? join(homedir(), '.mchd', 'service'));
const socket = () => join(root(), 'broker.sock');
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function fits(max: Resources, held: Resources[], next: Resources) {
  return (['jvms', 'containers', 'memoryMiB'] as const).every(
    (k) => held.reduce((sum, r) => sum + r[k], next[k]) <= max[k],
  );
}
export async function serve(input: Resources) {
  const max = resources.parse(input),
    dir = root();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await stat(dir);
  if (info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error('Use a private service directory (0700)');
  await exclusive(
    join(dir, 'owner.lock'),
    async () => {
      const file = join(dir, 'state.json');
      await rm(socket(), { force: true });
      const state: State = await readFile(file, 'utf8').then(JSON.parse, (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return { jobs: [], leases: {}, events: [] };
      });
      let closing = false,
        tail = Promise.resolve();
      const listeners = new Set<() => void>();
      function serial<T>(fn: () => Promise<T>) {
        const p = tail.then(fn);
        tail = p.then(
          () => {},
          () => {},
        );
        return p;
      }
      async function emit(kind: string, subject: string, agent: string) {
        state.events.push({ seq: state.events.length + 1, kind, subject, agent });
        await writeJson(file, state);
        for (const wake of listeners) wake();
      }
      for (const j of state.jobs)
        if (j.state === 'running') {
          if (
            j.checkpoint &&
            j.fingerprint &&
            !j.retried &&
            (await sha256(j.file).catch(() => null)) === j.fingerprint
          ) {
            j.state = 'queued';
            j.retried = true;
          } else j.state = 'interrupted';
          await emit(j.state, j.id, j.agent);
        }
      const active = () => state.jobs.filter((j) => j.state === 'running');
      const iterations = new IterationPool(join(dir, 'iterations'));
      const costs = () => [...active(), ...Object.values(state.leases)].map(r => r.cost).concat(iterations.costs());
      async function schedule() {
        for (const [key, l] of Object.entries(state.leases))
          if (l.expires <= Date.now()) {
            delete state.leases[key];
            await emit('expired', key, l.agent);
          }
        for (const j of state.jobs) {
          if (closing || j.state !== 'queued') continue;
          if (!fits(max, [], j.cost)) {
            j.state = 'error';
            j.outcome = 'Capacity reduced';
            await emit(j.state, j.id, j.agent);
            continue;
          }
          if (!fits(max, costs(), j.cost)) break;
          j.state = 'running';
          await emit(j.state, j.id, j.agent);
          void brokerJob.run(true, () => execute(j));
        }
      }
      async function execute(j: Job) {
        let result: Partial<Job>;
        try {
          const plan = await inquire({ file: j.file });
          if (!('budget' in plan) || plan.budget.parallel > j.cost.jvms)
            throw new Error('Parallel budget changed after submission');
          if (j.fingerprint && (await sha256(j.file)) !== j.fingerprint)
            throw new Error('Recovery input changed');
          const r = await inquire(
            { file: j.file, run: true },
            j.fingerprint
              ? {
                  from: j.retried ? j.checkpoint : undefined,
                  save: async (report) => {
                    if (j.checkpoint === report) return;
                    await serial(async () => {
                      j.checkpoint = report;
                      await emit('checkpoint', j.id, j.agent);
                    });
                  },
                }
              : undefined,
          );
          if (!('report' in r)) throw new Error('Missing report');
          const transient =
            r.outcome === 'inconclusive' &&
            /timed out|ECONNRESET|ECONNREFUSED|bridge disconnected|unclean shutdown|client crashed/i.test(
              JSON.stringify(r.facts),
            );
          if (transient && j.checkpoint && !j.retried)
            result = { state: 'queued', retried: true, report: r.report };
          else
            result = {
              state: 'finished',
              report: r.report,
              outcome: r.outcome,
              index: JSON.stringify([r.hypotheses, r.locations, r.plan.actions]).toLowerCase(),
            };
        } catch (e) {
          result = { state: 'error', outcome: errorText(e) };
        }
        await serial(async () => {
          Object.assign(j, result);
          await emit(j.state, j.id, j.agent);
          await schedule();
        });
      }
      async function dispatch(q: z.output<typeof serviceSchema>) {
        if (q.action === 'iterate') {
          const { task } = await serial(async () => {
            if (closing) throw new Error('Service stopping');
            await schedule();
            return { task: iterations.dispatch(q.request, cost => fits(max, costs(), cost)) };
          });
          return task;
        }
        if (q.action === 'health') return health(q.config, q.session, q.target);
        if (q.action === 'collect') return collect(q.config, q.session, q.olderThanMs, q.apply);
        if (q.action === 'events') {
          if (q.waitMs && state.events.length <= q.after && !closing)
            await new Promise<void>((done) => {
              const wake = () => {
                clearTimeout(timer);
                listeners.delete(wake);
                done();
              };
              const timer = setTimeout(wake, q.waitMs);
              listeners.add(wake);
            });
          return state.events.slice(q.after, q.after + 100);
        }
        return serial(async () => {
          if (closing) throw new Error('Service stopping');
          await schedule();
          const jobs = state.jobs.map(({ index, ...j }) => j);
          if (q.action === 'status')
            return {
              max,
              jobs: jobs.filter((j) => !q.job || q.job === j.id),
              leases: state.leases,
              iterations: iterations.status(),
              cursor: state.events.length,
            };
          if (q.action === 'history')
            return jobs
              .filter(
                (j, i) =>
                  j.report &&
                  [j.file, j.outcome, state.jobs[i]!.index]
                    .join(' ')
                    .toLowerCase()
                    .includes(q.query.toLowerCase()),
              )
              .reverse()
              .slice(0, 50);
          if (q.action === 'submit') {
            const plan = await inquire({ file: q.file });
            if (!('budget' in plan)) throw new Error('Missing plan');
            const n = plan.budget.parallel;
            const cost = { jvms: n, containers: n, memoryMiB: n * q.memoryMiB };
            if (!fits(max, [], cost)) throw new Error('Job exceeds service capacity');
            const job: Job = { id: randomUUID(), file: q.file, agent: q.agent, state: 'queued', cost };
            if (q.recover) job.fingerprint = await sha256(q.file);
            state.jobs.push(job);
            await emit('queued', job.id, q.agent);
            await schedule();
            return { job: job.id };
          }
          const project = await readProjectConfig(q.config);
          const key = createHash('sha256')
            .update(JSON.stringify([project.projectRoot, q.session, q.target]))
            .digest('hex');
          const old = state.leases[key];
          if (old && old.agent !== q.agent) throw new Error(`Leased to ${old.agent}`);
          if (!old && q.action !== 'acquire') throw new Error('No active lease');
          const opts = { config: q.config, session: q.session, target: q.target };
          const instance = await readTargetConfig(opts);
          const directory = dirname(instance.endpoint.tokenFile);
          if (old) await assertLease(directory, q.token ?? '');
          if (q.action === 'release') {
            await revoke(directory, q.token ?? '');
            delete state.leases[key];
            await emit('released', key, q.agent);
            await schedule();
            return { released: key };
          }
          if (
            (await getClientStatus(project, q.session, q.target)).status !== 'ready' ||
            (await ownerState(instance.endpoint)) !== 'agent'
          )
            throw new Error('Target not agent-ready');
          const cost = old?.cost ?? {
            jvms: 1,
            containers: Number(instance.runtime.backend === 'docker'),
            memoryMiB: q.action === 'acquire' ? q.memoryMiB : 4096,
          };
          if (!old && !fits(max, costs(), cost)) throw new Error('Lease exceeds available capacity');
          const next = {
            ...old,
            ...opts,
            cost,
            agent: q.agent,
            expires: Date.now() + q.ttl * 1000,
            ...(q.action === 'handoff' ? { agent: q.to, note: q.note, evidence: q.evidence } : {}),
          };
          const token = await grant(directory, next.expires, q.token);
          state.leases[key] = next;
          await emit(q.action, key, next.agent);
          return { ...next, token };
        });
      }
      const server = createServer({ allowHalfOpen: true }, (client) => {
        let text = '';
        client.setTimeout(40000, () => client.destroy());
        client.on('error', () => client.destroy());
        client.setEncoding('utf8');
        client.on('data', (part) => {
          text += part;
          if (text.length > 65536) client.destroy();
        });
        client.on('end', async () => {
          try {
            const request = serviceSchema.parse(JSON.parse(text));
            if (request.action === 'iterate') client.setTimeout(0);
            const result = await dispatch(request);
            client.end(JSON.stringify({ result }));
          } catch (e) {
            client.end(JSON.stringify({ error: errorText(e) }));
          }
        });
      });
      await new Promise<void>((ok, fail) => {
        server.once('error', fail);
        server.listen(socket(), ok);
      });
      await schedule();
      const interval = setInterval(() => {
        iterations.expire();
        void serial(schedule);
      }, 1000);
      console.log(`Listening on ${socket()}`);
      await new Promise<void>((done) => {
        const stop = () => {
          closing = true;
          clearInterval(interval);
          for (const wake of listeners) wake();
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
          server.close(() => done());
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      await iterations.close();
      while (active().length) await new Promise<void>((done) => setTimeout(done, 200));
      await tail;
    },
    false,
  );
}
export async function service(input: z.input<typeof serviceSchema>) {
  const q = serviceSchema.parse(input);
  if (q.action === 'iterate') {
    const request = q.request;
    if (request.config && request.project) throw new Error('Choose --config or --project');
    if (request.project && request.build) throw new Error('Build externally with --project or use a trusted --config for --build');
    if (request.loader && !request.project) throw new Error('--loader requires --project');
    if ((request.action === 'run') !== !!request.scenario) throw new Error('Only iterate run requires a scenario');
    if (request.project) request.project = resolve(request.project);
    else request.config = resolve(request.config ?? 'mchd.config.yaml');
    if (request.scenario) request.scenario = resolve(request.scenario);
    if (request.row !== undefined) {
      if (!request.scenario || request.matrix || request.setup || request.reset || request.checkpoint) {
        throw new Error('Use --row with a matrix report instead of a scenario and no matrix, setup, reset or checkpoint overrides');
      }
      const batch = dirname(request.scenario);
      const { rows, replay } = z.object({
        rows: z.array(z.object({ row: z.int() })),
        replay: z.object({ setup: z.boolean(), reset: z.boolean(), checkpoint: iterationSchema.shape.checkpoint }),
      }).parse(JSON.parse(await readFile(request.scenario, 'utf8')));
      if (rows[request.row - 1]?.row !== request.row) throw new Error(`No recorded matrix row ${request.row}`);
      request.scenario = join(batch, `case-${request.row}.json`);
      if (replay.setup) request.setup = join(batch, 'setup.json');
      if (replay.reset) request.reset = join(batch, 'reset.json');
      if (replay.checkpoint) request.checkpoint = replay.checkpoint;
    }
    if (request.matrix) {
      if (request.action !== 'run') throw new Error('Only iterate run accepts matrix');
      request.matrix = resolve(request.matrix);
    }
    if (request.setup) request.setup = resolve(request.setup);
    if (request.checkpoint && (request.reset || request.action !== 'run')) {
      throw new Error('Use checkpoint only with iterate run and without reset');
    }
    if (request.reset) {
      if (request.action !== 'run') throw new Error('Only iterate run accepts reset');
      request.reset = resolve(request.reset);
    }
  }
  if ('file' in q) q.file = resolve(q.file);
  if ('ttl' in q && !q.token && process.env.MCHD_LEASE) q.token = process.env.MCHD_LEASE;
  if ('config' in q) q.config = resolve(q.config);
  if ('evidence' in q) q.evidence = q.evidence.map((p) => resolve(p));
  const { promise, resolve: ok, reject: fail } = Promise.withResolvers<unknown>();
  const client = createConnection(socket(), () => client.end(JSON.stringify(q)));
  let text = '';
  client.setEncoding('utf8');
  client.on('data', part => (text += part));
  client.on('error', (error: NodeJS.ErrnoException) => {
    if (q.action === 'iterate' && ['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '')) {
      fail(new Error('Start mchd serve in a separate terminal before using iterate'));
    } else fail(error);
  });
  client.on('end', () => {
    try {
      const reply = JSON.parse(text);
      if (reply.error) fail(new Error(reply.error));
      else ok(reply.result);
    } catch (error) {
      fail(error);
    }
  });
  return promise;
}
