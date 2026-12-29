/**
 * Forgetting a memory takes the dates only its text stated out of the memories around it (CON-212):
 * those of a later memory that restated it, those a correction copied, and the end the memory
 * before was given. A forget never makes a memory current that was not. Every memory here is
 * written by `observe`, so it has the shape the write path gives it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MemoryStore, MemoryWriter, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { consolidateGrant } from './consolidate.js';
import { forgetMemory } from './forget.js';
import { isVisible } from './fusion.js';
import { textSaidAt } from './late.js';
import { createMemoryStore } from './memory-store.js';
import { isCurrent, type Memory } from './model.js';
import { observe } from './observe.js';
import { localScope } from './scope.js';
import { TG, vec } from './store-conformance.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-forget-dates-'));
const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
fs.rmSync(home, { recursive: true });

type Action = 'ADD' | 'REFINE' | 'SUPERSEDE' | 'CORRECT';
const MINUTE = 60_000;

/** A store turns are said to, each about the memory named, and one of them forgotten. */
function story() {
  let clock = 0;
  const store = createMemoryStore({ d: config.activation.d, now: () => new Date(clock) });
  const written = (text: string): WrittenMemory => ({
    text,
    stub: text.toLowerCase().replace(/\.$/, ''),
    entities: [],
    type: 'semantic',
  });
  const get = async (id: string): Promise<Memory> => (await store.get(TG, id))!;
  return {
    store,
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

const SAID = '2026-11-02T10:00:00.000Z';
const NOW = '2026-12-20T09:00:00.000Z';
/** A forget before the end the texts below state. */
const AHEAD = '2026-11-18T09:00:00.000Z';
const FREEZE = {
  first: 'The freeze runs until 2026-12-01.',
  later: 'The freeze, still until 2026-12-01, now blocks hotfixes.',
  current: 'The freeze now blocks hotfixes.',
};
const RELEASE = {
  first: 'The release is on 2026-10-01.',
  later: 'The release moved from 2026-10-01 to 2026-10-08.',
  current: 'The release is 2026-10-08.',
};
const LIVE = {
  first: 'The release went live on 2026-10-01.',
  later: 'The release is live since 2026-10-01.',
  current: 'The release is live.',
};

describe('forget: a memory that had ended stays ended', () => {
  it('forget-dates.an-end-past-when-it-was-said-becomes-that-time', async () => {
    const s = story();
    const a = await s.say(RELEASE.first, '2026-11-01T10:00:00.000Z');
    const b = await s.say(RELEASE.later, SAID, 'SUPERSEDE', a);
    expect(validity(await s.get(b))).toEqual([
      '2026-10-01T00:00:00.000Z',
      '2026-10-09T00:00:00.000Z',
    ]);
    const r = await s.forget(a, NOW, { [RELEASE.later]: RELEASE.current });
    expect(r.rewritten).toEqual([{ id: b, text: RELEASE.current }]);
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
    const s = story();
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
    const s = story();
    const a = await s.say(FREEZE.first, '2026-11-01T10:00:00.000Z');
    const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
    const expired = new Date('2026-12-03T04:00:00.000Z');
    await consolidateGrant(TG, { store: s.store, config, now: expired });
    expect((await s.get(b)).endReason).toBe('expired');
    await s.forget(a, NOW, { [FREEZE.later]: FREEZE.current });
    const after = await s.get(b);
    expect(validity(after)).toEqual([SAID, NOW]);
    expect([after.expiredAt, after.endReason]).toEqual([expired.toISOString(), 'expired']);
    expect(asOf(after, '2027-02-01T00:00:00.000Z', '2027-01-20T00:00:00.000Z')).toBe(false);
    expect(knownAt(after, NOW, '2026-12-10T00:00:00.000Z')).toBe(false);
  });

  it('forget-dates.an-end-still-ahead-goes-and-the-memory-stays-current', async () => {
    const s = story();
    const a = await s.say(FREEZE.first, '2026-11-01T10:00:00.000Z');
    const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
    await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current });
    const after = await s.get(b);
    expect(validity(after)).toEqual([SAID, null]);
    expect(isCurrent(after, new Date(AHEAD))).toBe(true);
    expect(isCurrent(after, new Date('2027-01-01'))).toBe(true);
  });

  it('forget-dates.a-later-end-the-new-text-states-does-not-bring-it-back', async () => {
    const s = story();
    const later = 'The freeze, first until 2026-10-15, now runs until 2026-12-30.';
    const a = await s.say('The freeze was set for 2026-10-15.', '2026-10-10T10:00:00.000Z');
    const b = await s.say(later, SAID, 'SUPERSEDE', a);
    // The write path took the first date it read: stored as ended.
    expect((await s.get(b)).validTo).toBe('2026-10-16T00:00:00.000Z');
    await s.forget(a, NOW, { [later]: 'The freeze now runs until 2026-12-30.' });
    const after = await s.get(b);
    expect(validity(after)).toEqual([before(SAID), SAID]);
  });

  it('forget-dates.a-start-still-ahead-goes-and-the-plan-does-not-become-current', async () => {
    const s = story();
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
    const s = story();
    const a = await s.say(LIVE.first, A);
    const b = await s.say(LIVE.later, LATE, 'SUPERSEDE', a, SAVED);
    expect((await s.get(b)).validFrom).toBe('2026-10-01T00:00:00.000Z');
    await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
    const after = await s.get(b);
    expect(validity(after)).toEqual([LATE, null]);
    expect(new Date(textSaidAt(after)).toISOString()).toBe(LATE);
  });

  it('forget-dates.with-no-time-recorded-it-is-the-noon-of-the-day-it-was-said', async () => {
    const s = story();
    const a = await s.say(LIVE.first, A);
    const b = await s.say(LIVE.later, LATE, 'SUPERSEDE', a, SAVED);
    // Saved before 0.12.0, which records when a text was said.
    await s.store.upsert(TG, withoutSaidAt(await s.get(b)));
    await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
    expect(validity(await s.get(b))).toEqual(['2026-11-02T12:00:00.000Z', null]);
  });

  it('forget-dates.a-date-the-caller-set-beside-the-day-it-was-said-goes-too', async () => {
    const s = story();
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
    const s = story();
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
    const s = story();
    const a = await s.say(FREEZE.first, A);
    const b = await s.say(FREEZE.later, SAID, 'SUPERSEDE', a);
    const c = await s.say(correction, CORRECTED, 'CORRECT', b);
    expect(validity(await s.get(c))).toEqual([SAID, '2026-12-02T00:00:00.000Z']);
    return { s, a, b, c };
  }

  /** The store of `s`, with `meanwhile` run before each guarded write that holds `id`. */
  const racing = (
    s: ReturnType<typeof story>,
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

  it('forget-dates.a-correction-that-keeps-changing-is-reported', async () => {
    const { s, a, b, c } = await corrected();
    const meanwhile = racing(s, c, (n) => ({
      updatedAt: new Date(Date.parse(AHEAD) + (n + 1) * MINUTE).toISOString(),
    }));
    const r = await s.forget(a, AHEAD, { [FREEZE.later]: FREEZE.current }, meanwhile);
    expect(r.rewritten).toEqual([{ id: b, text: FREEZE.current }]);
    expect(r.notRewritten).toEqual([{ id: c, reason: 'changed' }]);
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
    const s = story();
    const a = await s.say(LIVE.first, A);
    const b = await s.say(LIVE.later, SAID, 'SUPERSEDE', a);
    const c = await s.say('Correction: it is the beta release.', CORRECTED, 'CORRECT', b);
    await s.say('The stable release is out.', '2026-11-09T10:00:00.000Z', 'SUPERSEDE', c);
    expect((await s.get(c)).validFrom).toBe('2026-10-01T00:00:00.000Z');
    await s.forget(a, NOW, { [LIVE.later]: LIVE.current });
    expect(validity(await s.get(c))).toEqual([SAID, '2026-11-09T10:00:00.000Z']);
  });

  it('forget-dates.the-memory-before-a-rewritten-one-ends-where-that-now-starts', async () => {
    const s = story();
    const later = 'The release is live since 2026-10-15.';
    const a = await s.say('The release goes live on 2026-10-15.', '2026-09-19T10:00:00.000Z');
    const b = await s.say('The release has a beta.', '2026-09-25T10:00:00.000Z', 'SUPERSEDE', a);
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
    const s = story();
    const later = 'The dev server port changed from 3000 to 8080.';
    const p = await s.say('The dev server runs on port 2000.', '2026-09-01T10:00:00.000Z');
    const a = await s.say('Since 2026-10-01 the dev server runs on port 3000.', A, 'SUPERSEDE', p);
    const b = await s.say(later, SAID, 'SUPERSEDE', a);
    expect((await s.get(p)).validTo).toBe('2026-10-01T00:00:00.000Z');
    await s.forget(a, NOW, { [later]: 'The dev server port is 8080.' });
    expect(validity(await s.get(p))).toEqual(['2026-09-01T10:00:00.000Z', A]);
    expect(validity(await s.get(b))).toEqual([SAID, null]);
  });

  it('forget-dates.an-end-its-own-text-states-stays', async () => {
    const s = story();
    const p = await s.say('The freeze runs until 2026-11-30.', A);
    const a = await s.say('Starting 2026-12-01 the freeze is lifted.', SAID, 'SUPERSEDE', p);
    expect((await s.get(p)).validTo).toBe('2026-12-01T00:00:00.000Z');
    await s.forget(a, NOW);
    expect(validity(await s.get(p))).toEqual([A, '2026-12-01T00:00:00.000Z']);
  });

  it('forget-dates.a-correction-of-the-forgotten-one-loses-the-dates-it-copied', async () => {
    const s = story();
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
