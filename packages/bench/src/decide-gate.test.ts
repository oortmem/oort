import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DecisionController } from '@oortmem/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chooseThreshold,
  gateStretches,
  parseGate,
  renderGate,
  renderGateCompare,
  renderThresholds,
  splitGate,
  SPLIT_SEED,
  type GateFile,
} from './decide-gate.js';
import { decisionsMain } from './decide-main.js';
import { DECIDERS } from './deciders.js';
import { parseDecisionRows, questionsHash, type GateRow } from './decide-rows.js';
import {
  askRows,
  instructionsHash,
  parseSaved,
  toSaved,
  type RowAnswer,
  type RunInfo,
  type Saved,
  type SavedHeader,
} from './decide-run.js';
import { scoreRow } from './decide-score.js';

const textOf = (set: string) =>
  fs.readFileSync(
    fileURLToPath(new URL(`../eval/decisions/${set}.jsonl`, import.meta.url)),
    'utf8',
  );
const read = (set: string) => parseDecisionRows(textOf(set));
const sha256 = (text: string) =>
  createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

const row = (id: string, store: boolean, over: Partial<GateRow> = {}): GateRow => ({
  id,
  kind: 'gate',
  group: store ? 'fact' : 'chat',
  lang: 'en',
  user: `user ${id}`,
  assistant: `assistant ${id}`,
  expect: { store },
  ...over,
});
/** Rows and one run of answers from `[id, should it be stored, probability given]`. */
const asked = (xs: [string, boolean, number][]): [GateRow[], RowAnswer[]] => [
  xs.map(([id, store]) => row(id, store)),
  xs.map(([id, , p]) => ({ run: 1, id, store: p })),
];

const saved = (
  rows: readonly GateRow[],
  answers: RowAnswer[],
  over: Partial<SavedHeader> = {},
  hour = '10',
): Saved => {
  const runs = [...new Set(answers.map((a) => a.run))];
  const info = { wallMs: 1000, load: [1, 1] as [number, number], calls: rows.length };
  const header: SavedHeader = {
    format: 1,
    decider: 'jev',
    requested: 'jev-latest',
    models: ['m-1'],
    client: { adapter: 'a', sdk: 's', settings: 'x' },
    node: 'v24',
    date: '2026-12-29',
    concurrency: 1,
    questions: questionsHash(rows),
    instructions: 'w',
    runs: runs.map((run) => ({
      ...info,
      run,
      startedAt: `2026-12-29T${hour}:0${run}:00.000Z`,
      attempts: 1,
      failedAttempts: {},
      wireBytes: 1,
      models: ['m-1'],
    })),
    ...over,
  };
  return { header, answers };
};
/** The same answers in each of `runs` runs. */
const repeated = (answers: readonly RowAnswer[], runs = 3): RowAnswer[] =>
  Array.from({ length: runs }, (_, i) => answers.map((a) => ({ ...a, run: i + 1 }))).flat();
const fileOf = (
  rows: readonly GateRow[],
  answers: readonly RowAnswer[],
  over?: Partial<SavedHeader>,
  hour?: string,
): GateFile => parseGate(toSaved(saved(rows, repeated(answers), over, hour)), 'f', rows);

describe('asking the gate', () => {
  it('gate.the-raw-probability-is-saved', async () => {
    const c = {
      gate: async () => ({ shouldStore: 0.3719, salience: 0.5, types: {}, decisions: [] }),
    } as unknown as DecisionController;
    const rows = [row('a', true)];
    const { answers } = await askRows(c, rows, { run: 1, concurrency: 1, load: () => 0 });
    const back = parseSaved(toSaved(saved(rows, answers)), 'f', rows);
    expect(back.answers[0]!.store).toBe(0.3719);
  });

  it('gate.stored-from-the-threshold-up-and-at-one-half-unless-told', () => {
    const [[r], [a]] = asked([['a', true, 0.4]]) as [[GateRow], [RowAnswer]];
    const wrong = (at?: number) => scoreRow(r, a, at)['wrongStore'];
    expect([wrong(), wrong(0.5), wrong(0.4), wrong(0.41)]).toEqual([1, 1, 0, 1]);
  });
});

