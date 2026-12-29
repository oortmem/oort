import { factInterval, type MemoryType } from '@oortmem/core';
import {
  ACTIONS,
  AT,
  EFFECT,
  labelsOf,
  replaces,
  targetOf,
  type Action,
  type DecisionRow,
  type LabelledMemory,
  type ReconcileRow,
} from './decide-rows.js';
import type { RowAnswer } from './decide-run.js';
import { signTest, type PairedLine } from './compare.js';

/** What `observe` ends up doing with a fact: one action, on one memory or on none. */
export interface Applied {
  action: Action;
  /** Index of the memory it acts on; -1 when the fact is stored on its own. */
  memory: number;
  /** What happens to that memory. */
  effect: (typeof EFFECT)[Action];
}

/**
 * The answer that takes effect: the most probable one that is not NOOP, else the fact is new
 * (`bestOf` and `noopMeansNew` in core's observe.ts). A rewrite takes on the end date the fact
 * states, so "ran on Node 20 until April" ends the memory. Tests run `observe` against this.
 */
export function applied(answers: readonly (readonly [Action, number])[], fact: string): Applied {
  let best = -1;
  answers.forEach(([action, p], i) => {
    if (action !== 'NOOP' && (best === -1 || p > (answers[best] as [Action, number])[1])) best = i;
  });
  const action = best === -1 ? 'ADD' : (answers[best] as [Action, number])[0];
  const effect = EFFECT[action];
  if (effect === 'add') return { action: 'ADD', memory: -1, effect };
  const ends = effect === 'rewrite' && endsBefore(fact, AT);
  return { action, memory: best, effect: ends ? 'end' : effect };
}

function endsBefore(fact: string, at: string): boolean {
  const { validTo } = factInterval(fact, new Date(at));
  return validTo !== undefined && Date.parse(validTo) <= Date.parse(at);
}

/**
 * When B may replace A (`eval/decisions/README.md`): with 95% confidence (one-sided), B is worse by
 * less than this share of rows on each. A row scores 1 on a check when it goes wrong.
 */
export const MARGINS = {
  wrongEnd: 0.03,
  lostMemory: 0.03,
  wrongRewrite: 0.03,
  missedRewrite: 0.1,
  lostFact: 0.03,
  wrongStore: 0.1,
} as const;
export type Check = keyof typeof MARGINS;
export const CHECKS = Object.keys(MARGINS) as Check[];

const stays = (m: LabelledMemory): boolean => !replaces(m.expect);
const one = (b: boolean): number => (b ? 1 : 0);

/** The checks a row can go wrong on. */
function checksOf(r: DecisionRow): Check[] {
  if (r.kind === 'gate') return ['wrongStore'];
  if (r.kind === 'novel') return [];
  const target = r.memories[targetOf(r)];
  const out: Check[] = [];
  if (r.memories.some(stays)) out.push('wrongEnd', 'lostMemory', 'wrongRewrite');
  if (target !== undefined && replaces(target.expect)) out.push('missedRewrite');
  if (!r.memories.some((m) => labelsOf(m).includes('REINFORCE'))) out.push('lostFact');
  return out;
}

/** The applied answer is one the labels allow, on the right memory. */
function isRight(r: ReconcileRow, a: Applied): boolean {
  if (a.memory === -1) return r.memories.every((m) => labelsOf(m).some((l) => EFFECT[l] === 'add'));
  return labelsOf(r.memories[a.memory] as LabelledMemory).includes(a.action);
}

export type Metrics = Record<string, number | null>;

/**
 * Core's `GATE_THRESHOLD`: a turn is stored when its probability is at least this, for a model whose
 * adapter names no threshold of its own.
 */
export const STORE_AT = 0.5;

/**
 * One row's share of every metric it counts in, 1 for a hit or an error. The checks, `falseStore`,
 * `missedStore` and the Brier scores are better when lower. A failed call is a wrong answer on every
 * check of the row, so that failing never scores better than answering.
 */
