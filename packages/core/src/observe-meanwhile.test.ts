/**
 * What another command or save does to a memory while a save waits for a model (CON-231): a forget
 * stays a forget, the newest turn's text stays current, and no turn is lost without a trace.
 *
 * The tests place the other write exactly: in the wait, where the stub model runs it before it
 * answers, or right before one store call of the save.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryStore, ReconcileDecision, WrittenMemory } from './adapters.js';
import { resolveConfig } from './config.js';
import { forgetMemory } from './forget.js';
import { seededRng } from './isolation.js';
import { createMemoryStore } from './memory-store.js';
import type { Memory } from './model.js';
import { observe, type ObserveResult } from './observe.js';
import { localScope } from './scope.js';
import { TG, vec } from './store-conformance.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-meanwhile-'));
const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
fs.rmSync(home, { recursive: true });

const ACTIONS = ['REFINE', 'SUPERSEDE', 'CORRECT'] as const;
type Action = (typeof ACTIONS)[number];
/** `one`: the writer words one memory and is given the prior. `split`: it splits the turn first. */
const PATHS = ['one', 'split'] as const;
type Path = (typeof PATHS)[number];
/**
 * Which guarded writes the store has: `all` of them, only the one `each` memory is checked for on
 * its own (`upsertManyIfUnchanged`), or `none` (only the required methods).
 */
const STORES = ['all', 'each', 'none'] as const;
type Kind = (typeof STORES)[number];

/**
 * A store without `upsertAllIfUnchanged` cannot check inside a write of several memories. There
 * they are read together right before it, and a write that lands from then on is not seen.
 */
const unseen = (kind: Kind, method: string, together = false) =>
  kind !== 'all' && (method === 'upsertMany' || (method === 'get' && together));

/**
 * What `ms` hold, as a person or an export could read it, without the ids: a random one can hold
 * any short number, such as a port.
 */
const readableOf = (ms: Memory | Memory[]): string =>
  JSON.stringify(ms).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id');

/** 1 March 2026 plus `n` days, at 10:00 UTC. */
const day = (n: number): string => new Date(Date.UTC(2026, 2, 1 + n, 10)).toISOString();

/** `store` as `kind` has it, running `before` ahead of each call a save makes to it. */
function storeOf(
  store: MemoryStore,
  kind: Kind,
  before: (method: string, together: boolean) => Promise<void>,
) {
  const out: Record<string, unknown> = { ...store };
  let open = 0;
  for (const [name, value] of Object.entries(store)) {
    const guarded = name.endsWith('IfUnchanged');
    if (guarded && (kind === 'none' || (kind === 'each' && name !== 'upsertManyIfUnchanged'))) {
      delete out[name];
    } else if (typeof value === 'function') {
      out[name] = async (...args: unknown[]) => {
        open++;
        // Calls that are made together have all been made by now.
        await Promise.resolve();
        await before(name, open > 1);
        const r = await (value as (...a: unknown[]) => unknown).apply(store, args);
        open--;
        return r;
      };
    }
  }
  return out as unknown as MemoryStore;
}

interface Turn {
  facts: string | string[];
  at: string;
  action?: Action | 'REINFORCE';
  /** What the decision model answers when it is asked again: for the first memory it is shown. */
  then?: 'REINFORCE' | 'NOOP';
  path?: Path;
  /** Runs once, while the model that is asked last before the write is answering. */
  meanwhile?: () => Promise<unknown>;
  /** The same for each time that model is asked, from the first. */
  each?: (() => Promise<unknown>)[];
  /**
   * Runs once, right before the store call of the save with this number (from 0), or the first
   * one after it that the store kind can guard (see `unseen`).
   */
  atCall?: { n: number; run: () => Promise<unknown> };
}

/**
 * A store and the saves to it. A fact is about its first word: the decision model answers `action`
 * for the live memory about the same thing, and the writer repeats the memory it is given.
 */
