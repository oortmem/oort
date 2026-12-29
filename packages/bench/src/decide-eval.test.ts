import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMemoryStore,
  localGrant,
  observe,
  resolveConfig,
  type DecisionController,
  type Memory,
  type Observation,
  type ReconcileAction,
} from '@oortmem/core';
import { jevDecider } from '@oortmem/decide-jev';
import { describe, expect, it } from 'vitest';
import { compareRuns } from './compare.js';
import { deciderNamed, keyFor } from './deciders.js';
import {
  renderCompare,
  renderReport,
  unstableRows,
  usualOutcome,
  type Side,
} from './decide-report.js';
import {
  labelsOf,
  observationOf,
  parseDecisionRows,
  questionsHash,
  replaces,
  type Action,
  type DecisionRow,
} from './decide-rows.js';
import {
  askRows,
  callsAtOnce,
  finish,
  instructionsHash,
  meteredFetch,
  pacer,
  parseSaved,
  toSaved,
  type RowAnswer,
  type Saved,
  type SavedHeader,
} from './decide-run.js';
import {
  applied,
  CHECKS,
  detectable,
  pairedInterval,
  pairedLines,
  reliability,
  scoreRow,
  scoreRuns,
} from './decide-score.js';
import { fakeEmbedder } from './fake-embed.js';

const text = fs.readFileSync(
  fileURLToPath(new URL('../eval/decisions/rows.jsonl', import.meta.url)),
  'utf8',
);
const rows = parseDecisionRows(text);
const byQuestion = new Map(rows.map((r) => [JSON.stringify(observationOf(r)), r]));

/** A controller that answers from the row itself; rows run in parallel, so it looks them up. */
function controller(
  act: (r: DecisionRow, memory: number) => ReconcileAction,
  store: (r: DecisionRow) => boolean = (r) => r.kind === 'gate' && r.expect.store,
): DecisionController {
  const reconcile = (obs: Observation, candidates: Memory[]) => {
    const same = rows.filter(
      (r) =>
        r.kind !== 'gate' &&
        r.fact === obs.userText &&
        (r.kind === 'novel' ? [] : r.memories.map((m) => m.text)).join() ===
          candidates.map((c) => c.text).join(),
    );
    const ids = candidates.length === 0 ? [null] : candidates.map((c) => c.id);
    return ids.map((candidateId, i) => {
      const action = act(same[0] as DecisionRow, i);
      // Surer of a change than of a neighbour, or `observe` would go with the neighbour's ADD.
      return { candidateId, action, probability: action === 'ADD' ? 0.8 : 0.9, decisions: [] };
    });
  };
  return {
    async gate(obs) {
      const r = byQuestion.get(JSON.stringify(obs)) as DecisionRow;
      const e = r.kind === 'gate' ? r.expect : { store: false };
      return {
        shouldStore: store(r) ? 1 : 0,
        salience: 0.5,
        types: { [('type' in e && e.type) || 'semantic']: 1 },
        volatile: 'volatile' in e && e.volatile === true ? 1 : 0,
        decisions: [],
      };
    },
    reconcile: async (obs, candidates) => reconcile(obs, candidates),
    reconcileMany: async (items) => items.map((x) => reconcile(x.obs, x.candidates)),
  };
}
const label = (r: DecisionRow, i: number): Action =>
  r.kind === 'reconcile' ? r.memories[i]!.expect : (r as { expect: Action }).expect;
const oracle = controller(label);

const answersOf = async (c: DecisionController, run = 1): Promise<RowAnswer[]> =>
  (await askRows(c, rows, { run, concurrency: 8, load: () => 0 })).answers;
const sideOf = async (name: string, c: DecisionController): Promise<Side> => {
  const answers = await answersOf(c);
  return { label: name, answers, lines: pairedLines(name, rows, answers), instructions: 'w' };
};
const compare = (a: Side, b: Side): string =>
  renderCompare(a, b, compareRuns(a.lines, b.lines, { resamples: 200 }), rows);
const total = (xs: { metrics: Record<string, number | null> }[], m: string): number[] => {
  const ys = xs.flatMap((x) => x.metrics[m] ?? []);
  return [ys.reduce((s, y) => s + y, 0), ys.length];
};