export function scoreRow(r: DecisionRow, a: RowAnswer, storeAt = STORE_AT): Metrics {
  const checks = (wrong: (c: Check) => boolean): Metrics =>
    Object.fromEntries(checksOf(r).map((c) => [c, one(wrong(c))]));
  if (a.error !== undefined) return checks(() => true);
  const cost: Metrics = { inputTokens: a.tokens ?? null, ms: a.ms ?? null };
  if (r.kind === 'gate') {
    const stored = (a.store as number) >= storeAt;
    const { store, type, volatile } = r.expect;
    const asked = volatile !== undefined && a.volatile !== undefined;
    return {
      ...checks(() => stored !== store),
      [store ? 'missedStore' : 'falseStore']: one(stored !== store),
      storeBrier: ((a.store as number) - one(store)) ** 2,
      ...(type !== undefined && { type: one(topType(a.types ?? {}) === type) }),
      ...(asked && {
        volatile: one((a.volatile as number) >= 0.5 === volatile),
        volatileBrier: ((a.volatile as number) - one(volatile)) ** 2,
      }),
      ...cost,
    };
  }
  const answers = a.answers as [Action, number][];
  if (r.kind === 'novel') {
    return { novel: one((answers[0] as [Action, number])[0] === r.expect), ...cost };
  }
  const did = applied(answers, r.fact);
  const hit = r.memories[did.memory];
  const overwritten = hit !== undefined && stays(hit) && replaces(did.action);
  const wrong: Record<Check, boolean> = {
    wrongEnd: overwritten && did.effect === 'end',
    lostMemory: overwritten && !(did.effect === 'rewrite' && hit.same === true),
    wrongRewrite: overwritten,
    missedRewrite: did.memory !== targetOf(r) || !replaces(did.action),
    lostFact: did.action === 'REINFORCE',
    wrongStore: false,
  };
  return {
    ...checks((c) => wrong[c]),
    outcome: one(isRight(r, did)),
    answerBrier: mean(
      answers.map(([x, p], i) => (p - one(isAllowed(r.memories[i] as LabelledMemory, x))) ** 2),
    ),
    ...cost,
  };
}

const topType = (types: Partial<Record<MemoryType, number>>): string | undefined =>
  Object.entries(types).reduce<[string, number] | undefined>(
    (b, [t, p]) => (b === undefined || (p ?? 0) > b[1] ? [t, p ?? 0] : b),
    undefined,
  )?.[0];

/** NOOP and ADD have the same effect, so either is right where the other is. */
const isAllowed = (m: LabelledMemory, a: Action): boolean =>
  labelsOf(m).some((l) => l === a || (EFFECT[l] === 'add' && EFFECT[a] === 'add'));

export const mean = (xs: readonly number[]): number =>
  xs.length === 0 ? NaN : xs.reduce((s, x) => s + x, 0) / xs.length;

/** Every row's metrics in every run it was asked in. */
export function scoreRuns(
  rows: readonly DecisionRow[],
  answers: readonly RowAnswer[],
  storeAt = STORE_AT,
): { row: DecisionRow; answer: RowAnswer; metrics: Metrics }[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return answers.map((answer) => {
    const row = byId.get(answer.id);
    if (row === undefined)
      throw new Error(`answers name row ${answer.id}, which is not in the rows`);
    return { row, answer, metrics: scoreRow(row, answer, storeAt) };
  });
}

/**
 * One line per row for `compareRuns`, each metric averaged over the runs that answered it:
 * repeating a run makes a row's value steadier, it does not add rows.
 */
export function pairedLines(
  label: string,
  rows: readonly DecisionRow[],
  answers: readonly RowAnswer[],
  storeAt = STORE_AT,
): PairedLine[] {
  const scored = new Map<string, Metrics[]>();
  for (const { row, metrics } of scoreRuns(rows, answers, storeAt))
    scored.set(row.id, [...(scored.get(row.id) ?? []), metrics]);
  return rows.map((row) => {
    const runs = scored.get(row.id) ?? [];
    const names = [...new Set(runs.flatMap((m) => Object.keys(m)))];
    const metrics: Metrics = {};
    for (const n of names) {
      const xs = runs.flatMap((m) => m[n] ?? []);
      metrics[n] = xs.length === 0 ? null : mean(xs);
    }
    return {
      run: label,
      level: row.kind,
      id: row.id,
      group: row.kind === 'reconcile' ? row.group : row.kind,
      question: row.kind === 'gate' ? row.user : row.fact,
      metrics,
    };
  });
}

export interface Bin {
  from: number;
  to: number;
  n: number;
  /** Mean probability given, and the share that was right. */
  said: number;
  right: number;
}

/** Probabilities against outcomes, in bins `[edge, next)`; the last bin includes its end. */
export function reliability(
  points: readonly { p: number; ok: boolean }[],
  edges: readonly number[],
): Bin[] {
  return edges.slice(0, -1).map((from, i) => {
    const to = edges[i + 1] as number;
    const last = i === edges.length - 2;
    const at = points.filter(({ p }) => p >= from && (p < to || (last && p <= to)));
    return {
      from,
      to,
      n: at.length,
      said: mean(at.map((x) => x.p)),
      right: mean(at.map((x) => one(x.ok))),
    };
  });
}