function world(kind: Kind = 'all') {
  let clock = Date.UTC(2026, 10, 1);
  const full = createMemoryStore({ d: config.activation.d, now: () => new Date(clock) });
  const calls = { gate: 0, reconcile: 0, write: 0, embed: 0 };
  /** What each writer call was given as the prior. */
  const priors: (string | undefined)[] = [];
  const written = (text: string): WrittenMemory => ({
    text,
    stub: text.slice(0, 60),
    entities: [],
    type: 'semantic',
  });
  const subject = (text: string) => text.split(' ')[0];
  const all = () => full.list(TG, { validOnly: false });

  async function save(t: Turn) {
    clock += 1_000;
    const facts = [t.facts].flat();
    const way = t.path ?? 'one';
    const waits = [...(t.each ?? []), ...(t.meanwhile === undefined ? [] : [t.meanwhile])];
    const storeCalls: string[] = [];
    let placed = false;
    const store = storeOf(full, kind, async (method, together) => {
      const n = storeCalls.push(method) - 1;
      if (t.atCall === undefined || placed || n < t.atCall.n || unseen(kind, method, together))
        return;
      placed = true;
      await t.atCall.run();
    });
    const wait = async () => void (await waits.shift()?.());
    const asked = calls.reconcile;
    const decide = async (text: string, candidates: Memory[]): Promise<ReconcileDecision[]> => {
      const then = calls.reconcile > asked + 1 ? t.then : undefined;
      const c = candidates.find((m) => then !== undefined || subject(m.text) === subject(text));
      const action = c === undefined ? 'ADD' : (then ?? t.action ?? 'REFINE');
      const decisions = [{ stage: 'reconcile', question: 'c', answer: action, probability: 0.9 }];
      return [{ candidateId: c?.id ?? null, action, probability: 0.9, decisions }];
    };
    const r = await observe(
      { userText: facts.join('. '), assistantText: '', toolSummaries: [], at: t.at },
      localScope(),
      {
        store,
        config,
        now: new Date(clock),
        embed: {
          dimension: 4,
          embed: async (texts) => (calls.embed++, texts.map(() => vec(1, 2, 3, 4))),
        },
        decide: {
          gate: async () => (
            calls.gate++,
            { shouldStore: 1, salience: 0.5, types: {}, decisions: [] }
          ),
          reconcile: async (obs, candidates) => {
            calls.reconcile++;
            const r = await decide(obs.userText, candidates);
            if (way === 'split' || t.action === 'REINFORCE') await wait();
            return r;
          },
          reconcileMany: async (items) => {
            calls.reconcile++;
            const r = await Promise.all(items.map((i) => decide(i.obs.userText, i.candidates)));
            await wait();
            return r;
          },
        },
        write: {
          write: async (_o, _a, prior) => {
            calls.write++;
            priors.push(prior?.text);
            await wait();
            return written(prior === undefined ? facts[0]! : `${facts[0]!}, not ${prior.text}`);
          },
          ...(way === 'split' && {
            writeMany: async () => (calls.write++, facts.map(written)),
          }),
        },
      },
    );
    return { ...r, storeCalls };
  }

  return {
    full,
    calls,
    priors,
    all,
    save,
    /** `oort forget`, whose writer states a memory's current fact: what follows ", not " goes. */
    async forget(id: string) {
      clock += 1_000;
      return forgetMemory(
        {
          store: full,
          now: new Date(clock),
          write: {
            write: () => Promise.reject(new Error('not used')),
            rewriteCurrent: async (m) => {
              const current = m.text.split(', not ')[0]!;
              return { ...written(current), entities: m.entities };
            },
          },
        },
        TG,
        id,
      );
    },
    live: async () =>
      (await all())
        .filter((m) => m.expiredAt === null && m.supersededBy === null)
        .map((m) => m.text)
        .sort(),
    /** Everything the store holds. */
    readable: async () => readableOf(await all()),
    get: (id: string) => full.get(TG, id),
  };
}

type World = ReturnType<typeof world>;

/** Every link names a memory that names it back, and no memory ends before it starts. */
async function expectWhole(w: World, about: unknown): Promise<void> {
  const ms = await w.all();
  const byId = new Map(ms.map((m) => [m.id, m]));
  for (const m of ms) {
    if (m.supersedes !== null) expect([about, byId.has(m.supersedes)]).toEqual([about, true]);
    if (m.supersededBy !== null) expect([about, byId.has(m.supersededBy)]).toEqual([about, true]);
    const ends = m.validTo === null || Date.parse(m.validTo) >= Date.parse(m.validFrom);
    expect([about, m.text, ends]).toEqual([about, m.text, true]);
  }
}

const cases = <A, B, C>(as: readonly A[], bs: readonly B[], cs: readonly C[]) =>
  as.flatMap((a) => bs.flatMap((b) => cs.map((c) => [a, b, c] as const)));

