import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Decision, Memory } from './model.js';
import type {
  DecisionController,
  Embedder,
  MemoryStore,
  GateDecision,
  MemoryWriter,
  Observation,
  ReconcileDecision,
  ScopeFilter,
} from './adapters.js';
import { resolveConfig } from './config.js';
import { forgetMemory } from './forget.js';
import { createMemoryStore } from './memory-store.js';
import {
  observe,
  REINFORCE_MIN_CONTAINMENT,
  REINFORCE_MIN_SHARED,
  type ObserveDeps,
} from './observe.js';
import { localScope } from './scope.js';
import { makeMemory, seedCold, vec } from './store-conformance.js';
import { consolidate } from './consolidate.js';
import { recall, type RecallQuery } from './recall.js';
import { TG } from './store-conformance.js';
import { localGrant, type GrantFilter } from './grant.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-'));
const config = resolveConfig(dir, { OORT_HOME: path.join(dir, 'home') });
const FILTER: ScopeFilter = {
  orgId: 'local',
  customerId: 'self',
  agentId: 'claude-code',
  projectIds: [null],
};

function fakeEmbedder(table: [string, Int8Array][]): Embedder {
  return {
    dimension: 4,
    async embed(texts) {
      return texts.map((t) => table.find(([k]) => t.includes(k))?.[1] ?? vec(0, 0, 0, 100));
    },
  };
}

function gate(shouldStore: number, salience = 0.5): GateDecision {
  return {
    shouldStore,
    salience,
    types: { semantic: 0.9 },
    decisions: [{ stage: 'gate', question: 'store?', answer: 'yes', probability: shouldStore }],
  };
}

function rec(
  candidateId: string | null,
  action: ReconcileDecision['action'],
  p = 0.9,
): ReconcileDecision {
  return {
    candidateId,
    action,
    probability: p,
    decisions: [{ stage: 'reconcile', question: 'action', answer: action, probability: p }],
  };
}

interface Spy {
  embed: number;
  reconcile: Memory[][];
  write: { action: string; prior?: Memory }[];
  access: string[][];
  filters: GrantFilter[];
  /** One entry per store write call: the method and the ids it wrote. */
  writes: string[][];
}

function setup(
  g: GateDecision,
  r: ReconcileDecision[] | (() => ReconcileDecision[]),
  listNow?: () => Date,
) {
  const real = createMemoryStore({ d: config.activation.d, ...(listNow && { now: listNow }) });
  const spy: Spy = { embed: 0, reconcile: [], write: [], access: [], filters: [], writes: [] };
  const store: MemoryStore = Object.create(real) as MemoryStore;
  store.lexical = (grant, q, k) => {
    spy.filters.push(grant.read);
    return real.lexical(grant, q, k);
  };
  store.dense = (grant, v, k) => {
    spy.filters.push(grant.read);
    return real.dense(grant, v, k);
  };
  store.upsert = (grant, m) => {
    spy.writes.push(['upsert', m.id]);
    return real.upsert(grant, m);
  };
  store.upsertMany = (grant, ms) => {
    spy.writes.push(['upsertMany', ...ms.map((m) => m.id)]);
    return real.upsertMany(grant, ms);
  };
  store.upsertAllIfUnchanged = (grant, ms, was) => {
    spy.writes.push(['upsertAllIfUnchanged', ...ms.map((m) => m.id)]);
    return real.upsertAllIfUnchanged!(grant, ms, was);
  };
  store.recordAccess = (grant, ids, at) => {
    spy.access.push(ids);
    return real.recordAccess(grant, ids, at);
  };
  const decide: DecisionController = {
    async gate() {
      return g;
    },
    async reconcile(_o, cands) {
      spy.reconcile.push(cands);
      return typeof r === 'function' ? r() : r;
    },
  };
  const write: MemoryWriter = {
    async write(obs, action, prior) {
      spy.write.push({ action, ...(prior !== undefined && { prior }) });
      return {
        text: `claim: ${obs.userText}`,
        stub: obs.userText.slice(0, 20),
        entities: [],
        type: 'semantic',
      };
    },
  };
  const inner = fakeEmbedder([
    ['auth', vec(100, 0, 0, 0)],
    ['port', vec(0, 100, 0, 0)],
  ]);
  const embed: Embedder = {
    dimension: 4,
    embed(texts, kind) {
      spy.embed++;
      return inner.embed(texts, kind);
    },
  };
  const deps: ObserveDeps = {
    store,
    embed,
    decide,
    write,
    config,
    now: new Date('2026-01-01T00:00:00Z'),
  };
  return { store: real, deps, spy };
}

function obs(userText: string, at = '2026-01-01T00:00:00.000Z'): Observation {
  return {
    userText,
    assistantText: 'noted',
    toolSummaries: [],
    sessionId: 's1',
    turnRef: 't1',
    at,
  };
}

