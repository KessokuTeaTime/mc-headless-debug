import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { IterationSlot, type IterationRequest } from './iteration.js';
import { brokerJob } from './service-lease.js';

interface Entry {
  slot: IterationSlot;
  cost: { jvms: number; containers: number; memoryMiB: number };
  idleSeconds: number;
  expires: number;
  busy: boolean;
  cleanupError?: string;
}

// Admission and marking a slot busy are synchronous. Never hold the broker's serial queue
// while a JVM boots, a world saves, or an unrelated project runs its scenario.
export class IterationPool {
  private entries = new Map<string, Entry>();
  private pending = new Set<Promise<unknown>>();
  private directory: string;
  private closing = false;

  constructor(directory: string) {
    this.directory = directory;
  }

  costs() {
    return Array.from(this.entries.values(), entry => entry.cost);
  }

  status() {
    return Array.from(this.entries, ([project, entry]) => ({
      project, session: entry.slot.session, memoryMiB: entry.cost.memoryMiB,
      busy: entry.busy, expiresAt: entry.busy ? null : new Date(entry.expires).toISOString(),
      cleanupError: entry.cleanupError,
    }));
  }

  async dispatch(request: IterationRequest, fits: (cost: Entry['cost']) => boolean) {
    if (this.closing) throw new Error('Service stopping');
    if (request.action === 'status') return { clients: this.status() };
    const key = request.project ?? request.config!;
    const existing = this.entries.get(key);
    if (existing?.busy) throw new Error(`Iteration busy: ${key}`);
    if (request.action === 'stop') {
      if (existing) await this.remove(key, existing);
      return { stopped: !!existing };
    }
    if (existing && request.memoryMiB !== undefined && request.memoryMiB !== existing.cost.memoryMiB) {
      throw new Error('Stop the existing iteration before changing its memory limit');
    }
    let entry = existing;
    if (!entry) {
      const cost = { jvms: 1, containers: 1, memoryMiB: request.memoryMiB ?? 4096 };
      if (!fits(cost)) throw new Error('Insufficient service capacity. Stop an idle iteration or wait for expiry.');
      const directory = join(this.directory, createHash('sha256').update(key).digest('hex'));
      entry = { slot: new IterationSlot(directory, cost.memoryMiB), cost, busy: false, expires: 0, idleSeconds: 300 };
      this.entries.set(key, entry);
    }
    entry.idleSeconds = request.idleSeconds ?? entry.idleSeconds;
    entry.busy = true;
    const task = brokerJob.run(true, () => entry!.slot.execute(request));
    this.pending.add(task);
    try {
      const result = await task;
      return { ...result, retained: !!entry.slot.session };
    } finally {
      this.pending.delete(task);
      entry.busy = false;
      entry.expires = Date.now() + entry.idleSeconds * 1000;
      if (!entry.slot.session) this.entries.delete(key);
    }
  }

  private async remove(key: string, entry: Entry) {
    entry.busy = true;
    const closing = entry.slot.close();
    this.pending.add(closing);
    try {
      await closing;
      this.entries.delete(key);
    } catch (error) {
      entry.busy = false;
      entry.cleanupError = String(error);
      entry.expires = Date.now() + 30_000;
      throw error;
    } finally {
      this.pending.delete(closing);
    }
  }

  expire() {
    for (const [key, entry] of this.entries) {
      if (!entry.busy && entry.expires <= Date.now()) {
        void this.remove(key, entry).catch(error => console.error(`Iteration cleanup failed: ${key}`, error));
      }
    }
  }

  async close() {
    this.closing = true;
    await Promise.allSettled(this.pending);
    await Promise.all(Array.from(this.entries, ([key, entry]) => this.remove(key, entry)));
  }
}