/** The points behind each reliability table, pooled over the runs. */
export function calibrationPoints(rows: readonly DecisionRow[], answers: readonly RowAnswer[]) {
  const store: { p: number; ok: boolean }[] = [];
  const answer: { p: number; ok: boolean }[] = [];
  const replacing: { p: number; ok: boolean }[] = [];
  for (const { row, answer: a } of scoreRuns(rows, answers)) {
    if (a.error !== undefined) continue;
    if (row.kind === 'gate') store.push({ p: a.store as number, ok: row.expect.store });
    if (row.kind !== 'reconcile') continue;
    (a.answers as [Action, number][]).forEach(([x, p], i) => {
      const point = { p, ok: isAllowed(row.memories[i] as LabelledMemory, x) };
      answer.push(point);
      if (replaces(x)) replacing.push(point);
    });
  }
  return { store, answer, replacing };
}

/** Per memory: the label against the answer, counted over the runs. */
export function confusion(
  rows: readonly DecisionRow[],
  answers: readonly RowAnswer[],
): Record<Action, Record<Action, number>> {
  const zero = (): Record<Action, number> =>
    Object.fromEntries(ACTIONS.map((a) => [a, 0])) as Record<Action, number>;
  const out = Object.fromEntries(ACTIONS.map((a) => [a, zero()])) as Record<
    Action,
    Record<Action, number>
  >;
  for (const { row, answer: a } of scoreRuns(rows, answers)) {
    if (row.kind !== 'reconcile' || a.answers === undefined) continue;
    row.memories.forEach((m, i) => {
      const got = (a.answers as [Action, number][])[i]?.[0] as Action;
      // An accepted second label counts as the first: the fact does not say which it is.
      out[m.expect][m.accept?.includes(got) === true ? m.expect : got]++;
    });
  }
  return out;
}

/** Wilson score interval of k in n. */
export function wilson(k: number, n: number, z: number): [number, number] {
  const p = k / n;
  const mid = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const d = 1 + (z * z) / n;
  return [Math.max(0, (mid - half) / d), Math.min(1, (mid + half) / d)];
}

/** How two models split on the same rows, for a metric that is 1 when a row goes wrong. */
export interface Split {
  n: number;
  both: number;
  onlyA: number;
  onlyB: number;
}

/**
 * Newcombe's interval (1998, method 10) for the paired difference B - A. Unlike the bootstrap it
 * keeps a width when the two never differ, which is the case a safety bound is for.
 */
export function pairedInterval(s: Split, z: number): [number, number] {
  const { n, both: e, onlyA: f, onlyB: g } = s;
  const h = n - e - f - g;
  const pa = (e + f) / n;
  const pb = (e + g) / n;
  const [la, ua] = wilson(e + f, n, z);
  const [lb, ub] = wilson(e + g, n, z);
  const margins = (e + f) * (g + h) * (e + g) * (f + h);
  const cross = e * h - f * g;
  const phi =
    margins === 0 ? 0 : (cross > 0 ? Math.max(cross - n / 2, 0) : cross) / Math.sqrt(margins);
  const d = pb - pa;
  const lo = Math.sqrt((pb - lb) ** 2 - 2 * phi * (pb - lb) * (ua - pa) + (ua - pa) ** 2);
  const hi = Math.sqrt((ub - pb) ** 2 - 2 * phi * (ub - pb) * (pa - la) + (pa - la) ** 2);
  return [d - lo, d + hi];
}

/** Rows wrong in at least half of a side's runs, paired. */
export function splitOn(metric: string, a: readonly PairedLine[], b: readonly PairedLine[]): Split {
  const other = new Map(b.map((l) => [l.id, l.metrics[metric]]));
  const s: Split = { n: 0, both: 0, onlyA: 0, onlyB: 0 };
  for (const l of a) {
    const x = l.metrics[metric];
    const y = other.get(l.id);
    if (typeof x !== 'number' || typeof y !== 'number') continue;
    s.n++;
    if (x >= 0.5 && y >= 0.5) s.both++;
    else if (x >= 0.5) s.onlyA++;
    else if (y >= 0.5) s.onlyB++;
  }
  return s;
}

/**
 * What a paired comparison on `n` rows can see: the smallest one-way difference whose sign test
 * falls below 0.05, and the smallest true rate of one-way errors it finds 4 times in 5.
 */
export function detectable(n: number): { rows: number; gap: number; gapAt80: number } {
  let rows = 1;
  while (signTest(Array(rows).fill(1)).p >= 0.05) rows++;
  let rate = rows / n;
  while (rate < 1 && atLeast(rows, n, rate) < 0.8) rate += 0.0005;
  return { rows, gap: rows / n, gapAt80: Math.min(rate, 1) };
}

/** P(X >= k) for X binomial(n, p). */
function atLeast(k: number, n: number, p: number): number {
  let term = (1 - p) ** n;
  let below = 0;
  for (let i = 0; i < k; i++) {
    below += term;
    term *= ((n - i) / (i + 1)) * (p / (1 - p));
  }
  return 1 - below;
}
