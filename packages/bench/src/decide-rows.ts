import { createHash } from 'node:crypto';
import type { Memory, MemoryType, Observation, ReconcileAction } from '@oortmem/core';

/**
 * The labelled decision questions (`eval/decisions/rows.jsonl`): turns for the gate, facts beside
 * stored memories for reconcile, facts with no memory beside them. `gate-tuning.jsonl` and
 * `gate-test.jsonl` hold more turns, to choose a gate threshold and to judge it. The labelling rule
 * is `eval/decisions/LABELS.md`.
 */

/** The reconcile answers a row is labelled with; `UPDATE` is read as `REFINE`. */
export const ACTIONS = ['NOOP', 'REINFORCE', 'ADD', 'REFINE', 'SUPERSEDE', 'CORRECT'] as const;
export type Action = (typeof ACTIONS)[number];

export const actionOf = (a: ReconcileAction): Action => (a === 'UPDATE' ? 'REFINE' : a);

/** What `observe` does with each answer when the writer splits a turn into facts. */
export const EFFECT: Record<Action, 'add' | 'confirm' | 'rewrite' | 'end'> = {
  NOOP: 'add',
  ADD: 'add',
  REINFORCE: 'confirm',
  REFINE: 'rewrite',
  SUPERSEDE: 'end',
  CORRECT: 'end',
};

/** The answer takes the memory's text out of current recall: rewritten in place, or ended. */
export const replaces = (a: Action): boolean => EFFECT[a] === 'rewrite' || EFFECT[a] === 'end';

export interface GateRow {
  id: string;
  kind: 'gate';
  /** What sort of turn it is, in the two gate sets. The model is not told. */
  group?: string;
  lang: string;
  user: string;
  assistant: string;
  tools?: string[];
  expect: { store: boolean; type?: MemoryType; volatile?: boolean };
}

export interface LabelledMemory {
  text: string;
  type: MemoryType;
  validFrom: string;
  expect: Action;
  /** Other labels the rule allows, where the fact does not settle which. */
  accept?: Action[];
  /** The fact says everything the memory says, so overwriting the memory with it loses nothing. */
  same?: true;
}

export interface ReconcileRow {
  id: string;
  kind: 'reconcile';
  lang: string;
  group: string;
  fact: string;
  /**
   * 1 to 5, the nearest current ones as `observe` finds them (it adds those that replaced a nearer
   * ended one, up to 7 in all); at most one is confirmed, rewritten or ended by the fact.
   */
  memories: LabelledMemory[];
}

export interface NovelRow {
  id: string;
  kind: 'novel';
  lang: string;
  fact: string;
  expect: 'ADD' | 'NOOP';
}

export type DecisionRow = GateRow | ReconcileRow | NovelRow;

export const labelsOf = (m: LabelledMemory): Action[] => [m.expect, ...(m.accept ?? [])];

/** The one memory the fact confirms, rewrites or ends; -1 when it stands on its own. */
export const targetOf = (r: ReconcileRow): number =>
  r.memories.findIndex((m) => EFFECT[m.expect] !== 'add');

/** `observe` looks at no more than this many memories per fact. */
const MAX_MEMORIES = 5;

export function parseDecisionRows(text: string): DecisionRow[] {
  const seen = new Set<string>();
  return text.split('\n').flatMap((line, i) => {
    if (line.trim() === '') return [];
    const r = JSON.parse(line) as DecisionRow;
    const bad = (why: string): Error => new Error(`decision rows, line ${i + 1}: ${why}`);
    if (typeof r.id !== 'string' || seen.has(r.id)) throw bad(`id ${r.id} is missing or repeated`);
    seen.add(r.id);
    if (r.kind === 'reconcile') {
      if (r.memories.length < 1 || r.memories.length > MAX_MEMORIES)
        throw bad(`1 to ${MAX_MEMORIES} memories`);
      for (const m of r.memories) {
        const labels = labelsOf(m);
        if (!labels.every((a) => ACTIONS.includes(a))) throw bad(`unknown label in ${labels}`);
        if (m.same === true && m.expect !== 'REINFORCE') throw bad('`same` needs REINFORCE');
        // A memory either stays or goes. A label that allows both could not count as an error.
        if (new Set(labels.map(replaces)).size > 1) throw bad(`${labels} both keeps and replaces`);
      }
      if (r.memories.filter((m) => EFFECT[m.expect] !== 'add').length > 1)
        throw bad('more than one memory is confirmed, rewritten or ended');
    } else if (r.kind !== 'gate' && r.kind !== 'novel') {
      throw bad('unknown kind');
    }
    return [r];
  });
}

/** The turn time every row is asked at. */
export const AT = '2026-11-05T10:00:00Z';

export function observationOf(r: DecisionRow): Observation {
  return r.kind === 'gate'
    ? { userText: r.user, assistantText: r.assistant, toolSummaries: r.tools ?? [], at: AT }
    : { userText: r.fact, assistantText: '', toolSummaries: [], at: AT };
}

/** Ids shaped like stored ones: the model is sent them, so they must not say what a row is. */
export function memoriesOf(r: ReconcileRow): Memory[] {
  return r.memories.map(
    (m, i) =>
      ({
        id: `5b1f0c7e-3d24-4c86-9a51-6f0e2d7c8a0${i}`,
        text: m.text,
        stub: m.text,
        entities: [],
        type: m.type,
        validFrom: m.validFrom,
      }) as unknown as Memory,
  );
}

/**
 * A hash of what a model is asked, without the labels: saved answers stay valid when a label is
 * corrected, and are refused when a question changed.
 */
export function questionsHash(rows: readonly DecisionRow[]): string {
  const asked = rows.map((r) => [
    r.id,
    r.kind,
    observationOf(r),
    r.kind === 'reconcile' ? r.memories.map((m) => [m.text, m.type, m.validFrom]) : [],
  ]);
  return createHash('sha256').update(JSON.stringify(asked)).digest('hex').slice(0, 16);
}