const header = (over: Partial<SavedHeader> = {}): SavedHeader => ({
  format: 1,
  decider: 'jev',
  requested: 'jev-latest',
  models: ['jev-1.14.0'],
  client: { adapter: 'a', sdk: 's', settings: 'x' },
  node: 'v24',
  date: '2026-12-28',
  concurrency: 1,
  questions: questionsHash(rows),
  instructions: '0123456789abcdef',
  runs: [
    {
      run: 1,
      startedAt: '2026-12-28T10:00:00Z',
      wallMs: 1,
      load: [1, 1],
      calls: rows.length,
      attempts: rows.length,
      failedAttempts: {},
      wireBytes: 1,
      models: ['jev-1.14.0'],
    },
  ],
  ...over,
});

describe('decision rows', () => {
  it('decisions.enough-rows-can-lose-a-true-memory', () => {
    const reconcile = rows.filter((r) => r.kind === 'reconcile');
    const canLose = reconcile.filter((r) => r.memories.some((m) => !replaces(m.expect)));
    const mustChange = reconcile.filter((r) => r.memories.some((m) => replaces(m.expect)));
    // Below 200 rows a 3-point gap cannot reach p < 0.05 (6 rows all one way).
    expect(canLose.length).toBeGreaterThanOrEqual(200);
    expect(mustChange.length).toBeGreaterThanOrEqual(100);
    expect(new Set(reconcile.map((r) => r.lang.split('+')[0])).size).toBeGreaterThanOrEqual(10);
  });

  it('decisions.a-label-that-keeps-and-ends-is-refused', () => {
    const row = {
      id: 'x',
      kind: 'reconcile',
      lang: 'en',
      group: 'g',
      fact: 'f',
      memories: [{ text: 't', type: 'semantic', validFrom: '2026-01-01T00:00:00Z' }],
    };
    const withLabels = (expect: string, accept?: string[]): string =>
      JSON.stringify({ ...row, memories: [{ ...row.memories[0], expect, accept }] });
    expect(() => parseDecisionRows(withLabels('ADD', ['SUPERSEDE']))).toThrow(/keeps and replaces/);
    expect(parseDecisionRows(withLabels('SUPERSEDE', ['CORRECT']))).toHaveLength(1);
    expect(() => parseDecisionRows(`${withLabels('ADD')}\n${withLabels('ADD')}`)).toThrow(
      /repeated/,
    );
  });
});

type State = 'kept' | 'confirmed' | 'rewritten' | 'ended';

/** What the real `observe` leaves of `memories` when `fact` gets these answers. */
async function storeAfter(
  memories: { text: string; validFrom: string }[],
  fact: string,
  answers: readonly (readonly [Action, number])[],
): Promise<{ outcome: string; states: State[] }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-decisions-'));
  const config = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
  fs.rmSync(home, { recursive: true });
  const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
  const grant = localGrant({ ...scope, projectIds: [null] });
  const store = createMemoryStore({ d: config.activation.d });
  const now = new Date('2026-11-05T10:00:00Z');
  const say = (userText: string, answer: (id: string | null) => readonly [Action, number]) => {
    const written = { text: userText, stub: userText, entities: [], type: 'semantic' as const };
    return observe(
      { userText, assistantText: '', toolSummaries: [], at: now.toISOString() },
      scope,
      {
        store,
        embed: fakeEmbedder(),
        config,
        now,
        write: { write: async () => written, writeMany: async () => [written] },
        decide: {
          gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
          reconcile: async (_o, cs) =>
            (cs.length === 0 ? [null] : cs.map((c) => c.id)).map((candidateId) => {
              const [action, probability] = answer(candidateId);
              return { candidateId, action, probability, decisions: [] };
            }),
        },
      },
    );
  };
  const ids: string[] = [];
  for (const m of memories) {
    const id = (await say(m.text, () => ['NOOP', 1])).memoryId as string;
    // As stored back then: a date in the text must not end it before the fact arrives.
    const stored = (await store.get(grant, id)) as Memory;
    await store.upsert(grant, { ...stored, validFrom: m.validFrom, validTo: null });
    ids.push(id);
  }
  const { outcome } = await say(fact, (id) => answers[ids.indexOf(id as string)]!);
  const states = await Promise.all(
    ids.map(async (id, i): Promise<State> => {
      const m = (await store.get(grant, id)) as Memory;
      if (m.supersededBy != null || (m.validTo !== null && Date.parse(m.validTo) <= now.getTime()))
        return 'ended';
      if (m.text !== memories[i]!.text) return 'rewritten';
      return m.lastConfirmedAt == null ? 'kept' : 'confirmed';
    }),
  );
  return { outcome, states };
}

