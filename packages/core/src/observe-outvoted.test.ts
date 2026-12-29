import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MemoryStore, ReconcileAction, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { createMemoryStore } from './memory-store.js';
import { observe } from './observe.js';
import { localScope } from './scope.js';
import { makeMemory, TG, vec } from './store-conformance.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-outvoted-'));
const config = resolveConfig(dir, { OORT_HOME: path.join(dir, 'home') });
const scope = localScope();
const NOW = new Date('2026-11-05T10:00:00.000Z');

/** A stored memory's text and, for each fact of the turn, the model's answer. The nearest first. */
type Asked = [text: string, ...answers: [ReconcileAction, number][]];

/**
 * Saves one turn that the writer splits into `facts`, or keeps as one when `split` is false.
 * `meanwhile` runs while the model is asked for the first time, and `later` is what it answers about
 * every memory when it is asked again.
 */
async function save(
  facts: string | string[],
  asked: Asked[],
  split = true,
  o: {
    meanwhile?: (store: MemoryStore) => Promise<unknown>;
    later?: [ReconcileAction, number];
  } = {},
) {
  const texts = [facts].flat();
  const store = createMemoryStore({ d: config.activation.d, now: () => NOW });
  const id = (i: number): string => `m${i + 1}`;
  // Stored farthest first, so that the order they were stored in is not the order of nearness.
  for (const [i, [text]] of [...asked.entries()].reverse())
    await store.upsert(
      TG,
      makeMemory({
        id: id(i),
        scope,
        text,
        embedding: vec(100, 10 * i, 0, 0),
        validFrom: '2026-10-01T10:00:00.000Z',
      }),
    );
  const written = (text: string): WrittenMemory => ({
    text,
    stub: text,
    entities: [],
    type: 'semantic',
  });
  let calls = 0;
  const result = await observe(
    { userText: texts.join(' '), assistantText: '', toolSummaries: [], at: NOW.toISOString() },
    scope,
    {
      store,
      config,
      now: NOW,
      embed: { dimension: 4, embed: async (xs) => xs.map(() => vec(100, 0, 0, 0)) },
      decide: {
        gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
        reconcile: async (turn, candidates) => {
          if (calls++ === 0) await o.meanwhile?.(store);
          const again = calls > texts.length;
          return candidates.map((c) => {
            const row = asked.find(([text]) => text === c.text) as Asked;
            const fact = split ? texts.indexOf(turn.userText) : 0;
            const [action, probability] = (again ? o.later : row[1 + fact]) as [
              ReconcileAction,
              number,
            ];
            return { candidateId: c.id, action, probability, decisions: [] };
          });
        },
      },
      write: {
        write: async () => written(texts[0] as string),
        ...(split && { writeMany: async () => texts.map(written) }),
      },
    },
  );
  const all = await store.list(TG);
  const current = all.filter((m) => m.expiredAt === null).map((m) => m.text);
  return { result, current, of: async (i: number) => (await store.get(TG, id(i - 1)))! };
}

