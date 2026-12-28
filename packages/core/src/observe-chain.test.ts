/**
 * A fact that has changed many times (CON-233): its earlier versions say almost the same, so they
 * can take every place in the search. A turn about the fact must still meet its current memory.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MemoryStore, ReconcileAction, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { forgetMemory } from './forget.js';
import { createMemoryStore } from './memory-store.js';
import type { Memory } from './model.js';
import { observe } from './observe.js';
import { localScope } from './scope.js';
import { makeMemory, seedCold, TG, vec } from './store-conformance.js';
import { tokenizeLexical } from './tokenize.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-chain-'));
const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
fs.rmSync(home, { recursive: true });

const DAY = 86_400_000;
const at = (day: number): string => new Date(Date.UTC(2026, 2, 1, 10) + day * DAY).toISOString();
/** When the turns are saved: long after every one of them was said, as in an import. */
const SAVED = Date.UTC(2026, 10, 1);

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

/** The two ways the versions of one fact are worded, by turns. */
const worded = (n: number): string =>
  n % 2 === 0
    ? `The billing API runs version 4.${n} in production`
    : `The billing API went live as release 4.${n}`;
const isBilling = (m: Memory) => m.text.toLowerCase().includes('billing');

/** A store beside other facts, and `say`, which saves one turn about the billing API. */
async function history(multi = false) {
  const store = createMemoryStore({ d: config.activation.d });
  for (let i = 0; i < 8; i++) {
    const text = `Team ${i} reviews pull requests on Mondays`;
    await store.upsert(TG, makeMemory({ id: `other-${i}`, text, embedding: embedding(text) }));
  }
  let clock = SAVED;
  /** The decision model finds the fact whenever its current memory is among the candidates. */
  const say = (text: string, day: number, action: ReconcileAction = 'SUPERSEDE') => {
    clock += 1_000;
    const w: WrittenMemory = { text, stub: text, entities: [], type: 'semantic' };
    return observe(
      { userText: text, assistantText: '', toolSummaries: [], at: at(day) },
      localScope(),
      {
        store,
        config,
        now: new Date(clock),
        embed: { dimension: DIMENSION, embed: async (texts) => texts.map(embedding) },
        decide: {
          gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
          reconcile: async (_o, candidates) => {
            const id = candidates.find(isBilling)?.id ?? null;
            return [
              {
                candidateId: id,
                action: id === null ? 'ADD' : action,
                probability: 0.9,
                decisions: [],
              },
            ];
          },
        },
        write: { write: async () => w, ...(multi && { writeMany: async () => [w] }) },
      },
    );
  };
  const versions = async () => (await store.list(TG, { validOnly: false })).filter(isBilling);
  const current = async () =>
    (await versions()).filter((m) => m.expiredAt === null).map((m) => m.text);
  return { store, say, versions, current };
}

describe('observe: a fact that has changed many times (CON-233)', () => {
  it('chain.thirty-changes-in-the-order-they-were-said-leave-one-current', async () => {
    for (const multi of [false, true]) {
      const t = await history(multi);
      for (let n = 0; n <= 30; n++) {
        await t.say(worded(n), n);
        expect([multi, n, await t.current()]).toEqual([multi, n, [worded(n)]]);
      }
      expect(await t.versions()).toHaveLength(31);
    }
  });

  it('chain.thirty-older-changes-saved-late-leave-the-newest-current', async () => {
    const newest = 'The billing API moved to version 5.0';
    const days = Array.from({ length: 30 }, (_, i) => i + 1);
    const shuffled = days.map((d) => ((d * 7) % 31) + 0.5);
    for (const order of [days, days.toReversed(), shuffled]) {
      const t = await history();
      await t.say(newest, 40);
      for (const d of order) {
        await t.say(worded(2 * d), d);
        expect([d, await t.current()]).toEqual([d, [newest]]);
      }
      expect(await t.versions()).toHaveLength(31);
    }
  });

  it('chain.a-turn-from-before-the-fact-ended-does-not-bring-it-back', async () => {
    const t = await history();
    for (let n = 0; n < 24; n += 2) await t.say(worded(n), n);
    const ended = 'We no longer have a billing API';
    await t.say(ended, 30);
    await t.say(worded(26), 26);
    expect(await t.current()).toEqual([ended]);
    // Said after the end, it is news.
    await t.say(worded(28), 31);
    expect(await t.current()).toEqual([worded(28)]);
  });

  it('chain.a-forgotten-version-does-not-cut-the-way-to-the-current-one', async () => {
    const t = await history();
    for (let n = 0; n <= 24; n += 2) await t.say(worded(n), n);
    await t.say('The billing API moved to version 5.0', 30);
    const last = (await t.versions()).find((m) => m.text === worded(24))!;
    await forgetMemory({ store: t.store }, TG, last.id);
    await t.say(worded(26), 31);
    expect(await t.current()).toEqual([worded(26)]);
  });
});

