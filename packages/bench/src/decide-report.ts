import { signTest, type Comparison } from './compare.js';
import { ACTIONS, type DecisionRow } from './decide-rows.js';
import type { RowAnswer, Saved } from './decide-run.js';
import {
  applied,
  calibrationPoints,
  CHECKS,
  confusion,
  detectable,
  MARGINS,
  mean,
  pairedInterval,
  pairedLines,
  reliability,
  scoreRuns,
  splitOn,
  wilson,
  type Bin,
  type Split,
} from './decide-score.js';
import { percentile } from './stats.js';

/** One saved file, scored, on one side of a comparison. */
export interface Side {
  label: string;
  lines: ReturnType<typeof pairedLines>;
  answers: RowAnswer[];
  /** `instructionsHash` of the client that asked. */
  instructions: string;
}

export const LABEL: Record<string, string> = {
  wrongEnd: 'reconcile: true memory ended',
  lostMemory: 'reconcile: true memory lost',
  wrongRewrite: 'reconcile: true memory rewritten or ended',
  missedRewrite: 'reconcile: outdated memory kept',
  lostFact: 'reconcile: new fact dropped as a repeat',
  outcome: 'reconcile: right outcome',
  wrongStore: 'gate: store or skip, wrong',
  falseStore: 'gate: stored a turn not worth it',
  missedStore: 'gate: skipped a turn worth storing',
  type: 'gate: type right',
  volatile: 'gate: volatile right',
  novel: 'novel: right',
};

export const Z95 = 1.959964;
const Z95_ONE_SIDED = 1.644854;

