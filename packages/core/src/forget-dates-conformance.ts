/**
 * Forgetting a memory takes the dates only its text stated out of the memories around it (CON-212):
 * those of a later memory that restated it, those a correction copied, and the end the memory
 * before was given. A forget never makes a memory current that was not. Every memory here is
 * written by `observe`, so it has the shape the write path gives it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MemoryStore, MemoryWriter, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { consolidateGrant } from './consolidate.js';
import { forgetMemory } from './forget.js';
import { isVisible } from './fusion.js';
import { localGrant } from './grant.js';
import { seededRng } from './isolation.js';
import { textSaidAt, withSaidAt } from './late.js';
import { isCurrent, type Memory } from './model.js';
import { observe } from './observe.js';
import { localScope } from './scope.js';
import { TG, vec } from './store-conformance.js';
import { carriedInterval, intervalDecision, startBefore } from './temporal.js';

type Action = 'ADD' | 'REFINE' | 'SUPERSEDE' | 'CORRECT';
const MINUTE = 60_000;

/** The settings of an Oort with none set. */
function defaults() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-forget-dates-'));
  const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
  fs.rmSync(home, { recursive: true });
  return config;
}

/** A store turns are said to, each about the memory named, and one of them forgotten. */
function storyIn(store: MemoryStore) {
  const config = defaults();
  let clock = 0;
  const written = (text: string): WrittenMemory => ({
    text,
    stub: text.toLowerCase().replace(/\.$/, ''),
    entities: [],
    type: 'semantic',
  });
  const get = async (id: string): Promise<Memory> => (await store.get(TG, id))!;
  return {
    store,
    config,
    get,
    /** Says `text` at `at` about the memory `about`, saved a minute later or at `savedAt`. */
    async say(
      text: string,
      at: string,
      action: Action = 'ADD',
      about: string | null = null,
      savedAt = new Date(Date.parse(at) + MINUTE).toISOString(),
    ): Promise<string> {
      clock = Date.parse(savedAt);
      const r = await observe(
        { userText: text, assistantText: '', toolSummaries: [], at },
        localScope(),
        {
          store,
          config,
          now: new Date(clock),
          embed: { dimension: 4, embed: async (texts) => texts.map(() => vec(1, 2, 3, 4)) },
          decide: {
            gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
            reconcile: async () => [
              { candidateId: about, action, probability: 0.9, decisions: [] },
            ],
          },
          write: { write: async () => written(text) },
        },
      );
      return r.memoryId!;
    },
    /** Forgets `id` at `now`; the writer answers with what `answers` holds for the text it gets. */
    async forget(
      id: string,
      now: string,
      answers: Record<string, string> = {},
      through: MemoryStore = store,
    ) {
      const write: MemoryWriter = {
        write: () => Promise.reject(new Error('not used')),
        rewriteCurrent: async (m) => {
          const text = answers[m.text];
          if (text === undefined) throw new Error(`no answer for: ${m.text}`);
          return { ...written(text), type: m.type };
        },
      };
      return forgetMemory({ store: through, write, now: new Date(now) }, TG, id);
    },
  };
}

type Story = ReturnType<typeof storyIn>;

const validity = (m: Memory) => [m.validFrom, m.validTo];
const asOf = (m: Memory, now: string, at: string): boolean =>
  isVisible(m, new Date(now), { mode: 'as-of', asOf: at });
const knownAt = (m: Memory, now: string, at: string): boolean =>
  isVisible(m, new Date(now), { mode: 'known-at', knownAt: at });
/** The millisecond before `iso`: where a memory that had ended when it was said starts. */
const before = (iso: string): string => new Date(Date.parse(iso) - 1).toISOString();

/** A memory as versions before 0.12.0 wrote it: when its text was said is not recorded. */
const withoutSaidAt = (m: Memory): Memory => ({
  ...m,
  source: { ...m.source, decisions: m.source.decisions.filter((d) => d.question !== 'said-at') },
});

/**
 * A correction as versions before CON-270 saved it when it starts after its prior's end: it took
 * that end, and its start was moved back to the day before.
 */
const withOldEnd = (m: Memory, end: string): Memory => ({
  ...m,
  validFrom: startBefore(end, end),
  validTo: end,
});

const SAID = '2026-11-02T10:00:00.000Z';
const NOW = '2026-12-20T09:00:00.000Z';
/** A forget before the end the texts below state. */
const AHEAD = '2026-11-18T09:00:00.000Z';
const FREEZE = {
  first: 'The freeze runs until 2026-12-01.',
  later: 'The freeze, still until 2026-12-01, now blocks hotfixes.',
  current: 'The freeze now blocks hotfixes.',
};
const PAST = {
  first: 'The freeze is planned for 2026-10-01.',
  later: 'The freeze ran from 2026-10-01 to 2026-10-08.',
  current: 'The freeze ran to 2026-10-08.',
};
const LIVE = {
  first: 'The release went live on 2026-10-01.',
  later: 'The release is live since 2026-10-01.',
  current: 'The release is live.',
};

/**
 * What a forget does to the dates around the forgotten memory, in any store: fixed cases, then
 * `chains` random ones. `raw` is all a store keeps, as text and with its times as ISO dates, so
 * that a date left in a table of its own (an index, a side table) is found too.
 */
