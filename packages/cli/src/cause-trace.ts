import { join } from 'node:path';
import type { ScenarioCallStep } from '@mc-headless-debug/protocol';
import { z } from 'zod';
import { correlate, type planCause } from './cause-plan.js';
import { debugJvm } from './debug.js';
import { observe } from './interaction.js';
import { inquiry } from './inquiry-budget.js';
import type { Trace } from './investigation-trace.js';
import { writeJson } from './sessions.js';
import type { TargetOptions } from './target.js';

type Plan = Awaited<ReturnType<typeof planCause>>;
const location = z.object({
  className: z.string(),
  method: z.string(),
  line: z.int(),
  source: z.string().optional(),
});
const event = z.object({
  id: z.string(),
  hit: location.extend({ reason: z.string(), thread: z.string() }),
  write: z
    .object({
      className: z.string(),
      field: z.string(),
      before: z.string(),
      after: z.string(),
      object: z.string().optional(),
    })
    .optional(),
  stack: z.array(location),
  tick: z.int().optional(),
  frame: z.int().optional(),
  renderedMs: z.number().optional(),
});
const drained = z.object({ events: z.array(event), overflow: z.boolean() });
const breakpoint = z.object({ id: z.string(), bound: z.boolean(), error: z.string().optional() });
const debuggerState = z.object({ paused: z.boolean(), breakpoints: z.array(breakpoint) });
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function traceWrites(
  options: TargetOptions,
  plan: Plan,
  directory: string,
  actions: { step: number; input: ScenarioCallStep }[],
  run: (observer: {
    before(step: number): Promise<void>;
    after(row: Trace['records'][number], state: Record<string, Trace['expected']>): Promise<void>;
  }) => Promise<Trace>,
) {
  const current = debuggerState.parse(await debugJvm(options, { action: 'status' }));
  if (current.paused || current.breakpoints.length)
    throw new Error('Causal tracing requires a fresh debugger');
  const bindings: { request: Plan['breakpoints'][number]; id?: string; bound: boolean; error?: string }[] =
    [];
  const chain: Record<string, unknown>[] = [];
  const guards: Record<string, Trace['expected']>[] = [];
  const eventsFile = join(directory, 'events.json');
  const gaps: z.output<typeof event>[] = [];
  let overflow = false,
    writes = 0,
    directWrites = 0;
  const drain = async () => {
    const batch = drained.parse(await debugJvm(options, { action: 'drain' }));
    inquiry()?.take('events',batch.events.length);
    overflow ||= batch.overflow;
    return batch.events;
  };
  try {
    for (const request of plan.breakpoints) {
      const { action, className, method, field } = request;
      try {
        const state = debuggerState.parse(
          await debugJvm(options, {
            action,
            className,
            ...(field ? { field } : {}),
            ...(method ? { method } : {}),
            trace: true,
          }),
        );
        const installed = state.breakpoints.at(-1);
        if (!installed) throw new Error('No breakpoint returned');
        bindings.push({ request, id: installed.id, bound: installed.bound });
      } catch (error) {
        bindings.push({ request, bound: false, error: reason(error) });
      }
    }
    const trace = await run({
      async before() {
        // Don't assign idle writes to the following input.
        gaps.push(...(await drain()));
      },
      async after(row, state) {
        guards.push(state);
        const hits = await drain();
        if (!row.step) gaps.push(...hits);
        const events = row.step
          ? hits.map((hit) => {
              const injections = correlate(hit.stack, plan.injections);
              if (hit.write) {
                writes++;
                if (injections.some((site) => site.relation === 'direct-handler')) directWrites++;
              }
              return { ...hit, injections };
            })
          : [];
        const input = actions[row.step - 1]?.input;
        const observation = await observe({ ...options, screenshot: true });
        chain.push({
          step: row.step,
          call: row.call,
          params: input?.with,
          events,
          observed: { tick: row.tick, frame: row.frame, value: row.probe, changes: row.changes },
          image: {
            file: observation.screenshot,
            tick: observation.lifecycle.tick,
            frame: observation.lifecycle.frame,
          },
          manifest: row.manifest,
        });
      },
    });
    const final = debuggerState.parse(await debugJvm(options, { action: 'status' }));
    for (const binding of bindings) {
      const live = final.breakpoints.find((b) => b.id === binding.id);
      if (live) {
        binding.bound = live.bound;
        if (live.error) binding.error = live.error;
      }
    }
    gaps.push(...(await drain()));
    return { trace, states: guards, eventsFile, bindings, overflow, writes, directWrites };
  } finally {
    try {
      for (const { id } of bindings) if (id) await debugJvm(options, { action: 'clear', id });
    } finally {
      await writeJson(eventsFile, { schemaVersion: 1, bindings, overflow, chain, unattributed: gaps });
    }
  }
}
