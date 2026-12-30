type Slot = { index: number; item: string; count: number; components?: Record<string, string> };
type Delta = { index: number; count: number };
type Group = { item: string; components?: Record<string, string>; sources: Delta[]; destinations: Delta[]; net: number };

// These are snapshot differences, not transactions. A split or merge can have
// several valid explanations; report endpoints, not invented pairwise moves.
export function slotFlow(before: Iterable<Slot>, after: Iterable<Slot>) {
  const groups = new Map<string, Group>();
  const totals = new Map<string, number>();
  const previous = new Map<number, Slot>();
  function add(slot: Slot, delta: number) {
    if (!delta || slot.item === 'minecraft:air') return;
    const { item, index, components } = slot;
    const key = components ? JSON.stringify([item, Object.keys(components).sort().map(k => [k, components[k]])]) : item;
    let group = groups.get(key);
    if (!group) {
      group = { item, ...(components && { components }), sources: [], destinations: [], net: 0 };
      groups.set(key, group);
    }
    (delta < 0 ? group.sources : group.destinations).push({ index, count: Math.abs(delta) });
    group.net += delta;
    totals.set(item, (totals.get(item) ?? 0) + delta);
  }
  for (const slot of before) previous.set(slot.index, slot);
  for (const slot of after) {
    const old = previous.get(slot.index);
    if (old) previous.delete(slot.index);
    if (old && old.item === slot.item && sameComponents(old.components, slot.components)) {
      add(slot, slot.count - old.count);
    } else {
      if (old) add(old, -old.count);
      add(slot, slot.count);
    }
  }
  for (const old of previous.values()) add(old, -old.count);
  const changes = [...groups.values()];
  return { conserved: changes.every(group => group.net === 0), itemNet: Object.fromEntries(totals), changes };
}

function sameComponents(a?: Slot['components'], b?: Slot['components']) {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}
