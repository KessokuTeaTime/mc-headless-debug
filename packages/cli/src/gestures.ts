import { z } from 'zod';
import { ACTION_METHOD } from './ownership.js';
import type { TimelineRecord } from './timeline.js';

export const operations = ['left', 'right', 'shift', 'swap', 'drag', 'drag-right', 'collect', 'drop', 'drop-stack'] as const;
export const gesture = z.strictObject({
  operation: z.enum(operations),
  slots: z.array(z.int().min(0).max(89)).min(1).max(90),
  hotbar: z.int().min(0).max(8).optional()
}).refine(({ operation, slots }) => (operation.startsWith('drag') || slots.length === 1) && new Set(slots).size === slots.length,
  'Choose a single slot or an ordered list of distinct drag slots')
  .refine(({ operation, hotbar }) => (operation === 'swap') === (hotbar !== undefined), 'Only swap requires a hotbar index (0–8)');

export const recordedGesture = z.strictObject({
  id: z.uuid(), target: z.string(), startedAt: z.iso.datetime(), recordedAt: z.iso.datetime(), params: gesture
});

// Do not save arbitrary action parameters (chat, commands, tokens) in the watch.
// Refuse reduction rather than silently dropping part of a player's input.
export function gestureHistory(streams: TimelineRecord[][], baseline: string) {
  const gestures = [];
  for (const stream of streams) {
    if (!stream.some(row => row.recordedAt <= baseline)) return { incomplete: 'Missing baseline in client timeline' };
    for (const row of stream) {
      if (row.recordedAt <= baseline || !ACTION_METHOD.test(row.method)) continue;
      if (row.method !== 'gui.slot' || row.status !== 'ok') return { incomplete: `Unsupported or failed input: ${row.method}` };
      const { id, target, startedAt, recordedAt, params } = row;
      const action = recordedGesture.safeParse({ id, target, startedAt, recordedAt, params });
      if (!action.success) return { incomplete: 'Invalid or truncated slot operation' };
      gestures.push(action.data);
    }
  }
  gestures.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return { gestures };
}