describe('observe: a memory forgotten while a save about it waits (CON-231)', () => {
  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-forgotten-memory-stays-forgotten (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(0) });
      const meanwhile = () => w.forget(memoryId!);
      const r = await w.save({
        facts: 'auth on port 4000 over TLS',
        at: day(5),
        action,
        path,
        meanwhile,
      });
      expect(await w.get(memoryId!)).toBeNull();
      // Neither its text nor its words, in no field of any memory.
      expect(await w.readable()).not.toContain('3000');
      // What the turn itself said is kept, on its own.
      expect(await w.live()).toEqual(['auth on port 4000 over TLS']);
      expect(r.outcome).toBe('added');
      expect(await w.get(r.memoryId!)).toMatchObject({ supersedes: null, supersededBy: null });
      await expectWhole(w, [action, path, kind]);
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-value-a-forget-took-out-stays-out (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      const first = await w.save({ facts: 'auth on port 3000', at: day(0) });
      // Worded with the first one: "auth on port 4000, not auth on port 3000".
      const second = await w.save({ facts: 'auth on port 4000', at: day(1), action: 'SUPERSEDE' });
      expect((await w.get(second.memoryId!))?.text).toContain('3000');
      const meanwhile = () => w.forget(first.memoryId!);
      await w.save({ facts: 'auth on port 5000 over TLS', at: day(5), action, path, meanwhile });
      expect(await w.get(first.memoryId!)).toBeNull();
      expect(await w.readable()).not.toContain('3000');
      const live = await w.live();
      expect(live).toHaveLength(1);
      expect(live[0]).toMatch(/^auth on port 5000 over TLS/);
      // The memory in between is still there, and so is what it said.
      expect(await w.get(second.memoryId!)).not.toBeNull();
      expect(await w.readable()).toContain('4000');
      await expectWhole(w, [action, path, kind]);
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-value-a-forget-took-out-of-the-decisions-stays-out (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      const first = await w.save({ facts: 'auth on port 3000', at: day(0) });
      await w.save({
        facts: 'auth on port 4000',
        at: day(4),
        action: 'SUPERSEDE',
        path: 'split',
      });
      // A turn saved late left a note about the first port in the second memory's decisions.
      await w.save({ facts: 'auth on port 3000 with HTTP', at: day(2), action: 'REFINE' });
      expect(await w.readable()).toContain('3000 with HTTP');
      const meanwhile = () => w.forget(first.memoryId!);
      await w.save({ facts: 'auth on port 5000', at: day(5), action, path, meanwhile });
      expect(await w.readable()).not.toContain('3000');
      expect((await w.live())[0]).toMatch(/^auth on port 5000/);
      await expectWhole(w, [action, path, kind]);
    },
  );
});

describe('observe: a newer turn saved while an older one waits (CON-231)', () => {
  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.the-newest-text-stays-current (%s, %s, %s)',
    async (action, path, kind) => {
      for (const newer of ACTIONS) {
        const w = world(kind);
        await w.save({ facts: 'auth on port 3000', at: day(0) });
        const meanwhile = () =>
          w.save({ facts: 'auth on port 5000', at: day(9), action: newer, path: 'split' });
        await w.save({ facts: 'auth on port 4000', at: day(5), action, path, meanwhile });
        expect([newer, await w.live()]).toEqual([newer, ['auth on port 5000']]);
        // The older turn's words, and the text both met, are still somewhere.
        const kept = await w.readable();
        for (const port of ['3000', '4000']) {
          expect([newer, port, kept.includes(port)]).toEqual([newer, port, true]);
        }
        await expectWhole(w, [action, path, kind, newer]);
      }
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-newer-turn-that-waits-meets-what-was-saved (%s, %s, %s)',
    async (action, path, kind) => {
      for (const older of ACTIONS) {
        const w = world(kind);
        await w.save({ facts: 'auth on port 3000', at: day(0) });
        const meanwhile = () =>
          w.save({ facts: 'auth on port 4000', at: day(5), action: older, path: 'split' });
        await w.save({ facts: 'auth on port 5000', at: day(9), action, path, meanwhile });
        const live = await w.live();
        expect([older, live.length]).toEqual([older, 1]);
        expect([older, live[0]]).toEqual([older, expect.stringMatching(/^auth on port 5000/)]);
        expect([older, (await w.readable()).includes('4000')]).toEqual([older, true]);
        await expectWhole(w, [action, path, kind, older]);
      }
    },
  );

  describe('with the clock running', () => {
    afterEach(() => void vi.useRealTimers());

    it.each(PATHS)('meanwhile.a-turn-said-after-the-save-began-is-newer (%s)', async (path) => {
      // The newer turn is said, and saved, after the older one's save read the time.
      for (const action of ACTIONS) {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 5, 1) });
        const store = createMemoryStore();
        const say = (text: string, act: Action, wait?: () => Promise<unknown>) => {
          const at = new Date().toISOString();
          const w = (t: string): WrittenMemory => ({
            text: t,
            stub: t,
            entities: [],
            type: 'semantic',
          });
          return observe(
            { userText: text, assistantText: '', toolSummaries: [], at },
            localScope(),
            {
              store,
              config,
              embed: { dimension: 4, embed: async (ts) => ts.map(() => vec(1, 2, 3, 4)) },
              decide: {
                gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
                reconcile: async (_o, [c]) => [
                  {
                    candidateId: c?.id ?? null,
                    action: c === undefined ? 'ADD' : act,
                    probability: 0.9,
                    decisions: [],
                  },
                ],
              },
              write: {
                write: async () => (await wait?.(), w(text)),
                // It splits the turn before anything is looked up.
                ...(path === 'split' && { writeMany: async () => (await wait?.(), [w(text)]) }),
              },
            },
          );
        };
        const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
        await say('auth on port 3000', 'REFINE');
        later(60_000);
        await say('auth on port 4000', action, async () => {
          later(2_000);
          await say('auth on port 5000', 'REFINE');
          later(2_000);
        });
        const ms = await store.list(TG, { validOnly: false });
        const live = ms.filter((m) => m.expiredAt === null && m.supersededBy === null);
        expect([action, live.map((m) => m.text)]).toEqual([action, ['auth on port 5000']]);
        expect([action, readableOf(ms).includes('4000')]).toEqual([action, true]);
      }
    });
  });
});