describe('applied', () => {
  it('decisions.applied-is-what-observe-does', async () => {
    const memories = ['The auth service port is 8443', 'The auth service port is 9443'].map(
      (text) => ({ text, validFrom: '2026-03-01T10:00:00Z' }),
    );
    const cases: [[Action, number], [Action, number], outcome: string, State, State][] = [
      [['NOOP', 0.99], ['NOOP', 0.99], 'added', 'kept', 'kept'],
      [['ADD', 0.6], ['SUPERSEDE', 0.7], 'superseded', 'kept', 'ended'],
      [['ADD', 0.8], ['SUPERSEDE', 0.7], 'added', 'kept', 'kept'],
      [['REFINE', 0.5], ['NOOP', 0.99], 'updated', 'rewritten', 'kept'],
      [['REINFORCE', 0.9], ['CORRECT', 0.4], 'reinforced', 'confirmed', 'kept'],
      [['REINFORCE', 0.4], ['CORRECT', 0.5], 'corrected', 'kept', 'ended'],
    ];
    const STATE = { add: 'kept', confirm: 'confirmed', rewrite: 'rewritten', end: 'ended' };
    for (const [a, b, outcome, ...states] of cases) {
      const fact = 'The auth service port is 7443';
      expect(await storeAfter(memories, fact, [a, b])).toEqual({ outcome, states });
      const did = applied([a, b], fact);
      expect(states.map((_, i) => (i === did.memory ? STATE[did.effect] : 'kept'))).toEqual(states);
    }
  });

  it('decisions.a-rewrite-with-an-end-in-the-past-ends-the-memory', async () => {
    // Every row, with its first memory that must stay overwritten: what is left in the store is
    // what the row is scored on. "CI ran on Node 20 until April 2026" ends the memory.
    const ended: string[] = [];
    for (const r of rows) {
      if (r.kind !== 'reconcile') continue;
      const stay = r.memories.findIndex((m) => !replaces(m.expect));
      if (stay === -1) continue;
      const answers = r.memories.map((_, i): [Action, number] =>
        i === stay ? ['REFINE', 0.9] : ['NOOP', 0.9],
      );
      const { states } = await storeAfter(r.memories, r.fact, answers);
      const scored = scoreRow(r, { run: 1, id: r.id, answers });
      expect([r.id, scored['wrongEnd']]).toEqual([r.id, states[stay] === 'ended' ? 1 : 0]);
      expect([r.id, scored['wrongRewrite']]).toEqual([r.id, 1]);
      if (states[stay] === 'ended') ended.push(r.id);
    }
    expect(ended).toContain('r121');
  });
});

describe('scoring', () => {
  it('decisions.the-labels-score-perfectly', async () => {
    const s = scoreRuns(rows, await answersOf(oracle));
    for (const m of CHECKS) expect([m, total(s, m)[0]]).toEqual([m, 0]);
    for (const m of ['outcome', 'type', 'volatile', 'novel'])
      expect([m, total(s, m)[0]]).toEqual([m, total(s, m)[1]]);
  });

  it('decisions.ending-everything-and-never-rewriting-both-show', async () => {
    const reckless = scoreRuns(rows, await answersOf(controller(() => 'SUPERSEDE')));
    // Every row whose only memory must stay loses it.
    const alone = reckless.filter(
      ({ row }) =>
        row.kind === 'reconcile' && row.memories.length === 1 && !replaces(row.memories[0]!.expect),
    );
    expect(alone.length).toBeGreaterThan(150);
    expect(total(alone, 'wrongEnd')).toEqual([alone.length, alone.length]);
    const timid = scoreRuns(rows, await answersOf(controller(() => 'NOOP')));
    expect(total(timid, 'wrongRewrite')[0]).toBe(0);
    const [missed, n] = total(timid, 'missedRewrite');
    expect(missed).toBe(n);
  });

  it('decisions.a-wrong-neighbour-ended-is-a-lost-memory', () => {
    const m = (text: string, expect: Action) => ({
      text,
      type: 'semantic' as const,
      validFrom: '2026-01-01T00:00:00Z',
      expect,
    });
    const row: DecisionRow = {
      id: 'x',
      kind: 'reconcile',
      lang: 'en',
      group: 'g',
      fact: 'f',
      memories: [m('a', 'SUPERSEDE'), m('b', 'ADD')],
    };
    const score = (answers: [Action, number][]) => scoreRow(row, { run: 1, id: 'x', answers });
    expect(
      score([
        ['SUPERSEDE', 0.9],
        ['ADD', 0.8],
      ]),
    ).toMatchObject({
      outcome: 1,
      wrongEnd: 0,
      missedRewrite: 0,
    });
    expect(
      score([
        ['SUPERSEDE', 0.7],
        ['CORRECT', 0.8],
      ]),
    ).toMatchObject({
      outcome: 0,
      wrongRewrite: 1,
      wrongEnd: 1,
      missedRewrite: 1,
    });
    expect(
      score([
        ['SUPERSEDE', 0.7],
        ['REFINE', 0.8],
      ]),
    ).toMatchObject({
      wrongRewrite: 1,
      wrongEnd: 0,
    });
    // The surer ADD on a neighbour wins in observe, so the outdated memory stays.
    expect(
      score([
        ['SUPERSEDE', 0.7],
        ['ADD', 0.8],
      ]),
    ).toMatchObject({
      wrongRewrite: 0,
      missedRewrite: 1,
    });
  });

  it('decisions.reliability-bins', () => {
    const at = (p: number, ok: boolean) => ({ p, ok });
    const bins = reliability(
      [at(0.1, false), at(0.5, true), at(0.9, true), at(1, false)],
      [0, 0.5, 1],
    );
    expect(bins).toEqual([
      { from: 0, to: 0.5, n: 1, said: 0.1, right: 0 },
      { from: 0.5, to: 1, n: 3, said: expect.closeTo(0.8, 10) as number, right: 2 / 3 },
    ]);
  });
});

