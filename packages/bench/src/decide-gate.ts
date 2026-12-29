import { createHash } from 'node:crypto';
import type { PairedLine } from './compare.js';
import {
  compareHead,
  judge,
  judgedTable,
  LABEL,
  pct,
  table,
  verdictOn,
  Z95,
  type Side,
} from './decide-report.js';
import type { GateRow } from './decide-rows.js';
import { parseSaved, voidReason, type RowAnswer, type Saved } from './decide-run.js';
import { pairedLines, splitOn, STORE_AT, wilson } from './decide-score.js';
import { deciderNamed } from './deciders.js';

/**
 * The gate at a threshold of its own: choosing it on `gate-tuning.jsonl`, and the verdict on
 * `gate-test.jsonl`. The rule is "Choosing a gate threshold" in `eval/decisions/README.md`.
 */

/** Every saved file of this rule holds this many runs, so a row is wrong when two of them are. */
export const GATE_RUNS = 3;

/** A skipped turn is lost and a needless one is noise, so one skipped counts as this many. */
const MISSED_COST = 3;

/** B is worse by less than this share of the turns with each label. */
const GATE_CHECKS = [
  { name: LABEL['missedStore'] as string, store: true, margin: 0.05 },
  { name: LABEL['falseStore'] as string, store: false, margin: 0.1 },
];

/** Saved answers to one of the two sets. */
export interface GateFile {
  saved: Saved;
  /** Of the file, as `shasum -a 256` prints it. */
  sha256: string;
}

