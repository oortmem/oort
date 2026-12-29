import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareRuns } from './compare.js';
import { deciderNamed, keyFor } from './deciders.js';
import {
  renderGate,
  renderGateCompare,
  renderThresholds,
  splitGate,
  SPLIT_SEED,
  type GateSide,
} from './decide-gate.js';
import { parseDecisionRows, questionsHash, type DecisionRow, type GateRow } from './decide-rows.js';
import { renderCompare, renderReport, type Side } from './decide-report.js';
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
  type RunInfo,
  type Saved,
} from './decide-run.js';
import { pairedLines } from './decide-score.js';

const USAGE = `usage: pnpm eval decisions run --decider jev|drex [--model <id>] [--runs 3] [--concurrency 6]
                 [--per-minute <calls>] [--out <file.jsonl>]
                 asks the labelled rows and saves the answers
       pnpm eval decisions report <file.jsonl>
       pnpm eval decisions compare <a.jsonl> <b.jsonl>    may B replace A?

       A gate threshold of its own (eval/decisions/README.md says how it is chosen and judged):
       pnpm eval decisions run --set gate-tuning|gate-test --out <file.jsonl> [...]
       pnpm eval decisions thresholds <tuning.jsonl>       the errors at every threshold, and the one to use
       pnpm eval decisions gate <test.jsonl> --at <threshold>
       pnpm eval decisions gate <a.jsonl> <b.jsonl> --at <A's> --at <B's>    may B replace A as the gate?
       pnpm eval decisions split <pool.jsonl>...           writes both gate sets from labelled turns

Sends the synthetic rows in eval/decisions/ to the vendor. The key comes from the environment
(TYPESAFE_API_KEY, NACE_API_KEY) or, on macOS, from the Keychain item the CLI uses.`;

const SETS = ['rows', 'gate-tuning', 'gate-test'] as const;
type RowSet = (typeof SETS)[number];
const fileOf = (set: RowSet): string =>
  fileURLToPath(new URL(`../eval/decisions/${set}.jsonl`, import.meta.url));

const fromUser = (p: string): string => path.resolve(process.env['INIT_CWD'] ?? process.cwd(), p);

