/**
 * A fact that has changed many times (CON-233) in the SQLite store, with its own vector and text
 * search: every turn about the fact meets its current memory, so one stays current. Core's
 * `observe-chain.test.ts` covers the rules themselves.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  consolidateGrant,
  localScope,
  observe,
  resolveConfig,
  tokenizeLexical,
  type Memory,
} from '@oortmem/core';
import { makeMemory, TG } from '@oortmem/core/store-conformance';
import { openSqliteStore } from './index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-store-chain-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const config = resolveConfig(root, { OORT_HOME: root }, { projectConfig: false });

const DIMENSION = 64;
/** Any two texts are near each other, and nearer the more words they share. */
function embedding(text: string): Int8Array {
  const v = new Int8Array(DIMENSION).fill(20);
  for (const t of tokenizeLexical(text)) {
    let h = 7;
    for (const c of t) h = (h * 31 + c.codePointAt(0)!) % 65_521;
    v[h % DIMENSION] = Math.min(120, v[h % DIMENSION]! + 40);
  }
  return v;
}
const day = (n: number): string => new Date(Date.UTC(2026, 2, 1 + n, 10)).toISOString();
/** The two ways the versions of one fact are worded, by turns. */
const worded = (n: number): string =>
  n % 2 === 0
    ? `The billing API runs version 4.${n} in production`
    : `The billing API went live as release 4.${n}`;
const isBilling = (m: Memory) => m.text.includes('billing');

/** A store beside other facts; `say` saves one turn that changes the fact, whatever its vector. */
async function history(embed: (text: string) => Int8Array = embedding) {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const store = await openSqliteStore({
    path: path.join(dir, 'oort.sqlite'),
    coldDir: path.join(dir, 'cold'),
    dimension: DIMENSION,
  });
  for (let i = 0; i < 8; i++) {
    const text = `Team ${i} reviews pull requests on Mondays`;
    await store.upsert(TG, makeMemory({ id: `other-${i}`, text, embedding: embedding(text) }));
  }
  let clock = Date.UTC(2026, 10, 1);
  const say = async (text: string, at: string) => {
    clock += 1_000;
    return observe({ userText: text, assistantText: '', toolSummaries: [], at }, localScope(), {
      store,
      config,
      now: new Date(clock),
      embed: { dimension: DIMENSION, embed: async (texts) => texts.map(embed) },
      decide: {
        gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
        reconcile: async (_o, candidates) => {
          const id = candidates.find(isBilling)?.id ?? null;
          const action = id === null ? 'ADD' : 'SUPERSEDE';
          return [{ candidateId: id, action, probability: 0.9, decisions: [] }];
        },
      },
      write: { write: async () => ({ text, stub: text, entities: [], type: 'semantic' }) },
    });
  };
  const versions = async () => (await store.list(TG, { validOnly: false })).filter(isBilling);
  const current = async () =>
    (await versions()).filter((m) => m.expiredAt === null).map((m) => m.text);
  const consolidate = () => consolidateGrant(TG, { store, config, now: new Date(clock) });
  return { store, say, versions, current, consolidate };
}

describe('sqlite: a fact that has changed many times (CON-233)', () => {
  it('chain.thirty-changes-in-the-order-they-were-said-leave-one-current', async () => {
    const t = await history();
    for (let n = 0; n <= 30; n++) {
      await t.say(worded(n), day(n));
      expect([n, await t.current()]).toEqual([n, [worded(n)]]);
    }
    expect(await t.versions()).toHaveLength(31);
    await t.store.close();
  });

  it('chain.thirty-older-changes-saved-late-leave-the-newest-current', async () => {
    const t = await history();
    const newest = 'The billing API moved to version 5.0';
    await t.say(newest, day(40));
    for (let n = 1; n <= 30; n++) {
      await t.say(worded(2 * n), day(n));
      expect([n, await t.current()]).toEqual([n, [newest]]);
    }
    expect(await t.versions()).toHaveLength(31);
    await t.store.close();
  });

  it('chain.older-changes-with-one-vector-between-them-leave-the-newest-current', async () => {
    const t = await history(() => new Int8Array(DIMENSION).fill(50));
    const newest = 'The billing API moved to version 5.0';
    await t.say(newest, day(140));
    for (let n = 1; n <= 120; n++) await t.say(worded(2 * n), day(n));
    expect(await t.current()).toEqual([newest]);
    expect(await t.versions()).toHaveLength(121);
    await t.store.close();
  });

  it('chain.versions-moved-to-cold-storage-still-lead-to-the-current-one', async () => {
    const t = await history();
    const newest = 'The billing API moved to version 5.0';
    await t.say(newest, day(40));
    for (let n = 1; n <= 30; n++) {
      await t.say(worded(2 * n), day(n));
      if (n % 7 === 0) await t.consolidate();
    }
    expect((await t.versions()).filter((m) => m.tier === 'cold').length).toBeGreaterThan(20);
    expect(await t.current()).toEqual([newest]);
    await t.store.close();
  });
});