describe('observe: several facts in one turn, one of whose memories changed (CON-231)', () => {
  const start = async (kind: Kind) => {
    const w = world(kind);
    const ids: Record<string, string> = {};
    for (const [i, facts] of [
      'auth on port 3000',
      'db on host alpha',
      'ci on runner x1',
    ].entries()) {
      ids[facts.split(' ')[0]!] = (await w.save({ facts, at: day(i) })).memoryId!;
    }
    return { w, ids };
  };
  const facts = ['auth on port 4000', 'db on host beta', 'ci on runner x2', 'logs in bucket b7'];

  it.each(cases(ACTIONS, ['split'] as const, STORES))(
    'meanwhile.only-the-fact-about-it-is-decided-again (%s, %s, %s)',
    async (action, path, kind) => {
      const { w, ids } = await start(kind);
      const before = { ...w.calls };
      const meanwhile = () => w.forget(ids['db']!);
      const r = await w.save({ facts, at: day(9), action, path, meanwhile });
      const done = { REFINE: 'updated', SUPERSEDE: 'superseded', CORRECT: 'corrected' }[action];
      expect(r.memories.map((m) => m.outcome)).toEqual([done, 'added', done, 'added']);
      expect(await w.get(ids['db']!)).toBeNull();
      expect(await w.readable()).not.toContain('alpha');
      expect(await w.live()).toEqual([...facts].sort());
      // The facts of one turn never become each other's memory.
      expect(new Set(r.memories.map((m) => m.memoryId)).size).toBe(4);
      expect(w.calls.write - before.write).toBe(1);
      expect(w.calls.reconcile - before.reconcile).toBeLessThanOrEqual(2);
      await expectWhole(w, [action, path, kind]);
    },
  );

  it.each(cases(ACTIONS, ['split'] as const, STORES))(
    'meanwhile.only-the-fact-about-the-newer-turn-is-late (%s, %s, %s)',
    async (action, path, kind) => {
      for (const newer of ACTIONS) {
        const { w } = await start(kind);
        const meanwhile = () =>
          w.save({ facts: 'db on host gamma', at: day(12), action: newer, path });
        await w.save({ facts, at: day(9), action, path, meanwhile });
        expect([newer, await w.live()]).toEqual([
          newer,
          ['auth on port 4000', 'ci on runner x2', 'db on host gamma', 'logs in bucket b7'],
        ]);
        expect([newer, (await w.readable()).includes('host beta')]).toEqual([newer, true]);
        await expectWhole(w, [action, path, kind, newer]);
      }
    },
  );
});

describe('observe: another write right before each store call of a save (CON-231)', () => {
  // Not only in the wait: also between the save's last read and its write.
  const everywhere = async (
    kind: Kind,
    turn: Turn,
    start: (w: World) => Promise<(() => Promise<unknown>) | undefined>,
    expectAfter: (w: World, at: string) => Promise<void>,
  ) => {
    const dry = world(kind);
    await start(dry);
    const { storeCalls } = await dry.save(turn);
    let placed = 0;
    for (const [n, method] of storeCalls.entries()) {
      if (unseen(kind, method)) continue;
      const w = world(kind);
      const run = (await start(w))!;
      let ran = false;
      await w.save({ ...turn, atCall: { n, run: async () => ((ran = true), run()) } });
      const at = `${n} ${method}`;
      expect([at, ran]).toEqual([at, true]);
      await expectAfter(w, at);
      await expectWhole(w, at);
      placed++;
    }
    expect(placed).toBeGreaterThan(2);
  };

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-forget-at-any-moment-holds (%s, %s, %s)',
    async (action, path, kind) => {
      let id = '';
      await everywhere(
        kind,
        { facts: 'auth on port 4000', at: day(5), action, path },
        async (w) => {
          id = (await w.save({ facts: 'auth on port 3000', at: day(0) })).memoryId!;
          return () => w.forget(id);
        },
        async (w, at) => {
          expect([at, await w.get(id)]).toEqual([at, null]);
          expect([at, (await w.readable()).includes('3000')]).toEqual([at, false]);
        },
      );
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-newer-save-at-any-moment-is-current (%s, %s, %s)',
    async (action, path, kind) => {
      for (const newer of ACTIONS) {
        await everywhere(
          kind,
          { facts: 'auth on port 4000', at: day(5), action, path },
          async (w) => {
            await w.save({ facts: 'auth on port 3000', at: day(0) });
            return () =>
              w.save({ facts: 'auth on port 5000', at: day(9), action: newer, path: 'split' });
          },
          async (w, at) => {
            expect([newer, at, await w.live()]).toEqual([newer, at, ['auth on port 5000']]);
            expect([newer, at, (await w.readable()).includes('4000')]).toEqual([newer, at, true]);
          },
        );
      }
    },
  );
});