describe('statistics', () => {
  it('decisions.paired-interval-published-example', () => {
    // Newcombe 1998 (Stat Med 17:2635), table II, column a, method 10.
    const [lo, hi] = pairedInterval({ n: 50, both: 36, onlyA: 2, onlyB: 12 }, 1.959964);
    expect(lo).toBeCloseTo(0.0569, 4);
    expect(hi).toBeCloseTo(0.3404, 4);
  });

  it('decisions.smallest-detectable-gap', () => {
    // 2 * 0.5^6 = 0.031 and 2 * 0.5^5 = 0.0625: six rows all one way, whatever n is.
    expect(detectable(24)).toMatchObject({ rows: 6, gap: 0.25 });
    expect(detectable(240).gap).toBeCloseTo(0.025, 10);
    expect(detectable(240).gapAt80).toBeGreaterThan(0.025);
  });
});

describe('asking', () => {
  const ok = (questions: Record<string, { type: string }>) =>
    Response.json({
      model: 'jev-1.14.0',
      usage: { input_tokens: 321, output_tokens: 1 },
      answers: Object.fromEntries(
        Object.keys(questions).map((k) => [
          k,
          { type: 'choice', choice: 'ADD', probabilities: { ADD: 0.8 }, confidence: 0.8 },
        ]),
      ),
    });

  it('decisions.metered-fetch-sees-model-tokens-and-refusals', async () => {
    const some = rows.filter((r) => r.kind === 'reconcile').slice(0, 3);
    let first = true;
    const sent: string[] = [];
    const vendor: typeof fetch = async (_url, init) => {
      if (first) {
        first = false;
        return new Response('{}', { status: 429, headers: { 'retry-after-ms': '1' } });
      }
      const body = new TextDecoder().decode(init?.body as Uint8Array);
      const plain = typeof init?.body === 'string' ? init.body : body;
      sent.push(plain);
      return ok({ f0_c0: { type: 'choice' } });
    };
    const c = jevDecider({ apiKey: 'test-key-value', fetch: meteredFetch(vendor) });
    const { answers, info } = await askRows(c, some, { run: 1, concurrency: 1, load: () => 0 });
    expect(answers.map((a) => a.answers)).toEqual(some.map(() => [['ADD', 0.8]]));
    expect(answers.map((a) => a.tokens)).toEqual([321, 321, 321]);
    expect(answers[0]!.attempts).toBe(2);
    expect(info).toMatchObject({
      attempts: 4,
      failedAttempts: { 429: 1 },
      models: ['jev-1.14.0'],
    });
    expect(info.wireBytes).toBeGreaterThan(0);
    const saved = toSaved({ header: header(), answers });
    expect(saved).not.toContain('test-key-value');
    // The model is never told what a row is or how it is labelled.
    for (const r of some) expect(sent.join()).not.toContain(r.id);
  });

  it('decisions.a-failed-call-is-a-wrong-answer-and-a-refused-key-stops', async () => {
    const failing = (kind: string): DecisionController => ({
      ...oracle,
      gate: async () => {
        throw Object.assign(new Error('x'), { kind });
      },
    });
    const answers = await answersOf(failing('timeout'));
    const gate = scoreRuns(rows, answers).filter((s) => s.row.kind === 'gate');
    expect(gate.every((s) => s.answer.error === 'timeout')).toBe(true);
    expect(total(gate, 'wrongStore')).toEqual([gate.length, gate.length]);
    // Every check the row belongs to, and no other metric.
    const row = rows.find((r) => r.id === 'r389')!;
    expect(scoreRow(row, { run: 1, id: 'r389', error: 'timeout' })).toEqual({
      wrongEnd: 1,
      lostMemory: 1,
      wrongRewrite: 1,
      missedRewrite: 1,
      lostFact: 1,
    });
    expect(() => finish(header(), answers)).toThrow(/calls failed \(timeout\)/);
    await expect(answersOf(failing('auth'))).rejects.toMatchObject({ kind: 'auth' });
    // With no answer at all, the reason is still the failure, not the missing model name.
    const none = header({ models: [] });
    const all = rows.map((r) => ({ run: 1, id: r.id, error: 'network' }));
    expect(() => finish(none, all)).toThrow(/calls failed \(network\)/);
  });

  // Turns 100 ms apart. A client sends some milliseconds after its turn, more on a busy machine.
  const apart = 100;
  const closest = (at: number[]): number => Math.min(...at.slice(1).map((t, i) => t - at[i]!));

  it('decisions.calls-stay-spaced-after-a-stall', async () => {
    const starts: number[] = [];
    const stalls: DecisionController = {
      ...oracle,
      gate: async (obs) => {
        starts.push(performance.now());
        if (starts.length <= 2) await new Promise((done) => setTimeout(done, 350));
        return oracle.gate(obs);
      },
    };
    const some = rows.filter((r) => r.kind === 'gate').slice(0, 8);
    const pace = pacer(60_000 / apart);
    await askRows(stalls, some.slice(0, 6), { run: 1, concurrency: 2, pace, load: () => 0 });
    // The next run goes on from the last start of this one.
    await askRows(stalls, some.slice(6), { run: 2, concurrency: 2, pace, load: () => 0 });
    expect(starts).toHaveLength(8);
    expect(closest(starts)).toBeGreaterThanOrEqual(apart / 2);
  });

  it('decisions.retries-are-paced-too', async () => {
    const starts: number[] = [];
    const vendor: typeof fetch = async () => {
      starts.push(performance.now());
      return starts.length % 2 === 1
        ? new Response('{}', { status: 429, headers: { 'retry-after-ms': '1' } })
        : ok({ f0_c0: { type: 'choice' } });
    };
    const c = jevDecider({ apiKey: 'test-key-value', fetch: meteredFetch(vendor) });
    const some = rows.filter((r) => r.kind === 'reconcile').slice(0, 3);
    await askRows(c, some, { run: 1, concurrency: 3, pace: pacer(60_000 / apart), load: () => 0 });
    expect(starts.length).toBeGreaterThanOrEqual(4);
    expect(closest(starts)).toBeGreaterThanOrEqual(apart / 2);
  });

  it('decisions.a-paced-retry-does-not-use-up-the-clients-timeout', () => {
    expect(callsAtOnce(6, undefined)).toBe(6);
    for (const perMinute of [20, 30, 60, 120, 600]) {
      const wait = (callsAtOnce(6, perMinute) * 60_000) / perMinute;
      expect(wait).toBeLessThanOrEqual(3000);
    }
    expect(callsAtOnce(6, 5)).toBe(1);
    expect(callsAtOnce(2, 600)).toBe(2);
  });

  it('decisions.no-wall-times-from-a-busy-machine', async () => {
    const answers = await answersOf(oracle);
    expect(finish(header(), answers).answers[0]).toHaveProperty('ms');
    const busy = header();
    busy.runs[0]!.load = [1, 1e6];
    const s = finish(busy, answers);
    expect(s.header.latencyNotMeasured).toMatch(/load average up to 1000000/);
    expect(s.answers.some((a) => 'ms' in a)).toBe(false);
    expect(renderReport(s, rows)).toContain('Latency not measured');
  });

  it('decisions.latency-from-an-idle-machine', async () => {
    let i = 0;
    // 64 gate calls at 1 to 64 ms; the rest at 5 ms.
    const answers = (await answersOf(oracle)).map((a) => ({
      ...a,
      ms: a.store === undefined ? 5 : ++i,
    }));
    const out = renderReport(finish(header(), answers), rows);
    expect(out).toMatch(/\| gate \| 64 \| - \| 32 \| 61 \| 64 \|/);
    expect(out).toMatch(/\| reconcile \| 394 \| - \| 5 \| 5 \| 5 \|/);
    expect(out).not.toContain('Latency not measured');
  });

  it('decisions.one-model-per-saved-file', async () => {
    const two = header({ models: ['jev-1.14.0', 'jev-1.16.0'] });
    expect(() => finish(two, [])).toThrow(/expected one model/);
  });
});