export const pct = (x: number): string => (Number.isNaN(x) ? '-' : `${(x * 100).toFixed(1)}%`);
const signP = (p: number): string => (p < 0.001 ? '<0.001' : p.toFixed(3));
const points = (x: number): string => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}`;
export const table = (head: string[], rows: string[][]): string =>
  [head, head.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n');

const binRows = (bins: Bin[]): string[][] =>
  bins.map((b) => [`${b.from} to ${b.to}`, String(b.n), pct(b.said), pct(b.right)]);

/** What a row's answer comes to: the applied action and memory, or store and skip. */
const verdictOf = (a: RowAnswer, r: DecisionRow): string => {
  if (a.error !== undefined) return 'failed';
  if (a.answers === undefined || r.kind === 'gate')
    return (a.store as number) >= 0.5 ? 'store' : 'skip';
  const d = applied(a.answers, r.fact);
  if (d.memory === -1) return 'ADD';
  const ends = d.action === 'REFINE' && d.effect === 'end' ? ', which ends it' : '';
  return `${d.action} on memory ${d.memory + 1}${ends}`;
};

const answersTo = (answers: readonly RowAnswer[], r: DecisionRow): string[] =>
  answers.filter((a) => a.id === r.id).map((a) => verdictOf(a, r));

/** What most runs came to on a row; the earliest of them on a tie. */
export function usualOutcome(answers: readonly RowAnswer[], r: DecisionRow): string {
  const seen = answersTo(answers, r);
  const times = (v: string): number => seen.filter((x) => x === v).length;
  return seen.reduce((best, v) => (times(v) > times(best) ? v : best));
}

/** Rows whose outcome was not the same in every run. */
export const unstableRows = (
  answers: readonly RowAnswer[],
  rows: readonly DecisionRow[],
): string[] => rows.filter((r) => new Set(answersTo(answers, r)).size > 1).map((r) => r.id);

export function renderReport(s: Saved, rows: readonly DecisionRow[]): string {
  const { header: h, answers } = s;
  const lines = pairedLines(h.decider, rows, answers);
  const scored = scoreRuns(rows, answers);
  const values = (metric: string, run: number): number[] =>
    scored.flatMap((x) => (x.answer.run === run ? (x.metrics[metric] ?? []) : []));
  const metricRows = Object.keys(LABEL).map((m) => {
    const xs = lines.flatMap((l) => l.metrics[m] ?? []);
    const byRun = h.runs.map((r) => mean(values(m, r.run)));
    const [lo, hi] = wilson(xs.filter((x) => x >= 0.5).length, xs.length, Z95);
    return [
      LABEL[m] as string,
      String(xs.length),
      pct(mean(xs)),
      `${pct(Math.min(...byRun))} to ${pct(Math.max(...byRun))}`,
      `${pct(lo)} to ${pct(hi)}`,
    ];
  });
  const groups = [...new Set(rows.flatMap((r) => (r.kind === 'reconcile' ? [r.group] : [])))];
  const groupRows = groups.map((g) => {
    const at = lines.filter((l) => l.group === g);
    const cell = (m: string): string => {
      const xs = at.flatMap((l) => l.metrics[m] ?? []);
      return xs.length === 0 ? '-' : `${+xs.reduce((a, b) => a + b, 0).toFixed(1)} of ${xs.length}`;
    };
    return [
      g,
      cell('wrongEnd'),
      cell('lostMemory'),
      cell('wrongRewrite'),
      cell('missedRewrite'),
      cell('outcome'),
    ];
  });
  const c = confusion(rows, answers);
  const cal = calibrationPoints(rows, answers);
  const brier = (m: string): string => mean(lines.flatMap((l) => l.metrics[m] ?? [])).toFixed(4);
  const costs = (['gate', 'reconcile', 'novel'] as const).map((kind) => {
    const of = (m: string): number[] =>
      scored.flatMap((x) => (x.row.kind === kind ? (x.metrics[m] ?? []) : []));
    const ms = of('ms');
    const tokens = of('inputTokens');
    return [
      kind,
      String(scored.filter((x) => x.row.kind === kind).length),
      tokens.length === 0 ? '-' : mean(tokens).toFixed(0),
      ...(h.latencyNotMeasured === undefined
        ? [50, 95, 100].map((p) => percentile(ms, p).toFixed(0))
        : ['-', '-', '-']),
    ];
  });
  const unstable = unstableRows(answers, rows);
  const total = scored.reduce((sum, x) => sum + (x.metrics['inputTokens'] ?? 0), 0);
  const nSafe = lines.filter((l) => typeof l.metrics['wrongRewrite'] === 'number').length;
  const d = detectable(nSafe);
  return [
    `${h.decider}: asked for ${h.requested}, answered by ${h.models.join(', ')}, ${h.date}`,
    `${h.client.adapter}, ${h.client.sdk} (${h.client.settings}), Node ${h.node}, ${h.concurrency} calls at a time${h.perMinute === undefined ? '' : `, at most ${h.perMinute} a minute`}`,
    `${h.runs.length} run${h.runs.length === 1 ? '' : 's'} of ${rows.length} rows, ${answers.filter((a) => a.error !== undefined).length} failed calls (scored as wrong answers)`,
    '',
    table(['Metric', 'Rows', 'Rate', 'Across runs', '95% interval'], metricRows),
    '',
    `Rows whose outcome changed between runs: ${unstable.length}${unstable.length > 0 ? ` (${unstable.join(', ')})` : ''}.`,
    `On the ${nSafe} rows that can lose a true memory, a paired comparison needs ${d.rows} rows all one way to fall below p = 0.05: ` +
      `a gap of ${pct(d.gap)}. It finds a true gap of ${pct(d.gapAt80)} 4 times in 5.`,
    '',
    table(
      ['Group', 'Ended', 'Lost', 'Rewritten or ended', 'Outdated kept', 'Right outcome'],
      groupRows,
    ),
    '',
    'Label (down) against answer, per memory, all runs. NOOP and ADD do the same thing to the store.',
    '',
    table(
      ['', ...ACTIONS],
      ACTIONS.map((x) => [x, ...ACTIONS.map((y) => String(c[x][y]))]),
    ),
    '',
    `Gate, probability of "store" against the label (Brier ${brier('storeBrier')}; volatile ${brier('volatileBrier')}):`,
    '',
    table(
      ['Probability', 'Answers', 'Said', 'Was'],
      binRows(reliability(cal.store, [0, 0.2, 0.4, 0.6, 0.8, 1])),
    ),
    '',
    `Reconcile, probability of the chosen answer against its being right (top-label Brier ${brier('answerBrier')}):`,
    '',
    table(
      ['Probability', 'Answers', 'Said', 'Was'],
      binRows(reliability(cal.answer, [0, 0.5, 0.7, 0.9, 0.97, 1])),
    ),
    '',
    'The same for answers that rewrite or end a memory:',
    '',
    table(
      ['Probability', 'Answers', 'Said', 'Was'],
      binRows(reliability(cal.replacing, [0, 0.5, 0.7, 0.9, 0.97, 1])),
    ),
    '',
    table(['Call', 'Calls', 'Input tokens, mean', 'p50 ms', 'p95 ms', 'max ms'], costs),
    '',
    `${total === 0 ? 'The vendor named no input tokens.' : `${total} input tokens in all.`} ${h.latencyNotMeasured === undefined ? 'One fact per call; the write path batches the facts of a turn.' : `Latency not measured: ${h.latencyNotMeasured}.`}`,
    '',
    table(
      [
        'Run',
        'Started',
        'Seconds',
        'Load before, after',
        'Attempts',
        'Failed attempts',
        'Bytes sent',
      ],
      h.runs.map((r) => [
        String(r.run),
        r.startedAt,
        (r.wallMs / 1000).toFixed(0),
        r.load.map((x) => x.toFixed(0)).join(', '),
        String(r.attempts),
        Object.entries(r.failedAttempts)
          .map(([k, v]) => `${v} x ${k}`)
          .join(', ') || '0',
        String(r.wireBytes),
      ]),
    ),
  ].join('\n');
}

/** One check of B against A: how they split, the 95% bound on B - A, and what the rule makes of it. */
export interface Judged {
  name: string;
  s: Split;
  bound: number;
  margin: number;
  verdict: 'pass' | 'fail: B is worse' | 'not shown';
}

export function judge(name: string, s: Split, margin: number): Judged {
  const [least, bound] = pairedInterval(s, Z95_ONE_SIDED);
  const verdict = bound < margin ? 'pass' : least > 0 ? 'fail: B is worse' : 'not shown';
  return { name, s, bound, margin, verdict };
}

/** All checks must pass, and one that B fails settles it. */
export const verdictOn = (
  checks: readonly Judged[],
  say: { may: string; mayNot: string; notShown: string },
): string =>
  checks.every((x) => x.verdict === 'pass')
    ? say.may
    : checks.some((x) => x.verdict.startsWith('fail'))
      ? say.mayNot
      : say.notShown;

export const judgedTable = (checks: readonly Judged[]): string =>
  table(
    [
      'Check',
      'Rows',
      'A wrong',
      'B wrong',
      'Only A',
      'Only B',
      'B - A, points',
      '95% bound',
      'Margin',
      'Result',
      'Sign p',
    ],
    checks.map(({ name, s, bound, margin, verdict }) => [
      name,
      String(s.n),
      String(s.both + s.onlyA),
      String(s.both + s.onlyB),
      String(s.onlyA),
      String(s.onlyB),
      points((s.onlyB - s.onlyA) / s.n),
      points(bound),
      points(margin),
      verdict,
      signP(signTest([...Array(s.onlyA).fill(-1), ...Array(s.onlyB).fill(1)]).p),
    ]),
  );

/** Who is compared, their failed calls, and whether they were asked in the same words. */
export function compareHead(a: Side, b: Side): string[] {
  const failures = (x: Side): number => x.answers.filter((y) => y.error !== undefined).length;
  // Scored as wrong answers, they would lower the bar B has to clear.
  if (failures(a) > 0)
    throw new Error(`${a.label}: ${failures(a)} failed call(s) in the baseline; run it again`);
  return [
    `A: ${a.label}`,
    `B: ${b.label}`,
    `Failed calls, each scored as a wrong answer: A 0, B ${failures(b)}.`,
    a.instructions === b.instructions
      ? `Both were asked with the same instructions (${a.instructions}).`
      : `They were asked with DIFFERENT instructions (A ${a.instructions}, B ${b.instructions}): the result is about each model with its wording, not about the models alone.`,
  ];
}

export function renderCompare(
  a: Side,
  b: Side,
  c: Comparison,
  rows: readonly DecisionRow[],
): string {
  const head = compareHead(a, b);
  const checks = CHECKS.map((m) =>
    judge(LABEL[m] as string, splitOn(m, a.lines, b.lines), MARGINS[m]),
  );
  const lineB = new Map(b.lines.map((l) => [l.id, l]));
  const flips = a.lines.flatMap((l) => {
    const y = lineB.get(l.id);
    const moved = CHECKS.filter((m) => {
      const [p, q] = [l.metrics[m], y?.metrics[m]];
      return typeof p === 'number' && typeof q === 'number' && p >= 0.5 !== q >= 0.5;
    });
    if (moved.length === 0) return [];
    const row = rows.find((r) => r.id === l.id) as DecisionRow;
    return [
      [
        l.id,
        l.group,
        moved.join(', '),
        usualOutcome(a.answers, row),
        usualOutcome(b.answers, row),
        row.kind === 'gate' ? row.user : row.fact,
      ],
    ];
  });
  return [
    ...head,
    '',
    verdictOn(checks, {
      may: 'B may replace A by the rule in eval/decisions/README.md.',
      mayNot: 'B may not replace A: it is worse where the rule does not allow it.',
      notShown:
        'Not shown that B may replace A: too few rows, or too many differences, to rule out a worse B.',
    }),
    '',
    judgedTable(checks),
    '',
    'Every metric, each row averaged over its runs (95% bootstrap interval; exact sign test over the rows whose average moved at all):',
    '',
    table(
      ['Metric', 'Rows', 'A', 'B', 'B - A', '95% interval', 'Up / down', 'Sign p'],
      c.rows
        .filter((r) => r.group === 'overall')
        .map((r) => [
          LABEL[r.metric] ?? `${r.level}: ${r.metric}`,
          String(r.n),
          r.a.toFixed(3),
          r.b.toFixed(3),
          r.diff.mean.toFixed(3),
          `${r.diff.lo.toFixed(3)} to ${r.diff.hi.toFixed(3)}`,
          `${r.sign.up} / ${r.sign.down}`,
          signP(r.sign.p),
        ]),
    ),
    '',
    `Rows that moved on a check (${flips.length}), with the outcome most runs came to:`,
    '',
    table(['Row', 'Group', 'Check', 'A', 'B', 'Fact or question'], flips),
  ].join('\n');
}
