import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as listen, type AddressInfo } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { ProjectConfig } from '@mc-headless-debug/protocol';
import { debugSchema, type DebugRequest } from './debug.js';
import { debugNames } from './debug-names.js';
import { appendTimelineRecord } from './timeline.js';

// Keep JDWP inside the container's loopback namespace. Only the first local
// connection (the JDI controller) gets a tunnel, never a published Docker port.
async function transport(config: ProjectConfig, directory: string, port: number) {
  if (!['docker', 'macos'].includes(config.runtime.backend)) return { port, close() {} };
  const hash = createHash('sha256').update(join(directory, 'runtime')).digest('hex').slice(0, 12);
  const container = config.runtime.options.dedicated
    ? String(config.runtime.options.debugContainer)
    : `mchd-${hash}`;
  const server = listen((socket) => {
    server.close();
    const relay = spawn(
      'docker',
      [
        'exec',
        '-i',
        container,
        'bash',
        '-c',
        `exec 3<>/dev/tcp/127.0.0.1/${port} || exit 1; cat <&3 & reader=$!; cat >&3; kill $reader`,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    const close = () => {
      socket.destroy();
      relay.kill();
    };
    relay.on('error', close);
    relay.stdin.on('error', close);
    socket.on('error', close).on('close', close);
    socket.pipe(relay.stdin);
    relay.stdout.pipe(socket);
    stop = close;
  });
  let stop = () => {
    server.close();
  };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: (server.address() as AddressInfo).port, close: () => stop() };
}

export async function startDebugger(config: ProjectConfig, directory: string, port: number) {
  const names = await debugNames(config);
  const tunnel = await transport(config, directory, port);
  const source = fileURLToPath(new URL('../debug/Jdi.java', import.meta.url));
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  // Reload can read only the trusted mod paths fixed at launch, never paths from an RPC.
  const mods = config.runtime.options.mods;
  const archives =
    Array.isArray(mods) && !config.runtime.options.dedicated && !config.runtime.options.bridgeOnly
      ? mods.flatMap((mod) => [
          join(directory, 'game', 'mods', basename(mod)),
          resolve(config.projectRoot, mod),
        ])
      : [];
  const child = spawn(java, ['--add-modules', 'jdk.jdi', source, String(tunnel.port), ...archives], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const target = basename(directory),
    session = basename(dirname(directory));
  const path = join(directory, 'debug.json');
  const key = randomBytes(32).toString('hex');
  const ready = Promise.withResolvers<void>();
  type Result = Record<string, unknown>;
  const pending: PromiseWithResolvers<Result>[] = [];
  let closed = false;
  function record(method: string, result: Result) {
    void appendTimelineRecord(config.artifacts, { session, target, method, result }).catch(console.error);
  }
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (text) => {
    try {
      const result = JSON.parse(text) as Result;
      if (result.ready) return ready.resolve();
      if (result.event === 'stop') {
        names.translate(result);
        record('debug.stop', result);
      } else pending.shift()?.resolve(result);
    } catch (error) {
      close(error);
    }
  });
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${key}`)
      return res.writeHead(403).end('{}');
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) throw new Error('Debugger request too large');
      }
      const request: DebugRequest = debugSchema.parse(JSON.parse(body));
      names.bind(request);
      if (closed || pending.length >= 32) throw new Error('Debugger unavailable or busy');
      const reply = Promise.withResolvers<Result>();
      pending.push(reply);
      child.stdin.write(
        Object.entries(request)
          .map(([k, v]) => `${k}=${Buffer.from(String(v)).toString('base64url')}`)
          .join('\t') + '\n',
      );
      const result = await reply.promise;
      names.translate(result);
      if (
        !result.error &&
        [
          'line',
          'method',
          'exception',
          'watch',
          'drain',
          'clear',
          'into',
          'over',
          'out',
          'resume',
          'reload',
        ].includes(request.action)
      ) {
        record(`debug.${request.action}`, result);
      }
      res.end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400).end(JSON.stringify({ error: String(error) }));
    }
  });
  function close(error: unknown = new Error('JDI controller disconnected')) {
    if (closed) return;
    closed = true;
    server.close();
    ready.reject(error);
    for (const reply of pending.splice(0)) reply.reject(error);
    child.stdin.end();
    tunnel.close();
    child.kill();
    void rm(path, { force: true }).catch(console.error);
  }
  child.on('error', close).on('exit', () => close());
  child.stdin.on('error', close);
  const timer = setTimeout(() => close(new Error('JDI attach timeout')), 15000);
  try {
    await ready.promise;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await writeFile(path, JSON.stringify({ port: (server.address() as AddressInfo).port, key }), {
      mode: 0o600,
      flag: 'wx',
    });
    return () => close();
  } catch (error) {
    close(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
