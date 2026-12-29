/**
 * What a forget does to the dates around the forgotten memory (CON-212), in the SQLite store. A day
 * that only the forgotten text stated is looked for in every table (the event times' own table
 * holds it as milliseconds), in the bytes of the database file, and in the cold files.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import type { MemoryStore } from '@oortmem/core';
import { forgetDatesConformance, makeMemory, TG } from '@oortmem/core/store-conformance';
import * as sqliteVec from 'sqlite-vec';
import { createColdCodec, openSqliteStore } from './index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-forget-dates-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const dirs = new WeakMap<MemoryStore, string>();
async function make(): Promise<MemoryStore> {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const store = await openSqliteStore({
    path: path.join(dir, 'oort.sqlite'),
    coldDir: path.join(dir, 'cold'),
    dimension: 4,
    log: () => {},
  });
  dirs.set(store, dir);
  return store;
}

const [FIRST, LAST] = [Date.UTC(2020, 0), Date.UTC(2040, 0)];
/** A stored value as text; a time in milliseconds as its ISO date. */
const shown = (v: unknown): string =>
  typeof v === 'number' && v > FIRST && v < LAST ? new Date(v).toISOString() : String(v);

/** Every row of every table of a store, one line each. */
function rows(store: MemoryStore): string[] {
  const db = new Database(path.join(dirs.get(store)!, 'oort.sqlite'), { readonly: true });
  sqliteVec.load(db);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
  const out = tables.flatMap((name) =>
    db
      .prepare(`SELECT * FROM "${String(name)}"`)
      .raw()
      .all()
      .map((row) => `${String(name)}: ${(row as unknown[]).map(shown).join(' | ')}`),
  );
  db.close();
  return out;
}

/** Every cold copy on disk, read from its compressed file, also one no row names any more. */
function coldCopies(store: MemoryStore): string[] {
  const dir = path.join(dirs.get(store)!, 'cold');
  return fs
    .readdirSync(dir)
    .filter((name) => name.includes('.zst'))
    .map((name) => JSON.stringify(createColdCodec().decode(fs.readFileSync(path.join(dir, name)))));
}

/** The bytes of the database and its log. */
const bytes = (store: MemoryStore): string[] =>
  fs
    .readdirSync(dirs.get(store)!, { withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'latin1'));

const raw = (store: MemoryStore): string =>
  [...rows(store), ...coldCopies(store), ...bytes(store)].join('\n');

forgetDatesConformance('sqlite', make, { chains: 200, raw });

describe('forget dates: sqlite, what the search sees', () => {
  it('forget-dates.a-day-kept-as-milliseconds-is-found', async () => {
    const store = await make();
    const occurred = [
      {
        from: '2026-10-05T00:00:00.000Z',
        to: '2026-10-06T00:00:00.000Z',
        precision: 'day' as const,
        source: 'explicit' as const,
      },
    ];
    await store.upsert(TG, makeMemory({ id: 'a', text: 'The deploy is done.', occurred }));
    const found = rows(store).filter((r) => r.startsWith('memory_occurred:'));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('2026-10-05');
    await store.close();
  });

  it('forget-dates.a-day-in-a-cold-copy-is-found', async () => {
    const store = await make();
    const m = makeMemory({ id: 'a', text: 'The deploy was on 2026-10-05.' });
    await store.upsert(TG, m);
    expect(coldCopies(store)).toEqual([]);
    await store.coldPut(TG, m);
    expect(coldCopies(store).join()).toContain('2026-10-05');
    await store.forget(TG, 'a');
    expect(raw(store)).not.toContain('2026-10-05');
    await store.close();
  });
});