describe('observe: an older turn whose memory ends while it waits', () => {
  it.each(cases(PATHS, STORES, [0]))(
    'meanwhile.an-older-turn-goes-behind-a-memory-that-has-ended (%s, %s)',
    async (path, kind) => {
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(5) });
      // As a person does who says it is no longer true.
      const end = async () => {
        const m = (await w.get(memoryId!))!;
        const at = new Date(Date.parse(m.updatedAt) + 500).toISOString();
        const ended = { validTo: at, expiredAt: at, endReason: 'expired', updatedAt: at } as const;
        await w.full.upsert(TG, { ...m, ...ended });
      };
      const older = { facts: 'auth on port 2000', at: day(0), action: 'SUPERSEDE' } as const;
      const r = await w.save({ ...older, path, meanwhile: end });
      // It was the value before that one. Decided about again, it would be about nothing any more,
      // and be stored as current.
      expect(await w.live()).toEqual([]);
      expect(await w.get(r.memoryId!)).toMatchObject({
        text: 'auth on port 2000',
        validTo: day(5),
        endReason: 'superseded',
        supersededBy: memoryId,
      });
      await expectWhole(w, [path, kind]);
    },
  );
});

describe('observe: a fact that still waits, changed while a plan takes its place', () => {
  it.each(cases(PATHS, STORES, [0]))(
    'meanwhile.a-waiting-fact-that-changed-is-decided-about-again (%s, %s)',
    async (path, kind) => {
      const w = world(kind);
      const waits = 'deploys starting 2026-12-01 need approval';
      const { memoryId } = await w.save({ facts: waits, at: day(0) });
      const ana = { facts: `${waits} from Ana`, at: day(3), action: 'REFINE' } as const;
      const plan = 'deploys from 2026-12-10 until 2026-12-20 need approval';
      const r = await w.save({
        facts: plan,
        at: day(5),
        action: 'SUPERSEDE',
        path,
        each: [() => w.save(ana)],
      });
      expect(r.decisions).toContainEqual(
        expect.objectContaining({ question: 'changed-meanwhile', answer: 'decided-again' }),
      );
      expect((await w.live()).map((t) => t.split(', not ')[0])).toEqual([plan]);
      expect(await w.get(memoryId!)).toMatchObject({
        endReason: 'superseded',
        text: expect.stringContaining('from Ana'),
      });
      await expectWhole(w, [path, kind]);
    },
  );
});

