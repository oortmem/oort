/**
 * A fact that only confirms a memory is stored nowhere else, so it is lost when another fact of the
 * same turn ends that memory, or rewrites it without what the first one says.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ReconcileAction, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { createMemoryStore } from './memory-store.js';
import { isCurrent, type Memory } from './model.js';
import { observe } from './observe.js';
import { localScope } from './scope.js';
import { makeMemory, TG, vec } from './store-conformance.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-confirmed-'));
const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
fs.rmSync(home, { recursive: true });
const NOW = new Date('2026-11-05T10:00:00.000Z');
const START = '2026-10-01T10:00:00.000Z';

const MEMORY = 'CI runs on Node 20 and takes 12 minutes.';
const TIME = 'CI takes 12 minutes.';
const NODE = 'CI runs on Node 22 since this week.';

const written = (text: string): WrittenMemory => ({
  text,
  stub: text,
  entities: [],
  type: 'semantic',
});

/** What the decision model says of the one memory each time it is asked about this fact. */
type Fact = [text: string, ...answers: ReconcileAction[]];

function world(texts: string[] = [MEMORY]) {
  const store = createMemoryStore({ d: config.activation.d, now: () => NOW });
  const ready = Promise.all(
    texts.map((text, i) =>
      store.upsert(
        TG,
        makeMemory({
          id: `m${i + 1}`,
          scope: localScope(),
          text,
          embedding: vec(100, 0, 0, 0),
          validFrom: START,
          createdAt: START,
          updatedAt: START,
        }),
      ),
    ),
  );
  const live = async (): Promise<string[]> =>
    (await store.list(TG))
      .filter((m) => m.expiredAt === null && (m.validTo === null || m.validTo > NOW.toISOString()))
      .map((m) => m.text)
      .sort();
  return {
    live,
    get: (id: string): Promise<Memory | null> => store.get(TG, id),
    put: (m: Memory): Promise<void> => store.upsert(TG, m),
    all: (): Promise<Memory[]> => store.list(TG, { validOnly: false }),
    /**
     * One turn that is split into `facts`, or is one fact, `whole`. `meanwhile` runs once, while the
     * model is asked, and `after` once, right after the turn's first change to a memory. The answers
     * are about the first memory found, or about `about`.
     */
    async save(
      facts: Fact[],
      o: {
        at?: string;
        meanwhile?: () => Promise<unknown>;
        after?: () => Promise<unknown>;
        whole?: boolean;
        about?: string;
      } = {},
    ) {
      await ready;
      let waiting = o.meanwhile;
      let { after } = o;
      const asked = new Map<string, number>();
      return observe(
        {
          userText: facts.map(([t]) => t).join(' '),
          assistantText: '',
          toolSummaries: [],
          at: o.at ?? NOW.toISOString(),
        },
        localScope(),
        {
          store: {
            ...store,
            upsertAllIfUnchanged: async (...a) => {
              const landed = await store.upsertAllIfUnchanged!(...a);
              const run = after;
              after = undefined;
              await run?.();
              return landed;
            },
          },
          config,
          now: NOW,
          embed: { dimension: 4, embed: async (xs) => xs.map(() => vec(100, 0, 0, 0)) },
          decide: {
            gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
            reconcile: async (obs, candidates) => {
              const [text, ...answers] = facts.find(([t]) => t === obs.userText) as Fact;
              const n = asked.get(text) ?? 0;
              asked.set(text, n + 1);
              const action = answers[Math.min(n, answers.length - 1)] as ReconcileAction;
              const run = waiting;
              waiting = undefined;
              await run?.();
              if (candidates.length === 0)
                return [{ candidateId: null, action: 'ADD', probability: 0.9, decisions: [] }];
              return candidates.map((c, i) => ({
                candidateId: c.id,
                action: (o.about === undefined ? i === 0 : c.id === o.about) ? action : 'NOOP',
                probability: 0.9,
                decisions: [
                  { stage: 'reconcile', question: text, answer: action, probability: 0.9 },
                ],
              }));
            },
          },
          write: {
            write: async () => written(facts[0]![0]),
            ...(o.whole !== true && { writeMany: async () => facts.map(([t]) => written(t)) }),
          },
        },
      );
    },
  };
}