describe('choosing a threshold', () => {
  it('gate.neighbouring-thresholds-with-the-same-errors-are-one-stretch', () => {
    const [rows, answers] = asked([
      ['a', true, 0.9],
      ['b', true, 0.3],
      ['c', false, 0.6],
      ['d', false, 0.1],
    ]);
    expect(gateStretches(rows, answers)).toEqual([
      { from: 1, to: 10, missed: 0, needless: 2, cost: 2 },
      { from: 11, to: 30, missed: 0, needless: 1, cost: 1 },
      { from: 31, to: 60, missed: 1, needless: 1, cost: 4 },
      { from: 61, to: 90, missed: 1, needless: 0, cost: 3 },
      { from: 91, to: 99, missed: 2, needless: 0, cost: 6 },
    ]);
  });

  it('gate.the-middle-of-the-cheapest-stretch', () => {
    const s = (from: number, to: number, cost: number) => ({
      from,
      to,
      missed: 0,
      needless: cost,
      cost,
    });
    expect(chooseThreshold([s(1, 10, 2), s(11, 30, 1), s(31, 99, 4)])).toBe(0.2);
    // Of equally cheap ones the widest, then the lowest.
    expect(chooseThreshold([s(1, 5, 1), s(6, 40, 2), s(41, 60, 1), s(61, 99, 3)])).toBe(0.5);
    expect(chooseThreshold([s(1, 10, 1), s(11, 89, 2), s(90, 99, 1)])).toBe(0.05);
  });

  it('gate.a-row-is-wrong-when-half-its-runs-are-and-a-failed-call-always-is', () => {
    const rows = [row('a', true), row('b', false)];
    const run = (n: number, store: number): RowAnswer[] => [
      { run: n, id: 'a', store },
      { run: n, id: 'b', error: 'timeout' },
    ];
    const answers = [...run(1, 0.2), ...run(2, 0.6), ...run(3, 0.7)];
    expect(gateStretches(rows, answers)).toEqual([
      { from: 1, to: 60, missed: 0, needless: 1, cost: 1 },
      { from: 61, to: 99, missed: 1, needless: 1, cost: 4 },
    ]);
  });

  it('gate.the-report-names-the-threshold-and-every-stretch', () => {
    const [rows, answers] = asked([
      ['a', true, 0.9],
      ['b', false, 0.1],
    ]);
    const out = renderThresholds(fileOf(rows, answers), rows);
    expect(out).toContain('Threshold: 0.50');
    expect(out).toContain('instructions w');
    expect(out).toMatch(/\| 0\.01 to 0\.10 \| 0 \| 1 \| 1 \|/);
    expect(out).toMatch(/\| 0\.11 to 0\.90 \| 0 \| 0 \| 0 \|/);
    expect(out).toMatch(/\| 0\.91 to 0\.99 \| 1 \| 0 \| 3 \|/);
  });

  it('gate.the-report-names-the-file-as-shasum-does', () => {
    const [rows, answers] = asked([['å', true, 0.9]]);
    const text = toSaved(saved(rows, repeated(answers)));
    expect(renderThresholds(parseGate(text, 'f', rows), rows)).toContain(`sha256 ${sha256(text)}`);
  });

  it('gate.any-number-of-runs-but-three-is-refused', () => {
    const [rows, answers] = asked([['a', true, 0.9]]);
    const text = (runs: number) => toSaved(saved(rows, repeated(answers, runs)));
    for (const runs of [1, 2, 4])
      expect(() => parseGate(text(runs), 'f', rows)).toThrow(/^f: holds runs 1/);
    expect(parseGate(text(3), 'f', rows).saved.header.runs).toHaveLength(3);
  });

  it('gate.a-file-that-run-would-not-have-saved-is-refused', () => {
    const [rows, answers] = asked([['a', true, 0.9]]);
    const edited = (edit: (s: Saved) => void) => () => {
      const s = saved(rows, repeated(answers));
      edit(s);
      return parseGate(toSaved(s), 'f', rows);
    };
    expect(edited(() => {})).not.toThrow();
    // One run under three headers, and a fourth header for a run that is there.
    const once = edited((s) => {
      s.header.runs = [1, 2, 3].map(() => s.header.runs[0]!);
      s.answers.splice(1);
    });
    expect(once).toThrow('f: holds runs 1, 1, 1');
    expect(edited((s) => s.header.runs.push(s.header.runs[2]!))).toThrow(
      'f: holds runs 1, 2, 3, 3',
    );
    expect(edited((s) => (s.answers[0] = { run: 1, id: 'a', error: 'timeout' }))).toThrow(
      'f: 1 of 3 calls failed (timeout)',
    );
    expect(edited((s) => s.header.models.push('m-2'))).toThrow('f: expected one model to answer');
    expect(edited((s) => delete (s.header.runs[1] as Partial<RunInfo>).startedAt)).toThrow(
      'f: does not say when its runs were',
    );
  });

  it('gate.answers-to-the-test-set-cannot-choose-a-threshold', () => {
    const test = read('gate-test') as GateRow[];
    const file = toSaved(
      saved(
        test,
        test.map((r) => ({ run: 1, id: r.id, store: 1 })),
      ),
    );
    expect(parseSaved(file, 'f', test).answers).toHaveLength(test.length);
    expect(() => parseSaved(file, 'f', read('gate-tuning'))).toThrow(/asked other questions/);
  });
});

