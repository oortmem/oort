import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MemoryStore, Observation, ReconcileDecision, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { forgetMemory } from './forget.js';
import { createMemoryStore } from './memory-store.js';
import type { Memory } from './model.js';
import { observe } from './observe.js';
import { recall } from './recall.js';
import { localScope } from './scope.js';
import { makeMemory, seedCold, TG, vec } from './store-conformance.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-late-'));
const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
fs.rmSync(home, { recursive: true });

type Action = 'REFINE' | 'SUPERSEDE' | 'CORRECT';
const DAY = 86_400_000;
/** 1 March 2026 plus `n` days (and minutes), at 10:00 UTC. */
const day = (n: number, minutes = 0): string =>
  new Date(Date.UTC(2026, 2, 1, 10) + n * DAY + minutes * 60_000).toISOString();
/** When the turns are saved: long after every one of them was said, as in an import. */
const SAVED = Date.UTC(2026, 10, 1);

/**
 * A store that turns are saved to in any order. `say` saves one turn: the decision model answers
 * `action` for the memory that is live, and the writer writes the turn's words back.
 */
function timeline(seed: Memory[] = []) {
  const store = createMemoryStore({ d: config.activation.d, now: () => new Date(clock) });
  let clock = SAVED;
  let during: (() => Promise<unknown>) | undefined;
  let landing: (() => Promise<unknown>) | undefined;
  let echo = false;
  let about: string | undefined;
  // What observe writes through: another write can land between its last read and its write.
  const racing: MemoryStore = {
    ...store,
    upsert: async (grant, m) => {
      await landing?.();
      return store.upsert(grant, m);
    },
    upsertManyIfUnchanged: async (grant, writes) => {
      await landing?.();
      return store.upsertManyIfUnchanged!(grant, writes);
    },
  };
  const asked: (Memory | undefined)[] = [];
  const all = () => store.list(TG, { validOnly: false });
  const live = async () =>
    (await all()).filter((m) => m.expiredAt === null && m.supersededBy === null);
  const observed = async (
    facts: string[],
    at: string,
    action: Action | 'ADD',
    multi: boolean,
    extra: Partial<Observation>,
  ) => {
    for (const m of seed.splice(0)) await store.upsert(TG, m);
    clock += 1_000;
    const written = (text: string): WrittenMemory => ({
      text,
      stub: text.slice(0, 40),
      entities: [],
      type: 'semantic',
    });
    return observe(
      { userText: facts.join(' '), assistantText: '', toolSummaries: [], at, ...extra },
      localScope(),
      {
        store: racing,
        config,
        now: new Date(clock),
        embed: { dimension: 4, embed: async (texts) => texts.map(() => vec(1, 2, 3, 4)) },
        decide: {
          gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
          reconcile: async (_o, candidates): Promise<ReconcileDecision[]> => [
            {
              candidateId: action === 'ADD' ? null : (about ?? candidates[0]?.id ?? null),
              action,
              probability: 0.9,
              decisions: [
                { stage: 'reconcile', question: 'action', answer: action, probability: 0.9 },
              ],
            },
          ],
        },
        write: {
          write: async (_o, _action, prior) => {
            asked.push(prior);
            await during?.();
            if (echo && prior !== undefined) return written(`${facts[0]!}, not ${prior.text}`);
            return written(facts[0]!);
          },
          ...(multi && { writeMany: async () => facts.map(written) }),
        },
      },
    );
  };
  return {
    store,
    all,
    live,
    /** The prior each writer call was given. */
    asked,
    /** The next turn is saved at `at`, and those after it a second apart. */
    savedAt: (at: string) => void (clock = Date.parse(at) - 1_000),
    /** The memory later turns are about, when more than one is live. */
    about: (id: string) => void (about = id),
    /** What happens while the writer is asked. */
    whileWriting: (fn: () => Promise<unknown>) => void (during = fn),
    /** What lands just before each write of a turn. */
    beforeWrites: (fn: (() => Promise<unknown>) | undefined) => void (landing = fn),
    /** The writer repeats the memory it is given, as "changed from 3000 to 8080" does. */
    echoes: () => void (echo = true),
    say: (
      text: string,
      at: string,
      action: Action | 'ADD' = 'ADD',
      extra: Partial<Observation> = {},
    ) => observed([text], at, action, false, extra),
    sayMany: (facts: string[], at: string, action: Action) => observed(facts, at, action, true, {}),
    /** The one memory that is current. */
    async current(): Promise<Memory> {
      const ms = await live();
      expect(ms).toHaveLength(1);
      return ms[0]!;
    },
  };
}

