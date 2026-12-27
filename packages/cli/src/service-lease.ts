import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
const record = z.strictObject({ digest: z.string(), expires: z.number(), brokerPid: z.int().positive().optional() });
const file = (dir: string) => join(dir, '.agent-lease');
export const brokerJob = new AsyncLocalStorage<boolean>();
export const iterationLease = new AsyncLocalStorage<string>();
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
export async function assertLease(dir: string, key = iterationLease.getStore() ?? process.env.MCHD_LEASE) {
  const text = await readFile(file(dir), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (text === undefined) return false;
  const held = record.parse(JSON.parse(text));
  if (held.expires <= Date.now()) return false;
  if (held.brokerPid && held.brokerPid !== process.pid) {
    try { process.kill(held.brokerPid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  }
  if (!key || hash(key) !== held.digest)
    throw new Error('Active agent lease: set MCHD_LEASE to the current grant');
  return true;
}
export async function grant(dir: string, expires: number, key?: string) {
  const token = randomBytes(32).toString('hex');
  const data = JSON.stringify({ digest: hash(token), expires, brokerPid: brokerJob.getStore() ? process.pid : undefined });
  const held = await assertLease(dir, key ?? '');
  if (!held) await rm(file(dir), { force: true });
  const temp = file(dir) + '.' + randomUUID();
  await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
  try {
    await rename(temp, file(dir));
  } finally {
    await rm(temp, { force: true });
  }
  return token;
}
export async function revoke(dir: string, key: string) {
  await assertLease(dir, key);
  await rm(file(dir), { force: true });
}
