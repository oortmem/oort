/**
 * Turns saved after a newer one (CON-229) in the SQLite store: older changes saved in order do not
 * overlap, a forget leaves none of the newer memory's words behind it, and what another process
 * writes meanwhile is kept, also by a save in order (CON-231). A change moved before it begins is
 * closed where it would have started, and is found at no time. Core's `observe-late.test.ts` and
 * `observe-meanwhile.test.ts` cover the rules themselves.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  forgetMemory,
  localScope,
  observe,
  recall,
  resolveConfig,
  type Memory,
  type MemoryStore,
  type RecallQuery,
  type ReconcileAction,
} from '@oortmem/core';
import { TG } from '@oortmem/core/store-conformance';
import { openSqliteStore } from './index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-store-late-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const config = resolveConfig(root, { OORT_HOME: root }, { projectConfig: false });

const DIMENSION = 128;
/**
 * A direction of its own for each port, all nearer to the memory about TLS than to each other: the
 * write path looks at the ten nearest memories, ended ones included, and must find the live one.
 */
const around = (text: string): Int8Array => {
  const port = text.includes('TLS') ? -1 : Number(/\d+/.exec(text)?.[0] ?? -1) % DIMENSION;
  return Int8Array.from({ length: DIMENSION }, (_, i) => (i === port ? 127 : 40));
};
/** 1 March 2026 plus `n` days, at 10:00 UTC. */
const day = (n: number): string => new Date(Date.UTC(2026, 2, 1 + n, 10)).toISOString();

async function setup() {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const open = () =>
    openSqliteStore({
      path: path.join(dir, 'oort.sqlite'),
      coldDir: path.join(dir, 'cold'),
      dimension: DIMENSION,
    });
  const store = await open();
  let clock = Date.UTC(2026, 10, 1);
  const embed = { dimension: DIMENSION, embed: async (texts: string[]) => texts.map(around) };
  /**
   * Saves one turn about the live memory, at `saved` or a second after the last; the writer repeats
   * the memory it is given, if any.
   */
  const say = async (
    text: string,
    at: string,
    action: ReconcileAction,
    into = store,
    saved?: string,
  ) => {
    clock = saved === undefined ? clock + 1_000 : Date.parse(saved);
    return observe({ userText: text, assistantText: '', toolSummaries: [], at }, localScope(), {
      store: into,
      config,
      now: new Date(clock),
      embed,
      decide: {
        gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
        reconcile: async (_o, [c]) => [
          {
            candidateId: c?.id ?? null,
            action: c === undefined ? 'ADD' : action,
            probability: 0.9,
            decisions: [],
          },
        ],
      },
      write: {
        write: async (_o, _action, prior) => ({
          text:
            prior === undefined || action === 'REFINE'
              ? `noted: ${text}`
              : `noted: ${text}, not ${prior.text}`,
          stub: text,
          entities: [],
          type: 'semantic',
        }),
      },
    });
  };
  return { store, open, say };
}

describe('sqlite: a change that is moved before it begins', () => {
  it('plan.a-change-moved-before-it-began-holds-at-no-time', async () => {
    const { store, say } = await setup();
    const on = (d: number): string => `2026-11-0${d}T10:00:00.000Z`;
    const tell = (text: string, d: number, action: ReconcileAction) =>
      say(text, on(d), action, store, on(d));
    const a = (await tell('auth on port 3000', 4, 'ADD')).memoryId;
    const change = 'from 2026-12-01 until 2026-12-31 auth is on port 4000';
    const b = (await tell(change, 5, 'SUPERSEDE')).memoryId;
    const scope = {
      orgId: 'local',
      customerId: 'self',
      agentId: 'claude-code',
      projectIds: [null],
    };
    const found = async (mode: Partial<RecallQuery>, d: number) => {
      const deps = { store, config, now: new Date(on(d)) };
      const r = await recall({ text: 'auth port', scope, ...mode }, deps);
      return r.memories.map((m) => m.id).sort();
    };
    const asOf = (at: string, d: number) => found({ mode: 'as-of', asOf: at }, d);
    const knownAt = (at: string, d: number) => found({ mode: 'known-at', knownAt: at }, d);
    const december = '2026-12-05T10:00:00.000Z';
    expect(await asOf(december, 5)).toEqual([b]);

    const moved = 'from 2026-12-10 until 2026-12-31 auth is on port 4000';
    const c = (await tell(moved, 6, 'SUPERSEDE')).memoryId;
    expect(await store.get(TG, b!)).toMatchObject({
      validFrom: '2026-12-01T00:00:00.000Z',
      validTo: '2026-12-01T00:00:00.000Z',
      expiredAt: on(6),
      supersededBy: c,
    });
    for (const at of ['2026-12-01T00:00:00.000Z', december, '2026-12-20T10:00:00.000Z']) {
      expect([at, await asOf(at, 7)]).toEqual([at, [c]]);
    }
    // Before it was moved, only the port of today held; it was not known that it would move.
    const before = '2026-11-05T12:00:00.000Z';
    expect([await asOf(before, 7), await knownAt(before, 7)]).toEqual([[a], [a]]);
    expect(await knownAt('2026-11-06T12:00:00.000Z', 7)).toEqual([a, c].sort());
    await store.close();
  });
});