export function forgetDatesConformance(
  name: string,
  make: () => Promise<MemoryStore>,
  opts: { chains?: number; raw?: (store: MemoryStore) => string } = {},
): void {
  const open: MemoryStore[] = [];
  const story = async (): Promise<Story> => {
    open.push(await make());
    return storyIn(open.at(-1)!);
  };
  afterEach(async () => {
    for (const store of open.splice(0)) await store.close();
  });

  describe(`forget dates: ${name}`, () => {
    describe('forget: a memory that had ended stays ended', () => {
      it('forget-dates.an-end-past-when-it-was-said-becomes-that-time', async () => {
        const s = await story();
        const a = await s.say(PAST.first, '2026-11-01T10:00:00.000Z');
        const b = await s.say(PAST.later, SAID, 'SUPERSEDE', a);
        expect(validity(await s.get(b))).toEqual([
          '2026-10-01T00:00:00.000Z',
          '2026-10-09T00:00:00.000Z',
        ]);
        const r = await s.forget(a, NOW, { [PAST.later]: PAST.current });
        expect(r.rewritten).toEqual([{ id: b, text: PAST.current }]);
        const after = await s.get(b);
        // It had ended when it was said, on a day that is forgotten: it holds at no other time.
        expect(validity(after)).toEqual([before(SAID), SAID]);
        for (const t of ['2026-10-05T00:00:00.000Z', '2026-11-02T00:00:00.000Z', SAID, NOW]) {
          expect([t, asOf(after, NOW, t)]).toEqual([t, false]);
          expect([t, knownAt(after, NOW, t)]).toEqual([t, false]);
        }
        expect(isCurrent(after, new Date(NOW))).toBe(false);
      });

      it('forget-dates.an-end-past-at-the-forget-becomes-the-forget', async () => {
        const s = await story();
        const a = await s.say(FREEZE.first, '2026-11-01T10:00:00.000Z');
        const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
        expect((await s.get(b)).validTo).toBe('2026-12-02T00:00:00.000Z');
        await s.forget(a, NOW, { [FREEZE.later]: FREEZE.current });
        const after = await s.get(b);
        expect(validity(after)).toEqual([SAID, NOW]);
        expect(isCurrent(after, new Date(NOW))).toBe(false);
        expect(asOf(after, NOW, '2026-11-20T00:00:00.000Z')).toBe(true);
        expect(knownAt(after, NOW, '2026-11-20T00:00:00.000Z')).toBe(true);
        expect(asOf(after, '2027-02-01T00:00:00.000Z', '2027-01-20T00:00:00.000Z')).toBe(false);
      });

      it('forget-dates.a-memory-consolidation-expired-stays-expired', async () => {
        const s = await story();
        const a = await s.say(FREEZE.first, '2026-11-01T10:00:00.000Z');
        const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
        const expired = new Date('2026-12-03T04:00:00.000Z');
        await consolidateGrant(TG, { store: s.store, config: s.config, now: expired });
        expect((await s.get(b)).endReason).toBe('expired');
        await s.forget(a, NOW, { [FREEZE.later]: FREEZE.current });
        const after = await s.get(b);
        expect(validity(after)).toEqual([SAID, NOW]);
        expect([after.expiredAt, after.endReason]).toEqual([expired.toISOString(), 'expired']);
        expect(asOf(after, '2027-02-01T00:00:00.000Z', '2027-01-20T00:00:00.000Z')).toBe(false);
        expect(knownAt(after, NOW, '2026-12-10T00:00:00.000Z')).toBe(false);
      });

      it('forget-dates.an-end-still-ahead-goes-and-the-memory-stays-current', async () => {
        const s = await story();
        const a = await s.say(FREEZE.first, '2026-11-01T10:00:00.000Z');
        const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
        await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current });
        const after = await s.get(b);
        expect(validity(after)).toEqual([SAID, null]);
        expect(isCurrent(after, new Date(AHEAD))).toBe(true);
        expect(isCurrent(after, new Date('2027-01-01'))).toBe(true);
      });

      it('forget-dates.a-later-end-the-new-text-states-does-not-bring-it-back', async () => {
        const s = await story();
        const later = 'The freeze, first until 2026-10-15, now runs until 2026-12-30.';
        const a = await s.say('The freeze was set for 2026-10-15.', '2026-10-10T10:00:00.000Z');
        const b = await s.say(later, SAID, 'SUPERSEDE', a);
        // Versions before 0.13.0 took the first of two ends, and recorded it: stored as ended.
        const m = await s.get(b);
        expect(validity(m)).toEqual([SAID, null]);
        const [validFrom, validTo] = ['2026-10-15T00:00:00.000Z', '2026-10-16T00:00:00.000Z'];
        const read = [...intervalDecision({ validTo }), ...m.source.decisions];
        const decisions = withSaidAt(read, Date.parse(SAID));
        await s.store.upsert(TG, { ...m, validFrom, validTo, source: { ...m.source, decisions } });
        await s.forget(a, NOW, { [later]: 'The freeze now runs until 2026-12-30.' });
        const after = await s.get(b);
        expect(validity(after)).toEqual([before(SAID), SAID]);
      });

      it('forget-dates.a-start-still-ahead-goes-and-the-plan-does-not-become-current', async () => {
        const s = await story();
        const later = 'Starting 2027-01-05 the office is in Lyon.';
        const p = await s.say('The office is in Paris.', '2026-10-01T10:00:00.000Z');
        const a = await s.say(
          'Starting 2027-01-05 the office is in Berlin.',
          '2026-11-01T10:00:00.000Z',
          'SUPERSEDE',
          p,
        );
        const b = await s.say(later, SAID, 'CORRECT', a);
        expect((await s.get(b)).validFrom).toBe('2027-01-05T00:00:00.000Z');
        expect((await s.get(p)).validTo).toBe('2027-01-05T00:00:00.000Z');
        await s.forget(a, NOW, { [later]: 'The office is in Lyon.' });
        const [plan, paris] = [await s.get(b), await s.get(p)];
        for (const t of [NOW, '2027-01-06T00:00:00.000Z']) {
          expect([t, isCurrent(plan, new Date(t))]).toEqual([t, false]);
          // What holds now still does, and no longer ends on the forgotten day.
          expect([t, isCurrent(paris, new Date(t))]).toEqual([t, true]);
        }
        expect(validity(plan)).toEqual([before(SAID), SAID]);
        expect([paris.validTo, paris.endReason]).toEqual([null, null]);
      });
    });

    describe('forget: the turn a memory was written in', () => {
      const A = '2026-11-01T10:00:00.000Z';
      const LATE = '2026-11-02T15:00:00.000Z';
      const SAVED = '2026-11-05T09:00:00.000Z';

      it('forget-dates.a-memory-saved-late-starts-when-it-was-said', async () => {
        const s = await story();
        const a = await s.say(LIVE.first, A);
        const b = await s.say(LIVE.later, LATE, 'SUPERSEDE', a, SAVED);
        expect((await s.get(b)).validFrom).toBe('2026-10-01T00:00:00.000Z');
        await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
        const after = await s.get(b);
        expect(validity(after)).toEqual([LATE, null]);
        expect(new Date(textSaidAt(after)).toISOString()).toBe(LATE);
      });

      it('forget-dates.with-no-time-recorded-it-is-the-noon-of-the-day-it-was-said', async () => {
        const s = await story();
        const a = await s.say(LIVE.first, A);
        const b = await s.say(LIVE.later, LATE, 'SUPERSEDE', a, SAVED);
        // Saved before 0.12.0, which records when a text was said.
        await s.store.upsert(TG, withoutSaidAt(await s.get(b)));
        await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
        expect(validity(await s.get(b))).toEqual(['2026-11-02T12:00:00.000Z', null]);
      });

      it('forget-dates.a-recorded-time-outside-the-day-it-was-said-is-not-used', async () => {
        const s = await story();
        const a = await s.say(LIVE.first, A);
        // A clock a day ahead: the text is of the 3rd, and what is recorded is the save on the 2nd.
        const b = await s.say(LIVE.later, '2026-11-03T15:00:00.000Z', 'SUPERSEDE', a, SAID);
        const m = await s.get(b);
        expect(m.occurred!.at(-1)!.from).toBe('2026-11-03T00:00:00.000Z');
        expect(m.source.decisions.at(-1)).toMatchObject({ question: 'said-at', answer: SAID });
        await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
        expect(validity(await s.get(b))).toEqual(['2026-11-03T12:00:00.000Z', null]);
      });

      it('forget-dates.a-date-the-caller-set-beside-the-day-it-was-said-goes-too', async () => {
        const s = await story();
        const later = 'The deploy on 2026-10-01 used build 2.5.';
        const a = await s.say('The deploy of build 2.4 was on 2026-10-01.', A);
        const b = await s.say(later, SAID, 'SUPERSEDE', a);
        const m = await s.get(b);
        const mention = m.occurred!.at(-1)!;
        expect(mention.source).toBe('mention');
        // No text says it, so nothing tells it from a date the old text stated.
        const set = {
          from: '2025-05-20T00:00:00.000Z',
          to: '2025-05-21T00:00:00.000Z',
          precision: 'day' as const,
          source: 'explicit' as const,
        };
        await s.store.upsert(TG, { ...m, occurred: [set, mention] });
        await s.forget(a, NOW, { [later]: 'The deploy used build 2.5.' });
        expect((await s.get(b)).occurred).toEqual([mention]);
      });

      it('forget-dates.the-bounds-of-a-rewrite-are-recorded-with-that-rewrite', async () => {
        const s = await story();
        const later = 'The freeze, set until 2026-12-01 before, runs until 2026-12-24.';
        const a = await s.say(FREEZE.first, A);
        const b = await s.say(later, SAID, 'SUPERSEDE', a);
        await s.forget(a, AHEAD, { [later]: 'The freeze runs until 2026-12-24.' });
        const after = await s.get(b);
        expect(validity(after)).toEqual([SAID, '2026-12-25T00:00:00.000Z']);
        // A write's decisions end at its last one: one after `rewritten` would be the next write's.
        expect(after.source.decisions.map((d) => d.question).slice(-4)).toEqual([
          'action',
          'interval',
          'rewritten',
          'said-at',
        ]);
      });
    });

    describe('forget: the memories around a changed one', () => {
      const A = '2026-11-01T10:00:00.000Z';
      const CORRECTED = '2026-11-03T10:00:00.000Z';
      const correction = 'Correction: it blocks hotfixes and merges.';

      /** a, restated by b, which c corrects: c copied the end b's text set. */
      async function corrected() {
        const s = await story();
        const a = await s.say(FREEZE.first, A);
        const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
        const c = await s.say(correction, CORRECTED, 'CORRECT', b);
        expect(validity(await s.get(c))).toEqual([SAID, '2026-12-02T00:00:00.000Z']);
        return { s, a, b, c };
      }

      /** The store of `s`, with `meanwhile` run before each guarded write that holds `id`. */
      const racing = (
        s: Story,
        id: string,
        meanwhile: (n: number) => Partial<Memory> | undefined,
      ): MemoryStore => {
        let n = 0;
        return {
          ...s.store,
          upsertManyIfUnchanged: async (g, writes) => {
            const change = writes.some((w) => w.was.id === id) ? meanwhile(n++) : undefined;
            if (change !== undefined) await s.store.upsert(TG, { ...(await s.get(id)), ...change });
            return s.store.upsertManyIfUnchanged!(g, writes);
          },
        };
      };

      it('forget-dates.a-correction-keeps-its-end-when-the-rewrite-did-not-land', async () => {
        const { s, a, b, c } = await corrected();
        const was = [await s.get(b), await s.get(c)].map(validity);
        const meanwhile = racing(s, b, () => ({ updatedAt: '2026-11-17T00:00:00.000Z' }));
        const r = await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current }, meanwhile);
        expect(r).toEqual({
          forgotten: a,
          rewritten: [],
          notRewritten: [{ id: b, reason: 'changed' }],
        });
        expect([await s.get(b), await s.get(c)].map(validity)).toEqual(was);
      });

      it('forget-dates.a-correction-changed-meanwhile-gets-the-new-end-too', async () => {
        const { s, a, b, c } = await corrected();
        const meanwhile = racing(s, c, (n) =>
          n === 0 ? { salience: 0.9, updatedAt: '2026-11-17T00:00:00.000Z' } : undefined,
        );
        const r = await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current }, meanwhile);
        expect(r).toEqual({
          forgotten: a,
          rewritten: [{ id: b, text: FREEZE.current }],
          notRewritten: [],
        });
        const after = await s.get(c);
        expect(validity(after)).toEqual([SAID, null]);
        expect([after.text, after.salience]).toEqual([correction, 0.9]);
      });

      it('forget-dates.a-correction-whose-link-lost-the-race-takes-no-forgotten-end', async () => {
        const s = await story();
        const a = await s.say(FREEZE.first, A);
        const text = 'Correction: it blocks merges since October 20.';
        const c = await s.say(text, CORRECTED, 'CORRECT', a);
        const start = '2026-10-20T00:00:00.000Z';
        expect(validity(await s.get(c))).toEqual([start, '2026-12-02T00:00:00.000Z']);
        const meanwhile = racing(s, c, (n) =>
          n === 0 ? { updatedAt: '2026-11-17T00:00:00.000Z' } : undefined,
        );
        await s.forget(a, AHEAD, {}, meanwhile);
        // It still points at the forgotten one, whose text gives no end any more.
        expect((await s.get(c)).supersedes).toBe(a);
        expect(validity(await s.get(c))).toEqual([start, null]);
      });

      it('forget-dates.a-memory-before-whose-link-lost-the-race-takes-no-forgotten-start', async () => {
        const s = await story();
        const a = await s.say('The dev server runs on port 3000.', '2026-10-30T10:00:00.000Z');
        const plan = 'The dev server runs on port 4000 since 2026-11-25.';
        const p = await s.say(plan, A, 'SUPERSEDE', a);
        const next = 'The dev server runs on port 4001 since 2026-12-10.';
        await s.say(next, CORRECTED, 'SUPERSEDE', p);
        const meanwhile = racing(s, a, (n) =>
          n === 0 ? { updatedAt: '2026-11-17T00:00:00.000Z' } : undefined,
        );
        await s.forget(p, AHEAD, {}, meanwhile);
        expect((await s.get(a)).supersededBy).toBe(p);
        expect((await s.get(a)).validTo).toBe('2026-12-10T00:00:00.000Z');
      });

      it('forget-dates.a-correction-that-keeps-changing-is-reported', async () => {
        const { s, a, b, c } = await corrected();
        const meanwhile = racing(s, c, (n) => ({
          updatedAt: new Date(Date.parse(AHEAD) + (n + 1) * MINUTE).toISOString(),
        }));
        const r = await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current }, meanwhile);
        expect(r.rewritten).toEqual([{ id: b, text: FREEZE.current }]);
        expect(r.notRewritten).toEqual([{ id: c, reason: 'changed' }]);
      });

      it('forget-dates.a-memory-before-takes-no-forgotten-start-from-one-that-keeps-it', async () => {
        const s = await story();
        const a = await s.say('The dev server runs on port 3000.', '2026-10-30T10:00:00.000Z');
        const plan = 'The dev server runs on port 4000 since 2026-11-25.';
        const p = await s.say(plan, A, 'SUPERSEDE', a);
        const c = await s.say('Correction: it is port 4001.', CORRECTED, 'CORRECT', p);
        const busy = racing(s, c, (n) => ({ updatedAt: `2026-11-17T00:00:0${n % 10}.000Z` }));
        const r = await s.forget(p, AHEAD, {}, busy);
        expect(r.notRewritten).toEqual([{ id: c, reason: 'changed' }]);
        // It took the plan's start, and its own text states none.
        expect((await s.get(c)).validFrom).toBe('2026-11-25T00:00:00.000Z');
        expect((await s.get(a)).validTo).toBeNull();
      });

      it('forget-dates.when-a-correction-was-said-does-not-move', async () => {
        const { s, a, c } = await corrected();
        await s.store.upsert(TG, withoutSaidAt(await s.get(c)));
        const was = textSaidAt(await s.get(c));
        await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current });
        const after = await s.get(c);
        expect(after.validTo).toBeNull();
        expect(textSaidAt(after)).toBe(was);
        // So a turn said after it and saved after the forget still counts as newer.
        await s.say('It blocks merges only.', '2026-11-10T10:00:00.000Z', 'REFINE', c, NOW);
        expect((await s.get(c)).text).toBe('It blocks merges only.');
      });

      it('forget-dates.a-correction-of-an-ended-memory-stays-ended', async () => {
        const { s, a, b, c } = await corrected();
        await s.forget(a, NOW, { [FREEZE.later]: FREEZE.current });
        expect([await s.get(b), await s.get(c)].map(validity)).toEqual([
          [SAID, NOW],
          [SAID, NOW],
        ]);
      });

      it('forget-dates.a-superseded-correction-loses-the-start-it-copied', async () => {
        const s = await story();
        const a = await s.say(LIVE.first, A);
        const b = await s.say(LIVE.later, SAID, 'SUPERSEDE', a);
        const c = await s.say('Correction: it is the beta release.', CORRECTED, 'CORRECT', b);
        await s.say('The stable release is out.', '2026-11-09T10:00:00.000Z', 'SUPERSEDE', c);
        expect((await s.get(c)).validFrom).toBe('2026-10-01T00:00:00.000Z');
        await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
        expect(validity(await s.get(c))).toEqual([SAID, '2026-11-09T10:00:00.000Z']);
      });

      it('forget-dates.the-memory-before-a-rewritten-one-ends-where-that-now-starts', async () => {
        const s = await story();
        const later = 'The release is live since 2026-10-15.';
        const a = await s.say('The release goes live on 2026-10-15.', '2026-09-19T10:00:00.000Z');
        const b = await s.say(
          'The release has a beta.',
          '2026-09-25T10:00:00.000Z',
          'SUPERSEDE',
          a,
        );
        const c = await s.say(later, SAID, 'SUPERSEDE', b);
        expect((await s.get(b)).validTo).toBe('2026-10-15T00:00:00.000Z');
        await s.forget(a, NOW, { [later]: LIVE.current });
        const [beta, live] = [await s.get(b), await s.get(c)];
        expect(validity(beta)).toEqual(['2026-09-25T10:00:00.000Z', SAID]);
        expect(validity(live)).toEqual([SAID, null]);
        // One of the two at any time, and never the earlier one again.
        for (const [t, was] of [
          ['2026-10-20T00:00:00.000Z', beta],
          ['2026-11-20T00:00:00.000Z', live],
        ] as const) {
          expect([beta, live].filter((m) => asOf(m, NOW, t)).map((m) => m.id)).toEqual([was.id]);
        }
        expect(isCurrent(beta, new Date(NOW))).toBe(false);
      });

      it('forget-dates.the-memory-before-the-forgotten-one-loses-its-date', async () => {
        const s = await story();
        const later = 'The dev server port changed from 3000 to 8080.';
        const p = await s.say('The dev server runs on port 2000.', '2026-09-01T10:00:00.000Z');
        const a = await s.say(
          'Since 2026-10-01 the dev server runs on port 3000.',
          A,
          'SUPERSEDE',
          p,
        );
        const b = await s.say(later, SAID, 'SUPERSEDE', a);
        expect((await s.get(p)).validTo).toBe('2026-10-01T00:00:00.000Z');
        await s.forget(a, NOW, { [later]: 'The dev server port is 8080.' });
        expect(validity(await s.get(p))).toEqual(['2026-09-01T10:00:00.000Z', A]);
        expect(validity(await s.get(b))).toEqual([SAID, null]);
      });

      it('forget-dates.with-no-date-stated-only-the-links-of-its-neighbours-change', async () => {
        const s = await story();
        const later = 'The dev server port changed from 3000 to 8080.';
        const p = await s.say('The dev server runs on port 2000.', '2026-09-01T10:00:00.000Z');
        const a = await s.say('The dev server runs on port 3000.', A, 'SUPERSEDE', p);
        const b = await s.say(later, SAID, 'SUPERSEDE', a);
        const was = [await s.get(p), await s.get(b)].map(validity);
        const writes: string[][] = [];
        const counted: MemoryStore = {
          ...s.store,
          upsertManyIfUnchanged: async (g, ws) => {
            writes.push(ws.map((w) => w.was.id).sort());
            return s.store.upsertManyIfUnchanged!(g, ws);
          },
        };
        await s.forget(a, NOW, { [later]: 'The dev server port is 8080.' }, counted);
        expect([await s.get(p), await s.get(b)].map(validity)).toEqual(was);
        expect(writes).toEqual([[p, b].sort()]);
      });

      it('forget-dates.an-end-its-own-text-states-stays', async () => {
        const s = await story();
        const p = await s.say('The freeze runs until 2026-11-30.', A);
        const a = await s.say('Starting 2026-12-01 the freeze is lifted.', SAID, 'SUPERSEDE', p);
        expect((await s.get(p)).validTo).toBe('2026-12-01T00:00:00.000Z');
        await s.forget(a, NOW);
        expect(validity(await s.get(p))).toEqual([A, '2026-12-01T00:00:00.000Z']);
      });

      it('forget-dates.a-correction-of-the-forgotten-one-loses-the-dates-it-copied', async () => {
        const s = await story();
        const a = await s.say('Since 2026-10-05 the freeze blocks hotfixes until 2026-12-01.', A);
        const b = await s.say('Correction: it blocks merges.', SAID, 'CORRECT', a);
        const [from, to] = validity(await s.get(b));
        expect([from, to]).toEqual(['2026-10-05T00:00:00.000Z', '2026-12-02T00:00:00.000Z']);
        const cold = { ...(await s.get(b)), embedding: vec(1, 2, 3, 4) };
        expect((await s.store.coldPut(TG, cold)).skipped).toEqual([]);
        const r = await s.forget(a, AHEAD);
        expect(r.notRewritten).toEqual([]);
        expect(validity(await s.get(b))).toEqual([A, null]);
        // Its cold copy held them too.
        expect(await s.store.coldGet(TG, b)).toBeNull();
      });
    });

    describe('forget: a plan, and ends that two memories can give', () => {
      const A = '2026-11-01T10:00:00.000Z';
      const C = '2026-11-03T10:00:00.000Z';
      const current = async (s: Story, ids: string[], at: string) => {
        const out: string[] = [];
        for (const id of ids) if (isCurrent(await s.get(id), new Date(at))) out.push(id);
        return out;
      };

      it('forget-dates.a-plan-its-new-text-still-states-stays-current', async () => {
        const s = await story();
        const plan = 'My vacation, before in cabin 7102, is from December 20 until January 5.';
        const first = await s.say('Cabin 7102 is booked.', A);
        const c = await s.say(plan, SAID, 'CORRECT', first);
        const was = validity(await s.get(c));
        expect(was).toEqual([A, '2027-01-06T00:00:00.000Z']);
        const next = 'My vacation is from December 20 until January 5.';
        const r = await s.forget(first, AHEAD, { [plan]: next });
        expect(r.rewritten).toEqual([{ id: c, text: next }]);
        expect(validity(await s.get(c))).toEqual(was);
      });

      it('forget-dates.a-plan-keeps-its-start-when-only-its-end-goes', async () => {
        const s = await story();
        const later = 'The freeze, still until 2026-12-24, starting 2026-12-10 blocks hotfixes.';
        const a = await s.say('The freeze ends on 2026-12-24.', A);
        const b = await s.say(later, SAID, 'ADD');
        await s.store.upsertMany(TG, [
          { ...(await s.get(a)), supersededBy: b },
          { ...(await s.get(b)), supersedes: a },
        ]);
        expect(validity(await s.get(b))).toEqual([SAID, '2026-12-25T00:00:00.000Z']);
        await s.forget(a, AHEAD, { [later]: 'The freeze starting 2026-12-10 blocks hotfixes.' });
        // Found since it was said: a forget does not take it away until December 10.
        expect(validity(await s.get(b))).toEqual([SAID, null]);
      });

      it('forget-dates.a-planned-correction-follows-the-start-it-took', async () => {
        const s = await story();
        const a = await s.say('Since 2026-10-05 the freeze blocks hotfixes until 2026-12-01.', A);
        const plan = 'Correction: the freeze is from December 10 until December 20.';
        const c = await s.say(plan, C, 'CORRECT', a);
        // It holds since the fact it corrects did, and its own start is in the `interval` decision.
        expect(validity(await s.get(c))).toEqual([
          '2026-10-05T00:00:00.000Z',
          '2026-12-21T00:00:00.000Z',
        ]);
        await s.forget(a, AHEAD);
        expect(validity(await s.get(c))).toEqual([A, '2026-12-21T00:00:00.000Z']);
      });

      it('forget-dates.a-correction-moved-before-the-end-it-took-starts-when-it-says', async () => {
        const s = await story();
        const p = await s.say('Deploys are open.', '2026-10-31T10:00:00.000Z');
        const plan = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
        const a = await s.say(plan, A, 'SUPERSEDE', p);
        const c = await s.say('Correction: the freeze is starting 2027-01-05.', C, 'CORRECT', a);
        await s.store.upsert(TG, withOldEnd(await s.get(c), '2026-12-21T00:00:00.000Z'));
        expect((await s.get(c)).validFrom).toBe('2026-12-20T00:00:00.000Z');
        await s.forget(a, AHEAD);
        expect(validity(await s.get(c))).toEqual(['2027-01-05T00:00:00.000Z', null]);
      });

      it('forget-dates.a-start-it-took-and-moved-before-its-own-end-goes-too', async () => {
        const s = await story();
        const plan = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
        const text = 'Deploys, still from 2026-12-10 to 2026-12-20, are frozen until 2026-12-02.';
        const next = 'Deploys are frozen until 2026-12-02.';
        const p = await s.say('Deploys are open.', '2026-10-31T10:00:00.000Z');
        const a = await s.say(plan, A, 'SUPERSEDE', p);
        const c = await s.say(text, C, 'CORRECT', a);
        expect(validity(await s.get(c))).toEqual(validity(await s.get(a)));
        const r = await s.forget(a, AHEAD, { [text]: next });
        expect(r.rewritten).toEqual([{ id: c, text: next }]);
        // It waited, and nothing says any more when it begins: not the day before its new end. It
        // held at no time, also not from when the plan was said.
        expect(validity(await s.get(c))).toEqual([before(C), C]);
        expect(isCurrent(await s.get(c), new Date('2026-12-02T12:00:00.000Z'))).toBe(false);
      });

      it('forget-dates.a-corrected-correction-stays-corrected', async () => {
        const s = await story();
        const p = await s.say('Deploys are open.', '2026-10-31T10:00:00.000Z');
        const plan = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
        const a = await s.say(plan, A, 'SUPERSEDE', p);
        const c = await s.say('Correction: the freeze is starting 2027-01-05.', C, 'CORRECT', a);
        await s.store.upsert(TG, withOldEnd(await s.get(c), '2026-12-21T00:00:00.000Z'));
        const d = await s.say(
          'Correction: it blocks merges.',
          '2026-11-04T10:00:00.000Z',
          'CORRECT',
          c,
        );
        const was = await s.get(c);
        // On the one day c would hold by its dates, had d not corrected it.
        await s.forget(a, NOW);
        const after = await s.get(c);
        expect(validity(after)).toEqual([C, NOW]);
        expect([after.endReason, after.expiredAt]).toEqual(['corrected', was.expiredAt]);
        expect(isCurrent(await s.get(d), new Date(NOW))).toBe(true);
      });

      it('forget-dates.a-correction-moved-before-an-end-that-is-still-stated-starts-when-it-says', async () => {
        const s = await story();
        const plan = 'Deploys, before on build 7102, are frozen from 2026-12-10 until 2026-12-20.';
        const next = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
        const p = await s.say('Deploys are open on build 7102.', A);
        const a = await s.say(plan, SAID, 'SUPERSEDE', p);
        const c = await s.say('Correction: the freeze is starting 2027-01-05.', C, 'CORRECT', a);
        await s.store.upsert(TG, withOldEnd(await s.get(c), '2026-12-21T00:00:00.000Z'));
        const r = await s.forget(p, AHEAD, { [plan]: next });
        expect(r.rewritten).toEqual([{ id: a, text: next }]);
        // As it is saved now: the plan still ends then, and what starts after that does not.
        expect(validity(await s.get(c))).toEqual(['2027-01-05T00:00:00.000Z', null]);
      });

      it('forget-dates.a-plan-is-moved-again-after-the-first-one-was-forgotten', async () => {
        const s = await story();
        const moved = 'My vacation, before in cabin 7102, is now from January 10 until January 19.';
        const next = 'My vacation is now from January 10 until January 19.';
        const a = await s.say('My vacation in cabin 7102 is from December 21 until January 5.', A);
        const b = await s.say(moved, SAID, 'SUPERSEDE', a);
        const r = await s.forget(a, '2026-11-04T10:00:00.000Z', { [moved]: next });
        expect(r.rewritten).toEqual([{ id: b, text: next }]);
        expect(await current(s, [b], '2026-11-05T10:00:00.000Z')).toEqual([b]);
        const again = 'My vacation is now from February 1 until February 7.';
        const c = await s.say(again, '2026-11-09T10:00:00.000Z', 'SUPERSEDE', b);
        expect(await current(s, [b, c], '2026-11-10T10:00:00.000Z')).toEqual([c]);
        expect(await current(s, [b, c], '2027-01-15T10:00:00.000Z')).toEqual([c]);
      });

      it('forget-dates.the-memory-before-goes-back-to-the-end-it-states-itself', async () => {
        const s = await story();
        const P = '2026-09-01T10:00:00.000Z';
        const p = await s.say('The dev server runs on port 2000 until October 15.', P);
        const a = await s.say('Since 2026-10-01 the dev server runs on port 3000.', A);
        // Linked by hand, as an import can: said when the one before had ended.
        const [was, next] = [await s.get(p), await s.get(a)];
        await s.store.upsertMany(TG, [
          { ...was, validTo: next.validFrom, endReason: 'superseded', supersededBy: a },
          { ...next, supersedes: p },
        ]);
        await s.forget(a, NOW);
        // Not where the forgotten one was said: it had ended by then.
        expect(validity(await s.get(p))).toEqual([P, '2026-10-16T00:00:00.000Z']);
      });

      it.each(['its-own', 'taken'])(
        'forget-dates.a-memory-that-still-holds-goes-back-to-%s-end',
        async (whose) => {
          const s = await story();
          const text = 'The freeze runs until December 31.';
          let p = await s.say(text, '2026-10-31T10:00:00.000Z');
          if (whose === 'taken') p = await s.say('Correction: it blocks merges.', A, 'CORRECT', p);
          const lifted = 'Starting 2026-12-10 the freeze is lifted.';
          const a = await s.say(lifted, SAID, 'SUPERSEDE', p);
          expect((await s.get(p)).validTo).toBe('2026-12-10T00:00:00.000Z');
          await s.forget(a, AHEAD);
          expect((await s.get(p)).validTo).toBe('2027-01-01T00:00:00.000Z');
        },
      );

      it('forget-dates.a-superseded-memory-that-ended-on-the-forgotten-day-ends-at-the-next', async () => {
        const s = await story();
        const a = await s.say(FREEZE.first, A);
        const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
        const c = await s.say('Correction: it blocks merges.', C, 'CORRECT', b);
        const lifted = 'Starting 2026-12-10 the freeze is lifted.';
        await s.say(lifted, '2026-11-05T10:00:00.000Z', 'SUPERSEDE', c);
        // Its own end, a week before the next one starts.
        expect((await s.get(c)).validTo).toBe('2026-12-02T00:00:00.000Z');
        await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current });
        expect(validity(await s.get(c))).toEqual([SAID, '2026-12-10T00:00:00.000Z']);

        const t = await story();
        const first = await t.say(FREEZE.first, A);
        const second = await t.say(FREEZE.later, SAID, 'SUPERSEDE', first);
        await t.say(lifted, '2026-11-05T10:00:00.000Z', 'SUPERSEDE', second);
        expect((await t.get(second)).validTo).toBe('2026-12-02T00:00:00.000Z');
        await t.forget(first, AHEAD, { [FREEZE.later]: FREEZE.current });
        expect(validity(await t.get(second))).toEqual([SAID, '2026-12-10T00:00:00.000Z']);
      });

      it('forget-dates.what-replaced-the-forgotten-one-takes-no-end-from-what-that-corrected', async () => {
        const s = await story();
        const first = 'The dev server runs on port 2000 until November 10.';
        const wrong = 'Correction: it runs on port 3000 since 2026-11-25 until 2027-02-10.';
        const later = 'The dev server, still since 2026-11-25, runs on port 5000.';
        const next = 'The dev server runs on port 5000.';
        const p = await s.say(first, '2026-09-01T10:00:00.000Z');
        const a = await s.say(wrong, '2026-09-20T10:00:00.000Z', 'CORRECT', p);
        const b = await s.say('The dev server runs on port 4000.', A, 'SUPERSEDE', a);
        const said = '2026-12-01T10:00:00.000Z';
        await s.say(later, said, 'SUPERSEDE', b);
        expect(validity(await s.get(b))).toEqual([A, '2026-11-25T00:00:00.000Z']);
        await s.forget(a, NOW, { [later]: next });
        // Linked to p now, but it never corrected it: p's end in November is not its own.
        expect((await s.get(b)).supersedes).toBe(p);
        expect(validity(await s.get(b))).toEqual([A, said]);
      });

      it('forget-dates.a-turn-saved-before-a-corrected-change-that-waits-ends-the-one-before', async () => {
        const s = await story();
        const first = 'The dev server runs on port 3000 from 2026-11-25 until 2027-02-10.';
        const text =
          'The dev server, still since 2026-11-25 and until 2027-02-10, runs on port 4000.';
        const next = 'The dev server runs on port 4000.';
        const change = 'Since 2027-03-20 the dev server runs on port 5000.';
        const a = await s.say(first, A);
        const b = await s.say(text, '2026-11-26T10:00:00.000Z', 'SUPERSEDE', a);
        const c = await s.say(change, '2026-11-27T10:00:00.000Z', 'SUPERSEDE', b);
        const d = await s.say('It is port 5001.', '2026-11-28T10:00:00.000Z', 'CORRECT', c);
        const said = '2026-12-01T10:00:00.000Z';
        const e = await s.say('The dev server runs on port 6000.', said, 'SUPERSEDE', d);
        // Closed when it was saved, and b did not end: a fault of saving, not of the forget. With no
        // correction in between, b ends there at once, and neither is current from then on.
        expect(await current(s, [b, c, d, e], NOW)).toEqual([b]);
        expect(validity(await s.get(b))[1]).toBe('2027-02-11T00:00:00.000Z');
        await s.forget(a, NOW, { [text]: next });
        // Only the forgotten end kept b past e.
        expect(validity(await s.get(b))[1]).toBe(said);
        expect(await current(s, [b, c, d, e], NOW)).toEqual([]);
      });

      describe('the memory before a plan, when the plan is forgotten', () => {
        const plan = 'The dev server runs on port 4000 since 2026-11-25.';
        const own = 'Correction: it is port 4001 since 2026-10-14.';
        const began = '2026-10-14T00:00:00.000Z';
        const at = '2026-11-02T21:38:00.000Z';
        /** Says `first`, the plan and then each of `later`, and forgets the plan. */
        const planned = async (first: string, later: string[], action: Action = 'CORRECT') => {
          const s = await story();
          const a = await s.say(first, '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const ids = [a];
          for (const text of later) {
            const said = `2026-11-02T${17 + ids.length}:30:00.000Z`;
            ids.push(await s.say(text, said, action, ids.length === 1 ? p : ids.at(-1)!));
          }
          expect((await s.get(a)).validTo).toBe('2026-11-25T00:00:00.000Z');
          const before = await current(s, ids, at);
          await s.forget(p, at);
          return { s, ids, before, first: await s.get(a) };
        };

        it('forget-dates.it-ends-where-the-one-after-the-gap-began', async () => {
          const r = await planned('The dev server runs on port 3000.', [own]);
          expect(r.before).toEqual(r.ids);
          expect(validity(r.first)).toEqual(['2026-09-02T10:00:00.000Z', began]);
          expect(r.first.endReason).toBe('superseded');
          expect(await current(r.s, r.ids, at)).toEqual([r.ids[1]]);
        });

        it('forget-dates.it-ends-where-it-starts-when-the-one-after-began-earlier', async () => {
          const r = await planned('Since 2026-10-20 the dev server runs on port 3000.', [own]);
          expect(validity(r.first)).toEqual([
            '2026-10-20T00:00:00.000Z',
            '2026-10-20T00:00:00.000Z',
          ]);
          expect(await current(r.s, r.ids, at)).toEqual([r.ids[1]]);
        });

        it('forget-dates.it-does-not-come-back-when-the-one-after-has-ended', async () => {
          const past = 'it is port 4001 from 2026-10-14 to 2026-10-20.';
          const r = await planned('The dev server runs on port 3000.', [`Correction: ${past}`]);
          expect(r.before).toEqual([r.ids[0]]);
          expect(validity(r.first)).toEqual(['2026-09-02T10:00:00.000Z', began]);
          expect(await current(r.s, r.ids, at)).toEqual([]);
          // Saved with no plan in between, it is the same (CON-264).
          const s = await story();
          const a = await s.say('The dev server runs on port 3000.', '2026-09-02T10:00:00.000Z');
          const b = await s.say(`Now ${past}`, '2026-11-02T18:30:00.000Z', 'SUPERSEDE', a);
          expect(validity(await s.get(a))).toEqual(validity(r.first));
          expect(await current(s, [a, b], at)).toEqual([]);
        });

        it('forget-dates.one-that-waited-with-the-plan-has-not-begun', async () => {
          const waits = 'Correction: it is port 4002.';
          const alone = await planned('The dev server runs on port 3000.', [waits]);
          expect(validity(alone.first)).toEqual(['2026-09-02T10:00:00.000Z', null]);
          expect(await current(alone.s, alone.ids, at)).toEqual([alone.ids[0]]);
          // The one after that has: it ends there.
          const r = await planned('The dev server runs on port 3000.', [waits, own]);
          expect(validity(r.first)).toEqual(['2026-09-02T10:00:00.000Z', began]);
          expect(await current(r.s, r.ids, at)).toEqual([r.ids[2]]);
        });

        it.each(['CORRECT', 'SUPERSEDE'] as const)(
          'forget-dates.it-ends-where-the-next-plan-starts-%s',
          async (action) => {
            const later = 'The dev server runs on port 4001 since 2026-12-10.';
            const r = await planned('The dev server runs on port 3000.', [later], action);
            const start = '2026-12-10T00:00:00.000Z';
            expect(validity(r.first)).toEqual(['2026-09-02T10:00:00.000Z', start]);
            expect(r.first.endReason).toBe('superseded');
            expect(await current(r.s, r.ids, at)).toEqual([r.ids[0]]);
            expect(await current(r.s, r.ids, start)).toEqual([r.ids[1]]);
            // An earlier end of its own comes first.
            const text = 'The dev server runs on port 3000 until December 1.';
            const ends = await planned(text, [later], action);
            expect(ends.first.validTo).toBe('2026-12-02T00:00:00.000Z');
          },
        );

        it('forget-dates.it-ends-on-the-forgotten-day-when-the-next-one-states-it-too', async () => {
          const same = 'Correction: it is port 4001 since 2026-11-25.';
          const r = await planned('The dev server runs on port 3000.', [same]);
          expect(r.first.validTo).toBe('2026-11-25T00:00:00.000Z');
        });

        it('forget-dates.it-does-not-end-where-a-corrected-plan-would-have-started', async () => {
          const wrong = 'Correction: it is port 4002 since 2026-12-10.';
          const r = await planned('The dev server runs on port 3000.', [wrong, own]);
          expect(validity(r.first)).toEqual(['2026-09-02T10:00:00.000Z', began]);
          expect(await current(r.s, r.ids, at)).toEqual([r.ids[2]]);
        });

        it('forget-dates.it-ends-where-one-that-went-in-before-the-plan-starts', async () => {
          const s = await story();
          const a = await s.say('The dev server runs on port 3000.', '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const said = '2026-10-20T10:00:00.000Z';
          const b = await s.say('The dev server runs on port 5000.', said, 'SUPERSEDE', p);
          const was = await s.get(a);
          expect([was.supersededBy, was.validTo]).toEqual([b, said]);
          // Saving ends it there; an import can hold a chain where it still ends at the plan.
          await s.store.upsertMany(TG, [{ ...was, validTo: '2026-11-25T00:00:00.000Z' }]);
          await s.forget(p, at);
          expect((await s.get(a)).validTo).toBe(said);
        });

        it.each([
          ['no-date', 'Correction: it is port 5001.'],
          ['an-end-of-its-own', 'Correction: it is port 5001 until 2027-01-10.'],
        ])('forget-dates.one-that-never-held-ends-nothing-%s', async (_, text) => {
          const s = await story();
          const a = await s.say('The dev server runs on port 3000.', '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const second = 'The dev server runs on port 5000 since 2026-12-10.';
          const q = await s.say(second, '2026-09-04T10:00:00.000Z', 'SUPERSEDE', p);
          const c = await s.say(text, '2026-09-05T10:00:00.000Z', 'CORRECT', q);
          await s.forget(q, at);
          // It waited, and went to the history with the start it took: it held on no day.
          for (const day of ['2026-09-04T12:00:00.000Z', '2026-09-05T09:00:00.000Z', at]) {
            expect([day, asOf(await s.get(c), at, day)]).toEqual([day, false]);
          }
          await s.forget(p, '2026-11-03T09:00:00.000Z');
          expect(validity(await s.get(a))).toEqual(['2026-09-02T10:00:00.000Z', null]);
          expect(await current(s, [a, c], NOW)).toEqual([a]);
        });

        it('forget-dates.one-that-ends-where-it-starts-ends-nothing', async () => {
          const s = await story();
          const a = await s.say('The dev server runs on port 3000.', '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const b = await s.say(own, '2026-10-20T10:00:00.000Z', 'CORRECT', p);
          const later = 'The dev server runs on port 5000 since 2026-12-10.';
          const c = await s.say(later, '2026-10-21T10:00:00.000Z', 'SUPERSEDE', b);
          // As one whose next started earlier: it held at no time.
          await s.store.upsertMany(TG, [{ ...(await s.get(b)), validTo: began }]);
          await s.forget(p, at);
          expect((await s.get(a)).validTo).toBe((await s.get(c)).validFrom);
        });

        it('forget-dates.a-start-taken-from-a-corrected-one-that-states-it-counts', async () => {
          const same = 'The dev server runs on port 4001 since November 25, 2026.';
          const r = await planned('The dev server runs on port 3000.', [
            same,
            'Correction: it is port 4002.',
          ]);
          const start = '2026-11-25T00:00:00.000Z';
          expect(validity(r.first)).toEqual(['2026-09-02T10:00:00.000Z', start]);
          expect(await current(r.s, r.ids, start)).toEqual([r.ids[2]]);
        });

        it('forget-dates.a-start-taken-from-a-corrected-one-that-restated-it-does-not', async () => {
          const s = await story();
          const text = 'The dev server, still since 2026-11-25, runs on port 4001.';
          const next = 'The dev server runs on port 4001.';
          const a = await s.say('The dev server runs on port 3000.', '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const b = await s.say(text, '2026-09-04T10:00:00.000Z', 'CORRECT', p);
          const c = await s.say(
            'Correction: it is port 4002.',
            '2026-09-05T10:00:00.000Z',
            'CORRECT',
            b,
          );
          expect((await s.get(c)).validFrom).toBe('2026-11-25T00:00:00.000Z');
          const r = await s.forget(p, at, { [text]: next });
          expect(r.rewritten).toEqual([{ id: b, text: next }]);
          expect(validity(await s.get(a))).toEqual(['2026-09-02T10:00:00.000Z', null]);
          expect(await current(s, [a, b, c], NOW)).toEqual([a]);
        });

        it.each([
          ['alone', []],
          ['with-a-correction-of-the-plan', ['Correction: it is port 4001.']],
        ])('forget-dates.one-that-waits-too-keeps-waiting-%s', async (_, later) => {
          const start = '2026-11-10T00:00:00.000Z';
          const r = await planned('The dev server runs on port 3000 since 2026-11-10.', later);
          expect([...validity(r.first), r.first.endReason]).toEqual([start, null, null]);
          expect(await current(r.s, r.ids, at)).toEqual([]);
          expect(await current(r.s, r.ids, start)).toEqual([r.ids[0]]);
        });

        it('forget-dates.one-that-waits-too-goes-back-to-the-end-it-states-itself', async () => {
          const s = await story();
          const first = 'The dev server runs on port 3000 since 2026-11-10.';
          const a = await s.say(first, '2026-09-01T10:00:00.000Z');
          const refined = 'The dev server runs on port 3000 until December 1.';
          await s.say(refined, '2026-09-02T10:00:00.000Z', 'REFINE', a);
          const ends = (m: Memory) => [...validity(m), m.endReason, m.expiredAt];
          const saved = ends(await s.get(a));
          const start = '2026-11-10T00:00:00.000Z';
          expect(saved).toEqual([start, '2026-12-02T00:00:00.000Z', null, null]);
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          expect(validity(await s.get(a))).toEqual([start, '2026-11-25T00:00:00.000Z']);
          await s.forget(p, at);
          // As it was saved, before the plan.
          expect(ends(await s.get(a))).toEqual(saved);
        });

        it('forget-dates.one-that-waited-and-was-replaced-on-its-own-day-stays-replaced', async () => {
          const s = await story();
          const first = 'The dev server runs on port 3000 since 2026-11-25.';
          const a = await s.say(first, '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const ends = (m: Memory) => [...validity(m), m.endReason, m.expiredAt];
          const was = ends(await s.get(a));
          // The plan starts that day too, so it was closed at once.
          const start = '2026-11-25T00:00:00.000Z';
          expect(was).toEqual([start, start, 'superseded', '2026-09-03T10:01:00.000Z']);
          await s.forget(p, at);
          expect(ends(await s.get(a))).toEqual(was);
        });

        it('forget-dates.one-that-waited-ends-nothing-when-its-new-text-has-a-past-end', async () => {
          const s = await story();
          const text =
            'The dev server, still since 2026-11-25, runs on port 4001 until 2026-10-20.';
          const next = 'The dev server runs on port 4001 until 2026-10-20.';
          const a = await s.say('The dev server runs on port 3000.', '2026-09-02T10:00:00.000Z');
          const p = await s.say(plan, '2026-09-03T10:00:00.000Z', 'SUPERSEDE', a);
          const b = await s.say(text, '2026-10-15T10:00:00.000Z', 'CORRECT', p);
          expect(Date.parse((await s.get(b)).validFrom)).toBeGreaterThan(Date.parse(at));
          const r = await s.forget(p, at, { [text]: next });
          expect(r.rewritten).toEqual([{ id: b, text: next }]);
          expect(validity(await s.get(a))).toEqual(['2026-09-02T10:00:00.000Z', null]);
          expect(await current(s, [a, b], at)).toEqual([a]);
        });

        it('forget-dates.one-that-waits-too-ends-where-the-next-plan-starts', async () => {
          const later = 'The dev server runs on port 4001 since 2026-12-10.';
          const first = 'The dev server runs on port 3000 since 2026-11-10.';
          const r = await planned(first, [later], 'SUPERSEDE');
          expect(validity(r.first)).toEqual([
            '2026-11-10T00:00:00.000Z',
            '2026-12-10T00:00:00.000Z',
          ]);
        });
      });

      it('forget-dates.a-start-that-a-refine-kept-from-the-old-text-goes-too', async () => {
        const s = await story();
        const refined = 'The release is live since 2026-10-15 in Lyon.';
        const a = await s.say(LIVE.first, A);
        const b = await s.say(LIVE.later, SAID, 'SUPERSEDE', a);
        await s.say(refined, C, 'REFINE', b);
        // A refine never moves a start to a later day.
        expect((await s.get(b)).validFrom).toBe('2026-10-01T00:00:00.000Z');
        await s.forget(a, NOW, { [refined]: 'The release is live since 2026-10-15.' });
        expect(validity(await s.get(b))).toEqual(['2026-10-15T00:00:00.000Z', null]);
      });
    });

    describe('forget: what a memory states itself stays', () => {
      const A = '2026-11-01T10:00:00.000Z';
      const C = '2026-11-03T10:00:00.000Z';

      it('forget-dates.a-correction-with-its-own-start-and-no-end-gets-none', async () => {
        const s = await story();
        const t = (day: string) => `${day}T16:20:00.000Z`;
        const a = await s.say('The release uses build 7102 starting 2027-02-10.', t('2026-09-05'));
        const b = await s.say('The release uses build 7103.', t('2026-09-06'), 'CORRECT', a);
        const text = 'The release uses build 7104 since 2027-03-20.';
        const c = await s.say(text, t('2026-09-07'), 'CORRECT', b);
        const was = await s.get(c);
        expect(validity(was)).toEqual(['2027-03-20T00:00:00.000Z', null]);
        await s.forget(a, '2026-11-28T09:00:00.000Z');
        expect(await s.get(c)).toEqual(was);
        // The one that took its start from the forgotten one was still to begin, and does not.
        expect(isCurrent(await s.get(b), new Date('2027-04-01'))).toBe(false);
      });

      it('forget-dates.a-day-it-states-itself-that-is-also-the-forgotten-one-stays', async () => {
        const s = await story();
        const a = await s.say('Since 2026-10-05 the freeze blocks hotfixes until 2026-12-01.', A);
        const text = 'Correction: it blocks merges since October 5 until December 1.';
        const c = await s.say(text, C, 'CORRECT', a);
        const was = validity(await s.get(c));
        expect(was).toEqual(['2026-10-05T00:00:00.000Z', '2026-12-02T00:00:00.000Z']);
        await s.forget(a, AHEAD);
        expect(validity(await s.get(c))).toEqual(was);
      });

      it('forget-dates.a-correction-keeps-its-start-when-a-rewrite-shows-an-end-long-past', async () => {
        const s = await story();
        // Two ends in one text set none; the new text has one, before the correction starts.
        const text = 'The freeze, planned until 2026-09-14, blocks hotfixes until 2026-09-28.';
        const next = 'The freeze blocks hotfixes until 2026-09-28.';
        const a = await s.say('The freeze starts on 2026-09-14.', A);
        const b = await s.say(text, SAID, 'SUPERSEDE', a);
        const c = await s.say('Correction: it blocks merges since October 20.', C, 'CORRECT', b);
        const was = validity(await s.get(c));
        expect(was).toEqual(['2026-10-20T00:00:00.000Z', null]);
        const r = await s.forget(a, AHEAD, { [text]: next });
        expect(r.rewritten).toEqual([{ id: b, text: next }]);
        expect(validity(await s.get(c))).toEqual(was);
      });

      it('forget-dates.a-waiting-correction-keeps-its-start-when-a-rewrite-shows-an-end', async () => {
        const s = await story();
        const text = 'The freeze, still starting 2026-12-05, blocks hotfixes until 2026-10-20.';
        const next = 'The freeze blocks hotfixes until 2026-10-20.';
        const a = await s.say('The freeze is starting 2026-12-05.', A);
        const b = await s.say(text, SAID, 'CORRECT', a);
        const c = await s.say('Correction: it is starting 2026-12-10.', C, 'CORRECT', b);
        const was = validity(await s.get(c));
        expect(was).toEqual(['2026-12-10T00:00:00.000Z', null]);
        const r = await s.forget(a, AHEAD, { [text]: next });
        expect(r.rewritten).toEqual([{ id: b, text: next }]);
        expect(validity(await s.get(c))).toEqual(was);
        // Nor does it end there when the plan that was to replace it is forgotten.
        const said = '2026-11-19T10:00:00.000Z';
        const p = await s.say('The freeze is off since 2026-12-15.', said, 'SUPERSEDE', c);
        expect((await s.get(c)).validTo).toBe('2026-12-15T00:00:00.000Z');
        await s.forget(p, '2026-11-20T09:00:00.000Z');
        expect(validity(await s.get(c))).toEqual(was);
      });

      it('forget-dates.a-correction-that-took-no-end-gets-none-when-a-rewrite-shows-one', async () => {
        const s = await story();
        // Two ends in one text set none; the new text has one, still ahead.
        const text = 'The freeze, planned until 2026-12-05, blocks hotfixes until 2026-12-20.';
        const next = 'The freeze blocks hotfixes until 2026-12-20.';
        const a = await s.say('The freeze starts on 2026-12-05.', A);
        const b = await s.say(text, SAID, 'SUPERSEDE', a);
        const c = await s.say('Correction: it blocks merges since October 5.', C, 'CORRECT', b);
        const was = validity(await s.get(c));
        expect(was).toEqual(['2026-10-05T00:00:00.000Z', null]);
        const r = await s.forget(a, AHEAD, { [text]: next });
        expect(r.rewritten).toEqual([{ id: b, text: next }]);
        expect((await s.get(b)).validTo).toBe('2026-12-21T00:00:00.000Z');
        // A save would take the end from b. A forget gives a current memory no end it never had.
        expect(validity(await s.get(c))).toEqual(was);
      });

      describe('an end that a text did not take, as it starts then or later (CON-270)', () => {
        const LUND = 'The office is in Lund until 2026-11-25.';
        const MALMO = 'The office is in Malmö from 2026-12-01.';

        it.each(['REFINE', 'CORRECT'] as const)(
          'forget-dates.it-does-not-come-back-with-a-forgotten-plan (%s)',
          async (action) => {
            const s = await story();
            const a = await s.say(LUND, A);
            const b = await s.say(MALMO, SAID, action, a);
            const was = validity(await s.get(b));
            expect(was).toEqual([A, null]);
            const p = await s.say('The office is in Oslo from 2026-12-15.', C, 'SUPERSEDE', b);
            expect((await s.get(b)).validTo).toBe('2026-12-15T00:00:00.000Z');
            await s.forget(p, AHEAD);
            expect(validity(await s.get(b))).toEqual(was);
          },
        );

        it('forget-dates.it-stays-away-when-a-later-refine-starts-before-it', async () => {
          const s = await story();
          const a = await s.say(LUND, A);
          const b = await s.say(MALMO, SAID, 'CORRECT', a);
          await s.say('The office is in Malmö since 2026-10-01.', C, 'REFINE', b);
          const was = validity(await s.get(b));
          expect(was).toEqual(['2026-10-01T00:00:00.000Z', null]);
          const plan = 'The office is in Oslo from 2026-12-15.';
          const p = await s.say(plan, '2026-11-04T10:00:00.000Z', 'SUPERSEDE', b);
          await s.forget(p, AHEAD);
          expect(validity(await s.get(b))).toEqual(was);
        });

        it('forget-dates.with-a-plan-forgotten-it-is-as-before-the-plan-whatever-was-said', async () => {
          const bounds = ['', ' until 2026-11-25', ' until 2026-12-10', ' from 2026-10-01'];
          bounds.push(' from 2026-11-22', ' from 2026-12-01', ' from 2026-10-01 until 2026-12-05');
          const actions = ['REFINE', 'CORRECT'] as const;
          const stories = bounds.flatMap((first) =>
            bounds.flatMap((second) =>
              bounds.flatMap((third) =>
                actions.flatMap((one) =>
                  actions.map((two) => ({ first, one, second, two, third })),
                ),
              ),
            ),
          );
          // Every eleventh in a store that also runs fewer chains.
          const step = opts.chains === undefined ? 1 : 11;
          for (const said of stories.filter((_, i) => i % step === 0)) {
            const s = await story();
            const a = await s.say(`The office is in Lund${said.first}.`, A);
            const b = await s.say(`The office is in Malmö${said.second}.`, SAID, said.one, a);
            const c = await s.say(`The office is in Kiruna${said.third}.`, C, said.two, b);
            const was = validity(await s.get(c));
            const plan = 'The office is in Oslo from 2026-12-15.';
            const p = await s.say(plan, '2026-11-04T10:00:00.000Z', 'SUPERSEDE', c);
            await s.forget(p, AHEAD);
            expect([said, validity(await s.get(c))]).toEqual([said, was]);
          }
        }, 30_000);

        it('forget-dates.a-correction-does-not-get-it-when-the-end-of-its-prior-moves', async () => {
          const s = await story();
          // A range written backwards ends on its later day.
          const text = 'The freeze runs from 2026-12-20 until 2026-11-25.';
          const next = 'The freeze runs until 2026-11-25.';
          const a = await s.say('The freeze is planned for 2026-12-20.', A);
          const b = await s.say(text, SAID, 'CORRECT', a);
          const c = await s.say('Correction: it holds from 2026-12-10.', C, 'CORRECT', b);
          expect(validity(await s.get(c))).toEqual([A, '2026-12-21T00:00:00.000Z']);
          const r = await s.forget(a, AHEAD, { [text]: next });
          expect(r.rewritten).toEqual([{ id: b, text: next }]);
          expect((await s.get(b)).validTo).toBe('2026-11-26T00:00:00.000Z');
          expect(validity(await s.get(c))).toEqual([A, null]);
        });

        it('forget-dates.a-correction-with-no-start-gets-the-end-its-prior-moved-to', async () => {
          const s = await story();
          const text = 'The freeze runs from 2026-12-20 until 2026-11-25.';
          const next = 'The freeze runs until 2026-11-25.';
          const a = await s.say('The freeze is planned for 2026-12-20.', A);
          const b = await s.say(text, SAID, 'CORRECT', a);
          const c = await s.say('Correction: it blocks merges.', C, 'CORRECT', b);
          expect(validity(await s.get(c))).toEqual([A, '2026-12-21T00:00:00.000Z']);
          await s.forget(a, AHEAD, { [text]: next });
          expect(validity(await s.get(c))).toEqual([A, '2026-11-26T00:00:00.000Z']);
        });

        it('forget-dates.nor-when-a-later-refine-starts-before-that-end', async () => {
          const s = await story();
          const text = 'The freeze runs from 2026-12-20 until 2026-11-25.';
          const next = 'The freeze runs until 2026-11-25.';
          const a = await s.say('The freeze is planned for 2026-12-20.', A);
          const b = await s.say(text, SAID, 'CORRECT', a);
          const c = await s.say('Correction: it holds from 2026-12-10.', C, 'CORRECT', b);
          await s.say('It holds from 2026-11-20.', '2026-11-04T10:00:00.000Z', 'REFINE', c);
          expect(validity(await s.get(c))).toEqual([A, '2026-12-21T00:00:00.000Z']);
          await s.forget(a, AHEAD, { [text]: next });
          expect((await s.get(b)).validTo).toBe('2026-11-26T00:00:00.000Z');
          // Said after that text, "from December 10" would have taken no end from it.
          expect(validity(await s.get(c))).toEqual([A, null]);
        });

        it('forget-dates.a-correction-loses-it-when-its-new-text-shows-the-start', async () => {
          const s = await story();
          // Two starts in one text set none, so it took the end.
          const text = 'The office, planned since 2026-12-10, is in Malmö from 2026-12-01.';
          const a = await s.say('The office moves on 2026-12-10.', A);
          const b = await s.say(LUND, SAID, 'SUPERSEDE', a);
          const c = await s.say(text, C, 'CORRECT', b);
          const [start, end] = validity(await s.get(c));
          expect(end).toBe('2026-11-26T00:00:00.000Z');
          const r = await s.forget(a, AHEAD, { [text]: MALMO });
          expect(r.rewritten).toEqual([{ id: c, text: MALMO }]);
          expect(validity(await s.get(c))).toEqual([start, null]);
        });
      });

      it('forget-dates.a-memory-before-does-not-end-before-it-starts', async () => {
        const s = await story();
        const plan = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
        const text =
          'Deploys, still from 2026-12-10 to 2026-12-20, need a review until 2026-10-20.';
        const next = 'Deploys need a review until 2026-10-20.';
        const p = await s.say('Deploys are open.', '2026-10-31T10:00:00.000Z');
        const a = await s.say(plan, A, 'SUPERSEDE', p);
        // It starts before the plan, so it goes in before it and ends where that starts.
        const b = await s.say(text, SAID, 'SUPERSEDE', a);
        expect(validity(await s.get(b))).toEqual([SAID, '2026-12-10T00:00:00.000Z']);
        const r = await s.forget(a, NOW, { [text]: next });
        expect(r.rewritten).toEqual([{ id: b, text: next }]);
        expect(validity(await s.get(b))).toEqual([SAID, SAID]);
      });

      it('forget-dates.an-end-it-states-itself-that-is-also-the-forgotten-one-stays', async () => {
        const s = await story();
        const a = await s.say(FREEZE.first, A);
        const text = 'Correction: it blocks merges until December 1.';
        const c = await s.say(text, C, 'CORRECT', a);
        const was = validity(await s.get(c));
        expect(was).toEqual([A, '2026-12-02T00:00:00.000Z']);
        await s.forget(a, AHEAD);
        expect(validity(await s.get(c))).toEqual(was);
      });

      it('forget-dates.a-replaced-memory-keeps-the-end-its-new-text-states', async () => {
        const s = await story();
        const text = 'The dev server, before on port 3000, runs on port 8080 until 2026-12-01.';
        const next = 'The dev server runs on port 8080 until 2026-12-01.';
        const a = await s.say('The dev server runs on port 3000.', A);
        const b = await s.say(text, SAID, 'SUPERSEDE', a);
        await s.say('Starting 2026-12-10 the dev server is off.', C, 'SUPERSEDE', b);
        const was = validity(await s.get(b));
        expect(was).toEqual([SAID, '2026-12-02T00:00:00.000Z']);
        await s.forget(a, AHEAD, { [text]: next });
        expect((await s.get(b)).text).toBe(next);
        // Not where the next one starts, which is later.
        expect(validity(await s.get(b))).toEqual(was);
      });

      it('forget-dates.a-turn-that-slotted-in-after-the-forgotten-one-stays', async () => {
        const s = await story();
        const a = await s.say('The freeze blocks hotfixes until 2026-11-10.', A);
        await s.say('The freeze blocks hotfixes until 2026-12-01.', SAID, 'REFINE', a);
        const midnight = '2026-11-11T00:00:00.000Z';
        const c = await s.say('Correction: it blocks merges.', midnight, 'CORRECT', a);
        // Said between the two and saved after both. It ends when the correction was said, by chance
        // on the day the forgotten one first stated.
        const late = '2026-11-05T10:00:00.000Z';
        const x = await s.say(
          'It blocks deploys.',
          late,
          'SUPERSEDE',
          c,
          '2026-11-12T10:00:00.000Z',
        );
        const was = await s.get(x);
        expect([was.supersedes, was.supersededBy]).toEqual([a, c]);
        expect(validity(was)).toEqual([late, midnight]);
        await s.forget(a, AHEAD);
        expect(validity(await s.get(x))).toEqual([late, midnight]);
        expect(validity(await s.get(c))).toEqual([A, null]);
      });

      /** p, which the forgotten a superseded from a day only a's text states. */
      async function closed(change: (p: Memory) => Memory) {
        const s = await story();
        const p = await s.say('The dev server runs on port 2000.', '2026-09-01T10:00:00.000Z');
        const a = await s.say(
          'Since 2026-10-01 the dev server runs on port 3000.',
          A,
          'SUPERSEDE',
          p,
        );
        await s.store.upsert(TG, change(await s.get(p)));
        return { s, a, p, was: await s.get(p) };
      }

      it('forget-dates.a-judgment-in-the-chain-keeps-its-dates', async () => {
        const { s, a, p, was } = await closed((m) => ({ ...m, type: 'judgment' }));
        expect(was.validTo).toBe('2026-10-01T00:00:00.000Z');
        const r = await s.forget(a, NOW);
        expect(r.notRewritten).toEqual([]);
        expect(await s.get(p)).toEqual(was);
      });

      it('forget-dates.a-neighbour-this-agent-may-not-change-is-named', async () => {
        const { s, a, was } = await closed((m) => m);
        const there = { ...was, id: 'elsewhere', scope: localScope('elsewhere') };
        await s.store.upsertMany(TG, [there, { ...(await s.get(a)), supersedes: there.id }]);
        const self = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
        const grant = localGrant(
          { ...self, projectIds: [null, 'elsewhere'] },
          { write: { ...self, projectIds: [null] } },
        );
        const r = await forgetMemory({ store: s.store, now: new Date(NOW) }, grant, a);
        expect(r).toEqual({
          forgotten: a,
          rewritten: [],
          notRewritten: [{ id: there.id, reason: 'not-writable' }],
        });
        expect(validity(await s.get(there.id))).toEqual(validity(was));
      });

      it('forget-dates.the-forgotten-memory-is-not-written-to-on-the-way', async () => {
        const s = await story();
        const a = await s.say(LIVE.first, '2026-09-20T10:00:00.000Z');
        const b = await s.say(LIVE.later, SAID, 'SUPERSEDE', a);
        const writes: string[] = [];
        const counted: MemoryStore = {
          ...s.store,
          upsertManyIfUnchanged: async (g, ws) => {
            writes.push(...ws.map((w) => w.was.id));
            return s.store.upsertManyIfUnchanged!(g, ws);
          },
        };
        expect((await s.get(a)).validTo).toBe((await s.get(b)).validFrom);
        await s.forget(a, NOW, { [LIVE.later]: LIVE.current }, counted);
        expect(writes).toEqual([b]);
      });
    });

    describe('forget: any chain of restatements', () => {
      const DAY = 24 * 60 * MINUTE;
      /** What the text to forget says first: days in the past, between the turns, and still ahead. */
      const FORGOTTEN = ['2026-09-14', '2026-10-05', '2026-10-24', '2026-11-25', '2027-02-10'];
      /** What any turn can say: never within three days of one of those, or of each other. */
      const OWN = [
        '2026-08-20',
        '2026-09-28',
        '2026-10-14',
        '2026-11-12',
        '2026-12-08',
        '2027-03-20',
      ];
      const around = (date: string): string[] =>
        [-1, 0, 1].map((n) => new Date(Date.parse(date) + n * DAY).toISOString().slice(0, 10));
      /** No turn is said, saved or forgotten near a date, so a day found is the day a text stated. */
      const near = (t: number): boolean =>
        [...FORGOTTEN, ...OWN].some((d) => Math.abs(t - Date.parse(d)) < 3 * DAY);
      const holds = (m: Memory, at: number): boolean =>
        Date.parse(m.validFrom) <= at && at < Date.parse(m.validTo ?? '9999');
      /** The memories after `m` in its chain, the next one first. */
      const following = (m: Memory, all: Memory[]): Memory[] => {
        const next = all.find((x) => x.id === m.supersededBy);
        return next === undefined ? [] : [next, ...following(next, all)];
      };
      /** What a rewrite leaves out: the part of a text that restates an earlier one. */
      const RESTATED = /, (?:still|before) [^,]*,/g;
      const inWords = (date: string): string =>
        new Date(date).toLocaleDateString('en-US', {
          dateStyle: 'long',
          timeZone: 'UTC',
        });

      /**
       * One chain. The first turns say something of their own, one says the dates that will be
       * forgotten (a refine can add one), and those after it can restate them or its value as long as
       * the memory they are about does. Some are saved late, some memories expire or go cold on the
       * way, and now and then a turn says a day another one said, in words: that day is its own.
       */
      async function run(seed: number) {
        const rng = seededRng(seed);
        const s = await story();
        const steps: string[] = [];
        let t = Date.UTC(2026, 7, 25, 9, 17, 23);
        let saved = t;
        const next = () => {
          do t += (1 + rng.int(14)) * DAY + rng.int(300) * MINUTE;
          while (near(t));
        };
        const lead = (dates: string[]): string => {
          const [from, to] = [...dates].sort();
          if (to !== undefined)
            return rng.pick([`since ${from} and until ${to}`, `from ${from} to ${to}`]);
          return `${rng.pick(['since', 'until', 'starting', 'on'])} ${from}`;
        };
        const unused = [...OWN];
        const used: string[] = [];
        /** The days each memory's turns state themselves, not as a restatement. */
        const stated = new Map<string, Set<string>>();

        let head: string | null = null;
        let target = '';
        const chosen = rng.int(3);
        for (let k = 0; k < chosen + 2 + rng.int(4); k++) {
          next();
          const live: Memory | null = head === null ? null : await s.store.get(TG, head);
          saved = Math.max(saved + MINUTE, t + (rng.int(4) === 0 ? 2 * DAY : MINUTE));
          while (near(saved)) saved += DAY;
          const ended = live !== null && Date.parse(live.validTo ?? '9999') <= saved;
          if (ended || (live !== null && live.expiredAt !== null)) {
            if (target !== '') break;
            head = null;
          }
          const about = head === null ? undefined : live!.text;
          const late = about !== undefined && target !== '' && rng.int(6) === 0;
          const action: Action =
            about === undefined ? 'ADD' : rng.pick(['SUPERSEDE', 'SUPERSEDE', 'CORRECT', 'REFINE']);
          const said = late ? t - (15 + rng.int(20)) * DAY : t;
          if (late && near(said)) continue;

          let days: string[] = [];
          let own = '';
          if (k === chosen) {
            days = Array.from({ length: 1 + rng.int(2) }, () => rng.pick(FORGOTTEN)).filter(
              (d, i, all) => all.indexOf(d) === i,
            );
            own = ` ${lead(days)}`;
          } else if (rng.int(3) === 0) {
            // The words of a day are no value of the forgotten one, unless its own text has them.
            const again = used.length > 0 && head !== target && rng.int(3) === 0;
            days = again ? [rng.pick(used)] : unused.splice(rng.int(unused.length), 1);
            if (days.length > 0) own = ` ${again ? lead(days.map(inWords)) : lead(days)}`;
          }
          used.push(...days);

          const build = `uses build ${7100 + k}`;
          let text = `The release ${build}${own}.`;
          if (k !== chosen && about !== undefined && !late) {
            // Written from the memory it is about, so it can restate what that says.
            const there = [...(stated.get(target) ?? [])].filter((d) => about.includes(d));
            const values = /build 71\d\d/.exec(about)!;
            const part =
              there.length > 0 && rng.int(3) > 0
                ? `, still ${lead(there.slice(0, 2))},`
                : target !== '' && rng.int(3) === 0
                  ? `, before ${values[0]},`
                  : '';
            text = `The release${part} ${build}${own}.`;
          }
          steps.push(
            `${action} ${new Date(said).toISOString()} saved ${new Date(saved).toISOString()}: ${text}`,
          );
          const id = await s.say(
            text,
            new Date(said).toISOString(),
            action,
            head,
            new Date(saved).toISOString(),
          );
          stated.set(id, new Set([...(stated.get(id) ?? []), ...days]));
          if (k === chosen) target = id;
          if (!late) head = id;
        }

        let at = saved + rng.pick([MINUTE, 40 * DAY, 200 * DAY]);
        while (near(at)) at += DAY;
        const forgetAt = new Date(at);
        if (rng.int(3) === 0) {
          await consolidateGrant(TG, { store: s.store, config: s.config, now: forgetAt });
          steps.push('consolidated');
        }
        for (const m of await s.store.list(TG, { validOnly: false })) {
          if (m.tier === 'cold' || m.id === target || rng.int(5) > 0) continue;
          await s.store.coldPut(TG, { ...m, embedding: vec(1, 2, 3, 4) });
          steps.push(`cold: ${m.text}`);
        }
        // On a share of the chains one more of the same chain is forgotten, a day later.
        const again = rng.int(3) === 0;
        return { s, target, stated, forgetAt, steps, again, pick: rng.pick };
      }

      /** Forgets `target` of a chain `run` made, with what was stored before it and after. */
      async function forgetIn(
        { s, stated, steps }: Awaited<ReturnType<typeof run>>,
        target: string,
        forgetAt: Date,
      ) {
        const all = () => s.store.list(TG, { validOnly: false });
        const was = new Map((await all()).map((m) => [m.id, m]));
        const answers = Object.fromEntries(
          // Always another text, also the second time: one left as it was is reported, not rewritten.
          [...was.values()].map((m) => [
            m.text,
            m.text.replace(RESTATED, '').replace(/^The |\.$/, ''),
          ]),
        );
        steps.push(`forget at ${forgetAt.toISOString()}: ${was.get(target)!.text}`);
        /** The days only the forgotten memory's turns stated, of those still stored. */
        const others = [...stated]
          .filter(([id]) => id !== target && was.has(id))
          .flatMap(([, days]) => [...days]);
        const gone = [...stated.get(target)!].filter((d) => !others.includes(d));
        const raw = opts.raw?.(s.store);
        const r = await s.forget(target, forgetAt.toISOString(), answers);
        const isInChain = (m: Memory): boolean =>
          [m, ...following(m, [...was.values()])].some((x) => x.id === target) ||
          following(was.get(target)!, [...was.values()]).some((x) => x.id === m.id);
        return {
          s,
          r,
          was,
          target,
          stated,
          gone,
          raw,
          forgetAt,
          steps,
          isInChain,
          after: await all(),
        };
      }

      /** Why `m`, current at `d` before the forget, is not after it; undefined for no known reason. */
      function whyNot(
        m: Memory,
        old: Memory,
        d: Date,
        { was, after, forgetAt }: Awaited<ReturnType<typeof forgetIn>>,
      ): string | undefined {
        const own = carriedInterval(m.source.decisions);
        if (own.validTo !== undefined && m.validTo === own.validTo && new Date(own.validTo) <= d) {
          return 'its own text ended it';
        }
        const waited = new Date(old.validFrom) > forgetAt;
        if (waited && own.validFrom === undefined) return 'it lost its start with the plan';
        // Closed when it was saved, with the fact before it: a fault of saving (CON-256).
        const isClosedAtSave = (x: Memory) =>
          was.get(x.id)!.expiredAt !== null &&
          x.source.decisions.some((q) => q.answer.startsWith('out-of-order'));
        if (following(m, after).some((x) => isClosedAtSave(x) && x.validFrom === m.validTo)) {
          return 'a turn that replaced a waiting change was closed when it was saved';
        }
        // It ends where that one starts, as a save closes it, and does not come back (CON-264).
        const next = following(m, after).find((x) => x.validFrom === m.validTo);
        if (next !== undefined && next.validTo !== null && new Date(next.validFrom) <= forgetAt) {
          const { validTo } = carriedInterval(next.source.decisions);
          if (validTo === next.validTo && new Date(validTo) <= d) {
            return 'the next one had begun, and its own text has ended it';
          }
        }
        return undefined;
      }

      it('forget-dates.no-forgotten-date-is-left-and-nothing-comes-back', async () => {
        let [rewritten, redated, ended, heldBack, repeated] = [0, 0, 0, 0, 0];
        const chains = opts.chains ?? 600;
        /** In how many forgets nothing is current any more at a moment something was, by reason. */
        const missing = new Map<string, number>();
        const forgets = async function* () {
          for (let seed = 0; seed < chains; seed++) {
            const chain = await run(seed);
            const first = await forgetIn(chain, chain.target, chain.forgetAt);
            // The days to look for are there before.
            if (first.raw !== undefined) {
              expect(first.gone.filter((d) => !first.raw!.includes(d))).toEqual([]);
            }
            yield { seed, ...first };
            const left = first.after.filter((m) => first.isInChain(first.was.get(m.id)!));
            if (chain.again && left.length > 0) {
              let at = chain.forgetAt.getTime() + DAY;
              while (near(at)) at += DAY;
              yield { seed, ...(await forgetIn(chain, chain.pick(left).id, new Date(at))) };
            }
            for (const store of open.splice(0)) await store.close();
          }
        };
        for await (const forget of forgets()) {
          const { seed, s, r, was, target, stated, gone, forgetAt, steps, after } = forget;
          const told = (m: Memory) =>
            `seed ${seed}\n${steps.join('\n')}\n${m.text}\n${JSON.stringify(validity(was.get(m.id)!))} -> ${JSON.stringify(validity(m))}`;
          expect(r.notRewritten, `seed ${seed}\n${steps.join('\n')}`).toEqual([]);
          rewritten += r.rewritten.length;
          if (gone.length < stated.get(target)!.size) repeated++;
          const days = gone.flatMap(around);
          const raw = opts.raw?.(s.store) ?? '';
          expect(
            days.filter((d) => raw.includes(d)),
            `seed ${seed}\n${steps.join('\n')}`,
          ).toEqual([]);
          const isRewritten = (m: Memory) => m.text !== was.get(m.id)!.text;
          const isRedated = (m: Memory) => validity(m).join() !== validity(was.get(m.id)!).join();
          const moments = [
            forgetAt,
            ...[...was.values(), ...after]
              .flatMap(validity)
              .map((d) => new Date(d ?? ''))
              .filter((d) => d > forgetAt),
          ];
          for (const m of after) {
            const old = was.get(m.id)!;
            const cold = await s.store.coldGet(TG, m.id);
            const held = JSON.stringify([m, cold]);
            expect(
              days.filter((d) => held.includes(d)),
              told(m),
            ).toEqual([]);
            // Not current before: not after either. Current before: still, unless its text ends it.
            // One exception: one after it had begun, and only the forgotten date kept both current.
            // It ends where that one starts. One that holds at no time ends nothing.
            const next = after.find((x) => x.id === m.supersededBy)?.validFrom;
            const begun = following(m, after).find(
              (x) =>
                Date.parse(was.get(x.id)!.validFrom) <= forgetAt.getTime() &&
                !(Date.parse(x.validTo ?? '9999') <= Date.parse(x.validFrom) + 1),
            );
            const isOver =
              begun !== undefined &&
              Date.parse(m.validTo ?? '') ===
                Math.max(Date.parse(begun.validFrom), Date.parse(m.validFrom));
            const [then, now] = [isCurrent(old, forgetAt), isCurrent(m, forgetAt)];
            // Two of one chain are never current at once, unless they were then before: not at the
            // forget, and not where any of them starts or ends later, now or before the forget.
            for (const y of following(m, after)) {
              const both = (a: Memory, b: Memory) =>
                moments.filter((d) => isCurrent(a, d) && isCurrent(b, d)).map((d) => d.toJSON());
              const already = both(old, was.get(y.id)!);
              expect(
                both(m, y).filter((d) => !already.includes(d)),
                `beside ${y.text}\n${told(m)}`,
              ).toEqual([]);
            }
            if (!then) expect(now, told(m)).toBe(false);
            else if (stated.get(m.id)!.size === 0 && !isOver) expect(now, told(m)).toBe(true);
            expect(textSaidAt(m), told(m)).toBe(textSaidAt(old));
            expect(Date.parse(m.validTo ?? '9999'), told(m)).toBeGreaterThanOrEqual(
              Date.parse(m.validFrom),
            );

            const own = carriedInterval(m.source.decisions);
            // The dates it can have taken: those of the forgotten one and of any other that
            // changed, now or stated before a refine, or the day before an end, also its own.
            const others = after.filter((x) => x.id !== m.id && isRedated(x));
            const taken = [target, ...others.map((x) => x.id)]
              .map((id) => was.get(id)!)
              .flatMap((x) => [
                ...validity(x),
                ...x.source.decisions.flatMap((d) => Object.values(carriedInterval([d]))),
              ])
              .flatMap((d) => (d === null ? [d] : [d, startBefore(d, d)]));
            if (old.validTo !== null) taken.push(startBefore(old.validTo, old.validTo));
            // One that did not hold and would now, by its own dates and what replaced it, is kept
            // ended.
            const t = forgetAt.getTime();
            const from = own.validFrom === undefined ? textSaidAt(m) : Date.parse(own.validFrom);
            const until = Math.min(Date.parse(own.validTo ?? '9999'), Date.parse(next ?? '9999'));
            const isHeldBack = !holds(old, t) && from <= t && t < until;
            if (isHeldBack) heldBack++;
            // An end it gets is a time a turn was said (a memory that had ended by then ended a
            // millisecond before), the forget, or a start or end a memory has or still states.
            if (isHeldBack && m.validTo !== null && m.validTo !== old.validTo) {
              const times = [...was.values()].flatMap((x) => [textSaidAt(x), textSaidAt(x) - 1]);
              const dates = after.flatMap((x) => {
                const { validFrom, validTo } = carriedInterval(x.source.decisions);
                return [x.validFrom, validFrom, validTo].map((d) => Date.parse(d ?? ''));
              });
              expect([t, ...times, ...dates], told(m)).toContain(Date.parse(m.validTo));
            }
            for (const bound of ['validFrom', 'validTo'] as const) {
              // A bound its own text states stays, but it ends where what replaced it now starts.
              const isReplaced = bound === 'validTo' && m.validTo === next;
              if (
                own[bound] !== undefined &&
                old[bound] === own[bound] &&
                !isHeldBack &&
                !isReplaced
              ) {
                expect([bound, m[bound]], told(m)).toEqual([bound, own[bound]]);
              }
              // One that restates nothing changes only where the date came from another. One that
              // now starts after what replaced it ends there too: it holds at no time.
              const isEnded = bound === 'validTo' && (isHeldBack || m.validTo === m.validFrom);
              if (!isRewritten(m) && !isEnded && m[bound] !== old[bound]) {
                expect(taken, `${bound}\n${told(m)}`).toContain(old[bound]);
              }
            }
            if (isRedated(m)) redated++;
            if (!then && isRewritten(m)) ended++;
          }

          // Nothing true goes missing: where one of the chain was current, not counting the
          // forgotten one, one still is, or the chain says why not.
          const reasons = new Set<string>();
          for (const d of moments) {
            const held = [...was.values()].filter(
              (m) => m.id !== target && forget.isInChain(m) && isCurrent(m, d),
            );
            if (after.some((m) => forget.isInChain(was.get(m.id)!) && isCurrent(m, d))) continue;
            for (const old of held) {
              const m = after.find((x) => x.id === old.id)!;
              const why = whyNot(m, old, d, forget);
              expect(why, `at ${d.toISOString()} nothing is current\n${told(m)}`).toBeDefined();
              reasons.add(why!);
            }
          }
          for (const why of reasons) missing.set(why, (missing.get(why) ?? 0) + 1);
        }
        if (process.env['FORGET_REASONS'] !== undefined)
          console.log(name, Object.fromEntries(missing));
        // The chains do reach the cases this is about.
        const seen = Math.min(rewritten, redated, ended, heldBack, repeated);
        expect(seen).toBeGreaterThan(chains / 60);
      }, 120_000);
    });
  });
}