describe('observe: what happens to the turn itself (CON-231)', () => {
  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.the-turn-s-own-words-are-kept-even-when-they-repeat-it (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000 behind nginx', at: day(0) });
      const meanwhile = () => w.forget(memoryId!);
      // The person said 3000 again in this turn: that is said anew. Only they said nginx before.
      const facts = 'auth moved from port 3000 to 4000';
      const r = await w.save({ facts, at: day(5), action, path, meanwhile });
      expect(await w.get(memoryId!)).toBeNull();
      expect(await w.live()).toEqual([facts]);
      expect(await w.readable()).not.toContain('nginx');
      // And it can be forgotten like any other.
      await w.forget(r.memoryId!);
      expect(await w.all()).toEqual([]);
    },
  );

  it.each(cases(PATHS, STORES, [0]))(
    'meanwhile.a-turn-that-only-repeats-a-forgotten-memory-does-not-bring-it-back (%s, %s)',
    async (path, kind) => {
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(0) });
      const meanwhile = () => w.forget(memoryId!);
      const turn = { facts: 'auth on port 3000', at: day(5), action: 'REINFORCE', path } as const;
      const r = await w.save({ ...turn, meanwhile });
      expect(r).toMatchObject({ outcome: 'skipped', reason: 'forgotten', memoryId });
      expect(await w.all()).toEqual([]);
    },
  );

  it.each(cases(PATHS, STORES, [0]))(
    'meanwhile.nor-when-it-is-forgotten-right-before-it-is-confirmed (%s, %s)',
    async (path, kind) => {
      const turn = { facts: 'auth on port 3000', at: day(5), action: 'REINFORCE', path } as const;
      const dry = world(kind);
      await dry.save({ facts: 'auth on port 3000', at: day(0) });
      const { storeCalls } = await dry.save(turn);
      const write = storeCalls.findLastIndex((c) => c.startsWith('upsert'));
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(0) });
      // Without a guarded write, the read before it is the last moment that is seen.
      const n = kind === 'none' ? write - 1 : write;
      const r = await w.save({ ...turn, atCall: { n, run: () => w.forget(memoryId!) } });
      expect(r).toMatchObject({ outcome: 'skipped', reason: 'forgotten', memoryId });
      expect(await w.all()).toEqual([]);
    },
  );

  it.each(cases(PATHS, STORES, [0]))(
    'meanwhile.a-turn-does-not-confirm-a-text-it-did-not-say (%s, %s)',
    async (path, kind) => {
      // The newest turn repeats port 3000, while an older one that says 4000 is saved.
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(0) });
      const older = () => w.save({ facts: 'auth on port 4000', at: day(3), action: 'REFINE' });
      const r = await w.save({
        facts: 'auth on port 3000 still',
        at: day(5),
        action: 'REINFORCE',
        path,
        each: [older],
      });
      // Decided again from what the memory says now; this decision model repeats itself.
      expect(r.decisions).toContainEqual({
        stage: 'write',
        question: 'changed-meanwhile',
        answer: 'decided-again',
        probability: 1,
      });
      expect(r).toMatchObject({ outcome: 'reinforced', memoryId });
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-memory-that-keeps-changing-ends-in-a-memory-of-its-own (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      await w.save({ facts: 'auth on port 3000', at: day(0) });
      const before = { ...w.calls };
      let n = 0;
      const older = () =>
        w.save({ facts: `auth on port 700${++n}`, at: day(n), action: 'REFINE', path: 'split' });
      const r = await w.save({
        facts: 'auth on port 4000',
        at: day(9),
        action,
        path,
        each: Array.from({ length: 20 }, () => older),
      });
      expect(r.outcome).toBe('added');
      const own = (await w.get(r.memoryId!))!;
      // Worded on its own, so with none of the old memory's words, and it says what happened.
      expect(own).toMatchObject({ text: 'auth on port 4000', supersedes: null });
      expect(own.source.decisions).toContainEqual({
        stage: 'write',
        question: 'changed-meanwhile',
        answer: 'add-instead',
        probability: 1,
      });
      expect(readableOf(own)).not.toMatch(/3000|700/);
      // It ends: at most three tries, of which the last asks for no decision.
      const others = n;
      expect(w.calls.reconcile - before.reconcile - others).toBe(2);
      expect(w.calls.write - before.write - others).toBe(path === 'one' ? 3 : 1);
      await expectWhole(w, [action, path, kind]);
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-change-that-is-not-about-what-it-says-is-kept-and-costs-nothing (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(0) });
      const before = { ...w.calls };
      const used = new Date(Date.UTC(2026, 10, 2));
      const meanwhile = async () => {
        const m = (await w.get(memoryId!))!;
        await w.full.upsert(TG, { ...m, pinned: true, updatedAt: used.toISOString() });
        await w.full.recordAccess(TG, [memoryId!], used);
        await w.full.coldPut(TG, (await w.get(memoryId!))!);
      };
      await w.save({ facts: 'auth on port 4000', at: day(5), action, path, meanwhile });
      const m = (await w.get(memoryId!))!;
      expect(m.pinned).toBe(true);
      expect(m.accessLog.count).toBe(1);
      // A refine brings it back from cold; one that ended stays there.
      expect(m.tier).toBe(action === 'REFINE' ? 'warm' : 'cold');
      expect(w.calls.reconcile - before.reconcile).toBe(1);
      expect(w.calls.write - before.write).toBe(1);
      // A change is never dated before the one it follows.
      expect(Date.parse(m.updatedAt)).toBeGreaterThan(used.getTime() - 1);
    },
  );
});

