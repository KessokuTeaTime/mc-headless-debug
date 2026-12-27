import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { scenarioTargetSchema } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { readProjectConfig } from './config.js';
import { control, controlSchema } from './execution.js';
import { compareContainers } from './interaction.js';
import { heartbeat, humanInput, ownerState, releaseInput, takeInput } from './ownership.js';
import { recording } from './recording.js';
import { RpcClient } from './rpc-client.js';
import { listSessions } from './sessions.js';
import { snapshot } from './snapshot.js';
import {viewerReports} from './viewer-reports.js';
import {health} from './service-health.js';
import {service} from './service.js';
import { readTargetConfig } from './target.js';
import { readTimeline } from './timeline.js';
import { debugJvm, debugSchema } from './debug.js';

const target = scenarioTargetSchema;
const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('state') }),
  z.object({action:z.literal('resources')}),
  z.object({action:z.literal('reports')}),
  z.object({action:z.literal('detail'),id:z.int().nonnegative(),step:z.int().nonnegative()}),
  z.object({action:z.literal('branch'),id:z.int().nonnegative(),branch:target,step:z.int().nonnegative().optional()}),
  z.object({ action: z.literal('debug'), target, request: debugSchema }),
  z.object({ action: z.enum(['frame', 'history']), target }),
  z.object({ action: z.enum(['takeover', 'heartbeat', 'release']), target, owner: z.uuid() }),
  z.object({ action: z.literal('input'), target, owner: z.uuid(), events: z.array(z.record(z.string(), z.unknown())).min(1).max(256) }),
  z.object({ action: z.literal('timeline'), target: target.optional() }),
  z.object({ action: z.literal('control'), request: controlSchema, target: target.optional() }),
  z.object({ action: z.literal('compare'), targets: z.array(target).min(2) }),
  z.object({ action: z.literal('snapshot'), operation: z.enum(['list', 'create', 'restore']), name: target.optional() }),
  z.object({ action: z.literal('recording'), operation: z.enum(['start', 'stop', 'export', 'replay']) })
]);

type Frame = { gui: unknown; input: unknown; lifecycle: unknown; image: string };

async function capture(options: { config: string; session: string; target: string }): Promise<Frame> {
  const { endpoint } = await readTargetConfig(options);
  // Passive viewing must not create recordings, flood the timeline or unlock automation.
  const client = new RpcClient(endpoint, (await readFile(endpoint.tokenFile, 'utf8')).trim());
  const name = `viewer-${randomUUID()}.png`;
  const path = join(dirname(endpoint.tokenFile), 'game', 'screenshots', name);
  try {
    const { gui, input, lifecycle } = await client.call('gui.observe', { name }, 8000) as Record<string, unknown>;
    return { gui, input, lifecycle, image: `data:image/png;base64,${await readFile(path, 'base64')}` };
  } finally {
    await rm(path, { force: true });
  }
}

export async function startViewer(options: { config: string; session: string; port: number }) {
  const { config, session } = options;
  const project = await readProjectConfig(config);
  async function instances() {
    const current = (await listSessions(project)).find(item => item.session === session);
    if (!current) throw new Error(`Unknown session ${session}`);
    return current.clients;
  }
  await instances();
  const reports=await viewerReports(config,project.artifacts);
  const history: { name: string; frame: Frame }[] = [];
  let bytes = 0;
  const pending = new Map<string, Promise<Frame>>();
  async function api(body: z.infer<typeof request>) {
    switch (body.action) {
      case 'reports':return reports.list;
      case 'detail':return reports.detail(body.id,body.step);
      case 'branch':return reports.branch(body.id,body.branch,body.step);
      case 'resources': {
        const broker=await service({action:'status'}).catch(()=>null);
        const metrics=await Promise.all((await instances()).map(async ({target})=>({target,...await health(config,session,target).catch(()=>({status:'unavailable'}))})));
        return {broker,metrics};
      }
      case 'debug': return debugJvm({ config, session, target: body.target }, body.request);
      case 'state': {
        const clients = await Promise.all((await instances()).map(async ({ target, status, role }) => {
          const owner = status === 'ready' && role !== 'server'
            ? await ownerState((await readTargetConfig({ config, session, target })).endpoint) : 'agent';
          return { target, status, role: role ?? 'client', owner };
        }));
        return { session, clients };
      }
      case 'timeline': return readTimeline({ config, session, target: body.target }, 100);
      case 'control': return control({ config, session, target: body.target }, body.request);
      case 'compare': return compareContainers(options, body.targets);
      case 'recording': return recording(options, body.operation);
      case 'snapshot': return snapshot(options, body.operation, body.name);
      case 'history': return history.filter(item => item.name === body.target).map(item => item.frame);
      case 'frame': {
        const name = body.target;
        let next = pending.get(name);
        if (!next) {
          next = capture({ config, session, target: name }).then(frame => {
            history.push({ name, frame });
            bytes += frame.image.length;
            while (history.length > 90 || bytes > 32 * 1024 * 1024) bytes -= history.shift()!.frame.image.length;
            return frame;
          }).finally(() => pending.delete(name));
          pending.set(name, next);
        }
        return next;
      }
      default: {
        const { endpoint } = await readTargetConfig({ config, session, target: body.target });
        if (body.action === 'input') return humanInput(endpoint, body.owner, body.events);
        const handler = { takeover: takeInput, release: releaseInput, heartbeat }[body.action];
        return handler(endpoint, body.owner);
      }
    }
  }

  const key = randomBytes(32).toString('hex');
  const assets: Record<string, string> = { '/': 'text/html', '/viewer.js': 'text/javascript', '/viewer.css': 'text/css' };
  let address: string;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; img-src data: 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    try {
      if (req.headers.host !== address) return res.writeHead(403).end();
      const url = req.url ?? '';
      if (req.method === 'GET' && Object.hasOwn(assets, url)) {
        const file = url === '/' ? '/index.html' : url;
        const data = await readFile(new URL(`../viewer${file}`, import.meta.url));
        return res.writeHead(200, { 'Content-Type': `${assets[url]}; charset=utf-8` }).end(data);
      }
      if (req.method !== 'POST' || url !== '/api') return res.writeHead(404).end();
      if (req.headers.origin !== `http://${address}` || req.headers['x-viewer'] !== key) {
        return res.writeHead(403).end(JSON.stringify({ error: 'Open the complete URL printed by mchd viewer' }));
      }
      let text = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 65536) return res.writeHead(413).end();
      }
      const result = await api(request.parse(JSON.parse(text)));
      res.end(JSON.stringify(result ?? { ok: true }));
    } catch (error) {
      res.writeHead(400).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(z.int().min(0).max(65535).parse(options.port), '127.0.0.1', resolve);
  await promise;
  address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, url: `http://${address}/#${key}` };
}
