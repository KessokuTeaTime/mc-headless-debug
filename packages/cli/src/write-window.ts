import { z } from 'zod';
import { analyzeSources, loadSources, type BehaviorInjection } from './behavior-source.js';
import { correlate } from './cause-plan.js';
import { debugJvm } from './debug.js';
import type { TargetOptions } from './target.js';

const location = z.object({
  className: z.string(), method: z.string(), line: z.int(), source: z.string().optional(),
});
const event = z.object({
  id: z.string(),
  hit: location.extend({ reason: z.string(), thread: z.string() }),
  write: z.object({
    className: z.string(), field: z.string(), before: z.string(), after: z.string(), object: z.string().optional(),
  }).optional(),
  stack: z.array(location),
  tick: z.int().optional(), frame: z.int().optional(), renderedMs: z.number().optional(),
});
export const drained = z.object({
  events: z.array(event), overflow: z.boolean(), slotObject: z.string().nullable().optional(),
});

type Sources = { files: Map<string, string | null>; injections: BehaviorInjection[] };

export async function writerSources(root: string): Promise<Sources> {
  const sources = await loadSources(root);
  const files = new Map<string, string | null>();
  for (const { className, path } of sources) files.set(className, files.has(className) ? null : path);
  return { files, injections: analyzeSources(sources).injections };
}

type Context = {
  token?: string | undefined;
  previous?: string | null | undefined;
  sources?: Sources | undefined;
};

// Packet decoding can construct a stack before it becomes visible in the menu.
// Retain only unmatched instance writes, bounded like the JDI trace buffer.
export class PendingWrites {
  private readonly events = new Map<string, { sample: number; event: z.output<typeof event> }>();
  evicted = 0;

  match(sample: number, batch: z.output<typeof drained>, tick: number | undefined, context: Context) {
    const resolved = [];
    if (batch.slotObject) {
      for (const [id, entry] of this.events) {
        if (entry.event.write?.object !== batch.slotObject) continue;
        this.events.delete(id);
        const { writers } = classifyWrites({ ...batch, events: [entry.event] }, tick, context);
        for (const writer of writers) resolved.push({ ...writer, drainedSample: entry.sample });
      }
    }
    for (const event of batch.events) {
      const object = event.write?.object;
      if (!object || object === batch.slotObject || object === context.previous) continue;
      this.events.set(event.id, { sample, event });
      if (this.events.size > 200) {
        this.events.delete(this.events.keys().next().value!);
        this.evicted++;
      }
    }
    return resolved;
  }
}

export function classifyWrites(batch: z.output<typeof drained>, tick?: number, context: Context = {}) {
  const writers = [];
  let excluded = 0;
  for (const { id, write, hit, stack, tick: eventTick, frame } of batch.events) {
    if (!write) continue;
    const tickOffset = tick !== undefined && eventTick !== undefined ? eventTick - tick : undefined;
    const identity = write.object && write.object === batch.slotObject ? 'current'
      : write.object && write.object === context.previous ? 'previous' : undefined;
    // A stack frame cannot override a different object ID. Keep raw events for review.
    if (batch.slotObject !== undefined && !identity) {
      excluded++;
      continue;
    }
    const injections = context.sources ? correlate(stack, context.sources.injections) : [];
    const sourceFrames = context.sources ? stack.flatMap(({ className, method, line }) => {
      const source = context.sources!.files.get(className.split('$')[0]!);
      return source ? [{ className, method, source, line }] : [];
    }) : [];
    const relation = tickOffset !== undefined && tickOffset > 0 ? 'later'
      : identity === 'current' ? 'direct-write'
      : identity === 'previous' ? 'previous-object'
      : sourceFrames.length || injections.some(site => site.relation === 'direct-handler') ? 'stack-match'
      : tickOffset === 0 ? 'same-tick' : 'unattributed';
    writers.push({ id, field: `${write.className}.${write.field}`, object: write.object,
      writer: hit, tick: eventTick, frame, tickOffset, identity, relation, injections, sourceFrames });
  }
  return { writers, excluded };
}

export async function drainWindow(options: TargetOptions, sample: number, tick?: number, context: Context = {}) {
  const batch = drained.parse(await debugJvm(options, { action: 'drain', ...(context.token ? { slotToken: context.token } : {}) }));
  if (context.token && batch.slotObject === undefined) throw new Error('Debugger did not return the sampled slot identity');
  return { target: options.target, sample, drainedAt: new Date().toISOString(), ...batch, ...classifyWrites(batch, tick, context) };
}
