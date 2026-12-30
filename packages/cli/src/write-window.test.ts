import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { classifyWrites, PendingWrites, writerSources } from './write-window.js';

it('relinks a decoded object once when it enters the slot in a later frame', () => {
  const pending = new PendingWrites();
  const batch = { events: [event('1', '43')], slotObject: '41', overflow: false };
  expect(pending.match(1, batch, 4, {})).toEqual([]);
  const next = { ...batch, slotObject: '43', events: [] };
  expect(pending.match(2, next, 7, {})).toMatchObject([{ id: '1', drainedSample: 1, tickOffset: -3 }]);
  expect(pending.match(3, next, 8, {})).toEqual([]);
});

function event(id: string, object: string | undefined, tick = 4, method = 'setCount') {
  const hit = { className: 'net.minecraft.class_1799', line: 22, method, thread: 'client', reason: 'watch' };
  return { id, hit, tick, write: { className: hit.className, field: 'count', before: '1', after: '2', object }, stack: [hit] };
}

it('does not promote a same-tick write to another stack or an unscoped static write', () => {
  const batch = { overflow: false, slotObject: '20', events: [event('1', '20'), event('2', '21'),
    event('3', '19'), event('4', undefined), event('5', '20', 5)] };
  const result = classifyWrites(batch, 4, { previous: '19' });
  expect(result.excluded).toBe(2);
  expect(result.writers.map(w => [w.id, w.relation])).toEqual([
    ['1', 'direct-write'], ['3', 'previous-object'], ['5', 'later']
  ]);
  expect(classifyWrites({ ...batch, slotObject: null }, 4).writers).toEqual([]);
  expect(batch.events).toHaveLength(5);
});

it('distinguishes an injected constructor handler, ordinary source frames and timing-only evidence', async () => {
  const sources = await writerSources(fileURLToPath(new URL('../../../.github/fixtures/slot-writer/', import.meta.url)));
  const fromMod = event('4', '6');
  fromMod.stack.push({ ...fromMod.hit, className: 'dev.mchd.fixture.CountMixin$Nested' });
  const result = classifyWrites({ overflow: false, events: [
    event('1', '1', 4, 'handler$test$changeTestCount'), event('2', '2', 4, '<init>'), event('3', '1', 2), fromMod
  ] }, 4, { sources });
  expect(result.writers.map(w => w.relation)).toEqual(['stack-match', 'same-tick', 'unattributed', 'stack-match']);
  expect(result.writers[0]?.injections[0]).toMatchObject({ method: '<init>', relation: 'direct-handler' });
  expect(result.writers[1]?.injections[0]?.relation).toBe('possible-method-overlap');
  expect(result.writers[3]?.sourceFrames[0]?.source).toMatch(/CountMixin.java$/);
});
