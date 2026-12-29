import type { MemoryStore } from './adapters.js';
import type { Grant } from './grant.js';
import type { Memory } from './model.js';

/**
 * The full memory: a cold one with the words, vector and tier of its cold copy (the main row has
 * no vector). Everything else is the main row's, which can have changed since the memory went cold.
 */
export async function fullMemory(store: MemoryStore, grant: Grant, m: Memory): Promise<Memory> {
  const copy = m.tier === 'cold' ? await store.coldGet(grant, m.id) : null;
  if (copy === null) return m;
  const { tier, text, stub, entities, embedding } = copy;
  return { ...m, tier, text, stub, entities, ...(embedding !== undefined && { embedding }) };
}