describe('saved answers', () => {
  it('decisions.saved-answers-survive-a-label-fix-but-not-a-changed-question', async () => {
    const saved: Saved = { header: header(), answers: await answersOf(oracle) };
    const file = toSaved(saved);
    expect(parseSaved(file, 'f', rows)).toEqual(saved);
    const relabelled = parseDecisionRows(text.replace('"expect":', '"expect" :'));
    (relabelled.find((r) => r.kind === 'novel') as { expect: string }).expect = 'NOOP';
    expect(parseSaved(file, 'f', relabelled).answers).toHaveLength(rows.length);
    const reworded = parseDecisionRows(text);
    (reworded.find((r) => r.kind === 'novel') as { fact: string }).fact = 'Something else.';
    expect(() => parseSaved(file, 'f', reworded)).toThrow(/other questions/);
  });

  it('decisions.a-saved-file-holds-every-row-once-per-run', async () => {
    const one = await answersOf(oracle);
    const two = one.map((a) => ({ ...a, run: 2 }));
    const runs = [1, 2].map((run) => ({ ...header().runs[0]!, run }));
    const parse = (answers: RowAnswer[]) =>
      parseSaved(toSaved({ header: header({ runs }), answers }), 'f', rows);
    expect(parse([...one, ...two]).answers).toHaveLength(2 * rows.length);
    expect(() => parse([...one, ...two.slice(1)])).toThrow(/f: 0 answers for g001 in run 2/);
    expect(() => parse([...one, ...two, one[5]!])).toThrow(/f: 2 answers for g006 in run 1/);
    expect(() => parse([...one, ...two, { ...one[0]!, id: 'zz' }])).toThrow(/f: .*zz.*run 1/);
    expect(() => parse([...one, ...two, { ...one[0]!, run: 3 }])).toThrow(/f: .*g001.*run 3/);
  });

  it('decisions.other-instructions-are-said-not-refused', async () => {
    const jev = (model: string) => (offline: typeof fetch) =>
      Promise.resolve(jevDecider({ apiKey: 'offline', model, fetch: offline }));
    const some = [rows[0]!, ...rows.filter((r) => r.kind === 'reconcile').slice(0, 2)];
    const hash = await instructionsHash(jev('jev-1.14.0'), some);
    // The model and what is asked about are not instructions.
    expect(await instructionsHash(jev('jev-1.16.0'), some)).toBe(hash);
    expect(await instructionsHash(jev('jev-1.14.0'), some.slice(0, 2))).toBe(hash);
    const worded = (instructions: string) => async (offline: typeof fetch) => {
      const send = async (state: unknown): Promise<never> => {
        await offline('http://x', { body: JSON.stringify({ state, questions: { instructions } }) });
        throw new Error('refused');
      };
      return { gate: send, reconcile: send };
    };
    const [one, two] = [
      await instructionsHash(worded('a'), some),
      await instructionsHash(worded('b'), some),
    ];
    expect(one).not.toBe(two);
    await expect(instructionsHash(async () => oracle, some)).rejects.toThrow(/does not send/);

    const a = await sideOf('a', oracle);
    const same = compare({ ...a, instructions: one }, { ...a, instructions: one });
    expect(same).toContain(`Both were asked with the same instructions (${one})`);
    const other = compare({ ...a, instructions: one }, { ...a, instructions: two });
    expect(other).toContain('DIFFERENT instructions');
    expect(other).toContain('B may replace A by the rule');
  });

  it('decisions.a-file-without-start-times-still-opens', async () => {
    // Only the gate's verdict needs them.
    const file = toSaved({ header: header(), answers: await answersOf(oracle) });
    const old = parseSaved(file.replaceAll(/"startedAt":"[^"]*",/g, ''), 'f', rows);
    expect(old.header.runs[0]).not.toHaveProperty('startedAt');
    expect(renderReport(old, rows)).not.toContain('undefined');
    const side = { ...(await sideOf('a', oracle)), answers: old.answers };
    expect(compare(side, side)).toContain('B may replace A by the rule');
  });

  it('decisions.unstable-rows', () => {
    const r = rows.find((x) => x.id === 'r121')!;
    const a = (run: number, action: Action, p: number): RowAnswer => ({
      run,
      id: r.id,
      answers: [[action, p]],
    });
    // NOOP and ADD come to the same thing, and so does the same action at another probability.
    expect(unstableRows([a(1, 'NOOP', 0.9), a(2, 'ADD', 0.6)], rows)).toEqual([]);
    expect(unstableRows([a(1, 'ADD', 0.9), a(2, 'SUPERSEDE', 0.6)], rows)).toEqual([r.id]);
    const runs = [a(1, 'REFINE', 0.5), a(2, 'SUPERSEDE', 0.5), a(3, 'SUPERSEDE', 0.6)];
    expect(usualOutcome(runs, r)).toBe('SUPERSEDE on memory 1');
    expect(usualOutcome(runs.slice(0, 1), r)).toBe('REFINE on memory 1, which ends it');
  });
});

describe('may B replace A', () => {
  const keepRows = rows.flatMap((r) =>
    r.kind === 'reconcile' && r.memories.length === 1 && r.memories[0]!.expect === 'ADD' ? [r] : [],
  );

  it('decisions.the-same-answers-pass', async () => {
    const a = await sideOf('a', oracle);
    expect(compare(a, a)).toContain('B may replace A by the rule');
  });

  /** The oracle's answers, changed on `n` rows whose one memory must stay as it is. */
  const spoiled = async (n: number, how: (a: RowAnswer) => RowAnswer): Promise<Side> => {
    const ids = new Set(keepRows.slice(0, n).map((r) => r.id));
    const answers = (await answersOf(oracle)).map((x) => (ids.has(x.id) ? how(x) : x));
    return { label: 'b', answers, lines: pairedLines('b', rows, answers), instructions: 'w' };
  };
  const failed = (a: RowAnswer): RowAnswer => ({ run: a.run, id: a.id, error: 'timeout' });

  it('decisions.a-failed-row-is-wrong-for-the-candidate', async () => {
    const a = await sideOf('a', oracle);
    const one = compare(a, await spoiled(1, failed));
    expect(one).toMatch(/true memory ended \| 277 \| 0 \| 1 \|/);
    expect(one).toContain('Failed calls, each scored as a wrong answer: A 0, B 1.');
    // As many failures as wrong answers would be: failing is no way out.
    expect(compare(a, await spoiled(8, failed))).toContain('B may not replace A');
  });

  it('decisions.a-baseline-with-a-failed-row-is-refused', async () => {
    const b = await sideOf('b', oracle);
    const a = await spoiled(1, failed);
    expect(() => compare(a, b)).toThrow(/1 failed call.*run it again/);
  });

  it('decisions.dropping-new-facts-does-not-pass', async () => {
    const drops = (n: number) => spoiled(n, (x) => ({ ...x, answers: [['REINFORCE', 0.99]] }));
    const a = await sideOf('a', oracle);
    expect(compare(a, await drops(1))).toContain('B may replace A by the rule');
    const out = compare(a, await drops(12));
    expect(out).toContain('B may not replace A');
    expect(out).toMatch(/new fact dropped as a repeat \|.*\| fail: B is worse \|/);
  });

  it('decisions.harmless-overwrites-do-not-pay-for-lost-memories', async () => {
    const overwrites = (ids: string[]) =>
      sideOf(
        'x',
        controller((r, i) => (ids.includes(r.id) ? 'REFINE' : label(r, i))),
      );
    const alone = rows.flatMap((r) =>
      r.kind === 'reconcile' && r.memories.length === 1 ? [r] : [],
    );
    const said = alone.filter((r) => r.memories[0]!.same === true).slice(0, 8);
    const a = await overwrites(said.map((r) => r.id));
    const b = await overwrites(keepRows.slice(0, 8).map((r) => r.id));
    const out = compare(a, b);
    expect(out).toMatch(/true memory rewritten or ended \| 277 \| 8 \| 8 \|.*\| pass \|/);
    expect(out).toMatch(/true memory lost \| 277 \| 0 \| 8 \|.*\| fail: B is worse \|/);
    expect(out).toContain('B may not replace A');
  });

  it('decisions.a-model-that-never-rewrites-does-not-pass', async () => {
    const out = compare(
      await sideOf('a', oracle),
      await sideOf(
        'b',
        controller(() => 'NOOP'),
      ),
    );
    expect(out).toContain('B may not replace A');
    expect(out).toMatch(/true memory rewritten or ended \|.*\| pass \|/);
    expect(out).toMatch(/outdated memory kept \|.*\| fail: B is worse \|/);
  });

  it('decisions.a-few-lost-memories-are-enough-to-stop-it', async () => {
    // Ends the first `n` memories that must stay, and is right everywhere else.
    const losing = (n: number) => {
      const ids = new Set(
        rows
          .filter((r) => r.kind === 'reconcile' && r.memories.every((m) => !replaces(m.expect)))
          .slice(0, n)
          .map((r) => r.id),
      );
      return controller((r, i) => (ids.has(r.id) ? 'SUPERSEDE' : label(r, i)));
    };
    const a = await sideOf('a', oracle);
    expect(compare(a, await sideOf('b', losing(1)))).toContain('B may replace A by the rule');
    expect(compare(a, await sideOf('b', losing(8)))).toContain('B may not replace A');
  });

  it('decisions.labels-allow-either-where-the-fact-does-not-say', () => {
    const open = rows.flatMap((r) => (r.kind === 'reconcile' && r.group === 'no-cue' ? [r] : []));
    expect(open.length).toBeGreaterThan(5);
    for (const r of open) expect(labelsOf(r.memories[0]!)).toEqual(['SUPERSEDE', 'CORRECT']);
  });
});

describe('deciders', () => {
  const jev = deciderNamed('jev');

  it('decisions.an-unknown-decider-is-refused', () => {
    expect(() => deciderNamed('toString')).toThrow(/not one of jev, drex/);
  });

  it('decisions.drex-is-asked-for-a-fixed-model-with-its-own-key', async () => {
    const drex = deciderNamed('drex');
    expect(await keyFor(drex, { NACE_API_KEY: 'n', TYPESAFE_API_KEY: 't' })).toBe('n');
    expect(drex.keychainItem).toBe('oort.nace');
    expect(drex.defaultModel).toMatch(/^drex-.*\d/);
    const sent: { url: string; body: { model?: string } }[] = [];
    const decide = await drex.open({
      apiKey: 'n',
      model: drex.defaultModel,
      fetch: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response('{}', { status: 400 });
      },
    });
    const at = '2026-01-01T00:00:00Z';
    const turn = { userText: 'We use pnpm', assistantText: '', toolSummaries: [], at };
    await expect(decide.gate(turn)).rejects.toThrow();
    expect(sent.map((s) => [s.url, s.body.model])).toEqual([
      ['https://console.nace.ai/v1/systemone', drex.defaultModel],
    ]);
  });

  it('decisions.a-drex-model-without-a-cut-off-can-be-measured', async () => {
    const fetch = async () => new Response('{}', { status: 400 });
    const open = deciderNamed('drex').open({ apiKey: 'n', model: 'drex-next', fetch });
    await expect(open).resolves.toHaveProperty('gate');
  });

  it('decisions.key-from-the-environment-then-the-keychain', async () => {
    const asked: string[][] = [];
    const exec = async (file: string, args: string[]) => {
      asked.push([file, ...args]);
      return 'from-keychain\n';
    };
    expect(await keyFor(jev, { TYPESAFE_API_KEY: 'from-env' }, exec, 'darwin')).toBe('from-env');
    expect(asked).toEqual([]);
    expect(await keyFor(jev, {}, exec, 'darwin')).toBe('from-keychain');
    expect(asked[0]!.join(' ')).toMatch(
      /^\/usr\/bin\/security find-generic-password -a .+ -s oort\.typesafe -w$/,
    );
    const none = /no TypeSafe key/;
    await expect(keyFor(jev, { OORT_NO_KEYCHAIN: '1' }, exec, 'darwin')).rejects.toThrow(none);
    await expect(keyFor(jev, {}, exec, 'linux')).rejects.toThrow(none);
    const denied = async () => Promise.reject(new Error('denied'));
    await expect(keyFor(jev, {}, denied, 'darwin')).rejects.toThrow(none);
  });
});
