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
  finish,
  meteredFetch,
  parseSaved,
  toSaved,
  type RowAnswer,
  type Saved,
  type SavedHeader,
} from './decide-run.js';
import {
  applied,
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
  return { label: name, answers, lines: pairedLines(name, rows, answers) };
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

const OUTCOME: Record<Action, string> = {
  NOOP: 'added',
  ADD: 'added',
  REINFORCE: 'reinforced',
  REFINE: 'updated',
  SUPERSEDE: 'superseded',
  CORRECT: 'corrected',
};

describe('applied', () => {
  it('decisions.applied-is-what-observe-does', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-decisions-'));
    const config = resolveConfig(dir, { OORT_HOME: dir }, { projectConfig: false });
    const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
    const grant = localGrant({ ...scope, projectIds: [null] });
    const embed = fakeEmbedder();
    const seen = new Set<string>();
    // Each case: the scripted answer per memory, by its text.
    const cases: [Action, number][][] = [
      [
        ['NOOP', 0.99],
        ['NOOP', 0.99],
      ],
      [
        ['ADD', 0.6],
        ['SUPERSEDE', 0.7],
      ],
      [
        ['ADD', 0.8],
        ['SUPERSEDE', 0.7],
      ],
      [
        ['REFINE', 0.5],
        ['NOOP', 0.99],
      ],
      [
        ['REINFORCE', 0.9],
        ['CORRECT', 0.4],
      ],
      [
        ['REINFORCE', 0.4],
        ['CORRECT', 0.5],
      ],
    ];
    for (const answers of cases) {
      const store = createMemoryStore({ d: config.activation.d });
      const texts = ['The auth service port is 8443', 'The auth service port is 9443'];
      const fact = 'The auth service port is 7443';
      const answer: DecisionController = {
        gate: async () => ({ shouldStore: 1, salience: 0.5, types: {}, decisions: [] }),
        reconcile: async (_o, cs) =>
          cs.map((c) => {
            const [action, probability] = answers[texts.indexOf(c.text)]!;
            return { candidateId: c.id, action, probability, decisions: [] };
          }),
      };
      const write = {
        write: async () => ({ text: fact, stub: fact, entities: [], type: 'semantic' as const }),
        writeMany: async (o: Observation) => [
          { text: o.userText, stub: o.userText, entities: [], type: 'semantic' as const },
        ],
      };
      const deps = { store, embed, write, config, now: new Date('2026-11-05T10:00:00Z') };
      const turn = (userText: string) => ({
        userText,
        assistantText: '',
        toolSummaries: [],
        at: '2026-11-01T10:00:00Z',
      });
      const alone: DecisionController = {
        ...answer,
        reconcile: async (_o, cs) =>
          (cs.length === 0 ? [null] : cs.map((c) => c.id)).map((candidateId) => ({
            candidateId,
            action: 'NOOP',
            probability: 1,
            decisions: [],
          })),
      };
      const ids: string[] = [];
      for (const t of texts)
        ids.push((await observe(turn(t), scope, { ...deps, decide: alone })).memoryId as string);

      const did = await observe(turn(fact), scope, { ...deps, decide: answer });
      const expected = applied(answers);
      expect(did.outcome).toBe(OUTCOME[expected.action]);
      // The memory it acted on is the one that is ended, rewritten or confirmed in the store.
      const after = await Promise.all(ids.map((id) => store.get(grant, id)));
      const touched = after.flatMap((m, i) =>
        m?.supersededBy != null || m?.text !== texts[i] || m?.lastConfirmedAt != null ? [i] : [],
      );
      expect(touched).toEqual(expected.memory === -1 ? [] : [expected.memory]);
      seen.add(expected.action);
    }
    expect([...seen].sort()).toEqual(['ADD', 'CORRECT', 'REFINE', 'REINFORCE', 'SUPERSEDE']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('scoring', () => {
  it('decisions.the-labels-score-perfectly', async () => {
    const s = scoreRuns(rows, await answersOf(oracle));
    for (const m of ['wrongRewrite', 'wrongEnd', 'missedRewrite', 'lostFact', 'wrongStore'])
      expect([m, total(s, m)[0]]).toEqual([m, 0]);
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

  it('decisions.a-failed-call-counts-in-no-metric-and-a-refused-key-stops', async () => {
    const failing = (kind: string): DecisionController => ({
      ...oracle,
      gate: async () => {
        throw Object.assign(new Error('x'), { kind });
      },
    });
    const answers = await answersOf(failing('timeout'));
    const gate = scoreRuns(rows, answers).filter((s) => s.row.kind === 'gate');
    expect(gate.every((s) => s.answer.error === 'timeout')).toBe(true);
    expect(total(gate, 'wrongStore')).toEqual([0, 0]);
    expect(() => finish(header(), answers)).toThrow(/calls failed \(timeout\)/);
    await expect(answersOf(failing('auth'))).rejects.toMatchObject({ kind: 'auth' });
    // With no answer at all, the reason is still the failure, not the missing model name.
    const none = header({ models: [] });
    const all = rows.map((r) => ({ run: 1, id: r.id, error: 'network' }));
    expect(() => finish(none, all)).toThrow(/calls failed \(network\)/);
  });

  it('decisions.calls-are-paced', async () => {
    const { info } = await askRows(oracle, rows.slice(0, 4), {
      run: 1,
      concurrency: 4,
      perMinute: 3000,
      load: () => 0,
    });
    // The fourth call starts 3 gaps of 20 ms after the first; a timer may fire a hair early.
    expect(info.wallMs).toBeGreaterThanOrEqual(55);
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

  it('decisions.unstable-rows', () => {
    const a = (run: number, action: Action, p: number): RowAnswer => ({
      run,
      id: 'x',
      answers: [[action, p]],
    });
    // NOOP and ADD come to the same thing, and so does the same action at another probability.
    expect(unstableRows([a(1, 'NOOP', 0.9), a(2, 'ADD', 0.6)])).toEqual([]);
    expect(unstableRows([a(1, 'ADD', 0.9), a(2, 'SUPERSEDE', 0.6)])).toEqual(['x']);
    const runs = [a(1, 'REFINE', 0.5), a(2, 'SUPERSEDE', 0.5), a(3, 'SUPERSEDE', 0.6)];
    expect(usualOutcome(runs, 'x')).toBe('SUPERSEDE on memory 1');
  });
});

describe('may B replace A', () => {
  it('decisions.the-same-answers-pass', async () => {
    const a = await sideOf('a', oracle);
    expect(compare(a, a)).toContain('B may replace A by the rule');
  });

  it('decisions.a-failed-row-is-left-out-of-the-comparison', async () => {
    const a = await sideOf('a', oracle);
    const lost = rows.find((r) => r.kind === 'reconcile')!.id;
    const answers = a.answers.map((x) =>
      x.id === lost ? { run: 1, id: lost, error: 'timeout' } : x,
    );
    const b = { label: 'b', answers, lines: pairedLines('b', rows, answers) };
    const out = compare(a, b);
    expect(out).toContain('B may replace A by the rule');
    expect(out).toMatch(/true memory ended \| 276 \|/);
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

  it('decisions.drex-is-refused-until-it-has-a-client', () => {
    expect(() => deciderNamed('drex')).toThrow(/no client in this build/);
    expect(() => deciderNamed('toString')).toThrow(/not one of jev, drex/);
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