export async function decisionsMain(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      decider: { type: 'string', default: 'jev' },
      model: { type: 'string' },
      runs: { type: 'string', default: '3' },
      concurrency: { type: 'string', default: '6' },
      'per-minute': { type: 'string' },
      out: { type: 'string' },
      set: { type: 'string', default: 'rows' },
      at: { type: 'string', multiple: true, default: [] },
      help: { type: 'boolean', default: false },
    },
  });
  const [command, ...files] = positionals;
  const rowsIn = (set: RowSet): DecisionRow[] =>
    parseDecisionRows(fs.readFileSync(fileOf(set), 'utf8'));
  const read = (f: string, of: readonly DecisionRow[]): Saved =>
    parseSaved(fs.readFileSync(fromUser(f), 'utf8'), f, of);
  const print = (s: string): void => void process.stdout.write(`${s}\n`);
  if (values.help) {
    print(USAGE);
    return 0;
  }
  if (command === 'report' && files.length === 1) {
    const rows = rowsIn('rows');
    print(renderReport(read(files[0] as string, rows), rows));
    return 0;
  }
  if (command === 'compare' && files.length === 2) {
    const rows = rowsIn('rows');
    const [a, b] = files.map((f) => {
      const s = read(f, rows);
      const label = `${s.header.decider} ${s.header.models.join(', ')} (${s.header.date})`;
      const { instructions } = s.header;
      const lines = pairedLines(label, rows, s.answers);
      return { label, lines, answers: s.answers, instructions };
    }) as [Side, Side];
    print(renderCompare(a, b, compareRuns(a.lines, b.lines, { labels: [a.label, b.label] }), rows));
    return 0;
  }
  if (command === 'thresholds' && files.length === 1) {
    const rows = rowsIn('gate-tuning') as GateRow[];
    print(renderThresholds(read(files[0] as string, rows), rows));
    return 0;
  }
  if (command === 'gate' && (files.length === 1 || files.length === 2)) {
    if (values.at.length !== files.length) throw new Error('--at: give one threshold per file');
    const rows = rowsIn('gate-test') as GateRow[];
    const [a, b] = files.map((f, i): GateSide => {
      const at = Number(values.at[i]);
      if (!(at > 0 && at < 1)) throw new Error('--at must be between 0 and 1');
      return { saved: read(f, rows), at };
    }) as [GateSide, GateSide?];
    print(b === undefined ? renderGate(a.saved, rows, a.at) : renderGateCompare(a, b, rows));
    return 0;
  }
  if (command === 'split' && files.length > 0) {
    const pool = files.map((f) => fs.readFileSync(fromUser(f), 'utf8')).join('\n');
    const { tuning, test } = splitGate(parseDecisionRows(pool) as GateRow[], SPLIT_SEED);
    const text = (rows: GateRow[]): string => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
    fs.writeFileSync(fileOf('gate-tuning'), text(tuning));
    fs.writeFileSync(fileOf('gate-test'), text(test));
    print(`${tuning.length} rows to tune on, ${test.length} to test on`);
    return 0;
  }
  const set = SETS.find((s) => s === values.set);
  if (command !== 'run' || files.length > 0 || set === undefined) throw new Error(USAGE);
  if (set !== 'rows' && values.out === undefined)
    throw new Error(`--set ${set} needs --out: its answers are read by another command`);
  const rows = rowsIn(set);

  const count = (raw: string, name: string): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
    return n;
  };
  const runs = count(values.runs, 'runs');
  const limit = values['per-minute'];
  const perMinute = limit === undefined ? undefined : count(limit, 'per-minute');
  const pace = perMinute === undefined ? {} : { pace: pacer(perMinute) };
  const concurrency = callsAtOnce(count(values.concurrency, 'concurrency'), perMinute);
  const decider = deciderNamed(values.decider);
  const model = values.model ?? decider.defaultModel;
  const instructions = await instructionsHash(
    (offline) => decider.open({ apiKey: 'offline', model, fetch: offline }),
    rows,
  );
  const controller = await decider.open({
    apiKey: await keyFor(decider),
    model,
    fetch: meteredFetch(),
  });
  // One unscored call first: it opens the connection, and what would void the run stops here.
  const first = await askRows(controller, rows.slice(0, 1), { run: 0, concurrency: 1, ...pace });
  const refused = first.answers[0]?.error;
  if (refused !== undefined) throw new Error(`the first call failed (${refused})`);
  if (first.info.models.length === 0) throw new Error('the first answer does not name its model');
  const answers: RowAnswer[] = [];
  const infos: RunInfo[] = [];
  for (let run = 1; run <= runs; run++) {
    const r = await askRows(controller, rows, { run, concurrency, ...pace });
    answers.push(...r.answers);
    infos.push(r.info);
    process.stderr.write(
      `eval: ${values.decider} run ${run} of ${runs}: ${r.info.calls} calls in ${(r.info.wallMs / 1000).toFixed(0)} s, ` +
        `failed attempts ${JSON.stringify(r.info.failedAttempts)}, load ${r.info.load.map((x) => x.toFixed(0)).join(' to ')}\n`,
    );
  }
  const saved = finish(
    {
      format: 1,
      decider: values.decider,
      requested: model,
      models: [...new Set(infos.flatMap((i) => i.models))].sort(),
      client: decider.client(),
      node: process.version,
      date: new Date().toISOString().slice(0, 10),
      concurrency,
      ...(perMinute !== undefined && { perMinute }),
      questions: questionsHash(rows),
      instructions,
      runs: infos,
    },
    answers,
  );
  if (values.out !== undefined) fs.writeFileSync(fromUser(values.out), toSaved(saved));
  if (set === 'rows') print(renderReport(saved, rows));
  else
    print(
      `${saved.answers.length} answers saved. Next: pnpm eval decisions ${set === 'gate-tuning' ? 'thresholds' : 'gate'} ${values.out}`,
    );
  return 0;
}
