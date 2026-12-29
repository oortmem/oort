/**
 * A fact that only confirms a memory stays current in the SQLite store when another fact of its
 * turn, or another process, ends that memory. Core's `observe-confirmed.test.ts` covers the rule.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  localScope,
  observe,
  resolveConfig,
  type MemoryStore,
  type ReconcileAction,
} from '@oortmem/core';
import { TG } from '@oortmem/core/store-conformance';
import { openSqliteStore } from './index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-store-confirmed-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const config = resolveConfig(root, { OORT_HOME: root }, { projectConfig: false });

const MEMORY = 'CI runs on Node 20 and takes 12 minutes.';
const TIME = 'CI takes 12 minutes.';
const NODE = 'CI runs on Node 22 since this week.';
type Fact = [text: string, action: ReconcileAction];

async function setup() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const open = () =>
    openSqliteStore({
      path: path.join(dir, 'oort.sqlite'),
      coldDir: path.join(dir, 'cold'),
      dimension: 8,
    });
  const store = await open();
  let clock = Date.UTC(2026, 10, 5, 10);
  /** One turn, split into `facts`; each is asked about the first memory found. */
  const save = async (facts: Fact[], into: MemoryStore = store) => {
    clock += 86_400_000;
    const now = new Date(clock);
    return observe(
      {
        userText: facts.map(([t]) => t).join(' '),
        assistantText: '',
        toolSummaries: [],
        at: now.toISOString(),
      },
      localScope(),
      {
        store: into,
        config,
        now,
        embed: { dimension: 8, embed: async (xs) => xs.map(() => new Int8Array(8).fill(40)) },
        decide: {
          gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
          reconcile: async (o, candidates) => {
            const [, action] = facts.find(([t]) => t === o.userText) as Fact;
            const answer = { probability: 0.9, decisions: [] };
            if (candidates.length === 0) return [{ ...answer, candidateId: null, action: 'ADD' }];
            // What replaced the memory is about something else than the confirmed fact.
            return candidates.map((c, i) => ({
              ...answer,
              candidateId: c.id,
              action: i > 0 || c.text === NODE ? 'NOOP' : action,
            }));
          },
        },
        write: {
          write: () => Promise.reject(new Error('the turn is split')),
          writeMany: async () =>
            facts.map(([text]) => ({ text, stub: text, entities: [], type: 'semantic' })),
        },
      },
    );
  };
  const live = async () =>
    (await store.list(TG))
      .filter((m) => m.expiredAt === null)
      .map((m) => m.text)
      .sort();
  // Nothing is stored yet, so the turn is a memory of its own.
  const { memoryId } = await save([[MEMORY, 'ADD']]);
  return { store, open, save, live, id: memoryId as string };
}

describe('sqlite: a fact that only confirms a memory', () => {
  const confirm: Fact = [TIME, 'REINFORCE'];
  it.each([
    ['SUPERSEDE', 'first'],
    ['SUPERSEDE', 'last'],
    ['CORRECT', 'first'],
    ['CORRECT', 'last'],
  ] as const)(
    'confirmed.stays-current-when-its-turn-ends-the-memory (%s, confirmed %s)',
    async (action, place) => {
      const w = await setup();
      const change: Fact = [NODE, action];
      await w.save(place === 'first' ? [confirm, change] : [change, confirm]);
      expect(await w.live()).toEqual([NODE, TIME]);
      const ended = (await w.store.get(TG, w.id))!;
      expect(ended.expiredAt).not.toBeNull();
      expect([ended.lastConfirmedAt, ended.accessLog.count]).toEqual([null, 0]);
      await w.store.close();
    },
  );

  it('confirmed.stays-current-when-another-process-ends-the-memory-right-before', async () => {
    const w = await setup();
    const other = await w.open();
    let landed = false;
    const land = async () => {
      if (landed) return;
      landed = true;
      await w.save([[NODE, 'SUPERSEDE']], other);
    };
    const racing: MemoryStore = {
      ...w.store,
      upsertAllIfUnchanged: async (...a) => {
        await land();
        return w.store.upsertAllIfUnchanged!(...a);
      },
      upsertManyIfUnchanged: async (...a) => {
        await land();
        return w.store.upsertManyIfUnchanged!(...a);
      },
    };
    const r = await w.save([confirm], racing);
    expect(landed).toBe(true);
    expect(r.outcome).toBe('added');
    expect(await w.live()).toEqual([NODE, TIME]);
    expect((await w.store.get(TG, w.id))!.lastConfirmedAt).toBeNull();
    await other.close();
    await w.store.close();
  });
});