describe('observe: a fact decided again (CON-231)', () => {
  it.each(STORES)('meanwhile.is-never-about-what-this-turn-wrote (%s)', async (kind) => {
    const w = world(kind);
    // The history of auth leads to its current memory, which this turn writes.
    await w.save({ facts: 'auth on port 3000', at: day(0) });
    await w.save({ facts: 'auth on port 3500', at: day(1), action: 'SUPERSEDE', path: 'split' });
    const db = await w.save({ facts: 'db on host alpha', at: day(2) });
    const r = await w.save({
      facts: ['auth on port 4000', 'db on host beta'],
      at: day(5),
      action: 'SUPERSEDE',
      then: 'REINFORCE',
      path: 'split',
      meanwhile: () => w.forget(db.memoryId!),
    });
    // Shown the first fact's memory, the model would call the second a repeat of it, and lose it.
    expect(r.memories.map((m) => m.outcome)).toEqual(['superseded', 'added']);
    expect(await w.live()).toEqual(['auth on port 4000', 'db on host beta']);
  });

  it.each(STORES)(
    'meanwhile.a-turn-that-only-repeated-a-memory-is-not-kept-beside-what-replaced-it (%s)',
    async (kind) => {
      const w = world(kind);
      await w.save({ facts: 'auth on port 3000', at: day(0) });
      const r = await w.save({
        facts: 'auth on port 3000',
        at: day(3),
        action: 'REINFORCE',
        then: 'NOOP',
        meanwhile: () => w.save({ facts: 'auth on port 4000', at: day(5), action: 'CORRECT' }),
      });
      // As when it is saved after that change: nothing new in it, and nothing it is about.
      expect(r.outcome).toBe('skipped');
      expect(await w.live()).toEqual(['auth on port 4000, not auth on port 3000']);
    },
  );

  it.each(cases(ACTIONS, PATHS, STORES))(
    'meanwhile.a-turn-that-had-something-to-say-is-kept-when-nothing-is-about-it-any-more (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      await w.save({ facts: 'db on host alpha', at: day(0) });
      const { memoryId } = await w.save({ facts: 'auth on port 3000', at: day(0) });
      const r = await w.save({
        facts: 'auth on port 4000',
        at: day(5),
        action,
        then: 'NOOP',
        path,
        meanwhile: () => w.forget(memoryId!),
      });
      expect(r.outcome).toBe('added');
      expect(await w.live()).toEqual(['auth on port 4000', 'db on host alpha']);
    },
  );

  it.each(STORES)(
    'meanwhile.a-later-forget-still-finds-what-was-worded-from-the-memory (%s)',
    async (kind) => {
      // The newer save's memory is made while this one waits, and this one is then worded from it.
      const w = world(kind);
      await w.save({ facts: 'auth on port 3000', at: day(0) });
      let middle: string | undefined;
      const r = await w.save({
        facts: 'auth on port 5000',
        at: day(9),
        action: 'SUPERSEDE',
        meanwhile: async () => {
          const m = await w.save({ facts: 'auth on port 4000', at: day(5), action: 'SUPERSEDE' });
          middle = m.memoryId;
        },
      });
      expect((await w.get(r.memoryId!))?.text).toContain('4000');
      const f = await w.forget(middle!);
      expect(f.notRewritten).toEqual([]);
      expect(await w.readable()).not.toContain('4000');
    },
  );
});

describe('observe: a save with nothing in between (CON-231)', () => {
  it.each(cases([...ACTIONS, 'REINFORCE'] as const, PATHS, STORES))(
    'meanwhile.costs-no-more-model-calls-and-one-write (%s, %s, %s)',
    async (action, path, kind) => {
      const w = world(kind);
      await w.save({ facts: 'auth on port 3000', at: day(0) });
      const before = { ...w.calls };
      const r = await w.save({ facts: 'auth on port 4000', at: day(5), action, path });
      const writes = path === 'one' && action === 'REINFORCE' ? 0 : 1;
      expect({
        gate: w.calls.gate - before.gate,
        embed: w.calls.embed - before.embed,
        reconcile: w.calls.reconcile - before.reconcile,
        write: w.calls.write - before.write,
      }).toEqual({ gate: 1, embed: 1, reconcile: 1, write: writes });
      // One write to the memories, whatever the number of memories it changes.
      expect(r.storeCalls.filter((c) => c.startsWith('upsert'))).toHaveLength(1);
      expect(r.decisions.map((d) => d.question)).not.toContain('changed-meanwhile');
    },
  );
});