describe('the verdict on the test set', () => {
  const rows = Array.from({ length: 300 }, (_, i) => row(`x${i}`, i % 2 === 0));
  /** Right everywhere, but for `missed` and `needless` rows of each label, from the `from`th on. */
  const side = (
    missed: number,
    needless: number,
    { at = 0.5, from = 0, ...over }: { at?: number; from?: number } & Partial<SavedHeader> = {},
  ): GateFile => {
    const wrong = new Set([
      ...rows.filter((r) => r.expect.store).slice(from, from + missed),
      ...rows.filter((r) => !r.expect.store).slice(from, from + needless),
    ]);
    const answers = rows.map((r) => ({
      run: 1,
      id: r.id,
      store: r.expect.store !== wrong.has(r) ? at : at - 0.01,
    }));
    return fileOf(rows, answers, over);
  };
  const tuning = [row('t0', true), row('t1', false)];
  /** A tuning file whose cheapest stretch has `at` in the middle. */
  const tunedAt = (at: number, over?: Partial<SavedHeader>, hour = '09'): GateFile =>
    fileOf(
      tuning,
      [
        { run: 1, id: 't0', store: at + 0.1 },
        { run: 1, id: 't1', store: at - 0.11 },
      ],
      over,
      hour,
    );
  const verdict = (a: GateFile, b: GateFile, tunedOn = tunedAt(0.5)) =>
    renderGateCompare(a, b, tunedOn, { tuning, test: rows });

  it('gate.scored-at-the-threshold-by-label-kind-and-language', () => {
    const { saved: s } = side(3, 1, { at: 0.3 });
    const out = renderGate(s, rows, 0.3);
    expect(out).toContain('stores a turn at 0.3 and above');
    expect(out).toContain('No verdict');
    expect(out).toMatch(/skipped a turn worth storing \| 150 \| 3 \| 2\.0% \|/);
    expect(out).toMatch(/stored a turn not worth it \| 150 \| 1 \| 0\.7% \|/);
    expect(out).toMatch(/\| fact \| store \| 150 \| 3 \|/);
    expect(out).toMatch(/\| chat \| skip \| 150 \| 1 \|/);
    expect(out).toMatch(/\| en \| 300 \| 3 \| 1 \|/);
    // At one half the same answers skip every turn.
    expect(renderGate(s, rows, 0.5)).toMatch(/worth storing \| 150 \| 150 \|/);
  });

  it('gate.a-is-read-at-one-half-and-b-at-what-its-tuning-file-gives', () => {
    const tunedOn = tunedAt(0.2);
    const out = verdict(side(2, 2), side(2, 2, { at: 0.2 }), tunedOn);
    expect(out).toContain('B may replace A as the gate');
    expect(out).toMatch(/A: .* at 0\.5\n/);
    expect(out).toMatch(/B: .* at 0\.2\n/);
    // The same answers, read where another tuning file puts the threshold.
    expect(verdict(side(2, 2), side(2, 2, { at: 0.2 }))).toContain('B may not replace A');
  });

  it('gate.the-verdict-names-the-model-the-time-and-the-hash-of-each-file', () => {
    const [a, b] = [side(2, 2), side(2, 2, { models: ['m-2'] })];
    const tunedOn = tunedAt(0.5, { models: ['m-2'] });
    const out = verdict(a, b, tunedOn);
    for (const line of [
      `A's answers: m-1, from 2026-12-29T10:01:00.000Z, sha256 ${a.sha256}`,
      `B's answers: m-2, from 2026-12-29T10:01:00.000Z, sha256 ${b.sha256}`,
      `B's tuning file: m-2, from 2026-12-29T09:01:00.000Z, sha256 ${tunedOn.sha256}`,
    ])
      expect(out.split('\n')).toContain(line);
  });

  it('gate.a-is-asked-as-production-asks', () => {
    const fixed = side(0, 0, { requested: 'jev-1.16.0' });
    expect(() => verdict(fixed, side(0, 0))).toThrow(/A was asked as jev-1\.16\.0.*jev-latest/);
    // B may name a fixed model.
    expect(verdict(side(0, 0), fixed)).toContain('B may replace A');
  });

  it('gate.the-test-set-is-asked-after-the-tuning-run-has-ended', () => {
    // Both began at 10:01, and the tuning run ended at 10:03.
    expect(() => verdict(side(0, 0), side(0, 0), tunedAt(0.5, {}, '10'))).toThrow(
      /test set from 2026-12-29T10:01:00\.000Z.*tuning set until 2026-12-29T10:03:01\.000Z/,
    );
  });

  it('gate.a-tuning-file-of-another-model-or-wording-is-refused', () => {
    const [a, b] = [side(0, 0), side(0, 0, { models: ['m-2'], instructions: 'v' })];
    const same = { models: ['m-2'], instructions: 'v' };
    expect(verdict(a, b, tunedAt(0.5, same))).toContain('B may replace A');
    for (const [over, what] of [
      [{ ...same, models: ['m-1'] }, /model: m-1 .* m-2/],
      [{ ...same, instructions: 'w' }, /instructions: w .* v/],
      [{ ...same, decider: 'drex' }, /decider: drex .* jev/],
    ] as const)
      expect(() => verdict(a, b, tunedAt(0.5, { ...over, models: [...over.models] }))).toThrow(
        what,
      );
  });

  it('gate.five-points-of-missed-turns-and-ten-of-needless-ones', () => {
    const a = side(5, 5);
    expect(verdict(a, side(8, 13))).toContain('B may replace A as the gate');
    expect(verdict(a, side(9, 5))).not.toContain('B may replace A as the gate, by');
    expect(verdict(a, side(5, 14))).not.toContain('B may replace A as the gate, by');
    const worse = verdict(a, side(17, 13));
    expect(worse).toContain('B may not replace A');
    expect(worse).toMatch(/skipped a turn worth storing \|.*\| fail: B is worse \|/);
    expect(worse).toMatch(/stored a turn not worth it \|.*\| pass \|/);
  });

  it('gate.storing-everything-does-not-pay-for-missing-nothing', () => {
    expect(verdict(side(9, 5), side(0, 150))).toContain('B may not replace A');
  });

  it('gate.as-many-misses-on-other-turns-is-not-shown', () => {
    const b = side(12, 5, { from: 12 });
    expect(verdict(side(12, 5), b)).toContain('Not shown that B may replace A');
  });

  it('gate.a-baseline-with-a-failed-call-is-refused', () => {
    const failed = side(0, 0);
    failed.saved.answers[0] = { run: 1, id: 'x0', error: 'timeout' };
    expect(() => verdict(failed, side(0, 0))).toThrow(/1 failed call.*run it again/);
    expect(verdict(side(0, 0), failed)).toContain('A 0, B 1');
  });
});