describe('observe', () => {
  it.each<[shouldStore: number, storeAt: number | undefined, outcome: string]>([
    [0.5, undefined, 'added'],
    [0.49, undefined, 'skipped'],
    [0.07, 0.07, 'added'],
    [0.069, 0.07, 'skipped'],
    [0.69, 0.7, 'skipped'],
  ])('observe.stores-from-the-gates-own-cut-off-or-0.5: %d at %s', async (p, storeAt, outcome) => {
    const g = { ...gate(p), ...(storeAt !== undefined && { storeAt }) };
    const { deps, spy } = setup(g, [rec(null, 'ADD')]);
    expect((await observe(obs('auth uses jwt'), localScope(), deps)).outcome).toBe(outcome);
    expect(spy.write).toHaveLength(outcome === 'added' ? 1 : 0);
  });

  it('observe.caps-text-before-gate-and-writer', async () => {
    const { deps } = setup(gate(0.9), [rec(null, 'ADD')]);
    const seen: Observation[] = [];
    const big = '日本語😀 '.repeat(20_000);
    const res = await observe({ ...obs(big), assistantText: big }, localScope(), {
      ...deps,
      decide: {
        async gate(o) {
          seen.push(o);
          return gate(0.9);
        },
        async reconcile(o) {
          seen.push(o);
          return [rec(null, 'ADD')];
        },
      },
      write: {
        async write(o) {
          seen.push(o);
          return { text: 'x', stub: 'x', entities: [], type: 'semantic' };
        },
      },
    });
    expect(res.outcome).toBe('added');
    expect(seen).toHaveLength(3);
    for (const o of seen) {
      expect(new TextEncoder().encode(o.userText).length).toBeLessThanOrEqual(32 * 1024);
      expect(new TextEncoder().encode(o.assistantText).length).toBeLessThanOrEqual(32 * 1024);
      expect(o.userText).toMatch(/\[… \d+ bytes omitted …\]/);
    }
  });

  it('observe.skips-low-salience', async () => {
    const { store, deps } = setup(gate(0.1), []);
    const res = await observe(obs('hello there'), localScope(), deps);
    expect(res.outcome).toBe('skipped');
    expect(res.memoryId).toBeUndefined();
    expect(await store.list(localGrant(FILTER))).toEqual([]);
  });

  it('observe.reinforce-increments-access', async () => {
    const { store, deps } = setup(gate(0.9), [rec('X', 'REINFORCE')]);
    await store.upsert(
      TG,
      makeMemory({ id: 'X', text: 'auth runs on port 4000', embedding: vec(100, 0, 0, 0) }),
    );
    const res = await observe(obs('auth runs on port 4000'), localScope(), deps);
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'X' });
    expect((await store.get(TG, 'X'))?.accessLog.count).toBe(1);
    expect(await store.list(localGrant(FILTER))).toHaveLength(1);
  });

  it('observe.add-stores-warm', async () => {
    const { store, deps } = setup(gate(0.9, 0.5), [rec(null, 'ADD')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect(res.outcome).toBe('added');
    const m = await store.get(TG, res.memoryId ?? '');
    expect(m?.tier).toBe('warm');
    expect(m?.pinned).toBe(false);
    expect(m?.supersedes).toBeNull();
    expect(m?.embedding).toEqual(vec(100, 0, 0, 0));
    expect(m?.source.harness).toBe('unknown');
  });

  it('observe.stores-when-it-happened-read-against-the-turns-time', async () => {
    // The turn is from May 2023, observed later: "last weekend" is that turn's weekend.
    const { store, deps } = setup(gate(0.9, 0.5), [rec(null, 'ADD')]);
    const res = await observe(
      obs('I went hiking with Sam last weekend', '2023-05-22T10:00:00.000Z'),
      localScope(),
      deps,
    );
    const m = await store.get(TG, res.memoryId ?? '');
    expect(m?.occurred).toEqual([
      {
        from: '2023-05-20T00:00:00.000Z',
        to: '2023-05-22T00:00:00.000Z',
        precision: 'span',
        source: 'relative',
      },
      {
        from: '2023-05-22T00:00:00.000Z',
        to: '2023-05-23T00:00:00.000Z',
        precision: 'day',
        source: 'mention',
      },
    ]);
    // No date in it: only the day it was said.
    const plain = await observe(obs('auth moved', '2023-05-22T10:00:00.000Z'), localScope(), deps);
    expect((await store.get(TG, plain.memoryId ?? ''))?.occurred).toEqual([
      {
        from: '2023-05-22T00:00:00.000Z',
        to: '2023-05-23T00:00:00.000Z',
        precision: 'day',
        source: 'mention',
      },
    ]);
  });

  it('observe.high-salience-is-hot', async () => {
    const { store, deps } = setup(gate(0.9, 0.85), [rec(null, 'ADD')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect((await store.get(TG, res.memoryId ?? ''))?.tier).toBe('hot');
  });

  it('observe.supersede-chain', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps, spy } = setup(gate(0.9), () => next);
    const a = await observe(obs('auth on port 3000', '2026-01-01T00:00:00.000Z'), localScope(), {
      ...deps,
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(obs('auth on port 4000', '2026-01-02T00:00:00.000Z'), localScope(), {
      ...deps,
      now: new Date('2026-01-02T00:00:00.000Z'),
    });
    expect(b.outcome).toBe('superseded');
    next = [rec(b.memoryId ?? null, 'SUPERSEDE')];
    const c = await observe(obs('auth on port 5000', '2026-01-03T00:00:00.000Z'), localScope(), {
      ...deps,
      now: new Date('2026-01-03T00:00:00.000Z'),
    });
    expect(c.outcome).toBe('superseded');
    expect(spy.reconcile[2]?.map((m) => m.id)).toEqual([b.memoryId]);

    const valid = await store.list(localGrant(FILTER), { validOnly: true });
    expect(valid.map((m) => m.id)).toEqual([c.memoryId]);
    const [A, B, C] = await Promise.all([a, b, c].map((r) => store.get(TG, r.memoryId ?? '')));
    expect(C?.supersedes).toBe(B?.id);
    expect(B?.supersededBy).toBe(C?.id);
    expect(B?.validTo).toBe('2026-01-03T00:00:00.000Z');
    expect(A?.supersededBy).toBe(B?.id);
    expect(A?.validTo).toBe('2026-01-02T00:00:00.000Z');
  });

  it('observe.supersede-closes-prior-at-new-validFrom', async () => {
    // Observed 01-06 for a fact that started 01-05.
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(
      obs('auth on port 3000', '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(obs('auth on port 4000', '2026-01-05T00:00:00.000Z'), localScope(), {
      ...deps,
      now: new Date('2026-01-06T00:00:00.000Z'),
    });
    const [A, B] = await Promise.all([a, b].map((r) => store.get(TG, r.memoryId ?? '')));
    expect(A).toMatchObject({
      validTo: B?.validFrom,
      expiredAt: '2026-01-06T00:00:00.000Z',
      endReason: 'superseded',
      supersededBy: B?.id,
    });
    expect(B).toMatchObject({ validTo: null, expiredAt: null, endReason: null });
    expect(b.decisions.at(-1)).toMatchObject({ stage: 'temporal', answer: 'in-order' });
    expect(B?.source.decisions).toContainEqual(
      expect.objectContaining({ stage: 'temporal', answer: 'in-order' }),
    );
  });

  it('observe.future-supersede-keeps-prior-current-until-switch', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(
      gate(0.9),
      () => next,
      () => new Date('2026-01-01T00:00:00.000Z'),
    );
    const a = await observe(
      obs('auth on port 3000', '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    await observe(obs('auth on port 4000', '2026-01-05T00:00:00.000Z'), localScope(), deps);
    const A = await store.get(TG, a.memoryId ?? '');
    expect(A).toMatchObject({
      expiredAt: null,
      endReason: 'superseded',
      validTo: '2026-01-05T00:00:00.000Z',
    });
    expect((await store.list(localGrant(FILTER))).map((m) => m.id)).toEqual([a.memoryId]);
  });

  it('observe.future-validFrom-fact-is-reinforced-though-not-listed', async () => {
    const { store, deps } = setup(gate(0.1), [], () => new Date('2026-01-01T00:00:00.000Z'));
    await store.upsert(
      TG,
      makeMemory({
        id: 'F',
        text: 'auth runs on port 4000',
        validFrom: '2026-02-01T00:00:00.000Z',
      }),
    );
    expect(await store.list(localGrant(FILTER))).toEqual([]);
    const res = await observe(obs('auth runs on port 4000'), localScope(), deps);
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'F' });
  });

  it('observe.out-of-order-older-fact-closes-itself', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(
      obs('auth on port 4000', '2026-01-05T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(
      obs('auth on port 3000', '2026-01-02T00:00:00.000Z'),
      localScope(),
      deps,
    );
    expect(b.outcome).toBe('superseded');
    const [A, B] = await Promise.all([a, b].map((r) => store.get(TG, r.memoryId ?? '')));
    expect(A).toMatchObject({ validTo: null, expiredAt: null, endReason: null, supersedes: B?.id });
    expect(B).toMatchObject({
      validTo: A?.validFrom,
      expiredAt: '2026-01-01T00:00:00.000Z',
      endReason: 'superseded',
      supersededBy: A?.id,
      supersedes: null,
    });
    expect((await store.list(localGrant(FILTER))).map((m) => m.id)).toEqual([a.memoryId]);
    const temporal = {
      stage: 'temporal',
      question: 'order',
      answer: 'out-of-order',
      probability: 1,
    };
    expect(b.decisions.at(-1)).toMatchObject(temporal);
    expect(B?.source.decisions).toContainEqual(temporal);
  });

  it('observe.out-of-order-repairs-predecessor-chain', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const z = await observe(
      obs('auth on port 1000', '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(z.memoryId ?? null, 'SUPERSEDE')];
    const a = await observe(
      obs('auth on port 3000', '2026-01-10T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(
      obs('auth on port 2000', '2026-01-05T00:00:00.000Z'),
      localScope(),
      deps,
    );
    const [Z, A, B] = await Promise.all([z, a, b].map((r) => store.get(TG, r.memoryId ?? '')));
    expect(Z?.supersededBy).toBe(B?.id);
    expect(B?.supersedes).toBe(Z?.id);
    expect(B?.supersededBy).toBe(A?.id);
    expect(A?.supersedes).toBe(B?.id);
    expect(B?.validTo).toBe(A?.validFrom);
    expect(Z?.validTo).toBe(B?.validFrom);
    expect((await store.list(localGrant(FILTER))).map((m) => m.id)).toEqual([a.memoryId]);
  });

  it('observe.out-of-order-deep-walks-back-one-step', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const y = await observe(
      obs('auth on port 100', '2026-01-03T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(y.memoryId ?? null, 'SUPERSEDE')];
    const z = await observe(
      obs('auth on port 1000', '2026-01-05T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(z.memoryId ?? null, 'SUPERSEDE')];
    const a = await observe(
      obs('auth on port 3000', '2026-01-10T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(obs('auth on port 7', '2026-01-04T00:00:00.000Z'), localScope(), deps);
    // B (01-04) is older than A (01-10) and than its predecessor Z (01-05).
    const [Y, Z, B] = await Promise.all([y, z, b].map((r) => store.get(TG, r.memoryId ?? '')));
    expect(B).toMatchObject({
      validTo: Z?.validFrom,
      supersededBy: Z?.id,
      supersedes: Y?.id,
      endReason: 'superseded',
    });
    expect(Z?.supersedes).toBe(B?.id);
    expect(Y?.supersededBy).toBe(B?.id);
    expect(B?.source.decisions).toContainEqual(
      expect.objectContaining({ stage: 'temporal', answer: 'out-of-order-deep' }),
    );
  });

  it('observe.multi-record-writes-are-one-write', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { deps, spy } = setup(gate(0.9), () => next);
    const z = await observe(
      obs('auth on port 1000', '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(z.memoryId ?? null, 'SUPERSEDE')];
    const a = await observe(
      obs('auth on port 3000', '2026-01-10T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(
      obs('auth on port 2000', '2026-01-05T00:00:00.000Z'),
      localScope(),
      deps,
    );
    expect(spy.writes).toEqual([
      ['upsert', z.memoryId],
      ['upsertAllIfUnchanged', a.memoryId, z.memoryId],
      ['upsertAllIfUnchanged', b.memoryId, a.memoryId, z.memoryId],
    ]);
  });

  it('observe.reinforce-sets-lastConfirmedAt', async () => {
    // Only a decided REINFORCE confirms; the gate-stage path bumps activation alone.
    const gateSide = setup(gate(0.1), []);
    await gateSide.store.upsert(TG, makeMemory({ id: 'X', text: 'auth runs on port 4000' }));
    const res = await observe(obs('auth runs on port 4000'), localScope(), gateSide.deps);
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'X' });
    expect((await gateSide.store.get(TG, 'X'))?.lastConfirmedAt).toBeNull();

    const rec2 = setup(gate(0.9), [rec('Y', 'REINFORCE')]);
    await rec2.store.upsert(
      TG,
      makeMemory({ id: 'Y', text: 'auth runs on port 4000', embedding: vec(100, 0, 0, 0) }),
    );
    await observe(obs('auth runs on port 4000'), localScope(), rec2.deps);
    expect((await rec2.store.get(TG, 'Y'))?.lastConfirmedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('observe.records-decisions', async () => {
    const { store, deps } = setup(gate(0.9), [rec(null, 'ADD', 0.7), rec(null, 'NOOP', 0.2)]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    const m = await store.get(TG, res.memoryId ?? '');
    const stages = m?.source.decisions.map((d) => d.stage);
    expect(stages).toEqual(['gate', 'reconcile', 'reconcile', 'write']);
    expect(m?.source.decisions.at(-1)).toMatchObject({ answer: 'ADD', probability: 0.7 });
    expect(res.decisions).toHaveLength(3);
    expect(m?.source.sessionId).toBe('s1');
  });

  it('observe.gate-reinforce-skips-embed-reconcile-write', async () => {
    const { store, deps, spy } = setup(gate(0.1), []);
    await store.upsert(TG, makeMemory({ id: 'X', text: 'auth runs on port 4000' }));
    const res = await observe(obs('auth runs on port 4000'), localScope(), deps);
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'X' });
    expect(spy.access).toEqual([['X']]);
    expect([spy.embed, spy.reconcile.length, spy.write.length]).toEqual([0, 0, 0]);
  });

  it('observe.gate-reinforce-ignores-coincidental-overlap', async () => {
    const { store, deps, spy } = setup(gate(0.1), []);
    // One shared token ("job").
    await store.upsert(TG, makeMemory({ id: 'one', text: 'Billing job runs nightly at 02:00' }));
    // Four shared tokens, but under a third of a long memory's.
    await store.upsert(
      TG,
      makeMemory({
        id: 'long',
        text: 'Staging deploys of the payments service wait for the canary, then promote at noon',
      }),
    );
    const res = await observe(
      obs('which job deploys the payments thing to staging?'),
      localScope(),
      deps,
    );
    expect(res.outcome).toBe('skipped');
    expect(spy.access).toEqual([]);
    for (const id of ['one', 'long']) {
      const m = await store.get(TG, id);
      expect(m?.accessLog.count).toBe(0);
      expect(m?.lastConfirmedAt).toBeNull();
    }
  });

  it('observe.gate-reinforce-on-strong-match', async () => {
    const { store, deps, spy } = setup(gate(0.1), []);
    await store.upsert(TG, makeMemory({ id: 'weak', text: 'The billing job runs nightly' }));
    await store.upsert(TG, makeMemory({ id: 'X', text: 'The auth service listens on port 4000' }));
    const res = await observe(
      obs('so the auth service listens on port 4000, right?'),
      localScope(),
      deps,
    );
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'X' });
    expect(spy.access).toEqual([['X']]);
    const m = await store.get(TG, 'X');
    expect(m?.accessLog.count).toBe(1);
    expect(m?.lastConfirmedAt).toBeNull(); // activation only: nothing decided it was confirmed
    expect((await store.get(TG, 'weak'))?.accessLog.count).toBe(0);
    expect([REINFORCE_MIN_SHARED, REINFORCE_MIN_CONTAINMENT]).toEqual([3, 0.5]);
  });

  it('observe.unparseable-at-uses-observe-time', async () => {
    for (const at of ['', 'not a date']) {
      const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
      const res = await observe(obs('auth moved to port 4000', at), localScope(), deps);
      const m = await store.get(TG, res.memoryId ?? '');
      expect(m?.validFrom, JSON.stringify(at)).toBe('2026-01-01T00:00:00.000Z');
      expect((await store.list(localGrant(FILTER))).map((x) => x.id)).toEqual([res.memoryId]);
    }
  });

  it('observe.gate-skip-calls-nothing', async () => {
    const { deps, spy } = setup(gate(0.1), []);
    const res = await observe(obs('hello there'), localScope(), deps);
    expect(res.outcome).toBe('skipped');
    expect([spy.embed, spy.reconcile.length, spy.write.length, spy.access.length]).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('observe.gate-reinforce-skips-superseded-hit', async () => {
    const { store, deps, spy } = setup(gate(0.1), []);
    await store.upsert(
      TG,
      makeMemory({
        id: 'old',
        text: 'auth auth auth runs on port 3000 auth',
        validTo: '2025-12-01T00:00:00.000Z',
        supersededBy: 'cur',
      }),
    );
    await store.upsert(
      TG,
      makeMemory({ id: 'cur', text: 'auth runs on port 3000', supersedes: 'old' }),
    );
    const res = await observe(obs('auth runs on port 3000'), localScope(), deps);
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'cur' });
    expect(spy.access).toEqual([['cur']]);
  });

  it('observe.empty-candidates-reconcile-then-add', async () => {
    const { deps, spy } = setup(gate(0.9), [rec(null, 'ADD')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect(res.outcome).toBe('added');
    expect(spy.reconcile).toEqual([[]]);
    expect(spy.write.map((w) => w.action)).toEqual(['ADD']);
  });

  it('observe.all-noop-skips', async () => {
    const { store, deps, spy } = setup(gate(0.9), [rec(null, 'NOOP')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect(res.outcome).toBe('skipped');
    expect(res.decisions.map((d) => d.stage)).toEqual(['gate', 'reconcile']);
    expect(spy.write).toEqual([]);
    expect(await store.list(localGrant(FILTER))).toEqual([]);
  });

  it('observe.reinforce-null-candidate-skips', async () => {
    const { deps, spy } = setup(gate(0.9), [rec(null, 'REINFORCE')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect(res.outcome).toBe('skipped');
    expect(spy.access).toEqual([]);
  });

  it('observe.reinforce-unknown-candidate-skips', async () => {
    const { deps, spy } = setup(gate(0.9), [rec('ghost', 'REINFORCE')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect(res.outcome).toBe('skipped');
    expect(spy.access).toEqual([]);
  });

  it('observe.update-unresolvable-candidate-adds', async () => {
    const { store, deps, spy } = setup(gate(0.9), [rec('ghost', 'UPDATE')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect(res.outcome).toBe('added');
    expect(spy.write).toEqual([{ action: 'ADD' }]);
    const m = await store.get(TG, res.memoryId ?? '');
    expect(m?.supersedes).toBeNull();
    expect(m?.source.decisions.at(-1)).toMatchObject({ stage: 'write', answer: 'ADD' });
  });

  it('observe.project-observation-never-supersedes-global', async () => {
    for (const action of ['SUPERSEDE', 'UPDATE', 'REFINE', 'CORRECT'] as const) {
      const { store, deps, spy } = setup(gate(0.9), [rec('G', action)]);
      const global = makeMemory({
        id: 'G',
        text: 'auth on port 4000',
        embedding: vec(100, 0, 0, 0),
      });
      await store.upsert(TG, global);
      const res = await observe(obs('auth on port 5000'), localScope('p'), deps);
      // The global fact is another scope's: the project gets its own memory instead.
      expect(res.outcome).toBe('added');
      expect(spy.write).toEqual([{ action: 'ADD' }]);
      expect(await store.get(TG, 'G')).toEqual(global);
      const m = await store.get(TG, res.memoryId ?? '');
      expect(m?.scope.projectId).toBe('p');
      expect(m?.supersedes).toBeNull();
      const scopeDecision = {
        stage: 'scope',
        question: 'cross-scope-target',
        answer: 'add-instead',
        probability: 1,
      };
      expect(res.decisions).toContainEqual(scopeDecision);
      expect(m?.source.decisions).toContainEqual(scopeDecision);
      expect(m?.source.decisions.at(-1)).toMatchObject({ stage: 'write', answer: 'ADD' });
    }
  });

  it('observe.project-observation-may-reinforce-global', async () => {
    const { store, deps } = setup(gate(0.9), [rec('G', 'REINFORCE')]);
    await store.upsert(
      TG,
      makeMemory({ id: 'G', text: 'auth on port 4000', embedding: vec(100, 0, 0, 0) }),
    );
    const res = await observe(obs('auth on port 4000'), localScope('p'), deps);
    expect(res).toMatchObject({ outcome: 'reinforced', memoryId: 'G' });
    expect((await store.get(TG, 'G'))?.accessLog.count).toBe(1);
    expect(res.decisions.some((d) => d.stage === 'scope')).toBe(false);
  });

  it('observe.salience-boundary-is-hot', async () => {
    const { store, deps } = setup(gate(0.9, 0.8), [rec(null, 'ADD')]);
    const res = await observe(obs('auth moved'), localScope(), deps);
    expect((await store.get(TG, res.memoryId ?? ''))?.tier).toBe('hot');
  });

  it('observe.lookup-filter-scopes', async () => {
    const g = setup(gate(0.9), [rec(null, 'ADD')]);
    await observe(obs('auth moved'), localScope(), g.deps);
    expect(g.spy.filters.every((f) => JSON.stringify(f.projectIds) === '[null]')).toBe(true);
    expect(g.spy.filters.length).toBeGreaterThan(0);
    const p = setup(gate(0.9), [rec(null, 'ADD')]);
    await observe(obs('auth moved'), localScope('p'), p.deps);
    expect(p.spy.filters.every((f) => JSON.stringify(f.projectIds) === '["p",null]')).toBe(true);
    expect(p.spy.filters.length).toBeGreaterThan(0);
  });

  it('observe.never-sends-secret-to-adapters', async () => {
    // Assembled at runtime so no full key literal appears in source.
    const key = ['sk', 'ant', 'api03', 'Zk3Qx9Lm2Vb7Nc4Rt8Yp1Wd6'].join('-');
    const { deps, spy } = setup(gate(0.9), [rec(null, 'ADD')]);
    const guard = (v: unknown): void => {
      if (JSON.stringify(v).includes(key)) throw new Error('secret reached an adapter');
    };
    const wrapped: ObserveDeps = {
      ...deps,
      embed: {
        dimension: 4,
        embed(texts, kind) {
          guard(texts);
          return deps.embed.embed(texts, kind);
        },
      },
      decide: {
        async gate(o) {
          guard(o);
          return deps.decide.gate(o);
        },
        async reconcile(o, c) {
          guard([o, c]);
          return deps.decide.reconcile(o, c);
        },
      },
      write: {
        async write(o, a, p) {
          guard(o);
          return deps.write.write(o, a, p);
        },
      },
    };
    const res = await observe(
      {
        ...obs(`use auth key ${key} for the service, remember this long preference text`),
        toolSummaries: [`env ANTHROPIC=${key}`],
      },
      localScope(),
      wrapped,
    );
    expect(res.outcome).toBe('added');
    expect(spy.write).toHaveLength(1);
  });

  it('observe.drops-mostly-secret-turn', async () => {
    const { deps, spy } = setup(gate(0.9), [rec(null, 'ADD')]);
    const pem = `-----BEGIN PRIVATE KEY-----\n${'A1b2C3d4E5f6G7h8'.repeat(80).slice(0, 1146)}\n-----END PRIVATE KEY-----`; // nosemgrep: synthetic test credential, not a real secret
    const res = await observe(obs(`${pem} ok`), localScope(), deps);
    expect(res).toEqual({
      outcome: 'skipped',
      reason: 'secret',
      decisions: [],
      memories: [{ outcome: 'skipped', reason: 'secret' }],
      counts: { skipped: 1 },
    });
    expect(spy.embed).toBe(0);
    expect(spy.reconcile).toEqual([]);
    expect(spy.write).toEqual([]);
    expect(spy.filters).toEqual([]);
  });
});

describe('observe: dates and the REFINE / SUPERSEDE / CORRECT split (CON-34, CON-49)', () => {
  // A Wednesday.
  const WED = '2026-11-04T10:00:00.000Z';
  const at = (iso: string) => ({ now: new Date(iso) });

  it('observe.until-in-the-fact-sets-validTo', async () => {
    const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
    const res = await observe(obs('auth listens on port 8080 until Friday', WED), localScope(), {
      ...deps,
      ...at(WED),
    });
    expect(await store.get(TG, res.memoryId ?? '')).toMatchObject({
      validFrom: WED,
      validTo: '2026-11-07T00:00:00.000Z',
      expiredAt: null,
    });
    expect(res.decisions).toContainEqual(
      expect.objectContaining({ stage: 'temporal', question: 'interval' }),
    );
  });

  it('observe.a-fact-with-opening-hours-is-still-recalled-a-week-later', async () => {
    const WEEK_LATER = new Date('2026-11-11T10:00:00.000Z');
    for (const fact of [
      'Support hours are from 9:00 to 17:00.',
      'The office is open Monday through Friday.',
      'Sessions expire after 30 minutes.',
      'The API has used v2 since March.',
      'The deploy freeze holds from 2026-10-01 until 2026-12-01.',
    ]) {
      const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
      const { memoryId } = await observe(obs(fact, WED), localScope(), { ...deps, ...at(WED) });
      const r = await recall(
        { text: fact, scope: FILTER, mode: 'current' },
        { store, config, now: WEEK_LATER },
      );
      expect(
        r.memories.map((m) => m.id),
        fact,
      ).toEqual([memoryId]);
    }
  });

  it('observe.starting-next-week-starts-the-fact-and-closes-the-prior-then', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(obs('auth on port 3000', '2026-11-01T00:00:00.000Z'), localScope(), {
      ...deps,
      ...at('2026-11-01T00:00:00.000Z'),
    });
    next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
    const b = await observe(obs('starting next week auth moves to port 4000', WED), localScope(), {
      ...deps,
      ...at(WED),
    });
    const [A, B] = await Promise.all([a, b].map((r) => store.get(TG, r.memoryId ?? '')));
    expect(B?.validFrom).toBe('2026-11-11T00:00:00.000Z');
    // The prior stays current until the new fact starts.
    expect(A).toMatchObject({
      validTo: '2026-11-11T00:00:00.000Z',
      expiredAt: null,
      endReason: 'superseded',
    });
  });

  describe('what is planned', () => {
    const VACATION = 'I am on vacation from December 20 until January 5.';
    const END = '2027-01-06T00:00:00.000Z';
    const later = (d: number) => new Date(Date.parse(WED) + d * 86_400_000);
    /** A store in which each turn is said some days after `WED` and decided as told. */
    const calendar = () => {
      let next: ReconcileDecision[] = [];
      const { store, deps, spy } = setup(gate(0.9), () => next);
      return {
        store,
        spy,
        /** Saved on the day it is said, or `saved` days after `WED`; `split` by the writer. */
        say: (
          text: string,
          day: number,
          action: ReconcileDecision['action'],
          about?: string,
          saved = day,
          split = false,
        ) => {
          next = [rec(about ?? null, action)];
          const now = later(saved);
          const { write } = deps;
          const writeMany = async (o: Observation) => [await write.write(o, 'ADD')];
          return observe(obs(text, later(day).toISOString()), localScope(), {
            ...deps,
            now,
            ...(split && { write: { ...write, writeMany } }),
          });
        },
        /** The bounds a stored memory's texts stated, first to last. */
        stated: async (id: string) =>
          (await store.get(TG, id))?.source.decisions
            .filter((d) => d.question === 'interval')
            .map((d) => d.answer),
        found: async (text: string, day: number, more: Partial<RecallQuery> = {}) => {
          const q = { text, scope: FILTER, ...more };
          return (await recall(q, { store, config, now: later(day) })).memories.map((m) => m.id);
        },
      };
    };

    it('observe.a-plan-is-recalled-from-when-it-was-said-until-it-is-over', async () => {
      const { store, stated, say, found } = calendar();
      const { memoryId } = await say(VACATION, 0, 'ADD');
      expect(await store.get(TG, memoryId!)).toMatchObject({ validFrom: WED, validTo: END });
      // The start it states is kept in its decisions.
      expect(await stated(memoryId!)).toEqual([`2026-12-20T00:00:00.000Z .. ${END}`]);
      expect(await found('vacation', 1)).toEqual([memoryId]);
      expect(await found('vacation', 50)).toEqual([memoryId]);
      expect(await found('vacation', 63)).toEqual([]);
      const asOf = (day: number) =>
        found('vacation', 63, { mode: 'as-of', asOf: later(day).toISOString() });
      expect(await asOf(5)).toEqual([memoryId]);
      expect(await asOf(-1)).toEqual([]);
    });

    it('observe.a-range-that-has-begun-keeps-the-start-it-states', async () => {
      const { store, say } = calendar();
      const text = 'The freeze holds from 2026-10-01 until 2026-12-01.';
      const { memoryId } = await say(text, 0, 'ADD');
      expect((await store.get(TG, memoryId!))?.validFrom).toBe('2026-10-01T00:00:00.000Z');
    });

    it.each(['REFINE', 'CORRECT'] as const)(
      'observe.a-%s-with-an-end-before-the-start-moves-the-start-before-it',
      async (action) => {
        const { store, say } = calendar();
        const a = await say('The freeze holds.', 0, 'ADD');
        const b = await say('The freeze held until 2026-11-01.', 1, action, a.memoryId);
        expect(await store.get(TG, b.memoryId!)).toMatchObject({
          validFrom: '2026-11-01T00:00:00.000Z',
          validTo: '2026-11-02T00:00:00.000Z',
        });
      },
    );

    it('observe.a-start-with-no-end-is-still-waited-for', async () => {
      const { store, say, found } = calendar();
      const { memoryId } = await say('Starting 2026-12-01 deploys need approval.', 0, 'ADD');
      expect((await store.get(TG, memoryId!))?.validFrom).toBe('2026-12-01T00:00:00.000Z');
      expect(await found('deploys approval', 1)).toEqual([]);
      expect(await found('deploys approval', 30)).toEqual([memoryId]);
    });

    it('observe.a-change-for-a-while-waits-and-the-old-fact-holds-until-then', async () => {
      const { store, say, found } = calendar();
      const a = await say('auth on port 3000', 0, 'ADD');
      const text = 'from 2026-12-01 until 2026-12-31 auth is on port 4000';
      const b = await say(text, 1, 'SUPERSEDE', a.memoryId);
      expect((await store.get(TG, b.memoryId!))?.validFrom).toBe('2026-12-01T00:00:00.000Z');
      expect(await found('auth port', 3)).toEqual([a.memoryId]);
      expect(await found('auth port', 30)).toEqual([b.memoryId]);
      // More detail about it does not bring it forward.
      await say(`${text} over TLS`, 4, 'REFINE', b.memoryId);
      expect((await store.get(TG, b.memoryId!))?.validFrom).toBe('2026-12-01T00:00:00.000Z');
      expect(await found('auth port', 5)).toEqual([a.memoryId]);
    });

    it.each([
      // The project gets a memory of its own beside the global one, which holds until then.
      ['change', 'SUPERSEDE', '2026-12-01T00:00:00.000Z'],
      // More about it ends nothing, so there is nothing to wait for.
      ['detail', 'REFINE', WED],
    ] as const)('observe.a-%s-of-another-projects-fact', async (_what, action, validFrom) => {
      const { store, deps } = setup(gate(0.9), [rec('G', action)]);
      const before = '2026-11-01T00:00:00.000Z';
      const embedding = vec(100, 0, 0, 0);
      await store.upsert(
        TG,
        makeMemory({ id: 'G', text: 'auth on port 3000', validFrom: before, embedding }),
      );
      const turn = obs('from 2026-12-01 until 2026-12-31 auth is on port 4000', WED);
      const r = await observe(turn, localScope('p'), { ...deps, ...at(WED) });
      expect((await store.get(TG, r.memoryId!))?.validFrom).toBe(validFrom);
    });

    it.each(['REFINE', 'CORRECT'] as const)(
      'observe.a-plan-told-again-by-a-%s-is-still-recalled',
      async (action) => {
        const { store, stated, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const again = 'I am on vacation in Rome from December 22 until January 8.';
        const b = await say(again, 2, action, a.memoryId);
        // The end is the new one, and the start is still the day it was first told.
        const end = '2027-01-09T00:00:00.000Z';
        expect(await store.get(TG, b.memoryId!)).toMatchObject({ validFrom: WED, validTo: end });
        expect((await stated(b.memoryId!))?.at(-1)).toBe(`2026-12-22T00:00:00.000Z .. ${end}`);
        expect(await found('vacation Rome', 3)).toEqual([b.memoryId]);
      },
    );

    it.each(['REFINE', 'CORRECT'] as const)(
      'observe.a-current-memory-that-a-%s-dates-ahead-stays-current',
      async (action) => {
        const { say, found } = calendar();
        const a = await say('Deploys need approval.', 0, 'ADD');
        const b = await say('Starting 2026-12-01 deploys need approval.', 1, action, a.memoryId);
        expect(await found('deploys approval', 2)).toEqual([b.memoryId]);
      },
    );

    it.each(['REFINE', 'CORRECT'] as const)(
      'observe.a-fact-that-still-waits-can-be-put-off-by-a-%s',
      async (action) => {
        const { store, say } = calendar();
        const a = await say('Starting 2026-12-01 deploys need approval.', 0, 'ADD');
        const b = await say('Starting 2026-12-15 deploys need approval.', 1, action, a.memoryId);
        expect((await store.get(TG, b.memoryId!))?.validFrom).toBe('2026-12-15T00:00:00.000Z');
      },
    );

    it('observe.a-start-that-has-passed-moves-back-by-a-refine-and-either-way-by-a-correction', async () => {
      for (const [action, stated, start] of [
        ['REFINE', '2026-10-01', '2026-10-01'],
        ['REFINE', '2026-11-08', '2026-11-04'],
        ['CORRECT', '2026-10-01', '2026-10-01'],
        // "Since the 8th, not the 4th": the date is what it corrects.
        ['CORRECT', '2026-11-08', '2026-11-08'],
      ] as const) {
        const { store, say } = calendar();
        const a = await say('auth on port 3000', 0, 'ADD');
        const b = await say(`auth on port 3000 since ${stated}`, 10, action, a.memoryId);
        const from = (await store.get(TG, b.memoryId!))?.validFrom.slice(0, 10);
        expect([action, stated, from]).toEqual([action, stated, start]);
      }
    });

    describe('a plan that is moved', () => {
      const MOVED = 'My vacation moved: it is now from January 10 until January 20.';
      const order = (r: { decisions: Decision[] }) =>
        r.decisions.find((d) => d.question === 'order')?.answer;

      it.each([
        ['later', MOVED, '2027-01-10', '2027-01-21'],
        [
          'earlier',
          'My vacation is now from December 1 until December 10.',
          '2026-12-01',
          '2026-12-11',
        ],
        [
          'to-days-of-both',
          'My vacation is now from December 28 until January 8.',
          '2026-12-28',
          '2027-01-09',
        ],
        [
          'with-its-years',
          'My vacation is now from 2027-01-10 until 2027-01-20.',
          '2027-01-10',
          '2027-01-21',
        ],
      ])('observe.a-plan-moved-%s-is-the-new-one-at-once', async (_how, text, first, after) => {
        const { store, stated, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const b = await say(text, 5, 'SUPERSEDE', a.memoryId);
        const said = later(5).toISOString();
        const end = `${after}T00:00:00.000Z`;
        expect(order(b)).toBe('in-order');
        expect(await store.get(TG, b.memoryId!)).toMatchObject({
          validFrom: said,
          validTo: end,
          expiredAt: null,
        });
        expect(await stated(b.memoryId!)).toEqual([`${first}T00:00:00.000Z .. ${end}`]);
        expect(await store.get(TG, a.memoryId!)).toMatchObject({
          validTo: said,
          expiredAt: said,
          endReason: 'superseded',
        });
        expect(await found('vacation', 6)).toEqual([b.memoryId]);
        const last = (Date.parse(end) - Date.parse(WED)) / 86_400_000 - 1;
        expect(await found('vacation', last)).toEqual([b.memoryId]);
        expect(await found('vacation', last + 2)).toEqual([]);
      });

      it('observe.a-plan-moved-twice-is-the-last-one', async () => {
        const { store, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const b = await say(MOVED, 5, 'SUPERSEDE', a.memoryId);
        const again = 'My vacation is now from February 1 until February 7.';
        const c = await say(again, 8, 'SUPERSEDE', b.memoryId);
        expect((await store.get(TG, b.memoryId!))?.validTo).toBe(later(8).toISOString());
        expect(await found('vacation', 9)).toEqual([c.memoryId]);
        expect(await found('vacation', 70)).toEqual([c.memoryId]);
      });

      it.each([
        [
          'start',
          'Correction: the vacation is starting 2026-12-22.',
          '2026-12-22T00:00:00.000Z .. open',
        ],
        ['end', 'Correction: the vacation is until January 3.', 'turn .. 2027-01-04T00:00:00.000Z'],
      ])('observe.a-plan-with-its-%s-corrected-can-still-be-moved', async (_bound, text, read) => {
        const { stated, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const b = await say(text, 2, 'CORRECT', a.memoryId);
        expect(await stated(b.memoryId!)).toEqual([read]);
        expect(await found('vacation', 3)).toEqual([b.memoryId]);
        const c = await say(MOVED, 5, 'SUPERSEDE', b.memoryId);
        expect(await found('vacation', 6)).toEqual([c.memoryId]);
      });

      it('observe.a-plan-changed-after-it-began-runs-until-its-end', async () => {
        const { store, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        // On December 22.
        const next = 'My next vacation is from January 10 until January 20.';
        const b = await say(next, 48, 'SUPERSEDE', a.memoryId);
        expect((await store.get(TG, b.memoryId!))?.validFrom).toBe('2027-01-10T00:00:00.000Z');
        expect((await store.get(TG, a.memoryId!))?.validTo).toBe(END);
        expect(await found('vacation', 49)).toEqual([a.memoryId]);
        expect(await found('vacation', 68)).toEqual([b.memoryId]);
      });

      it('observe.a-moved-change-that-still-waits-never-holds', async () => {
        const { store, spy, say, found } = calendar();
        const a = await say('Deploys are open.', 0, 'ADD');
        const first = 'Deploys need approval from 2026-12-01 until 2026-12-10.';
        const b = await say(first, 1, 'SUPERSEDE', a.memoryId);
        const moved = 'Deploys need approval from 2026-12-10 until 2026-12-20.';
        const c = await say(moved, 2, 'SUPERSEDE', b.memoryId);
        expect(order(c)).toBe('in-order');
        expect(await store.get(TG, c.memoryId!)).toMatchObject({
          validFrom: later(2).toISOString(),
          validTo: '2026-12-21T00:00:00.000Z',
          expiredAt: null,
          supersedes: b.memoryId,
        });
        // It never began: it holds at no time, and ended when that was said.
        expect(await store.get(TG, b.memoryId!)).toMatchObject({
          validFrom: '2026-12-01T00:00:00.000Z',
          validTo: '2026-12-01T00:00:00.000Z',
          expiredAt: later(2).toISOString(),
          endReason: 'superseded',
          supersededBy: c.memoryId,
        });
        for (const day of [30, 40]) expect(await found('deploys', day)).toEqual([c.memoryId]);
        // The next turn is not compared with the one that never began.
        await say('Deploys need approval from Ana.', 3, 'NOOP');
        expect(spy.reconcile.at(-1)?.map((m) => m.id)).not.toContain(b.memoryId);
      });

      it.each([
        ['for-a-while', 'Ana is in Tokyo from 2027-01-04 until 2027-01-15.'],
        ['for-good', 'Starting 2027-01-04 Ana works in Tokyo.'],
      ])('observe.a-change-%s-of-an-open-fact-that-still-waits-waits-too', async (_how, text) => {
        const { store, say, found } = calendar();
        const oslo = await say('Ana works in Oslo.', 0, 'ADD');
        const rome = await say(
          'Starting 2026-12-01 Ana works in Rome.',
          1,
          'SUPERSEDE',
          oslo.memoryId,
        );
        const tokyo = await say(text, 2, 'SUPERSEDE', rome.memoryId);
        // Rome is where she works from December, and no plan with an end.
        expect(await store.get(TG, rome.memoryId!)).toMatchObject({
          validFrom: '2026-12-01T00:00:00.000Z',
          validTo: '2027-01-04T00:00:00.000Z',
          expiredAt: null,
          supersededBy: tokyo.memoryId,
        });
        expect(await found('Ana', 3)).toEqual([oslo.memoryId]);
        expect(await found('Ana', 30)).toEqual([rome.memoryId]);
        expect(await found('Ana', 62)).toEqual([tokyo.memoryId]);
      });

      it('observe.an-open-fact-that-waits-and-is-given-an-end-is-no-plan', async () => {
        const { store, say, found } = calendar();
        const a = await say('Starting 2026-12-01 Ana works in Rome.', 0, 'ADD');
        await say('Ana works in Rome until 2027-06-30.', 1, 'REFINE', a.memoryId);
        const text = 'Ana is in Tokyo from 2027-01-04 until 2027-01-15.';
        const b = await say(text, 2, 'SUPERSEDE', a.memoryId);
        expect((await store.get(TG, b.memoryId!))?.validFrom).toBe('2027-01-04T00:00:00.000Z');
        expect(await found('Ana', 30)).toEqual([a.memoryId]);
      });

      it('observe.a-change-from-the-same-day-takes-the-place-of-what-waits', async () => {
        const { store, say, found } = calendar();
        const oslo = await say('Ana works in Oslo.', 0, 'ADD');
        const rome = 'Starting 2026-12-01 Ana works in Rome.';
        const a = await say(rome, 1, 'SUPERSEDE', oslo.memoryId);
        const b = await say('Starting 2026-12-01 Ana works in Milan.', 2, 'SUPERSEDE', a.memoryId);
        expect((await store.get(TG, a.memoryId!))?.expiredAt).toBe(later(2).toISOString());
        expect(await found('Ana', 3)).toEqual([oslo.memoryId]);
        expect(await found('Ana', 30)).toEqual([b.memoryId]);
      });

      it.each(['REFINE', 'CORRECT'] as const)(
        'observe.an-end-and-a-start-from-two-texts-of-a-%s-make-no-plan',
        async (action) => {
          const { store, say, found } = calendar();
          const a = await say('The price is $20 until 2026-12-31.', 0, 'ADD');
          const text = 'Starting 2026-12-01 the price is $20 with tax.';
          const b = await say(text, 1, action, a.memoryId);
          const next = 'The price is $25 from 2027-01-01 until 2027-03-01.';
          const c = await say(next, 2, 'SUPERSEDE', b.memoryId);
          // It holds today, and until its own end.
          expect((await store.get(TG, b.memoryId!))?.validTo).toBe('2027-01-01T00:00:00.000Z');
          expect(await found('price', 3)).toEqual([b.memoryId]);
          expect(await found('price', 60)).toEqual([c.memoryId]);
        },
      );

      it('observe.a-range-that-has-begun-is-no-plan-when-a-later-text-starts-ahead', async () => {
        const { store, say, found } = calendar();
        const a = await say('The freeze holds from 2026-10-01 until 2026-12-31.', 0, 'ADD');
        await say('Starting 2026-12-10 the freeze blocks hotfixes too.', 1, 'REFINE', a.memoryId);
        const next = 'The freeze holds from 2027-01-10 until 2027-01-20.';
        const b = await say(next, 2, 'SUPERSEDE', a.memoryId);
        expect((await store.get(TG, b.memoryId!))?.validFrom).toBe('2027-01-10T00:00:00.000Z');
        expect(await found('freeze', 3)).toEqual([a.memoryId]);
      });

      it('observe.a-plan-put-off-past-its-first-start-can-still-be-moved', async () => {
        const { say, found } = calendar();
        const a = await say('My vacation is from 2026-12-01 until 2026-12-31.', 0, 'ADD');
        const text = 'Correction: the vacation is starting 2026-12-10.';
        const b = await say(text, 1, 'CORRECT', a.memoryId);
        // On December 5: past the first start, and before the one that counts.
        const c = await say(MOVED, 31, 'SUPERSEDE', b.memoryId);
        expect(await found('vacation', 32)).toEqual([c.memoryId]);
      });

      it('observe.what-replaced-a-plan-is-no-plan-itself', async () => {
        const { store, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const b = await say('The vacation is cancelled.', 2, 'SUPERSEDE', a.memoryId);
        const c = await say(MOVED, 5, 'SUPERSEDE', b.memoryId);
        expect((await store.get(TG, c.memoryId!))?.validFrom).toBe('2027-01-10T00:00:00.000Z');
        expect(await found('vacation', 6)).toEqual([b.memoryId]);
      });

      it('observe.a-waiting-fact-with-no-record-of-its-dates-is-no-plan', async () => {
        // As an import leaves one whose decisions it could not read.
        const { store, say, found } = calendar();
        const validFrom = '2026-12-01T00:00:00.000Z';
        const a = makeMemory({ id: 'A', text: 'deploys need approval', validFrom });
        await store.upsert(TG, { ...a, embedding: vec(100, 0, 0, 0) });
        const text = 'Deploys need approval only from 2026-12-10 until 2026-12-20.';
        const b = await say(text, 20, 'SUPERSEDE', 'A');
        expect(await found('deploys', 30)).toEqual(['A']);
        expect(await found('deploys', 40)).toEqual([b.memoryId]);
      });

      it.each(['REFINE', 'CORRECT'] as const)(
        'observe.a-value-that-holds-and-that-a-%s-dates-ahead-is-no-plan',
        async (action) => {
          const { store, say, found } = calendar();
          const a = await say('Deploys need approval.', 0, 'ADD');
          const dated = 'Starting 2026-12-01 deploys need approval.';
          const b = await say(dated, 1, action, a.memoryId);
          const freeze = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
          const c = await say(freeze, 8, 'SUPERSEDE', b.memoryId);
          // It holds today and has no end: the freeze waits, and does not hide it.
          expect((await store.get(TG, c.memoryId!))?.validFrom).toBe('2026-12-10T00:00:00.000Z');
          expect(await found('deploys', 9)).toEqual([b.memoryId]);
          expect(await found('deploys', 40)).toEqual([c.memoryId]);
        },
      );

      it('observe.a-moved-change-of-a-standing-value-is-shown-beside-it', async () => {
        const { say, found } = calendar();
        const a = await say('auth on port 3000', 0, 'ADD');
        const b = await say(
          'from 2026-12-01 until 2026-12-31 auth is on port 4000',
          1,
          'SUPERSEDE',
          a.memoryId,
        );
        const c = await say(
          'from 2026-12-10 until 2026-12-31 auth is on port 4000',
          2,
          'SUPERSEDE',
          b.memoryId,
        );
        // The value it changes for a while still ends where the first change began (CON-249).
        expect((await found('auth port', 3)).toSorted()).toEqual(
          [a.memoryId, c.memoryId].toSorted(),
        );
        expect(await found('auth port', 30)).toEqual([c.memoryId]);
      });

      it.each([
        ['refined-with-only-an-end', 'My vacation now lasts until January 8.', 'REFINE'],
        ['corrected-with-no-date', 'The vacation is in Rome.', 'CORRECT'],
      ] as const)('observe.a-plan-%s-can-still-be-moved', async (_how, text, action) => {
        const { say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const b = await say(text, 2, action, a.memoryId);
        const c = await say(MOVED, 5, 'SUPERSEDE', b.memoryId);
        expect(await found('vacation', 6)).toEqual([c.memoryId]);
      });

      it('observe.a-moved-plan-of-every-project-is-one-in-this-project-too', async () => {
        // The global plan is not this project's to end, and the new one waits for nothing.
        const first = calendar();
        const { memoryId } = await first.say(VACATION, 0, 'ADD');
        const { store, deps } = setup(gate(0.9), [rec(memoryId!, 'SUPERSEDE')]);
        await store.upsert(TG, (await first.store.get(TG, memoryId!))!);
        const r = await observe(obs(MOVED, later(5).toISOString()), localScope('p'), {
          ...deps,
          now: later(5),
        });
        expect((await store.get(TG, r.memoryId!))?.validFrom).toBe(later(5).toISOString());
        expect((await store.get(TG, memoryId!))?.endReason).toBeNull();
      });

      it('observe.a-moved-plan-stays-when-the-old-one-is-forgotten', async () => {
        const { store, say, found } = calendar();
        const a = await say(VACATION, 0, 'ADD');
        const text = 'My vacation is now from January 10 until January 24, not on December 20.';
        const b = await say(text, 5, 'SUPERSEDE', a.memoryId);
        const now = 'My vacation is from January 10 until January 24.';
        const write: MemoryWriter = {
          write: () => Promise.reject(new Error('not used')),
          rewriteCurrent: async (m) => ({
            text: now,
            stub: 'vacation',
            entities: [],
            type: m.type,
          }),
        };
        const r = await forgetMemory({ store, write, now: later(7) }, TG, a.memoryId!);
        expect(r.rewritten).toEqual([{ id: b.memoryId, text: now }]);
        expect(await store.get(TG, b.memoryId!)).toMatchObject({
          validFrom: later(5).toISOString(),
          validTo: '2027-01-25T00:00:00.000Z',
          supersedes: null,
        });
        for (const day of [8, 70]) expect(await found('vacation', day)).toEqual([b.memoryId]);
      });

      describe('in a turn that is saved late', () => {
        const bounds = async (store: MemoryStore, id?: string) => {
          const m = await store.get(TG, id!);
          return [m?.validFrom, m?.validTo];
        };
        const at = (day: number) => later(day).toISOString();
        const CHANGE = 'from 2026-12-01 until 2026-12-31 auth is on port 4000';

        it('observe.a-late-move-takes-the-place-of-the-plan-of-its-day', async () => {
          const { store, say, found } = calendar();
          const a = await say(VACATION, 0, 'ADD');
          const c = await say('The vacation is cancelled.', 8, 'SUPERSEDE', a.memoryId);
          const b = await say(MOVED, 5, 'SUPERSEDE', c.memoryId, 9);
          expect(await bounds(store, a.memoryId)).toEqual([at(0), at(5)]);
          expect(await bounds(store, b.memoryId)).toEqual([at(5), at(8)]);
          const asOf = (day: number) => found('vacation', 10, { mode: 'as-of', asOf: at(day) });
          expect([await asOf(3), await asOf(6)]).toEqual([[a.memoryId], [b.memoryId]]);
          expect(await found('vacation', 10)).toEqual([c.memoryId]);
        });

        it('observe.a-late-plan-from-before-all-others-holds-until-the-first', async () => {
          const { store, say } = calendar();
          const b = await say('The vacation is in Rome.', 5, 'ADD');
          const c = await say('The vacation is in Oslo.', 8, 'SUPERSEDE', b.memoryId);
          const a = await say(VACATION, 0, 'SUPERSEDE', c.memoryId, 9);
          expect(await bounds(store, a.memoryId)).toEqual([at(0), at(5)]);
        });

        it('observe.a-late-move-of-a-plan-refined-since-holds-until-that', async () => {
          const { store, say } = calendar();
          const a = await say(VACATION, 0, 'ADD');
          await say(`${VACATION} It is in Rome.`, 8, 'REFINE', a.memoryId);
          const b = await say(MOVED, 5, 'SUPERSEDE', a.memoryId, 9);
          expect(await bounds(store, b.memoryId)).toEqual([at(5), at(8)]);
        });

        it('observe.an-end-that-another-fact-gave-makes-no-plan-of-a-value', async () => {
          const { store, say } = calendar();
          const a = await say('Deploys need approval.', 0, 'ADD');
          await say('Starting 2026-12-01 deploys need approval.', 1, 'REFINE', a.memoryId);
          const c = await say('Deploys are open.', 8, 'SUPERSEDE', a.memoryId);
          const freeze = 'Deploys are frozen from 2026-12-10 until 2026-12-20.';
          const b = await say(freeze, 5, 'SUPERSEDE', c.memoryId, 9);
          expect((await bounds(store, b.memoryId))[0]).toBe('2026-12-10T00:00:00.000Z');
          expect(await bounds(store, a.memoryId)).toEqual([at(0), at(8)]);
        });

        it.each([['SUPERSEDE'], ['REFINE'], ['SUPERSEDE', 'SUPERSEDE', 'SUPERSEDE']] as const)(
          'observe.a-late-change-of-a-value-that-%s-came-after-waits',
          async (...actions) => {
            const { store, say, found } = calendar();
            const a = await say('auth on port 3000', 0, 'ADD');
            let last = a;
            for (const [i, action] of actions.entries()) {
              last = await say(`auth on port 300${i} over TLS`, 7 + i, action, last.memoryId);
            }
            const b = await say(CHANGE, 5, 'SUPERSEDE', last.memoryId, 12);
            expect((await bounds(store, b.memoryId))[0]).toBe('2026-12-01T00:00:00.000Z');
            const q = { mode: 'as-of', asOf: at(6) } as const;
            expect(await found('auth port', 13, q)).toEqual([a.memoryId]);
          },
        );
      });
    });

    describe('an end that the fact itself states', () => {
      const LEAVE = 'Ana is on leave until 2026-11-10.';
      const OVER = '2026-11-11T00:00:00.000Z';
      const ends = async (store: MemoryStore, id?: string) => (await store.get(TG, id!))?.validTo;

      it('observe.a-later-fact-never-moves-the-old-ones-end-later', async () => {
        const { store, say, found } = calendar();
        const a = await say(LEAVE, 0, 'ADD');
        const b = await say('Starting 2026-12-01 Ana works in Oslo.', 1, 'SUPERSEDE', a.memoryId);
        expect(await ends(store, a.memoryId)).toBe(OVER);
        expect(await found('Ana', 2)).toEqual([a.memoryId]);
        // Between the two neither holds.
        expect(await found('Ana', 15)).toEqual([]);
        expect(await found('Ana', 30)).toEqual([b.memoryId]);
      });

      it('observe.a-fact-that-starts-before-the-old-ones-end-moves-it-forward', async () => {
        const { store, say } = calendar();
        const a = await say(LEAVE, 0, 'ADD');
        await say('Starting 2026-11-08 Ana works in Oslo.', 1, 'SUPERSEDE', a.memoryId);
        expect(await ends(store, a.memoryId)).toBe('2026-11-08T00:00:00.000Z');
      });

      const LUND = 'The office is in Lund until November 20.';
      const LUND_ENDS = '2026-11-21T00:00:00.000Z';
      const CHANGES = (['REFINE', 'CORRECT'] as const).flatMap((action) =>
        (['whole', 'split'] as const).map((turn) => [action, turn] as const),
      );

      it.each(CHANGES)(
        'observe.a-%s-that-starts-after-the-old-end-does-not-end-there (%s)',
        async (action, turn) => {
          for (const start of ['December 1', 'November 21']) {
            const { store, say, found } = calendar();
            const a = await say(LUND, 0, 'ADD');
            const text = `From ${start} the office is in Malmö.`;
            const b = await say(text, 1, action, a.memoryId, 1, turn === 'split');
            expect([start, await ends(store, b.memoryId)]).toEqual([start, null]);
            // 5 and 25 November, and 5 December.
            for (const day of [1.1, 21, 31]) {
              expect([start, day, await found('office', day)]).toEqual([start, day, [b.memoryId]]);
            }
          }
        },
      );

      it.each(CHANGES)(
        'observe.a-%s-that-starts-before-the-old-end-or-states-no-start-ends-there (%s)',
        async (action, turn) => {
          for (const text of [
            'From November 10 the office is in Malmö.',
            'From November 20 the office is in Malmö.',
            'The office is in Malmö.',
          ]) {
            const { store, say, found } = calendar();
            const a = await say(LUND, 0, 'ADD');
            const b = await say(text, 1, action, a.memoryId, 1, turn === 'split');
            expect([text, await ends(store, b.memoryId)]).toEqual([text, LUND_ENDS]);
            expect([text, await found('office', 21)]).toEqual([text, []]);
          }
        },
      );

      it.each(['REFINE', 'CORRECT'] as const)(
        'observe.a-%s-that-starts-after-the-planned-next-one-is-shown-beside-it',
        async (action) => {
          const { store, say, found } = calendar();
          const a = await say('The office is in Lund.', 0, 'ADD');
          const oslo = 'From December 1 the office is in Oslo.';
          const b = await say(oslo, 1, 'SUPERSEDE', a.memoryId);
          const c = await say('From December 5 the office is in Malmö.', 2, action, a.memoryId);
          expect(await found('office', 21)).toEqual([c.memoryId]);
          // What was said last is not hidden by what was said before it.
          const both = [b.memoryId, c.memoryId].sort();
          expect((await found('office', 34)).sort()).toEqual(both);
          // Without an end it has no reason for one.
          const row = await store.get(TG, c.memoryId!);
          expect([row!.validTo, row!.endReason]).toEqual([null, null]);
        },
      );

      it('observe.a-refined-memory-that-keeps-its-end-keeps-the-reason-for-it', async () => {
        const { store, say } = calendar();
        const a = await say('The office is in Lund.', 0, 'ADD');
        await say('From December 1 the office is in Oslo.', 1, 'SUPERSEDE', a.memoryId);
        const was = await store.get(TG, a.memoryId!);
        await say('The office is in Lund, by the river.', 2, 'REFINE', a.memoryId);
        const row = await store.get(TG, a.memoryId!);
        expect(row!.text).toBe('The office is in Lund, by the river.');
        expect(row!.validTo).not.toBeNull();
        expect([row!.validTo, row!.endReason]).toEqual([was!.validTo, 'superseded']);
      });

      it('observe.an-older-turn-slotted-in-keeps-its-own-end', async () => {
        const { store, say } = calendar();
        const b = await say('Ana works in Oslo.', 20, 'ADD');
        const c = await say('Ana works in Rome.', 25, 'SUPERSEDE', b.memoryId);
        // Behind both of them, then between them.
        const deep = await say(LEAVE, 0, 'SUPERSEDE', c.memoryId);
        expect(await ends(store, deep.memoryId)).toBe(OVER);
        const between = 'Ana is on leave until 2026-11-25.';
        const slotted = await say(between, 20.5, 'SUPERSEDE', c.memoryId);
        expect(await ends(store, slotted.memoryId)).toBe('2026-11-26T00:00:00.000Z');
        expect(await ends(store, b.memoryId)).toBe(later(20.5).toISOString());
      });

      it('observe.a-turn-slotted-in-keeps-the-end-of-what-came-before-it', async () => {
        const { store, say } = calendar();
        const a = await say(LEAVE, 0, 'ADD');
        const b = await say('Starting 2026-12-01 Ana works in Oslo.', 1, 'SUPERSEDE', a.memoryId);
        // Said while the second still waits: it goes between them.
        await say('Ana works in Rome.', 15, 'SUPERSEDE', b.memoryId);
        expect(await ends(store, a.memoryId)).toBe(OVER);
      });
    });

    it('observe.a-plan-that-is-cancelled-is-found-and-ended', async () => {
      const { store, spy, say, found } = calendar();
      const { memoryId } = await say(VACATION, 0, 'ADD');
      // A consolidation before it starts leaves it in reach.
      const r = await consolidate(FILTER, { store, config, now: later(1) });
      expect([r.evicted, r.expired]).toEqual([[], []]);
      expect((await store.get(TG, memoryId!))?.tier).not.toBe('cold');
      const b = await say('The vacation is cancelled.', 5, 'SUPERSEDE', memoryId);
      expect(spy.reconcile.at(-1)?.map((m) => m.id)).toEqual([memoryId]);
      expect(b.decisions).toContainEqual(expect.objectContaining({ answer: 'in-order' }));
      expect(await store.get(TG, memoryId!)).toMatchObject({
        validTo: later(5).toISOString(),
        endReason: 'superseded',
      });
      for (const day of [6, 50]) expect(await found('vacation', day)).toEqual([b.memoryId]);
    });
  });

  it('observe.a-wrong-writer-date-is-fixed-from-the-turn', async () => {
    const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
    const write: MemoryWriter = {
      async write() {
        return {
          text: 'On 2026-11-02 the auth service moved to port 4000.',
          stub: 'auth port',
          entities: [],
          type: 'episodic',
        };
      },
    };
    const res = await observe(obs('yesterday auth moved to port 4000', WED), localScope(), {
      ...deps,
      write,
      ...at(WED),
    });
    const m = await store.get(TG, res.memoryId ?? '');
    expect(m?.text).toBe('On 2026-11-03 the auth service moved to port 4000.');
    expect(m?.source.decisions).toContainEqual({
      stage: 'temporal',
      question: 'writer-date',
      answer: '2026-11-02 -> 2026-11-03',
      probability: 1,
    });
  });

  it('observe.refine-updates-the-memory-in-place', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps, spy } = setup(gate(0.9), () => next);
    const a = await observe(
      obs('auth on port 3000', '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'REFINE', 0.8)];
    const b = await observe(
      obs('auth on port 3000 over TLS', '2026-01-02T00:00:00.000Z'),
      localScope(),
      {
        ...deps,
        ...at('2026-01-02T00:00:00.000Z'),
      },
    );
    expect(b).toMatchObject({ outcome: 'updated', memoryId: a.memoryId });
    expect(spy.write.at(-1)).toMatchObject({ action: 'UPDATE', prior: { id: a.memoryId } });
    const all = await store.list(localGrant(FILTER));
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      id: a.memoryId,
      text: 'claim: auth on port 3000 over TLS',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: null,
      expiredAt: null,
      lastConfirmedAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(all[0]?.source.decisions).toContainEqual({
      stage: 'refine',
      question: 'previous-text',
      answer: 'claim: auth on port 3000',
      probability: 0.8,
    });
  });

  it('observe.update-is-the-legacy-name-for-refine', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(obs('auth on port 3000'), localScope(), deps);
    next = [rec(a.memoryId ?? null, 'UPDATE')];
    const b = await observe(obs('auth on port 3000 over TLS'), localScope(), deps);
    expect(b).toMatchObject({ outcome: 'updated', memoryId: a.memoryId });
    expect(await store.list(localGrant(FILTER))).toHaveLength(1);
  });

  it('observe.correct-expires-the-prior-and-keeps-its-interval', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps, spy } = setup(gate(0.9), () => next);
    const a = await observe(
      obs('auth on port 3000', '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId ?? null, 'CORRECT')];
    const b = await observe(
      obs('auth was always on port 3001', '2026-01-05T00:00:00.000Z'),
      localScope(),
      {
        ...deps,
        ...at('2026-01-05T00:00:00.000Z'),
      },
    );
    expect(b.outcome).toBe('corrected');
    expect(spy.write.at(-1)).toMatchObject({ action: 'SUPERSEDE', prior: { id: a.memoryId } });
    const [A, B] = await Promise.all([a, b].map((r) => store.get(TG, r.memoryId ?? '')));
    // Transaction time ends; the valid interval is left as it was.
    expect(A).toMatchObject({
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: null,
      expiredAt: '2026-01-05T00:00:00.000Z',
      endReason: 'corrected',
      supersededBy: B?.id,
    });
    // The correction takes the prior's place in valid time.
    expect(B).toMatchObject({
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: null,
      expiredAt: null,
      endReason: null,
      supersedes: A?.id,
      createdAt: '2026-01-05T00:00:00.000Z',
    });
    expect((await store.list(localGrant(FILTER))).map((m) => m.id)).toEqual([b.memoryId]);
  });

  describe('follow-up fixes', () => {
    const run = (text: string, iso: string, extra: Partial<Observation> = {}) => ({
      o: { ...obs(text, iso), ...extra },
      now: { now: new Date(iso) },
    });

    it('observe.a-stated-date-is-logged-not-rewritten', async () => {
      const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
      const write: MemoryWriter = {
        async write() {
          return {
            text: 'The cutover is 2026-12-01.',
            stub: 'cutover',
            entities: [],
            type: 'semantic',
          };
        },
      };
      const { o, now } = run('Today we agreed the cutover is 2026-12-01', WED);
      const res = await observe(o, localScope(), { ...deps, write, ...now });
      const m = await store.get(TG, res.memoryId ?? '');
      expect(m?.text).toBe('The cutover is 2026-12-01.');
      expect(m?.source.decisions).toContainEqual({
        stage: 'temporal',
        question: 'writer-date',
        answer: 'kept 2026-12-01 (turn reads 2026-11-04)',
        probability: 1,
      });
    });

    it('observe.refine-of-a-cold-memory-survives-recall', async () => {
      const { store, deps } = setup(gate(0.9), [rec('C', 'REFINE')]);
      await seedCold(
        store,
        makeMemory({
          id: 'C',
          text: 'auth on port 3000',
          stub: 'auth port',
          embedding: vec(100, 0, 0, 0),
          validFrom: '2025-12-01T00:00:00.000Z',
        }),
      );
      expect((await store.get(TG, 'C'))?.tier).toBe('cold');
      await observe(obs('auth on port 3000 over TLS'), localScope(), deps);
      const after = await store.get(TG, 'C');
      expect(after).toMatchObject({ tier: 'warm', text: 'claim: auth on port 3000 over TLS' });
      expect(await store.coldGet(TG, 'C')).toBeNull();
      const r = await recall(
        { text: 'auth port TLS', scope: FILTER, mode: 'current' },
        { store, config, now: new Date('2026-01-02T00:00:00.000Z') },
      );
      expect(r.memories.find((m) => m.id === 'C')?.text).toBe('claim: auth on port 3000 over TLS');
    });

    it('observe.correct-and-refine-honour-the-text-bounds', async () => {
      const prior = () =>
        makeMemory({
          id: 'P',
          text: 'auth on port 3000',
          embedding: vec(100, 0, 0, 0),
          validFrom: '2026-01-01T00:00:00.000Z',
          validTo: '2026-06-01T00:00:00.000Z',
        });
      const corrected = setup(gate(0.9), [rec('P', 'CORRECT')]);
      await corrected.store.upsert(TG, prior());
      const c = await observe(
        obs('auth was on port 3001 since 2025-12-15', '2026-01-05T00:00:00.000Z'),
        localScope(),
        corrected.deps,
      );
      // Its own start; no end in the text, so the prior's end stands.
      expect(await corrected.store.get(TG, c.memoryId ?? '')).toMatchObject({
        validFrom: '2025-12-15T00:00:00.000Z',
        validTo: '2026-06-01T00:00:00.000Z',
      });

      const refined = setup(gate(0.9), [rec('P', 'REFINE')]);
      await refined.store.upsert(TG, prior());
      await observe(
        obs('auth on port 3000 over TLS since 2025-12-20', '2026-01-05T00:00:00.000Z'),
        localScope(),
        refined.deps,
      );
      expect(await refined.store.get(TG, 'P')).toMatchObject({
        validFrom: '2025-12-20T00:00:00.000Z',
        validTo: '2026-06-01T00:00:00.000Z',
      });
    });

    it('observe.a-past-end-stores-the-fact-already-ended', async () => {
      const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
      const { o, now } = run('the deploy freeze ran until yesterday', WED);
      const res = await observe(o, localScope(), { ...deps, ...now });
      expect(await store.get(TG, res.memoryId ?? '')).toMatchObject({
        validFrom: '2026-11-03T00:00:00.000Z',
        validTo: '2026-11-04T00:00:00.000Z',
      });
    });

    it('observe.since-before-the-prior-makes-the-update-current', async () => {
      let next: ReconcileDecision[] = [rec(null, 'ADD')];
      const { store, deps } = setup(gate(0.9), () => next);
      const a = await observe(obs('auth on port 3000', '2026-11-01T00:00:00.000Z'), localScope(), {
        ...deps,
        now: new Date('2026-11-01T00:00:00.000Z'),
      });
      next = [rec(a.memoryId ?? null, 'SUPERSEDE')];
      const { o, now } = run('since 2026-10-20 auth listens on port 4000', WED);
      const b = await observe(o, localScope(), { ...deps, ...now });
      const [A, B] = await Promise.all([a, b].map((r) => store.get(TG, r.memoryId ?? '')));
      expect(B).toMatchObject({
        validFrom: '2026-10-20T00:00:00.000Z',
        validTo: null,
        expiredAt: null,
        supersedes: A?.id,
      });
      expect(A).toMatchObject({
        validTo: A?.validFrom,
        expiredAt: WED,
        endReason: 'superseded',
        supersededBy: B?.id,
      });
      expect((await store.list(localGrant(FILTER))).map((m) => m.id)).toEqual([b.memoryId]);
    });

    it('observe.refine-stamps-the-turn-and-appends-only-new-decisions', async () => {
      let next: ReconcileDecision[] = [rec(null, 'ADD')];
      const { store, deps } = setup(gate(0.9), () => next);
      const a = await observe(obs('auth on port 3000'), localScope(), deps);
      for (const turn of ['t2', 't3']) {
        next = [rec(a.memoryId ?? null, 'REFINE')];
        await observe({ ...obs(`auth on port 3000 ${turn}`), turnRef: turn }, localScope(), deps);
      }
      const m = await store.get(TG, a.memoryId ?? '');
      expect(m?.source.turnRef).toBe('t3');
      const count = (q: string) => m?.source.decisions.filter((d) => d.question === q).length;
      // The gate's decision is not copied again on each refine; each refine adds its own.
      expect(count('store?')).toBe(1);
      expect(count('previous-text')).toBe(2);
      // And one for when the current text was said, which each refine replaces (CON-229).
      expect(count('said-at')).toBe(1);
      expect(m?.source.decisions).toHaveLength(3 + 2 * 3 + 1);
    });

    it('observe.relative-dates-use-the-turn-offset', async () => {
      const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
      const at = '2026-11-04T23:30:00-05:00';
      const res = await observe(obs('auth on port 8080 until tomorrow', at), localScope(), {
        ...deps,
        now: new Date(at),
      });
      expect(await store.get(TG, res.memoryId ?? '')).toMatchObject({
        validFrom: '2026-11-05T04:30:00.000Z',
        validTo: '2026-11-06T05:00:00.000Z',
      });
    });
  });
});

describe('observe: places (CON-84)', () => {
  const B3 = { nodeId: 'site:hq/room:B/shelf:B3', mapId: 'hq', pose: { x: 4, y: 1 } };
  const BENCH = { nodeId: 'site:hq/room:C/bench', mapId: 'hq', pose: { x: 20, y: 3 } };
  const placed = (text: string, place: unknown, at?: string): Observation =>
    ({ ...obs(text, at), place }) as Observation;

  it('observe.add-carries-the-place', async () => {
    const { store, deps } = setup(gate(0.9), [rec(null, 'ADD')]);
    const res = await observe(placed('toolbox on the shelf', B3), localScope(), deps);
    expect((await store.get(TG, res.memoryId!))?.place).toEqual(B3);
    const bare = await observe(obs('auth moved'), localScope(), deps);
    expect((await store.get(TG, bare.memoryId!))?.place).toBeUndefined();
  });

  it('observe.a-bad-place-is-refused-before-any-adapter', async () => {
    const { store, deps, spy } = setup(gate(0.9), [rec(null, 'ADD')]);
    const bad = placed('toolbox', { nodeId: 'room B' });
    await expect(observe(bad, localScope(), deps)).rejects.toThrow('place.nodeId');
    await expect(
      observe(placed('toolbox', { mapId: 'hq', pose: { x: 1 } }), localScope(), deps),
    ).rejects.toThrow(RangeError);
    expect(spy.embed).toBe(0);
    expect(await store.list(localGrant(FILTER))).toEqual([]);
  });

  it('observe.supersede-takes-the-new-place-only', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(
      placed('toolbox on shelf B3', B3, '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId!, 'SUPERSEDE')];
    const b = await observe(obs('toolbox was lent out', '2026-01-02T00:00:00.000Z'), localScope(), {
      ...deps,
      now: new Date('2026-01-02T00:00:00.000Z'),
    });
    expect(b.outcome).toBe('superseded');
    // Nothing is inherited: a fact about something that moved must not keep the old place.
    expect((await store.get(TG, b.memoryId!))?.place).toBeUndefined();
    expect((await store.get(TG, a.memoryId!))?.place).toEqual(B3);
  });

  it('observe.correct-takes-the-new-place-only', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(
      placed('toolbox on shelf B3', B3, '2026-01-01T00:00:00.000Z'),
      localScope(),
      deps,
    );
    next = [rec(a.memoryId!, 'CORRECT')];
    const b = await observe(
      obs('no, the toolbox was never there', '2026-01-02T00:00:00.000Z'),
      localScope(),
      { ...deps, now: new Date('2026-01-02T00:00:00.000Z') },
    );
    expect(b.outcome).toBe('corrected');
    expect((await store.get(TG, b.memoryId!))?.place).toBeUndefined();
  });

  it('observe.refine-keeps-its-place-unless-the-turn-gives-one', async () => {
    let next: ReconcileDecision[] = [rec(null, 'ADD')];
    const { store, deps } = setup(gate(0.9), () => next);
    const a = await observe(placed('toolbox on shelf B3', B3), localScope(), deps);
    next = [rec(a.memoryId!, 'REFINE')];
    await observe(obs('toolbox on shelf B3 is red'), localScope(), deps);
    expect((await store.get(TG, a.memoryId!))?.place).toEqual(B3);
    const B3top = { ...B3, pose: { x: 4, y: 1, z: 1.8 } };
    await observe(placed('toolbox on top of shelf B3', B3top), localScope(), deps);
    expect((await store.get(TG, a.memoryId!))?.place).toEqual(B3top);
  });

  it('observe.reinforce-in-the-same-place-reinforces', async () => {
    const { store, deps } = setup(gate(0.9), [rec('X', 'REINFORCE')]);
    await store.upsert(
      TG,
      makeMemory({ id: 'X', text: 'the toolbox', place: { ...B3, sigma: 0.3 } }),
    );
    // Within the two places' combined uncertainty, or with no place said, it is the same sighting.
    const jitter = { ...B3, pose: { x: 4.2, y: 1.1 } };
    for (const o of [placed('the toolbox', jitter), obs('the toolbox')]) {
      expect(await observe(o, localScope(), deps)).toMatchObject({
        outcome: 'reinforced',
        memoryId: 'X',
      });
    }
    expect(await store.list(localGrant(FILTER))).toHaveLength(1);
  });

  it('observe.reinforce-elsewhere-adds-a-memory', async () => {
    const { store, deps } = setup(gate(0.9), [rec('X', 'REINFORCE')]);
    await store.upsert(TG, makeMemory({ id: 'X', text: 'the toolbox', place: B3 }));
    const cases: unknown[] = [
      BENCH,
      { nodeId: 'site:hq/room:B/shelf:B4' },
      { ...B3, pose: { x: 9, y: 1 } },
      { ...B3, mapId: 'lab' },
    ];
    for (const place of cases) {
      const res = await observe(placed('the toolbox', place), localScope(), deps);
      expect(res.outcome).toBe('added');
      const m = await store.get(TG, res.memoryId!);
      expect(m?.place).toEqual(place);
      expect(m?.source.decisions).toContainEqual({
        stage: 'place',
        question: 'elsewhere',
        answer: 'add-instead',
        probability: 1,
      });
    }
    // The memory it would have reinforced is untouched.
    const x = await store.get(TG, 'X');
    expect(x?.place).toEqual(B3);
    expect(x?.accessLog.count).toBe(0);
  });

  it('observe.a-matching-path-reinforces-when-only-one-side-has-coordinates', async () => {
    // A missing pose is no evidence of being elsewhere: the same path is the same place.
    for (const [known, seen] of [
      [{ nodeId: B3.nodeId }, B3],
      [B3, { nodeId: B3.nodeId }],
    ]) {
      const { store, deps } = setup(gate(0.9), [rec('X', 'REINFORCE')]);
      await store.upsert(TG, makeMemory({ id: 'X', text: 'the toolbox', place: known }));
      expect(await observe(placed('the toolbox', seen), localScope(), deps)).toMatchObject({
        outcome: 'reinforced',
        memoryId: 'X',
      });
    }
  });

  it('observe.a-low-gate-turn-never-reinforces-a-memory-seen-elsewhere', async () => {
    const text = 'the red toolbox sits on the shelf';
    const { store, deps } = setup(gate(0), [rec('X', 'REINFORCE')]);
    await store.upsert(TG, makeMemory({ id: 'X', text, stub: text, place: B3 }));
    const away = await observe(placed(text, BENCH), localScope(), deps);
    expect(away.outcome).toBe('skipped');
    expect((await store.get(TG, 'X'))?.accessLog.count).toBe(0);
    const here = await observe(placed(text, B3), localScope(), deps);
    expect(here).toMatchObject({ outcome: 'reinforced', memoryId: 'X' });
  });

  it('observe.a-place-for-a-placeless-memory-adds-a-memory', async () => {
    const { store, deps } = setup(gate(0.9), [rec('X', 'REINFORCE')]);
    await store.upsert(TG, makeMemory({ id: 'X', text: 'the toolbox' }));
    const res = await observe(placed('the toolbox', B3), localScope(), deps);
    expect(res.outcome).toBe('added');
    expect((await store.get(TG, res.memoryId!))?.place).toEqual(B3);
  });
});