const lateTexts = (m: Memory) =>
  m.source.decisions
    .filter((d) => d.question === 'late-text')
    .map(({ stage, answer }) => [stage, answer]);
/** Everything a memory says and when it holds: what an older turn must leave alone. */
const said = ({ source, updatedAt: _u, ...m }: Memory) => ({
  ...m,
  source: { ...source, decisions: [] },
});

describe('observe: a turn saved after a newer one', () => {
  it('late.an-older-refine-does-not-replace-newer-text', async () => {
    const t = timeline();
    await t.say('auth on port 4000 over TLS', day(5));
    const before = await t.current();
    const r = await t.say('auth on port 4000', day(2), 'REFINE', { sessionId: 'old' });
    const after = await t.current();
    expect(said(after)).toEqual(said(before));
    expect(lateTexts(after)).toEqual([['refine', 'auth on port 4000']]);
    // Changed, so a guarded write computed from the older record is refused.
    expect(after.updatedAt).not.toBe(before.updatedAt);
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'late', memoryId: before.id });
  });

  it('late.an-older-correction-does-not-replace-newer-text', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    const before = await t.current();
    const r = await t.say('auth was always on port 3000', day(2), 'CORRECT');
    // Not retracted, and no second memory.
    expect(await t.all()).toHaveLength(1);
    const after = await t.current();
    expect(said(after)).toEqual(said(before));
    expect(lateTexts(after)).toEqual([['correct', 'auth was always on port 3000']]);
    expect(r).toMatchObject({ outcome: 'skipped', reason: 'late', memoryId: before.id });
  });

  it('late.the-order-is-the-text-s-not-the-memory-s', async () => {
    // After a refine or a correction the memory still starts on day 0. A failed save tried again
    // minutes after a newer turn is the same day, too.
    for (const newer of ['REFINE', 'CORRECT'] as const) {
      for (const older of ['REFINE', 'CORRECT', 'SUPERSEDE'] as const) {
        const t = timeline();
        await t.say('auth on port 3000', day(0));
        await t.say('auth on port 4000 over TLS', day(5, 10), newer);
        await t.say('auth on port 3500', day(5, 5), older);
        const now = await t.current();
        expect([newer, older, now.text]).toEqual([newer, older, 'auth on port 4000 over TLS']);
        expect(now.validFrom).toBe(day(0));
      }
    }
  });

  it('late.a-fact-that-states-its-own-start-is-dated-by-its-turn', async () => {
    for (const older of ['REFINE', 'CORRECT', 'SUPERSEDE'] as const) {
      // Said on day 40, about something that holds since day 0. Day 20 is older than what was said.
      const since = timeline();
      await since.say('auth on port 4000 since 2026-03-01', day(40));
      expect((await since.current()).validFrom.slice(0, 10)).toBe('2026-03-01');
      await since.say('auth on port 3000', day(20), older);
      expect([older, (await since.current()).text]).toEqual([
        older,
        'auth on port 4000 since 2026-03-01',
      ]);
    }
    // Said on day 1 about day 9. A turn of day 3 is newer than what was said.
    const ahead = timeline();
    await ahead.say('auth on port 4000 starting 2026-03-10', day(1));
    await ahead.say('auth on port 4000 over TLS starting 2026-03-10', day(3), 'REFINE');
    expect((await ahead.current()).text).toBe('auth on port 4000 over TLS starting 2026-03-10');
  });

  it('late.an-older-change-is-kept-as-history-inside-the-memory-it-meets', async () => {
    const t = timeline();
    await t.say('auth on port 3000', day(0));
    await t.say('auth on port 3000 over TLS', day(5), 'REFINE');
    const r = await t.say('auth on port 4000', day(2), 'SUPERSEDE');
    expect(r.outcome).toBe('superseded');
    const now = await t.current();
    // True from its own turn until the newer one was said, never the other way round.
    expect(await t.store.get(TG, r.memoryId!)).toMatchObject({
      text: 'auth on port 4000',
      validFrom: day(2),
      validTo: day(5),
      endReason: 'superseded',
      supersededBy: now.id,
    });
    expect(now).toMatchObject({ supersedes: r.memoryId, validFrom: day(0), validTo: null });
  });

  it('late.a-predecessor-never-grows-into-the-memory-that-replaced-it', async () => {
    const t = timeline();
    const first = await t.say('auth on port 1000', day(0));
    await t.say('auth on port 3000', day(3), 'SUPERSEDE');
    await t.say('auth on port 3000 over TLS', day(8), 'REFINE');
    const late = await t.say('auth on port 4000', day(5), 'SUPERSEDE');
    expect(await t.store.get(TG, first.memoryId!)).toMatchObject({
      validFrom: day(0),
      validTo: day(3),
      supersededBy: late.memoryId,
    });
    expect((await t.current()).text).toBe('auth on port 3000 over TLS');
  });

  it('late.older-changes-saved-in-order-each-end-where-the-next-starts', async () => {
    const t = timeline();
    const head = await t.say('auth on port 3000', day(1));
    await t.say('auth on port 3000 over TLS', day(60), 'REFINE');
    // As an import saves them: by when they were said, two facts in one of them.
    await t.say('auth on port 1003', day(3), 'SUPERSEDE');
    await t.say('auth on port 1005', day(5), 'SUPERSEDE');
    await t.sayMany(['auth on port 1007', 'auth speaks HTTP'], day(7), 'SUPERSEDE');
    for (let i = 9; i < 49; i += 2) await t.say(`auth on port ${1000 + i}`, day(i), 'SUPERSEDE');
    const history = (await t.all()).filter((m) => m.id !== head.memoryId);
    const span = (text: string) => {
      const m = history.find((x) => x.text === text)!;
      return [m.validFrom, m.validTo];
    };
    expect(span('auth on port 1003')).toEqual([day(3), day(5)]);
    expect(span('auth on port 1005')).toEqual([day(5), day(7)]);
    // Two facts of one turn hold together, and both end where the next turn starts.
    expect(span('auth on port 1007')).toEqual([day(7), day(9)]);
    expect(span('auth speaks HTTP')).toEqual([day(7), day(9)]);
    expect(span('auth on port 1047')).toEqual([day(47), day(60)]);
    for (let i = 3; i < 60; i++) {
      const at = Date.parse(day(i, 1));
      const held = history.filter(
        (m) => Date.parse(m.validFrom) <= at && at < Date.parse(m.validTo!),
      );
      expect([i, held.length]).toEqual([i, i === 7 || i === 8 ? 2 : 1]);
    }
    expect((await t.current()).text).toBe('auth on port 3000 over TLS');
  });

  it('late.a-change-kept-as-history-is-worded-without-the-memory-it-goes-behind', async () => {
    const cases: Record<string, (t: ReturnType<typeof timeline>) => Promise<unknown>> = {
      // Said inside a memory refined since.
      inside: async (t) => {
        await t.say('auth on port 3000', day(0));
        await t.say('auth on port 8080 over TLS', day(9), 'REFINE');
      },
      // Said before the memory starts.
      before: (t) => t.say('auth on port 8080 over TLS', day(9)),
      // Said before the memory and the one before it.
      'further back': async (t) => {
        await t.say('auth on port 3000', day(7));
        await t.say('auth on port 8080 over TLS', day(9), 'SUPERSEDE');
      },
      // Said in order, about now: the memory starts later.
      'starts later': (t) => t.say('auth on port 8080 over TLS starting 2026-03-20', day(1)),
    };
    for (const [how, save] of Object.entries(cases)) {
      const t = timeline();
      await save(t);
      const head = (await t.live()).find((m) => m.text.includes('8080'))!;
      t.about(head.id);
      t.echoes();
      const r = await t.say('auth on port 5000', day(2), 'SUPERSEDE');
      expect([how, t.asked.at(-1)]).toEqual([how, undefined]);
      // So forgetting the newer memory leaves none of its words.
      const f = await forgetMemory({ store: t.store }, TG, head.id);
      expect([how, f]).toEqual([how, { forgotten: head.id, rewritten: [], notRewritten: [] }]);
      expect((await t.store.get(TG, r.memoryId!))?.text).toBe('auth on port 5000');
      expect([how, JSON.stringify(await t.all()).includes('8080')]).toEqual([how, false]);
    }
  });

  it('late.turns-in-order-still-apply-when-saved-much-later', async () => {
    const t = timeline();
    await t.say('auth on port 3000', day(0));
    await t.say('auth on port 3000 over TLS', day(1), 'REFINE');
    await t.say('auth on port 3000 over TLS 1.3', day(1, 1), 'REFINE');
    await t.say('auth was on port 3001 over TLS 1.3', day(2), 'CORRECT');
    const now = await t.current();
    expect(now.text).toBe('auth was on port 3001 over TLS 1.3');
    expect((await t.all()).flatMap(lateTexts)).toEqual([]);
  });

  it('late.the-same-time-is-in-order-and-no-time-is-now', async () => {
    for (const [at, action] of [
      [day(5), 'REFINE'],
      [day(5), 'CORRECT'],
      ['', 'REFINE'],
      ['not a date', 'CORRECT'],
    ] as const) {
      const t = timeline();
      await t.say('auth on port 4000', day(5));
      await t.say('auth on port 5000', at, action);
      expect([at, (await t.current()).text]).toEqual([at, 'auth on port 5000']);
    }
    // A turn with no time counts as said when it was saved: anything dated before that is older.
    const t = timeline();
    await t.say('auth on port 4000', '');
    await t.say('auth on port 5000', day(5), 'REFINE');
    expect((await t.current()).text).toBe('auth on port 4000');
  });

  it('late.a-time-ahead-of-the-clock-does-not-lock-the-memory', async () => {
    // Each saved on day 1 by a turn whose clock says day 40, or about a day still to come.
    const first: Record<string, (t: ReturnType<typeof timeline>) => Promise<unknown>> = {
      added: (t) => t.say('auth on port 4000', day(40)),
      stated: (t) => t.say('auth on port 4000 since 2026-02-01', day(40)),
      refined: async (t) => {
        await t.say('auth on port 3000', day(0));
        await t.say('auth on port 4000', day(40), 'REFINE');
      },
      corrected: async (t) => {
        await t.say('auth on port 3000', day(0));
        await t.say('auth on port 4000', day(40), 'CORRECT');
      },
      'starting later': (t) => t.say('auth on port 4000 starting 2026-03-20', day(1)),
    };
    for (const [how, save] of Object.entries(first)) {
      for (const action of ['REFINE', 'CORRECT'] as const) {
        const t = timeline();
        t.savedAt(day(1));
        await save(t);
        // Older than the save: still late.
        await t.say('auth on port 3500', day(0, 5), action);
        expect([how, action, (await t.current()).text]).toEqual([
          how,
          action,
          expect.stringContaining('4000'),
        ]);
        t.savedAt(day(2));
        await t.say('auth on port 5000', day(2), action);
        expect([how, action, (await t.current()).text]).toEqual([how, action, 'auth on port 5000']);
      }
    }
  });

  it('late.two-turns-ahead-of-the-clock-are-ordered-by-when-they-were-saved', async () => {
    for (const action of ['REFINE', 'CORRECT'] as const) {
      for (const second of [day(30), day(50)]) {
        const t = timeline();
        t.savedAt(day(1));
        await t.say('auth on port 4000', day(40));
        await t.say('auth on port 5000', second, action);
        expect([second, (await t.current()).text]).toEqual([second, 'auth on port 5000']);
        t.savedAt(day(2));
        await t.say('auth on port 6000', day(2), action);
        expect([second, (await t.current()).text]).toEqual([second, 'auth on port 6000']);
      }
    }
  });

  it('late.a-write-while-the-late-turn-is-worded-is-kept', async () => {
    for (const action of ['REFINE', 'CORRECT'] as const) {
      const t = timeline();
      await t.say('auth on port 4000', day(5));
      const m = await t.current();
      t.whileWriting(() => t.store.upsert(TG, { ...m, text: 'auth on port 5000', pinned: true }));
      await t.say('auth on port 3000', day(2), action);
      const now = await t.current();
      expect(now).toMatchObject({ text: 'auth on port 5000', pinned: true });
      expect(lateTexts(now).map(([, text]) => text)).toEqual(['auth on port 3000']);
      // Forgotten meanwhile: it does not come back.
      t.whileWriting(() => t.store.forget(TG, m.id));
      const r = await t.say('auth on port 2000', day(1), action);
      expect(await t.all()).toEqual([]);
      expect(r).toMatchObject({ outcome: 'skipped', reason: 'forgotten', memoryId: m.id });
    }
  });

  it('late.a-write-that-lands-with-the-late-one-is-kept', async () => {
    for (const action of ['REFINE', 'CORRECT'] as const) {
      const t = timeline();
      await t.say('auth on port 4000', day(5));
      const { id } = await t.current();
      const change = async (next: (m: Memory) => Partial<Memory>) => {
        const m = (await t.store.get(TG, id))!;
        await t.store.upsert(TG, { ...m, ...next(m) });
      };
      // A newer refine lands first, and then another late turn's words.
      const other = { stage: 'refine', question: 'late-text', answer: 'auth over HTTP' };
      let n = 0;
      t.beforeWrites(async () => {
        n++;
        if (n === 1) await change(() => ({ text: 'auth on port 5000', updatedAt: day(300) }));
        if (n === 2) {
          await change(({ source }) => ({
            updatedAt: day(301),
            source: { ...source, decisions: [...source.decisions, { ...other, probability: 1 }] },
          }));
        }
      });
      const r = await t.say('auth on port 3000', day(2), action);
      expect(r).toMatchObject({ outcome: 'skipped', reason: 'late', memoryId: id });
      const now = await t.current();
      expect(now.text).toBe('auth on port 5000');
      expect(lateTexts(now).map(([, text]) => text)).toEqual([
        'auth over HTTP',
        'auth on port 3000',
      ]);
      // After the write it follows, so one computed from that is refused in turn.
      expect(Date.parse(now.updatedAt)).toBeGreaterThan(Date.parse(day(301)));
    }
  });

  it('late.a-memory-that-keeps-changing-fails-the-save-and-loses-nothing', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    const { id } = await t.current();
    let n = 0;
    t.beforeWrites(async () => {
      const m = (await t.store.get(TG, id))!;
      await t.store.upsert(TG, { ...m, salience: ++n / 100, updatedAt: day(300 + n) });
    });
    // It names no text, and the queue and an import keep a turn whose save fails.
    await expect(t.say('auth on port 3000', day(2), 'REFINE')).rejects.toThrow(/kept changing/);
    expect(n).toBeGreaterThan(1);
    expect(n).toBeLessThan(10);
    expect(await t.current()).toMatchObject({ text: 'auth on port 4000', salience: n / 100 });
    t.beforeWrites(undefined);
    await t.say('auth on port 3000', day(2), 'REFINE');
    expect(lateTexts(await t.current())).toEqual([['refine', 'auth on port 3000']]);
  });

  it('late.two-facts-of-one-late-turn-are-both-kept-and-neither-is-current', async () => {
    for (const action of ['REFINE', 'CORRECT'] as const) {
      const t = timeline();
      await t.say('auth on port 4000', day(5));
      const r = await t.sayMany(['auth on port 3000', 'auth speaks HTTP'], day(2), action);
      const now = await t.current();
      expect(now.text).toBe('auth on port 4000');
      expect(lateTexts(now).map(([, text]) => text)).toEqual([
        'auth on port 3000',
        'auth speaks HTTP',
      ]);
      expect(r).toMatchObject({ outcome: 'skipped', reason: 'late', counts: { skipped: 2 } });
    }
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    const r = await t.sayMany(['auth on port 3000', 'auth speaks HTTP'], day(2), 'SUPERSEDE');
    expect((await t.current()).text).toBe('auth on port 4000');
    // Both held until the newer fact: the second does not empty the first.
    for (const m of r.memories) {
      expect(await t.store.get(TG, m.memoryId!)).toMatchObject({
        validFrom: day(2),
        validTo: day(5),
      });
    }
  });

  it('late.two-facts-of-one-turn-in-order-are-as-before', async () => {
    const t = timeline();
    await t.say('auth on port 3000', day(0));
    const r = await t.sayMany(['auth on port 4000', 'auth speaks HTTP'], day(2), 'REFINE');
    expect(r.memories.map((m) => m.outcome)).toEqual(['updated', 'added']);
    expect((await t.live()).map((m) => m.text).sort()).toEqual([
      'auth on port 4000',
      'auth speaks HTTP',
    ]);
  });

  it('late.the-writer-is-asked-for-what-the-turn-said-not-for-a-merge', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    await t.say('auth on port 3000', day(2), 'REFINE');
    expect(t.asked).toEqual([undefined, undefined]);
  });

  it('late.an-import-of-many-late-turns-keeps-a-short-list', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(300));
    const before = (await t.current()).source.decisions.length;
    for (let i = 0; i < 200; i++) await t.say(`auth on port ${i}`, day(i), 'REFINE');
    const m = await t.current();
    expect(m.text).toBe('auth on port 4000');
    // The last ones are kept, and the rest are counted.
    expect(lateTexts(m).map(([, text]) => text)).toEqual(
      Array.from({ length: 8 }, (_, i) => `auth on port ${192 + i}`),
    );
    expect(m.source.decisions).toHaveLength(before + 9);
    expect(m.source.decisions).toContainEqual({
      stage: 'temporal',
      question: 'late-dropped',
      answer: '192',
      probability: 1,
    });
  });

  it('late.the-same-late-text-is-kept-once', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    await t.say('auth on port 3000', day(2), 'REFINE');
    const once = await t.current();
    await t.say('auth on port 3000', day(2), 'REFINE');
    expect(await t.current()).toEqual(once);
  });

  it('late.a-long-text-is-cut-to-what-an-import-reads', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    await t.say(`auth ${'日本語 '.repeat(5_000)}`, day(2), 'REFINE');
    const [text] = lateTexts(await t.current()).map(([, x]) => x!);
    expect(text!.length).toBeLessThanOrEqual(4_000);
    expect(text).toContain('bytes omitted');
  });

  it('late.a-cold-memory-stays-cold-and-keeps-the-trace-when-it-comes-back', async () => {
    const t = timeline();
    await t.say('auth on port 4000', day(5));
    await seedCold(t.store, await t.current());
    await t.say('auth on port 3000', day(2), 'REFINE');
    const cold = await t.current();
    expect(cold.tier).toBe('cold');
    const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
    await recall(
      { text: 'auth port 4000', scope: { ...scope, projectIds: [null] } },
      { store: t.store, config, now: new Date(SAVED + DAY) },
    );
    const warm = await t.current();
    expect(warm).toMatchObject({ tier: 'warm', text: 'auth on port 4000' });
    expect(warm.embedding).toEqual(vec(1, 2, 3, 4));
    expect(lateTexts(warm)).toEqual([['refine', 'auth on port 3000']]);
  });

  it('late.saved-in-any-order-the-newest-turn-is-the-only-current-text', async () => {
    const permutations = (xs: number[]): number[][] =>
      xs.length === 0
        ? [[]]
        : xs.flatMap((x) => permutations(xs.filter((y) => y !== x)).map((p) => [x, ...p]));
    const actions: Action[] = ['REFINE', 'SUPERSEDE', 'CORRECT'];
    for (const order of permutations([0, 1, 2, 3])) {
      for (let n = 0; n < 27; n++) {
        const t = timeline();
        const plan = order.map((turn, i) => {
          const pick = i === 0 ? 'ADD' : actions[Math.floor(n / 3 ** (i - 1)) % 3]!;
          return [turn, pick] as const;
        });
        for (const [turn, action] of plan) await t.say(`auth is ${turn}`, day(turn), action);
        expect([plan, (await t.live()).map((m) => m.text)]).toEqual([plan, ['auth is 3']]);
        for (const m of await t.all()) {
          const from = Date.parse(m.validFrom);
          expect([plan, m.text, m.validTo === null || Date.parse(m.validTo) >= from]).toEqual([
            plan,
            m.text,
            true,
          ]);
        }
        // Every turn's words are still somewhere: a memory's text or its decisions.
        const kept = JSON.stringify(await t.all());
        for (const turn of order) expect(kept).toContain(`auth is ${turn}`);
      }
    }
  });
});

