type Reservation = { slots: number; group?: string | undefined; reserved: boolean };

/** A warm JVM occupies its slots even while another job in its group is running. */
export async function schedule<T extends Reservation>(
  capacity: number,
  tasks: T[],
  run: (task: T) => Promise<void>,
) {
  const pending = [...tasks];
  const groups = new Set<string>();
  const active = new Map<T, Promise<T>>();
  let used = pending.reduce((sum, task) => sum + (task.reserved ? task.slots : 0), 0);
  if (used > capacity || tasks.some((task) => task.slots > capacity))
    throw new Error('Insufficient lab capacity');
  let peak = used;
  try {
    while (pending.length || active.size) {
      const next = pending.findIndex(
        (task) =>
          (task.reserved || used + task.slots <= capacity) && (!task.group || !groups.has(task.group)),
      );
      if (next === -1) {
        const done = await Promise.race(active.values());
        active.delete(done);
        used -= done.slots;
        if (done.group) groups.delete(done.group);
        continue;
      }
      const task = pending.splice(next, 1)[0]!;
      if (!task.reserved) used += task.slots;
      if (task.group) groups.add(task.group);
      peak = Math.max(peak, used);
      active.set(
        task,
        run(task).then(() => task),
      );
    }
  } finally {
    // A scheduler/storage error must not release the workspace lock over live work.
    await Promise.allSettled(active.values());
  }
  return peak;
}