/** The turn every lookup below is about: it shares no word with the memories unless one says so. */
const QUERY = 'gamma port';
/** The `n`th nearest memory to `QUERY`'s vector. */
const near = (n: number): Int8Array => vec(100, n, 0, 0);
const FAR = vec(0, 0, 0, 100);

/** What the decision model is shown for `QUERY`, and the memories read one by one to find it. */
async function lookup(ms: Memory[], cold: Memory[] = []) {
  const real = createMemoryStore({ d: config.activation.d });
  for (const m of ms) await real.upsert(TG, m);
  for (const m of cold) await seedCold(real, m);
  const read: string[] = [];
  const store: MemoryStore = {
    ...real,
    get: async (grant, id) => {
      read.push(id);
      return real.get(grant, id);
    },
  };
  let shown: string[] = [];
  await observe(
    { userText: QUERY, assistantText: '', toolSummaries: [], at: at(0) },
    localScope(),
    {
      store,
      config,
      now: new Date(SAVED),
      embed: { dimension: 4, embed: async (texts) => texts.map(() => near(0)) },
      decide: {
        gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
        reconcile: async (_o, candidates) => {
          shown = candidates.map((m) => m.id);
          return [];
        },
      },
      write: { write: async () => ({ text: '', stub: '', entities: [], type: 'semantic' }) },
    },
  );
  return { shown, read };
}

const ended = (id: string, by: string | null, over: Partial<Memory> = {}): Memory =>
  makeMemory({
    id,
    validFrom: at(0),
    validTo: at(1),
    expiredAt: at(1),
    endReason: 'superseded',
    supersededBy: by,
    ...over,
  });
const live = (id: string, over: Partial<Memory> = {}): Memory =>
  makeMemory({ id, validFrom: at(0), ...over });
/** `v1` to `vn`, each replaced by the next and `vn` by `head`; the `matching` oldest match. */
const versions = (n: number, matching = 10): Memory[] =>
  Array.from({ length: n }, (_, i) =>
    ended(`v${i + 1}`, i + 1 === n ? 'head' : `v${i + 2}`, {
      validFrom: at(i),
      embedding: i < matching ? near(i + 1) : FAR,
    }),
  );
const FARTHER = vec(0, 0, 1, 100);

