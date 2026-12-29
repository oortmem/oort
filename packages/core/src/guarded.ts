import type { MemoryStore } from './adapters.js';
import { GrantError, grantWrites, type Grant } from './grant.js';
import type { Memory } from './model.js';

/** How often a change is made again when another write lands before it. */
const TRIES = 4;

/** Writes each `next` whose memory is still as it was read (`was`); returns the ids skipped. */
export async function writeUnchanged(
  store: MemoryStore,
  grant: Grant,
  writes: { next: Memory; was: Memory }[],
): Promise<string[]> {
  if (store.upsertManyIfUnchanged !== undefined) {
    return (await store.upsertManyIfUnchanged(grant, writes)).skipped;
  }
  // A store without the guarded write: compare just before writing (a narrow window).
  const fresh = await Promise.all(writes.map((x) => store.get(grant, x.was.id)));
  const ok = writes.filter((x, i) => fresh[i]?.updatedAt === x.was.updatedAt);
  if (ok.length > 0) {
    await store.upsertMany(
      grant,
      ok.map((x) => x.next),
    );
  }
  return writes.filter((x) => !ok.includes(x)).map((x) => x.was.id);
}

/**
 * Writes all of `next` in one write, only while every memory in `was` is still as it was read:
 * false, with nothing written, when another write changed or removed one. A memory the grant may
 * not write is refused first, so it never passes for one that changed.
 */
export async function writeAllUnchanged(
  store: MemoryStore,
  grant: Grant,
  next: Memory[],
  was: Memory[],
): Promise<boolean> {
  if (!next.every((m) => grantWrites(grant, m))) throw new GrantError();
  if (store.upsertAllIfUnchanged !== undefined) return store.upsertAllIfUnchanged(grant, next, was);
  const [[m, more], [w]] = [next, was];
  if (store.upsertManyIfUnchanged !== undefined && more === undefined && m?.id === w?.id) {
    // One memory, changed in place: the check the store has is enough.
    if (m === undefined || w === undefined) return true;
    return (await store.upsertManyIfUnchanged(grant, [{ next: m, was: w }])).skipped.length === 0;
  }
  // Compared just before writing (a narrow window).
  const fresh = await Promise.all(was.map((x) => store.get(grant, x.id)));
  const same = was.every(
    (x, i) => fresh[i]?.updatedAt === x.updatedAt && fresh[i]?.tier === x.tier,
  );
  if (same) await store.upsertMany(grant, next);
  return same;
}

/**
 * Changes memory `id` as it is now, so what another write put there stays: `change` gets the
 * memory and the time of the change, and returns the same memory when there is nothing to do. A
 * write that lands in between makes it start again. False when the memory kept changing, or is not
 * the grant's to write; true when it is changed, needs no change, or is gone.
 */
export async function changeMemory(
  store: MemoryStore,
  grant: Grant,
  id: string,
  iso: string,
  change: (m: Memory, iso: string) => Memory | Promise<Memory>,
): Promise<boolean> {
  for (let i = 0; i < TRIES; i++) {
    const was = await store.get(grant, id);
    if (was === null) return true;
    // After the write it follows, so one computed from that is refused in turn.
    const at = Math.max(Date.parse(iso), Date.parse(was.updatedAt) + 1);
    const next = await change(was, new Date(at).toISOString());
    if (next === was) return true;
    if (!grantWrites(grant, was)) return false;
    if ((await writeUnchanged(store, grant, [{ next, was }])).length === 0) return true;
  }
  return false;
}