const lateTexts = (m: Memory | null) =>
  m?.source.decisions.filter((d) => d.question === 'late-text').map((d) => d.answer);

describe('sqlite: turns saved after a newer one (CON-229)', () => {
  it('late.older-changes-saved-in-order-do-not-overlap', async () => {
    const { store, say } = await setup();
    const head = await say('auth on port 3000', day(1), 'ADD');
    await say('auth on port 3000 over TLS', day(130), 'REFINE');
    for (let i = 0; i < 120; i++) await say(`auth on port ${4000 + i}`, day(3 + i), 'SUPERSEDE');
    const history = (await store.list(TG, { validOnly: false })).filter(
      (m) => m.id !== head.memoryId,
    );
    expect(history).toHaveLength(120);
    for (let i = 3; i < 130; i++) {
      const at = Date.parse(day(i)) + 1;
      const held = history.filter(
        (m) => Date.parse(m.validFrom) <= at && at < Date.parse(m.validTo!),
      );
      expect([i, held.map((m) => m.stub)]).toEqual([
        i,
        [`auth on port ${4000 + Math.min(i - 3, 119)}`],
      ]);
    }
    await store.close();
  });

  it('late.forgetting-the-newer-memory-leaves-none-of-its-words', async () => {
    const { store, say } = await setup();
    await say('auth on port 3000', day(1), 'ADD');
    const head = await say('auth on port 8080 over TLS', day(9), 'REFINE');
    await say('auth on port 5000', day(3), 'SUPERSEDE');
    // From before the memory starts.
    await say('auth on port 6000', day(0), 'SUPERSEDE');
    const r = await forgetMemory({ store }, TG, head.memoryId!);
    expect(r).toEqual({ forgotten: head.memoryId, rewritten: [], notRewritten: [] });
    const left = await store.list(TG, { validOnly: false });
    expect(left.map((m) => m.text).sort()).toEqual([
      'noted: auth on port 5000',
      'noted: auth on port 6000',
    ]);
    await store.close();
  });

  it('late.what-another-process-writes-meanwhile-is-kept', async () => {
    const { store, open, say } = await setup();
    const { memoryId } = await say('auth on port 4000', day(5), 'ADD');
    const id = memoryId!;
    const other = await open();
    let n = 0;
    const land = async () => {
      if (n++ > 0) return;
      const m = (await other.get(TG, id))!;
      await other.upsert(TG, { ...m, text: 'auth on port 5000', updatedAt: day(300) });
    };
    const racing: MemoryStore = {
      ...store,
      upsert: async (grant, m) => {
        await land();
        return store.upsert(grant, m);
      },
      upsertManyIfUnchanged: async (grant, writes) => {
        await land();
        return store.upsertManyIfUnchanged!(grant, writes);
      },
    };
    await say('auth on port 3000', day(2), 'REFINE', racing);
    const now = await store.get(TG, id);
    expect(now?.text).toBe('auth on port 5000');
    expect(lateTexts(now)).toEqual(['noted: auth on port 3000']);
    await other.close();
    await store.close();
  });
});

describe('sqlite: another process writes while a save is about to (CON-231)', () => {
  it.each(['REFINE', 'SUPERSEDE', 'CORRECT'] as const)(
    'meanwhile.a-forget-by-another-process-holds (%s)',
    async (action) => {
      const { store, open, say } = await setup();
      const { memoryId } = await say('auth on port 3000', day(1), 'ADD');
      const other = await open();
      let n = 0;
      const racing: MemoryStore = {
        ...store,
        // After the last read of the save: only the check inside the write can see it.
        upsertAllIfUnchanged: async (grant, ms, was) => {
          if (n++ === 0) await forgetMemory({ store: other }, TG, memoryId!);
          return store.upsertAllIfUnchanged!(grant, ms, was);
        },
      };
      const r = await say('auth on port 4000', day(5), action, racing);
      expect(n).toBe(1);
      expect(r.outcome).toBe('added');
      const left = await store.list(TG, { validOnly: false });
      expect(left.map((m) => m.text)).toEqual(['noted: auth on port 4000']);
      // With the word: a random id can hold the number.
      expect(JSON.stringify(left)).not.toContain('port 3000');
      await other.close();
      await store.close();
    },
  );
});