describe('observe: the memories a replaced one leads to (CON-233)', () => {
  it('chain.live-matches-keep-their-places-and-the-nearest-ended-one-comes-next', async () => {
    const { shown, read } = await lookup([
      // The nearest, and the oldest: what it leads to still comes before what a newer one does.
      ended('a', 'head-a', { embedding: near(1), validFrom: at(-9) }),
      live('l1', { embedding: near(2) }),
      ended('b', 'head-b', { embedding: near(3) }),
      ended('b-too', 'head-b', { embedding: near(4) }),
      live('l2', { embedding: near(5) }),
      live('l3', { embedding: near(6) }),
      ended('c', 'head-c', { embedding: near(7) }),
      live('l4', { embedding: near(8) }),
      live('l5', { embedding: near(9) }),
      // Farther than the fifth live match: not looked at.
      ended('d', 'head-d', { embedding: near(10) }),
      ...['a', 'b', 'c', 'd'].map((x) => live(`head-${x}`, { embedding: FAR })),
    ]);
    // Seven in all: one request to the decision model holds no more.
    expect(shown).toEqual(['l1', 'l2', 'l3', 'l4', 'l5', 'head-a', 'head-b']);
    expect(read).not.toContain('d');
    expect(read).not.toContain('head-d');
  });

  it('chain.a-current-memory-that-matches-itself-is-shown-once', async () => {
    const { shown } = await lookup([
      ended('a', 'b', { embedding: near(1) }),
      ended('b', 'head', { embedding: near(2) }),
      live('head', { embedding: near(3) }),
      live('other', { embedding: near(4) }),
    ]);
    expect(shown).toEqual(['head', 'other']);
  });

  it('chain.nothing-more-is-read-when-no-ended-match-was-replaced', async () => {
    const { shown, read } = await lookup([
      live('l1', { embedding: near(1) }),
      ended('expired', null, { embedding: near(2), endReason: 'expired' }),
      live('l2', { embedding: near(3) }),
    ]);
    expect(shown).toEqual(['l1', 'l2']);
    expect(read).toEqual(['l1', 'expired', 'l2']);
  });

  it('chain.a-corrected-memory-leads-to-its-correction', async () => {
    const { shown } = await lookup([
      ...versions(10).map((m): Memory => ({ ...m, endReason: 'corrected', validTo: null })),
      live('head', { embedding: FAR }),
    ]);
    expect(shown).toEqual(['head']);
  });

  it('chain.a-loop-of-links-ends-and-leads-nowhere', async () => {
    const { shown } = await lookup([
      ended('self', 'self', { embedding: near(1) }),
      ended('x', 'y', { embedding: near(2) }),
      ended('y', 'z', { embedding: FAR }),
      ended('z', 'y', { embedding: FAR }),
      ...versions(8).map((m) => ({ ...m, embedding: near(20) })),
      live('head', { embedding: FAR }),
    ]);
    expect(shown).toEqual(['head']);
  });

  it('chain.a-link-to-a-judgment-another-project-or-nothing-is-not-followed', async () => {
    const elsewhere = { ...localScope(), projectId: 'elsewhere' };
    const { shown } = await lookup([
      ended('to-judgment', 'judged', { embedding: near(1) }),
      ended('to-project', 'hidden', { embedding: near(2) }),
      ended('to-nothing', 'forgotten', { embedding: near(3) }),
      ended('judged-before', 'head', { embedding: near(4), type: 'judgment' }),
      ...Array.from({ length: 6 }, (_, i) => ended(`e${i}`, null, { embedding: near(5 + i) })),
      live('judged', { embedding: FAR, type: 'judgment' }),
      live('hidden', { embedding: FAR, scope: elsewhere }),
      live('head', { embedding: FAR }),
    ]);
    expect(shown).toEqual([]);
  });

  it('chain.cold-versions-lead-to-a-current-memory-that-is-cold-too', async () => {
    const { shown } = await lookup(
      [],
      [
        ...versions(12).map((m) => ({ ...m, stub: QUERY })),
        live('head', { embedding: near(1), stub: 'the database' }),
      ],
    );
    expect(shown).toEqual(['head']);
  });

  it('chain.a-long-chain-is-followed-from-its-oldest-versions-up-to-a-bound', async () => {
    const head = live('head', { embedding: FARTHER });
    expect((await lookup([...versions(120), head])).shown).toEqual(['head']);
    const long = await lookup([...versions(1_000), head]);
    expect(long.shown).toEqual([]);
    expect(long.read.length).toBeLessThanOrEqual(300);
    // One recent version is enough, though the oldest nine are nearer.
    const recent = versions(1_000, 9).map((m) =>
      m.id === 'v900' ? { ...m, embedding: near(50) } : m,
    );
    expect((await lookup([...recent, head])).shown).toEqual(['head']);
  });
});