/** When the first run of a file started and the last one ended, in ms; NaN when it does not say. */
const spanOf = ({ header: { runs } }: Saved): [from: number, to: number] => {
  const from = runs.map((r) => Date.parse(r.startedAt));
  return [Math.min(...from), Math.max(...runs.map((r, i) => (from[i] as number) + r.wallMs))];
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** Refuses what `run` would not have saved, so that a file edited by hand does not count either. */
export function parseGate(text: string, where: string, rows: readonly GateRow[]): GateFile {
  const saved = parseSaved(text, where, rows);
  const runs = saved.header.runs.map((r) => r.run);
  const why =
    runs.length === GATE_RUNS && runs.every((run, i) => run === i + 1)
      ? (voidReason(saved) ??
        (spanOf(saved).some(Number.isNaN) ? 'does not say when its runs were' : undefined))
      : `holds runs ${runs.join(', ')}; a gate threshold is chosen and judged on runs 1 to ${GATE_RUNS}`;
  if (why !== undefined) throw new Error(`${where}: ${why}`);
  return { saved, sha256: createHash('sha256').update(text).digest('hex') };
}

/** Wrong in at least half of its runs, as `splitOn` counts it. */
const isWrong = (l: PairedLine): boolean => (l.metrics['wrongStore'] as number) >= 0.5;

/** The lines of the rows `keep` picks, which are in the order of the rows. */
const linesOf = (
  rows: readonly GateRow[],
  lines: readonly PairedLine[],
  keep: (r: GateRow) => boolean,
): PairedLine[] => lines.filter((_, i) => keep(rows[i] as GateRow));

/** Neighbouring thresholds, in hundredths, at which the same number of turns goes wrong. */
export interface Stretch {
  from: number;
  to: number;
  /** Turns worth storing that are skipped, and turns stored that are not worth it. */
  missed: number;
  needless: number;
  cost: number;
}

export function gateStretches(rows: readonly GateRow[], answers: readonly RowAnswer[]): Stretch[] {
  const out: Stretch[] = [];
  for (let at = 1; at <= 99; at++) {
    const lines = pairedLines('', rows, answers, at / 100);
    const wrong = (store: boolean): number =>
      linesOf(rows, lines, (r) => r.expect.store === store).filter(isWrong).length;
    const [missed, needless] = [wrong(true), wrong(false)];
    const last = out.at(-1);
    if (last?.missed === missed && last.needless === needless) last.to = at;
    else out.push({ from: at, to: at, missed, needless, cost: MISSED_COST * missed + needless });
  }
  return out;
}

const cheapest = (all: readonly Stretch[]): Stretch =>
  all.reduce((best, s) =>
    s.cost < best.cost || (s.cost === best.cost && s.to - s.from > best.to - best.from) ? s : best,
  );

/** The middle of the cheapest stretch; of equally cheap ones the widest, then the lowest. */
export function chooseThreshold(all: readonly Stretch[]): number {
  const { from, to } = cheapest(all);
  return Math.floor((from + to) / 2) / 100;
}

const failures = (s: Saved): number => s.answers.filter((a) => a.error !== undefined).length;

const about = (s: Saved, rows: readonly GateRow[]): string =>
  `${s.header.decider}: answered by ${s.header.models.join(', ')}, ${s.header.date}, instructions ${s.header.instructions}. ` +
  `Runs: ${s.header.runs.length}, of ${rows.length} rows. Failed calls: ${failures(s)} (scored as wrong answers).`;

export function renderThresholds({ saved, sha256 }: GateFile, rows: readonly GateRow[]): string {
  const all = gateStretches(rows, saved.answers);
  const { from, to } = cheapest(all);
  const at = (hundredths: number): string => (hundredths / 100).toFixed(2);
  return [
    about(saved, rows),
    '',
    `Threshold: ${chooseThreshold(all).toFixed(2)}, the middle of ${at(from)} to ${at(to)}, where the errors cost least.`,
    `A skipped turn counts as ${MISSED_COST} needless ones.`,
    `This file: sha256 ${sha256}`,
    'Commit the threshold and the hash before this model is asked the test set.',
    '',
    table(
      ['Thresholds', 'Skipped, worth storing', 'Stored, not worth it', 'Cost'],
      all.map((x) => [
        `${at(x.from)} to ${at(x.to)}`,
        String(x.missed),
        String(x.needless),
        String(x.cost),
      ]),
    ),
  ].join('\n');
}

const label = (r: GateRow): string => (r.expect.store ? 'store' : 'skip');

/** One saved file on the test set, read at any threshold: to look at, not to decide by. */
export function renderGate(s: Saved, rows: readonly GateRow[], at: number): string {
  const lines = pairedLines(s.header.decider, rows, s.answers, at);
  const tally = (keep: (r: GateRow) => boolean): [rows: number, wrong: number] => {
    const xs = linesOf(rows, lines, keep);
    return [xs.length, xs.filter(isWrong).length];
  };
  const kinds = [...new Set(rows.map((r) => `${label(r)} ${r.group}`))].sort();
  const langs = [...new Set(rows.map((r) => r.lang))].sort();
  return [
    about(s, rows),
    `No verdict: this only shows what goes wrong when it stores a turn at ${at} and above.`,
    '',
    table(
      ['Error', 'Rows', 'Wrong', 'Rate', '95% interval'],
      GATE_CHECKS.map(({ name, store }) => {
        const [n, wrong] = tally((r) => r.expect.store === store);
        const [lo, hi] = wilson(wrong, n, Z95);
        return [name, String(n), String(wrong), pct(wrong / n), `${pct(lo)} to ${pct(hi)}`];
      }),
    ),
    '',
    table(
      ['Kind of turn', 'Label', 'Rows', 'Wrong'],
      kinds.map((k) => {
        const [l, group] = k.split(' ') as [string, string];
        return [group, l, ...tally((r) => `${label(r)} ${r.group}` === k).map(String)];
      }),
    ),
    '',
    table(
      ['Language', 'Rows', 'Skipped, worth storing', 'Stored, not worth it'],
      langs.map((lang) => [
        lang,
        String(tally((r) => r.lang === lang)[0]),
        ...[true, false].map((store) =>
          String(tally((r) => r.lang === lang && r.expect.store === store)[1]),
        ),
      ]),
    ),
  ].join('\n');
}

/** The threshold B is read at, from its own answers to the tuning set. */
function tunedThreshold(b: Saved, { saved }: GateFile, tuning: readonly GateRow[]): number {
  const [on, of] = [saved.header, b.header];
  for (const [what, x, y] of [
    ['decider', on.decider, of.decider],
    ['model', on.models.join(', '), of.models.join(', ')],
    ['instructions', on.instructions, of.instructions],
  ] as const)
    if (x !== y)
      throw new Error(
        `B's two files differ in ${what}: ${x} on the tuning set, ${y} on the test set`,
      );
  const [[, ended], [started]] = [spanOf(saved), spanOf(b)];
  if (started < ended)
    throw new Error(
      `B was asked the test set from ${iso(started)}, and the tuning set until ${iso(ended)}: the threshold comes first`,
    );
  return chooseThreshold(gateStretches(tuning, saved.answers));
}

const sourceOf = (name: string, { saved, sha256 }: GateFile): string =>
  `${name}: ${saved.header.models.join(', ')}, from ${iso(spanOf(saved)[0])}, sha256 ${sha256}`;

/**
 * May B replace A as the gate? A is read at the threshold core uses, B at the one its tuning file
 * gives.
 */
export function renderGateCompare(
  a: GateFile,
  b: GateFile,
  tunedOn: GateFile,
  sets: { tuning: readonly GateRow[]; test: readonly GateRow[] },
): string {
  const { decider: inUse, requested } = a.saved.header;
  const { defaultModel } = deciderNamed(inUse);
  if (requested !== defaultModel)
    throw new Error(
      `A was asked as ${requested}, and the model in use is asked as ${defaultModel}`,
    );
  const rows = sets.test;
  const sideOf = ({ saved }: GateFile, at: number): Side => {
    const { decider, models, date, instructions } = saved.header;
    const name = `${decider} ${models.join(', ')} (${date}) at ${at}`;
    const lines = pairedLines(name, rows, saved.answers, at);
    return { label: name, lines, answers: saved.answers, instructions };
  };
  const [x, y] = [sideOf(a, STORE_AT), sideOf(b, tunedThreshold(b.saved, tunedOn, sets.tuning))];
  const checks = GATE_CHECKS.map(({ name, store, margin }) => {
    const of = (s: Side): PairedLine[] => linesOf(rows, s.lines, (r) => r.expect.store === store);
    return judge(name, splitOn('wrongStore', of(x), of(y)), margin);
  });
  return [
    ...compareHead(x, y),
    '',
    sourceOf("A's answers", a),
    sourceOf("B's answers", b),
    sourceOf("B's tuning file", tunedOn),
    '',
    verdictOn(checks, {
      may: 'B may replace A as the gate, by the rule in eval/decisions/README.md.',
      mayNot: 'B may not replace A as the gate: it is worse where the rule does not allow it.',
      notShown:
        'Not shown that B may replace A as the gate: too few rows, or too many differences, to rule out a worse B.',
    }),
    '',
    judgedTable(checks),
  ].join('\n');
}

/** The seed the two sets were split with. */
export const SPLIT_SEED = '20261229';

/**
 * Every third row of a stratum (kind, label, English or not) tunes and the others test, in an order
 * drawn from the seed and the row's own text: the order the pool is in does not matter, and neither
 * set can be picked by hand.
 */
export function splitGate(
  pool: readonly GateRow[],
  seed: string,
): { tuning: GateRow[]; test: GateRow[] } {
  const drawn = new Map(
    pool.map((r) => [
      r,
      createHash('sha256')
        .update(JSON.stringify([seed, r.user, r.assistant]))
        .digest('hex'),
    ]),
  );
  const order = (r: GateRow): string => drawn.get(r) as string;
  const seen = new Map<string, number>();
  const out = { tuning: [] as GateRow[], test: [] as GateRow[] };
  for (const r of [...pool].sort((a, b) => (order(a) < order(b) ? -1 : 1))) {
    const stratum = JSON.stringify([r.group, r.expect.store, r.lang === 'en']);
    const n = seen.get(stratum) ?? 0;
    seen.set(stratum, n + 1);
    out[n % 3 === 2 ? 'tuning' : 'test'].push(r);
  }
  return out;
}