describe('observe: saves and forgets in any order, inside each other (CON-231)', () => {
  /**
   * One sequence of saves and forgets, some of them inside the wait or before a store call of a
   * save, against what must hold after each of them. Every save says a port of its own at a time
   * of its own, so a port stands for the turn that said it.
   *
   * Left out, because it can still happen: two saves of the same new fact at once both add it, a
   * save inside a forget's own wait, and what `unseen` says of a store without the guarded write.
   * A fact that met two changes is a memory of its own.
   */
  async function sequence(seed: number): Promise<number> {
    const rng = seededRng(seed);
    const kind = rng.pick(STORES);
    const w = world(kind);
    const days = Array.from({ length: 60 }, (_, i) => i);
    /** Each port that was said: what about, and the day of its turn. */
    const said = new Map<string, { about: string; day: number }>();
    /** The ports whose words the store has held, also from a turn whose save is not done. */
    const stored = new Set<string>();
    const gone = new Set<string>();
    /** What can have more than one current memory. */
    const doubled = new Set<string>();
    const forgotten = new Set<string>();
    /** What was done, and the memories after it: a seed that fails explains itself. */
    const steps: string[] = [];
    const shown = (m: Memory) =>
      `  ${m.id.slice(0, 4)} "${m.text}" ${m.validFrom} to ${m.validTo ?? 'now'}` +
      (m.supersededBy === null ? '' : `, ${m.endReason} by ${m.supersededBy.slice(0, 4)}`) +
      (m.expiredAt === null ? ', current' : '');
    /** The ports whose words the store holds. */
    const held = async () => {
      const text = await w.readable();
      const now = new Set([...said.keys()].filter((p) => text.includes(`port ${p}`)));
      for (const p of now) stored.add(p);
      return now;
    };
    let port = 1000;
    let inside = 0;
    let running = 0;
    /** How many saves about each thing are done. */
    const done = new Map<string, number>();

    const check = async (after: string) => {
      const about = `seed ${seed} (${kind}), after ${after}`;
      const ms = await w.all();
      steps.push(`after ${after}`, ...ms.map(shown));
      const now = await held();
      // What a forget took out is never back, neither the memory nor the words.
      for (const m of ms) expect([about, m.id, forgotten.has(m.id)]).toEqual([about, m.id, false]);
      for (const p of gone) expect([about, p, now.has(p)]).toEqual([about, p, false]);
      for (const t of ['auth', 'db']) {
        const live = ms.filter((m) => m.expiredAt === null && m.text.startsWith(t));
        const days = [...stored].map((p) => said.get(p)!).filter((x) => x.about === t);
        const newest = Math.max(...days.map((x) => x.day));
        const port = [...stored].find(
          (p) => said.get(p)!.about === t && said.get(p)!.day === newest,
        );
        // The newest turn's words are current, unless they were forgotten.
        if (port !== undefined && !gone.has(port)) {
          const current = live.map((m) => /\d+/.exec(m.text)![0]);
          expect([about, t, current]).toEqual([about, t, expect.arrayContaining([port])]);
        }
        // One is current, once no save is running (`doubled` is known when a save is done).
        if (running === 0 && !doubled.has(t))
          expect([about, t, live.length < 2]).toEqual([about, t, true]);
      }
      await expectWhole(w, about);
    };

    const forget = async () => {
      const ms = await w.all();
      if (ms.length === 0) return;
      const m = rng.pick([...ms].sort((a, b) => (a.text < b.text ? -1 : 1)));
      const before = await held();
      await w.forget(m.id);
      forgotten.add(m.id);
      const left = await held();
      for (const p of before) if (!left.has(p)) gone.add(p);
      await check(`forgetting "${m.text}"`);
    };

    const save = async (depth: number): Promise<void> => {
      const path = rng.pick(PATHS);
      const about =
        path === 'split' && rng.int(3) === 0 ? ['auth', 'db'] : [rng.pick(['auth', 'db'])];
      const at = days.splice(rng.int(days.length), 1)[0]!;
      const facts = about.map((t) => {
        said.set(`${++port}`, { about: t, day: at });
        return `${t} on port ${port}`;
      });
      const action = rng.pick([...ACTIONS, 'REINFORCE'] as const);
      const other = () => (rng.int(2) === 0 ? forget() : save(depth + 1));
      const run = async () => void (inside++, await other());
      const turn: Turn = { facts, at: day(at), action, path };
      if (depth < 2 && rng.int(3) > 0) {
        if (rng.int(2) === 0) turn.each = Array.from({ length: 1 + rng.int(3) }, () => run);
        else turn.atCall = { n: rng.int(12), run };
      }
      const before = new Map(done);
      running++;
      const r: ObserveResult = await w.save(turn);
      running--;
      for (const [i, t] of about.entries()) {
        const p = /\d+/.exec(facts[i]!)![0];
        const m = r.memories[i]!;
        // Its words are stored, or the result says why not: it only repeated a memory, or the
        // memory it was about is forgotten. Or they were stored, and forgotten since.
        const kept = (await held()).has(p);
        const why = m.outcome === 'reinforced' || m.reason === 'forgotten';
        expect([seed, facts[i], m, kept]).toEqual([seed, facts[i], m, !why && !gone.has(p)]);
        // Added while another save about the same thing was done: they did not meet.
        if (m.outcome === 'added' && done.get(t) !== before.get(t)) doubled.add(t);
        done.set(t, (done.get(t) ?? 0) + 1);
      }
      await check(`saving "${facts.join('. ')}" of day ${at} (${action}, ${path})`);
    };

    try {
      for (let i = 0; i < 8; i++) await (rng.int(4) === 0 ? forget() : save(0));
    } catch (e) {
      throw new Error(`${(e as Error).message}\n\n${steps.join('\n')}`, { cause: e });
    }
    return inside;
  }

  // In five parts, so that none comes near the time limit on a slow machine.
  it.each([1, 101, 201, 301, 401])(
    'meanwhile.any-order-of-saves-and-forgets-holds: 100 orders from seed %i',
    async (first) => {
      let inside = 0;
      for (let seed = first; seed < first + 100; seed++) inside += await sequence(seed);
      // They really were inside each other.
      expect(inside).toBeGreaterThan(200);
    },
  );
});