describe('observe: late turns and memories written before the time of a text was kept', () => {
  const write = (answer: string) => ({
    stage: 'write',
    question: 'action',
    answer,
    probability: 0.9,
  });
  const previous = {
    stage: 'refine',
    question: 'previous-text',
    answer: 'auth on port 3000',
    probability: 0.9,
  };
  const old = (decisions: Memory['source']['decisions'], extra: Partial<Memory> = {}) =>
    makeMemory({
      id: 'old',
      text: 'auth on port 4000',
      embedding: vec(1, 2, 3, 4),
      validFrom: day(0),
      createdAt: day(0, 30),
      updatedAt: day(10),
      source: { harness: 'test', decisions },
      ...extra,
    });

  it('late.a-memory-never-rewritten-is-dated-by-its-start', async () => {
    const t = timeline([old([write('ADD')])]);
    // Newer than the turn that wrote it, older than its last change (a pin, say).
    await t.say('auth on port 4000 over TLS', day(1), 'REFINE');
    expect((await t.current()).text).toBe('auth on port 4000 over TLS');
    const u = timeline([old([write('ADD')])]);
    await u.say('auth on port 2000', day(-1), 'REFINE');
    expect((await u.current()).text).toBe('auth on port 4000');
  });

  it('late.a-memory-that-cannot-say-is-no-newer-than-its-last-change', async () => {
    const interval = { stage: 'temporal', question: 'interval', answer: 'x .. open' };
    const rewritten = { stage: 'forget', question: 'rewritten', answer: 'to its current fact' };
    for (const decisions of [
      [write('ADD'), previous, write('REFINE')],
      [write('CORRECT')],
      [{ ...interval, probability: 1 }, write('ADD')],
      // A forget's rewrite drops the interval, so the start may be one the text stated.
      [write('ADD'), { ...rewritten, probability: 1 }],
      // An import that could not read the decisions.
      [],
    ]) {
      for (const action of ['REFINE', 'CORRECT', 'SUPERSEDE'] as const) {
        const t = timeline([old(decisions)]);
        await t.say('auth on port 3500', day(5), action);
        expect([decisions, action, (await t.current()).text]).toEqual([
          decisions,
          action,
          'auth on port 4000',
        ]);
        // The trace is a change of its own: it must not make a turn after day 10 late.
        await t.say('auth on port 5000', day(11), action);
        expect([decisions, action, (await t.current()).text]).toEqual([
          decisions,
          action,
          'auth on port 5000',
        ]);
      }
    }
  });

  it('late.a-stored-time-after-the-last-change-is-read-as-that-change', async () => {
    const saidAt = { stage: 'temporal', question: 'said-at', answer: day(400), probability: 1 };
    for (const [decisions, extra] of [
      [[write('ADD')], { validFrom: day(400) }],
      [[write('REFINE'), saidAt], {}],
      [[saidAt], {}],
    ] as const) {
      for (const action of ['REFINE', 'CORRECT'] as const) {
        const t = timeline([old([...decisions], extra)]);
        await t.say('auth on port 3500', day(9), action);
        expect([decisions, (await t.current()).text]).toEqual([decisions, 'auth on port 4000']);
        await t.say('auth on port 5000', day(11), action);
        expect([decisions, (await t.current()).text]).toEqual([decisions, 'auth on port 5000']);
      }
    }
  });

  it('late.a-memory-changed-in-the-future-orders-nothing', async () => {
    // Saved by a machine whose clock ran ahead, or imported so: no turn could be newer until then.
    const saidAt = { stage: 'temporal', question: 'said-at', answer: day(400), probability: 1 };
    for (const decisions of [[write('REFINE')], [write('REFINE'), saidAt]]) {
      for (const action of ['REFINE', 'CORRECT'] as const) {
        const t = timeline([old(decisions, { updatedAt: day(400) })]);
        await t.say('auth on port 5000', day(11), action);
        expect([decisions, (await t.current()).text]).toEqual([decisions, 'auth on port 5000']);
        // From here on the order is known again.
        await t.say('auth on port 3500', day(9), action);
        expect([decisions, (await t.current()).text]).toEqual([decisions, 'auth on port 5000']);
      }
    }
  });

  it('late.a-memory-ended-by-a-fact-to-come-keeps-its-time-until-then', async () => {
    // It holds until the new fact starts, so a turn in between still refines it.
    const t = timeline([old([write('CORRECT')])]);
    t.savedAt(day(12));
    await t.say('auth on port 5000 starting 2026-04-20', day(11), 'SUPERSEDE');
    t.about('old');
    await t.say('auth on port 4000 over TLS', day(11, 1), 'REFINE');
    expect((await t.store.get(TG, 'old'))?.text).toBe('auth on port 4000 over TLS');
  });

  it('late.a-refine-by-an-older-install-does-not-keep-the-time-of-the-text-before-it', async () => {
    const t = timeline();
    await t.say('auth on port 3000', day(0));
    await t.say('auth on port 3500', day(2), 'REFINE');
    // An install without this change refines it on day 20 and saves it then: it copies the
    // decisions it finds and appends its own.
    const m = await t.current();
    await t.store.upsert(TG, {
      ...m,
      text: 'auth on port 4000',
      updatedAt: day(20),
      source: {
        ...m.source,
        decisions: [
          ...m.source.decisions,
          { ...previous, answer: 'auth on port 3500' },
          write('REFINE'),
        ],
      },
    });
    await t.say('auth on port 3700', day(10), 'REFINE');
    expect((await t.current()).text).toBe('auth on port 4000');
    await t.say('auth on port 5000', day(21), 'REFINE');
    expect((await t.current()).text).toBe('auth on port 5000');
  });
});