describe('the commands', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // Refused before a file is read, a key is looked up or anything is sent.
  it('gate.a-verdict-takes-no-threshold-by-hand', async () => {
    const gate = (...args: string[]) => decisionsMain(['gate', ...args]);
    await expect(gate('a', 'b', '--at', '0.4')).rejects.toThrow(/--tuned-on/);
    await expect(gate('a', 'b', '--tuned-on', 't', '--at', '0.4')).rejects.toThrow(/--at/);
    await expect(gate('a', '--tuned-on', 't')).rejects.toThrow(/--at/);
    await expect(gate('a', '--at', '1')).rejects.toThrow(/between 0 and 1/);
  });

  it('gate.the-gate-sets-are-asked-three-times', async () => {
    const run = ['run', '--set', 'gate-test', '--out', 'x', '--runs', '2'];
    await expect(decisionsMain(run)).rejects.toThrow(/--runs 3/);
  });

  it('gate.saved-answers-are-never-replaced', async () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oort-gate-')), 'b.jsonl');
    let calls = 0;
    vi.stubEnv('NACE_API_KEY', 'k');
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (++calls === 1) fs.writeFileSync(out, 'saved by another run');
      const { questions } = JSON.parse(String(init.body)) as { questions: Record<string, Q> };
      type Q = { type: string };
      const answer = ({ type }: Q) =>
        type === 'score'
          ? { type, score: 1, probabilities: { 0: 0, 1: 1, 2: 0, 3: 0 } }
          : { type, probability: 0.5, value: 0.5, noul: 0.5, confidence: 1 };
      const answers = Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, answer(q)]));
      return Response.json({ model: 'm-1', answers });
    });
    const run = () =>
      decisionsMain(['run', '--decider', 'drex', '--set', 'gate-tuning', '--out', out]);
    // The file appears after the check, while the set is being asked.
    await expect(run()).rejects.toThrow(/EEXIST/);
    const asked = calls;
    expect(asked).toBeGreaterThan(1);
    await expect(run()).rejects.toThrow(/already exists/);
    expect(calls).toBe(asked);
    expect(fs.readFileSync(out, 'utf8')).toBe('saved by another run');
  });

  it('gate.no-command-writes-the-sets', async () => {
    await expect(decisionsMain(['split', 'pool.jsonl'])).rejects.toThrow(/^usage/);
  });
});

