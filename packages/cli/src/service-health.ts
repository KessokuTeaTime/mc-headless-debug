import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readProjectConfig } from './config.js';
import { RpcClient } from './rpc-client.js';
import { getClientStatus, type ClientStatus } from './sessions.js';
import { readTargetConfig } from './target.js';

const PROBE_TIMEOUT_MS = 3_000;
const TERMINAL: Partial<Record<ClientStatus, true>> = { stopped: true, crashed: true };

export type ServiceHealth = {
  healthy: boolean;
  status: ClientStatus | 'unresponsive';
  runtime: {
    heapUsedBytes: number;
    heapCommittedBytes: number;
    heapMaxBytes: number;
    frameRate: number;
  } | null;
  process: { cpuPercent: number; rssBytes: number } | null;
  disk: { totalBytes: number; usedBytes: number; availableBytes: number };
};

type RuntimeMetrics = NonNullable<ServiceHealth['runtime']>;
type ProcessMetrics = NonNullable<ServiceHealth['process']>;

function parseNumber(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid runtime metric: ${name}`);
  }
  return value;
}

function runtimeMetrics(value: unknown): RuntimeMetrics {
  if (!value || typeof value !== 'object') throw new Error('Invalid runtime metrics response');
  const metrics = value as Record<string, unknown>;
  return {
    heapUsedBytes: parseNumber(metrics.heapUsedBytes, 'heapUsedBytes'),
    heapCommittedBytes: parseNumber(metrics.heapCommittedBytes, 'heapCommittedBytes'),
    heapMaxBytes: parseNumber(metrics.heapMaxBytes, 'heapMaxBytes'),
    frameRate: parseNumber(metrics.frameRate, 'frameRate'),
  };
}

async function command(command: string, args: string[]): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const timer = setTimeout(() => {
    child.kill('SIGKILL');
    reject(new Error(`${command} timed out`));
  }, PROBE_TIMEOUT_MS);
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  child.once('error', (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once('close', (code) => {
    clearTimeout(timer);
    if (code === 0) resolve(Buffer.concat(stdout).toString('utf8').trim());
    else reject(new Error(Buffer.concat(stderr).toString('utf8').trim() || `${command} exited ${code}`));
  });
  return await promise;
}

async function nativeMetrics(pid: number): Promise<ProcessMetrics> {
  const output = await command('ps', ['-p', String(pid), '-o', '%cpu=', '-o', 'rss=']);
  const match = output.match(/^\s*([\d.]+)\s+(\d+)\s*$/);
  if (!match) throw new Error(`Invalid ps output: ${output}`);
  return { cpuPercent: Number(match[1]), rssBytes: Number(match[2]) * 1024 };
}

async function dockerMetrics(container: string): Promise<ProcessMetrics> {
  const output = await command('docker', [
    'stats',
    '--no-stream',
    '--format',
    '{{.CPUPerc}}|{{.MemUsage}}',
    container,
  ]);
  const match = output.match(/^\s*([\d.]+)%\|\s*([\d.]+)(B|KiB|MiB|GiB)\s*\//);
  if (!match) throw new Error(`Invalid docker stats output: ${output}`);
  const scale = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 }[match[3] as 'B' | 'KiB' | 'MiB' | 'GiB'];
  return { cpuPercent: Number(match[1]), rssBytes: Number(match[2]) * scale };
}

function containerName(tokenFile: string): string {
  const runtimeDirectory = join(dirname(tokenFile), 'runtime');
  return `mchd-${createHash('sha256').update(runtimeDirectory).digest('hex').slice(0, 12)}`;
}

async function diskMetrics(path: string): Promise<ServiceHealth['disk']> {
  const disk = await statfs(path, { bigint: true });
  const totalBytes = Number(disk.blocks * disk.bsize);
  const availableBytes = Number(disk.bavail * disk.bsize);
  return { totalBytes, usedBytes: totalBytes - Number(disk.bfree * disk.bsize), availableBytes };
}

/** Read-only health probe for one managed target. */
export async function health(config: string, session: string, target: string): Promise<ServiceHealth> {
  const project = await readProjectConfig(config);
  const [record, instance] = await Promise.all([
    getClientStatus(project, session, target),
    readTargetConfig({ config, session, target }),
  ]);
  const disk = await diskMetrics(project.projectRoot);
  if (TERMINAL[record.status]) {
    return { healthy: false, status: record.status, runtime: null, process: null, disk };
  }

  const rpc = await RpcClient.fromEndpoint(instance.endpoint).catch(() => null);
  if (!rpc) return { healthy: false, status: 'unresponsive', runtime: null, process: null, disk };
  const [runtimeResult, processResult] = await Promise.allSettled([
    rpc.call('runtime.metrics', {}, PROBE_TIMEOUT_MS).then(runtimeMetrics),
    instance.runtime.backend === 'docker'
      ? dockerMetrics(containerName(instance.endpoint.tokenFile))
      : record.runtimePid
        ? nativeMetrics(record.runtimePid)
        : Promise.resolve(null),
  ]);
  if (runtimeResult.status === 'rejected') {
    return { healthy: false, status: 'unresponsive', runtime: null, process: null, disk };
  }
  return {
    healthy: true,
    status: record.status,
    runtime: runtimeResult.value,
    process: processResult.status === 'fulfilled' ? processResult.value : null,
    disk,
  };
}