const CLAIMED = {
  stage: 'write',
  question: 'prior-claimed',
  answer: 'add-instead',
  probability: 1,
};

describe('observe: a fact confirms a memory that another fact of its turn changes', () => {
  const orders = ['confirmed first', 'confirmed last'] as const;
  const inOrder = (order: (typeof orders)[number], confirm: Fact, other: Fact): Fact[] =>
    order === 'confirmed first' ? [confirm, other] : [other, confirm];

  for (const order of orders) {
    it.each(['SUPERSEDE', 'CORRECT'] as const)(
      `confirmed.stays-current-when-the-memory-is-ended (%s, ${order})`,
      async (action) => {
        const w = world();
        const facts = inOrder(order, [TIME, 'REINFORCE'], [NODE, action]);
        const r = await w.save(facts);
        expect(await w.live()).toEqual([NODE, TIME]);
        const ended = (await w.get('m1'))!;
        expect(ended.expiredAt).not.toBeNull();
        // It was not confirmed: neither as said again, nor as used.
        expect(ended.lastConfirmedAt).toBeNull();
        expect(ended.accessLog.count).toBe(0);
        // Results and decisions are in the order of the facts, whichever was applied first.
        const done = action === 'SUPERSEDE' ? 'superseded' : 'corrected';
        expect(r.memories.map((m) => m.outcome)).toEqual(
          facts.map(([, a]) => (a === 'REINFORCE' ? 'added' : done)),
        );
        expect(r.outcome).toBe(r.memories[0]!.outcome);
        const asked = r.decisions.filter((d) => d.question === 'fact' || d.stage === 'reconcile');
        expect(asked.map((d) => d.answer)).toEqual(['1/2', facts[0]![1], '2/2', facts[1]![1]]);
        const own = r.memories[facts.findIndex(([, a]) => a === 'REINFORCE')]!;
        expect((await w.get(own.memoryId!))!.source.decisions).toContainEqual(CLAIMED);
      },
    );

    it(`confirmed.stays-current-when-the-memory-is-rewritten-without-it (${order})`, async () => {
      const w = world();
      const node = 'CI runs on Node 20.11 on every push.';
      await w.save(inOrder(order, [TIME, 'REINFORCE'], [node, 'REFINE']));
      expect(await w.live()).toEqual([node, TIME].sort());
    });

    it(`confirmed.is-not-stored-twice-when-the-rewritten-memory-still-says-it (${order})`, async () => {
      const w = world();
      const all = 'CI runs on Node 20 on every push and takes 12 minutes.';
      const r = await w.save(inOrder(order, [TIME, 'REINFORCE'], [all, 'REFINE']));
      expect(await w.live()).toEqual([all]);
      expect(r.counts).toMatchObject({ updated: 1, reinforced: 1 });
    });

    it(`confirmed.outlives-a-memory-that-ends-later (${order})`, async () => {
      const w = world();
      const later = 'From 1 December 2026 CI runs on Node 22.';
      await w.save(inOrder(order, [TIME, 'REINFORCE'], [later, 'SUPERSEDE']));
      const old = (await w.get('m1'))!;
      expect([old.expiredAt, old.supersededBy === null]).toEqual([null, false]);
      expect(await w.live()).toContain(TIME);
    });

    it(`confirmed.is-kept-when-the-new-text-says-when-the-memory-ended (${order})`, async () => {
      const w = world();
      const until = 'CI takes 12 minutes on Node 20 until 20 October 2026.';
      await w.save(inOrder(order, [TIME, 'REINFORCE'], [until, 'REFINE']));
      const old = (await w.get('m1'))!;
      expect([old.text, old.supersededBy, old.validTo !== null]).toEqual([until, null, true]);
      expect(await w.live()).toEqual([TIME]);
    });

    it(`confirmed.is-kept-when-the-new-text-says-when-the-memory-will-end (${order})`, async () => {
      const w = world();
      const until = 'CI takes 12 minutes on Node 20 until 20 December 2026.';
      await w.save(inOrder(order, [TIME, 'REINFORCE'], [until, 'REFINE']));
      expect((await w.get('m1'))!).toMatchObject({ text: until, expiredAt: null });
      expect(await w.live()).toEqual([until, TIME].sort());
      const own = (await w.all()).find((m) => m.text === TIME)!;
      expect(own.validTo).toBeNull();
    });

    it.each(['SUPERSEDE', 'CORRECT'] as const)(
      `confirmed.is-not-stored-twice-when-the-memory-in-its-place-says-it (%s, ${order})`,
      async (action) => {
        const w = world();
        const both = 'CI runs on Node 22 and takes 12 minutes.';
        const r = await w.save(inOrder(order, [TIME, 'REINFORCE'], [both, action]));
        expect(await w.live()).toEqual([both]);
        const next = (await w.all()).find((m) => m.text === both)!;
        const confirmed = r.memories.find((m) => m.outcome === 'reinforced');
        expect(confirmed?.memoryId).toBe(next.id);
        expect([next.lastConfirmedAt, next.accessLog.count]).toEqual([NOW.toISOString(), 1]);
        // The ended memory was not confirmed.
        const ended = (await w.get('m1'))!;
        expect([ended.lastConfirmedAt, ended.accessLog.count]).toEqual([null, 0]);
      },
    );

    it(`confirmed.is-kept-when-the-memory-in-its-place-will-end (${order})`, async () => {
      const w = world();
      const until = 'CI runs on Node 22 and takes 12 minutes until 20 December 2026.';
      await w.save(inOrder(order, [TIME, 'REINFORCE'], [until, 'SUPERSEDE']));
      const own = (await w.all()).find((m) => m.text === TIME);
      expect(own).toMatchObject({ validTo: null, expiredAt: null });
    });

    it(`confirmed.is-not-stored-twice-when-the-memory-in-its-place-starts-later (${order})`, async () => {
      const w = world();
      const from = 'From 1 December 2026 CI runs on Node 22 and takes 12 minutes.';
      await w.save(inOrder(order, [TIME, 'REINFORCE'], [from, 'SUPERSEDE']));
      // The old memory says it until the new one starts.
      const until = (await w.get('m1'))!;
      const next = (await w.all()).find((m) => m.text === from)!;
      expect([until.expiredAt, until.validTo]).toEqual([null, next.validFrom]);
      expect(next.validTo).toBeNull();
      expect((await w.all()).map((m) => m.text).sort()).toEqual([MEMORY, from]);
    });

    it.each(['CORRECT', 'REFINE'] as const)(
      `confirmed.nothing-is-missing-before-a-later-start-the-new-text-states (%s, ${order})`,
      async (action) => {
        const w = world();
        const from = 'From 1 December 2026 CI runs on Node 22 and takes 12 minutes.';
        const r = await w.save(inOrder(order, [TIME, 'REINFORCE'], [from, action]));
        // The memory is current, so its new text is too: it says the fact, which is stored once.
        const now = (await w.all()).filter((m) => isCurrent(m, NOW));
        expect(now.map((m) => [m.text, m.validFrom, m.validTo])).toEqual([[from, START, null]]);
        expect(r.memories.map((m) => m.outcome)).toContain('reinforced');
      },
    );

    it.each(['CORRECT', 'REFINE'] as const)(
      `confirmed.is-not-stored-twice-when-the-new-text-has-no-end-and-the-old-one-had (%s, ${order})`,
      async (action) => {
        const w = world([]);
        const first = 'CI runs on Node 20 and takes 12 minutes until 20 November 2026.';
        await w.save([[first, 'ADD']], { at: START });
        const from = 'From 1 December 2026 CI runs on Node 22 and takes 12 minutes.';
        await w.save(inOrder(order, [TIME, 'REINFORCE'], [from, action]));
        for (const day of [NOW, new Date('2026-11-25T12:00:00Z'), new Date('2026-12-05T12:00:00Z')])
          expect((await w.all()).filter((m) => isCurrent(m, day)).map((m) => m.text)).toEqual([
            from,
          ]);
      },
    );

    it.each(['CORRECT', 'REFINE'] as const)(
      `confirmed.is-kept-when-a-memory-that-began-while-the-turn-waited-is-moved (%s, ${order})`,
      async (action) => {
        const w = world([]);
        const first = 'From 5 November 2026 CI runs on Node 20 and takes 12 minutes.';
        await w.save([[first, 'ADD']], { at: START });
        // Said the evening before, when the memory had not begun: it can still be given a later day.
        const from = 'From 1 December 2026 CI runs on Node 22 and takes 12 minutes.';
        const facts = inOrder(order, [TIME, 'REINFORCE'], [from, action]);
        await w.save(facts, { at: '2026-11-04T23:50:00.000Z' });
        const all = await w.all();
        expect(all.find((m) => m.text === from)!.validFrom).toBe('2026-12-01T00:00:00.000Z');
        for (const day of [NOW, new Date('2026-11-30T12:00:00.000Z')]) {
          expect(all.filter((m) => isCurrent(m, day)).map((m) => m.text)).toEqual([TIME]);
        }
      },
    );

    it(`confirmed.a-late-turn-that-leaves-the-memory-current-confirms-it (${order})`, async () => {
      const w = world();
      const facts = inOrder(order, [TIME, 'REINFORCE'], ['CI runs on Node 18.', 'SUPERSEDE']);
      const r = await w.save(facts, { at: '2026-09-01T10:00:00.000Z' });
      expect(await w.live()).toEqual([MEMORY]);
      expect(r.memories.map((m) => m.outcome).sort()).toEqual(['reinforced', 'superseded']);
      expect((await w.get('m1'))!.lastConfirmedAt).toBe(NOW.toISOString());
    });
  }

  it('confirmed.every-fact-that-confirms-it-is-kept', async () => {
    const w = world(['CI runs on Node 20, takes 12 minutes and mails the team.']);
    const mail = 'CI mails the team.';
    await w.save([
      [TIME, 'REINFORCE'],
      [NODE, 'SUPERSEDE'],
      [mail, 'REINFORCE'],
    ]);
    expect(await w.live()).toEqual([mail, NODE, TIME]);
  });

  it('confirmed.a-memory-that-nothing-changes-is-confirmed-as-before', async () => {
    const w = world();
    const r = await w.save([
      [TIME, 'REINFORCE'],
      ['CI runs on Node 20.', 'REINFORCE'],
    ]);
    expect(await w.live()).toEqual([MEMORY]);
    expect(r.memories.map((m) => [m.outcome, m.memoryId])).toEqual([
      ['reinforced', 'm1'],
      ['reinforced', 'm1'],
    ]);
    expect((await w.get('m1'))!.lastConfirmedAt).toBe(NOW.toISOString());
  });
});