describe('the split', () => {
  const pool = Array.from({ length: 90 }, (_, i) =>
    row(`p${i}`, i % 2 === 0, { lang: i % 3 === 0 ? 'sv' : 'en' }),
  );
  const ids = (xs: readonly GateRow[]) => xs.map((r) => r.id);

  it('gate.a-third-of-every-stratum-tunes-whatever-order-the-pool-is-in', () => {
    const { tuning, test } = splitGate(pool, 's');
    expect(ids([...tuning, ...test]).sort()).toEqual(ids(pool).sort());
    for (const store of [true, false])
      for (const lang of ['en', 'sv']) {
        const of = (xs: GateRow[]) =>
          xs.filter((r) => r.expect.store === store && r.lang === lang).length;
        expect([of(tuning) * 2, store, lang]).toEqual([of(test), store, lang]);
      }
    expect(splitGate([...test, ...tuning], 's')).toEqual({ tuning, test });
    expect(ids(splitGate(pool, 't').tuning)).not.toEqual(ids(tuning));
  });
});

describe('the gate rows', () => {
  const sets = { tuning: read('gate-tuning') as GateRow[], test: read('gate-test') as GateRow[] };
  const all = [...sets.tuning, ...sets.test];
  const old = read('rows');

  it('gate.the-questions-of-the-first-set-are-unchanged', () => {
    // Saved answers to rows.jsonl are refused when this moves.
    expect(questionsHash(old)).toBe('f040fb56d2df1bf3');
  });

  it('gate.both-files-are-frozen', () => {
    // A verdict is only worth something when nobody could change a label after seeing answers. A
    // label that breaks LABELS.md is listed in the README, and the file stays. Never update these.
    expect({ tuning: sha256(textOf('gate-tuning')), test: sha256(textOf('gate-test')) }).toEqual({
      tuning: '40a904835e1286052e7cea3463ed052c9e7a813118c66aa8a0915691f8070107',
      test: '579dd52c460db860089a6c338e8258bb14889a28fa06535890b5df31a9829b86',
    });
  });

  it('gate.both-files-are-the-split-of-their-union', () => {
    expect(splitGate(all, SPLIT_SEED)).toEqual(sets);
  });

  it('gate.both-sets-are-asked-in-the-same-words', async () => {
    // Else the verdict would refuse every tuning file.
    for (const decider of Object.values(DECIDERS)) {
      const hash = (rows: GateRow[]) =>
        instructionsHash(
          (offline) => decider.open({ apiKey: 'k', model: decider.defaultModel, fetch: offline }),
          rows,
        );
      expect(await hash(sets.tuning), decider.vendor).toBe(await hash(sets.test));
    }
  });

  it('gate.both-sets-have-the-same-mix', () => {
    const groups = [...new Set(all.map((r) => r.group))];
    expect(groups.length).toBeGreaterThanOrEqual(16);
    expect(all.every((r) => r.kind === 'gate' && r.group !== undefined)).toBe(true);
    expect(new Set([...all, ...old].map((r) => r.id)).size).toBe(all.length + old.length);
    for (const set of [sets.tuning, sets.test]) {
      const share = (of: (r: GateRow) => boolean) => set.filter(of).length / set.length;
      expect(share((r) => r.expect.store)).toBeGreaterThan(0.45);
      expect(share((r) => r.expect.store)).toBeLessThan(0.55);
      expect(share((r) => r.lang !== 'en')).toBeGreaterThanOrEqual(0.25);
      for (const lang of ['sv', 'de', 'es', 'ja'])
        for (const store of [true, false])
          expect(share((r) => r.lang === lang && r.expect.store === store)).toBeGreaterThan(0);
    }
    for (const g of groups) {
      const n = all.filter((r) => r.group === g).length;
      const tuning = sets.tuning.filter((r) => r.group === g).length;
      expect(Math.abs(tuning - n / 3), g).toBeLessThanOrEqual(1.5);
    }
  });

  it('gate.no-turn-is-nearly-another', () => {
    // Runs of four characters: words would not do, Japanese and Chinese have no spaces.
    const grams = (s: string): Set<string> => {
      const t = s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
      return new Set(
        Array.from({ length: Math.max(1, t.length - 3) }, (_, i) => t.slice(i, i + 4)),
      );
    };
    const texts = (r: (typeof old)[number]) =>
      r.kind === 'gate' ? [r.user, `${r.user} ${r.assistant}`] : [r.fact, r.fact];
    const cut = (r: (typeof old)[number]) => ({ id: r.id, grams: texts(r).map(grams) });
    const overlap = (a: Set<string>, b: Set<string>): number => {
      let both = 0;
      for (const x of a) if (b.has(x)) both++;
      return both / (a.size + b.size - both);
    };
    const [ours, theirs] = [all.map(cut), old.map(cut)];
    const near: string[] = [];
    ours.forEach((a, i) => {
      for (const b of [...ours.slice(i + 1), ...theirs])
        for (const k of [0, 1])
          if (overlap(a.grams[k]!, b.grams[k]!) > 0.3) near.push(`${a.id} and ${b.id}`);
    });
    expect(near).toEqual([]);
  });
});