describe('an ADD about one memory and an answer that acts on another', () => {
  /** Real answers of `jev-1.14.0`: five of the seven memories it was asked about. */
  const client: Asked[] = [
    ['The desktop client updates itself in the background.', ['ADD', 0.87]],
    ['The mobile client is at version 7.3.1.', ['NOOP', 0.55]],
    ['The desktop client is written in Swift and C#.', ['ADD', 0.95]],
    ['A new version of the desktop client comes out every three weeks.', ['ADD', 0.91]],
    ['The desktop client is at version 4.11.2.', ['SUPERSEDE', 0.95]],
  ];
  const next = 'The desktop client is at version 4.12.0.';

  for (const split of [true, false])
    it(`observe.outvoted.the-outdated-memory-is-replaced-${split ? 'split' : 'whole'}-turn`, async () => {
      const { result, current, of } = await save(next, client, split);
      expect(result.outcome).toBe('superseded');
      expect(await of(5)).toMatchObject({
        endReason: 'superseded',
        supersededBy: result.memoryId,
      });
      expect(current).toHaveLength(5);
      expect(current).toContain(next);
      expect(current).not.toContain('The desktop client is at version 4.11.2.');
    });

  it('observe.outvoted.a-fact-already-stored-is-confirmed-not-stored-twice', async () => {
    // Real answers of `jev-1.16.0`.
    const { result, current, of } = await save(
      'Backups of the database are deleted after 30 days.',
      [
        ['Database backups start at 02:00 UTC.', ['ADD', 0.95]],
        ['The log archive job starts at 03:00 UTC.', ['NOOP', 0.99]],
        ['Database backups are kept for 30 days.', ['REINFORCE', 0.92]],
      ],
    );
    expect(result).toMatchObject({ outcome: 'reinforced', memoryId: 'm3' });
    expect(current).toHaveLength(3);
    expect((await of(3)).lastConfirmedAt).toBe(NOW.toISOString());
  });

  it('observe.outvoted.of-several-outdated-memories-the-surest-answer-is-applied', async () => {
    const versions = (...ps: number[]): Asked[] => [
      ['The desktop client is written in Swift and C#.', ['ADD', 0.97]],
      ...ps.map((p, i): Asked => [`The desktop client is at version 4.${i}.0.`, ['SUPERSEDE', p]]),
    ];
    for (const [ps, replaced] of [
      [[0.8, 0.95, 0.9], 3],
      [[0.95, 0.9, 0.8], 2],
      [[0.8, 0.9, 0.95], 4],
      // As sure of both: the nearer memory.
      [[0.9, 0.9], 2],
    ] as const) {
      const { result, of } = await save(next, versions(...ps));
      expect(result.outcome).toBe('superseded');
      // One fact replaces one memory: the others stay as they were.
      for (let i = 2; i < ps.length + 2; i++) {
        const by = i === replaced ? result.memoryId : null;
        expect([ps, i, (await of(i)).supersededBy]).toEqual([ps, i, by]);
      }
    }
  });

  it.each([
    ['REFINE', 'updated'],
    ['UPDATE', 'updated'],
    ['CORRECT', 'corrected'],
  ] as const)('observe.outvoted.any-change-to-a-memory-counts (%s)', async (action, outcome) => {
    const { result } = await save(next, [
      ['The desktop client is written in Swift and C#.', ['ADD', 0.97]],
      ['The desktop client is at version 4.11.2.', [action, 0.8]],
    ]);
    expect(result).toMatchObject({
      outcome,
      memoryId: action === 'CORRECT' ? expect.any(String) : 'm2',
    });
  });

  it('observe.outvoted.an-unsure-answer-still-gives-way-to-a-surer-ADD', async () => {
    const at = (p: number, add: number) =>
      save(next, [
        ['The desktop client is at version 4.11.2.', ['SUPERSEDE', p]],
        ['The desktop client is written in Swift and C#.', ['ADD', add]],
      ]);
    // The nearest wrong answer on record was 0.79 sure, and the model answers in steps of 0.01.
    const under = await at(0.79, 0.9);
    expect(under.result.outcome).toBe('added');
    expect((await under.of(1)).expiredAt).toBeNull();
    expect((await at(0.8, 0.9)).result.outcome).toBe('superseded');
    // Below the threshold it is applied when no ADD is more probable.
    expect((await at(0.5, 0.4)).result.outcome).toBe('superseded');
  });

  it.each([0, 1])(
    'observe.outvoted.a-confirmed-fact-is-kept-when-its-turn-ends-the-memory (confirmed at %i)',
    async (at) => {
      const time = 'CI takes 12 minutes.';
      const node = 'CI runs on Node 22 since this week.';
      const inOrder = <T>(confirm: T, change: T): [T, T] =>
        at === 0 ? [confirm, change] : [change, confirm];
      const { current } = await save(inOrder(time, node), [
        [
          'CI runs on Node 20 and takes 12 minutes.',
          ...inOrder<[ReconcileAction, number]>(['REINFORCE', 0.85], ['SUPERSEDE', 0.95]),
        ],
        ['CI mails the team.', ['ADD', 0.9], ['ADD', 0.9]],
      ]);
      expect(current.sort()).toEqual(['CI mails the team.', node, time]);
    },
  );

  it.each([
    // Only repeating a memory is what the turn did, whatever ADD was more probable, so it does not
    // come back when another turn ends that memory and nothing is about it any more.
    ['REINFORCE', 0.85, 'skipped'],
    ['REINFORCE', 0.79, 'added'],
    ['SUPERSEDE', 0.85, 'added'],
  ] as const)(
    'observe.outvoted.a-whole-turn-that-repeats-an-ended-memory (%s at %d is %s)',
    async (action, sure, outcome) => {
      const at = '2026-11-05T09:59:00.000Z';
      const { result, current } = await save(
        'CI takes 12 minutes.',
        [
          ['CI runs on Node 20 and takes 12 minutes.', [action, sure]],
          ['CI mails the team.', ['ADD', 0.95]],
        ],
        false,
        {
          meanwhile: async (store) => {
            const m = (await store.get(TG, 'm1'))!;
            const ended = { validTo: at, expiredAt: at, endReason: 'superseded' as const };
            await store.upsert(TG, { ...m, ...ended, updatedAt: at });
          },
          later: ['NOOP', 0.9],
        },
      );
      expect(result.outcome).toBe(outcome);
      expect(current).toEqual([
        'CI mails the team.',
        ...(outcome === 'added' ? ['CI takes 12 minutes.'] : []),
      ]);
    },
  );

  it('observe.outvoted.nothing-to-act-on-is-stored-on-its-own', async () => {
    const { result, current } = await save(next, [
      ['The desktop client is written in Swift and C#.', ['ADD', 0.6]],
      ['The mobile client is at version 7.3.1.', ['NOOP', 0.99]],
    ]);
    expect(result.outcome).toBe('added');
    expect(current).toHaveLength(3);
  });
});