describe('observe: another turn ends the memory while a fact that confirms it waits', () => {
  it.each(['ADD', 'NOOP'] as const)(
    'confirmed.is-kept-when-nothing-is-about-it-any-more (%s)',
    async (then) => {
      const w = world();
      const r = await w.save([[TIME, 'REINFORCE', then]], {
        meanwhile: () => w.save([[NODE, 'SUPERSEDE']]),
      });
      expect(r.outcome).toBe('added');
      expect(await w.live()).toEqual([NODE, TIME]);
    },
  );

  it.each([
    ['ADD', [NODE, TIME]],
    // Nothing is about the turn any more, and nothing in it is known to be new: a turn of one fact
    // is skipped then, as it is when it is saved after the change. So what it confirmed is lost.
    ['NOOP', [NODE]],
  ] as const)('confirmed.a-turn-of-one-fact-is-decided-again (%s)', async (then, live) => {
    const w = world();
    await w.save([[TIME, 'REINFORCE', then]], {
      whole: true,
      meanwhile: () => w.save([[NODE, 'SUPERSEDE']]),
    });
    expect(await w.live()).toEqual(live);
  });

  it.each([
    // The other turn's text holds every word of the second fact, and says the opposite.
    ['CI runs on Node 20 and no longer takes 12 minutes.', 'ADD'],
    // It says something else, and the model takes the second fact for the older news.
    ['CI runs on Node 20 and takes 15 minutes.', 'REINFORCE'],
  ] as const)(
    'confirmed.every-fact-about-a-memory-another-turn-rewrote-is-decided-again: %s',
    async (rewritten, then) => {
      const w = world();
      const r = await w.save(
        [
          ['CI runs on Node 20.', 'REINFORCE'],
          [TIME, 'REINFORCE', then],
        ],
        { meanwhile: () => w.save([[rewritten, 'REFINE']]) },
      );
      expect(r.decisions.filter((d) => d.question === 'changed-meanwhile')).toHaveLength(2);
      expect(r.memories.map((m) => m.outcome)).toEqual([
        'reinforced',
        then === 'ADD' ? 'added' : 'reinforced',
      ]);
      expect(await w.live()).toEqual(then === 'ADD' ? [rewritten, TIME].sort() : [rewritten]);
    },
  );

  it.each([
    ['REFINE', 'SUPERSEDE'],
    // A correction ends the memory in its place without a date.
    ['SUPERSEDE', 'CORRECT'],
  ] as const)(
    'confirmed.is-kept-when-another-turn-replaces-what-this-one-wrote (%s, then %s)',
    async (mine, theirs) => {
      const w = world();
      const gone = 'CI runs on Node 24 and no longer takes 12 minutes.';
      await w.save(
        [
          ['CI runs on Node 22 and takes 12 minutes.', mine],
          [TIME, 'REINFORCE'],
        ],
        { after: () => w.save([[gone, theirs]]) },
      );
      expect(await w.live()).toEqual([gone, TIME].sort());
    },
  );

  describe('right after this turn planned what replaces it', () => {
    const from = 'From 1 December 2026 CI runs on Node 22 and takes 12 minutes.';
    const turn: Fact[] = [
      [TIME, 'REINFORCE'],
      [from, 'SUPERSEDE'],
    ];
    const at = async (w: ReturnType<typeof world>, day: string) =>
      (await w.all())
        .filter((m) => isCurrent(m, new Date(`${day}T12:00:00.000Z`)))
        .map((m) => m.text)
        .sort();

    it('confirmed.is-kept-when-the-memory-is-given-an-end-before-the-new-one-starts', async () => {
      const w = world();
      const until = 'CI runs on Node 20 and takes 12 minutes until 20 November 2026.';
      await w.save(turn, { after: () => w.save([[until, 'REFINE']], { about: 'm1' }) });
      expect(await at(w, '2026-11-10')).toEqual([until, TIME].sort());
      expect(await at(w, '2026-11-25')).toEqual([TIME]);
      expect(await at(w, '2026-12-05')).toEqual([TIME, from].sort());
    });

    it('confirmed.is-kept-when-the-memory-is-retracted', async () => {
      const w = world();
      // As `retireFeedback` ends a memory that was wrong: its dates stay, and so does its link. A
      // save that corrects one links it to the correction instead.
      const retract = async () => {
        const m = (await w.get('m1'))!;
        const iso = NOW.toISOString();
        await w.put({ ...m, expiredAt: iso, endReason: 'corrected', updatedAt: iso });
      };
      await w.save(turn, { after: retract });
      const old = (await w.get('m1'))!;
      const next = (await w.all()).find((m) => m.text === from)!;
      expect([old.supersededBy, old.validTo]).toEqual([next.id, next.validFrom]);
      expect(await at(w, '2026-11-25')).toEqual([TIME]);
    });
  });

  it('confirmed.a-fact-decided-again-as-a-repeat-is-not-lost-to-the-next-fact', async () => {
    // The first fact had a change to make, another turn made it, and now it only confirms that.
    const w = world();
    const both = 'CI runs on Node 22 and takes 9 minutes.';
    const nine = 'CI takes 9 minutes.';
    let head: string | undefined;
    await w.save(
      [
        [nine, 'SUPERSEDE', 'REINFORCE'],
        ['CI runs on Node 24.', 'SUPERSEDE'],
      ],
      { meanwhile: async () => (head = (await w.save([[both, 'SUPERSEDE']])).memoryId) },
    );
    const live = await w.live();
    expect((await w.get(head!))!.text).toBe(both);
    expect(live.some((t) => t.includes('9 minutes'))).toBe(true);
    expect(live).toContain('CI runs on Node 24.');
  });
});
