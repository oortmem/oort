import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareRuns } from './compare.js';
import { deciderNamed, keyFor } from './deciders.js';
import {
  GATE_RUNS,
  parseGate,
  renderGate,
  renderGateCompare,
  renderThresholds,
  type GateFile,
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
       pnpm eval decisions run --set gate-tuning|gate-test --decider jev|drex --out <file.jsonl> [...]
       pnpm eval decisions thresholds <tuning.jsonl>       the errors at every threshold, and the one to use
       pnpm eval decisions gate <a-test.jsonl> <b-test.jsonl> --tuned-on <b-tuning.jsonl>
                 may B, at the threshold its tuning file gives, replace A as the gate?
                 A is the model in use, asked for by its decider's default name
       pnpm eval decisions gate <test.jsonl> --at <threshold>    one file at any threshold; no verdict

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
      at: { type: 'string' },
      'tuned-on': { type: 'string' },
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
  const readGate = (f: string, of: readonly GateRow[]): GateFile =>
    parseGate(fs.readFileSync(fromUser(f), 'utf8'), f, of);
  if (command === 'thresholds' && files.length === 1) {
    const rows = rowsIn('gate-tuning') as GateRow[];
    print(renderThresholds(readGate(files[0] as string, rows), rows));
    return 0;
  }
  const { at, 'tuned-on': tunedOn } = values;
  if (command === 'gate' && files.length === 1) {
    if (tunedOn !== undefined || !(Number(at) > 0 && Number(at) < 1))
      throw new Error('one file takes --at, a threshold between 0 and 1, and gives no verdict');
    const rows = rowsIn('gate-test') as GateRow[];
    print(renderGate(readGate(files[0] as string, rows).saved, rows, Number(at)));
    return 0;
  }
  if (command === 'gate' && files.length === 2) {
    if (tunedOn === undefined || at !== undefined)
      throw new Error("a verdict takes --tuned-on, B's answers to the tuning set, and no --at");
    const sets = {
      tuning: rowsIn('gate-tuning') as GateRow[],
      test: rowsIn('gate-test') as GateRow[],
    };
    const [a, b] = files.map((f) => readGate(f, sets.test)) as [GateFile, GateFile];
    print(renderGateCompare(a, b, readGate(tunedOn, sets.tuning), sets));
    return 0;
  }
  const set = SETS.find((s) => s === values.set);
  if (command !== 'run' || files.length > 0 || set === undefined) throw new Error(USAGE);
  const out = values.out === undefined ? undefined : fromUser(values.out);
  if (set !== 'rows') {
    if (out === undefined)
      throw new Error(`--set ${set} needs --out: its answers are read by another command`);
    if (fs.existsSync(out))
      throw new Error(
        `${values.out} already exists, and the first complete file is the one that counts`,
      );
  }
  const rows = rowsIn(set);

  const count = (raw: string, name: string): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
    return n;
  };
  const runs = count(values.runs, 'runs');
  if (set !== 'rows' && runs !== GATE_RUNS)
    throw new Error(`--set ${set} is asked with --runs ${GATE_RUNS}, which its rule is made for`);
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
  // `wx` refuses a file that has appeared since the check above.
  if (out !== undefined)
    fs.writeFileSync(out, toSaved(saved), { flag: set === 'rows' ? 'w' : 'wx' });
  if (set === 'rows') print(renderReport(saved, rows));
  else
    print(
      `${saved.answers.length} answers saved. Next: pnpm eval decisions ${set === 'gate-tuning' ? `thresholds ${values.out}` : 'gate <a-test.jsonl> <b-test.jsonl> --tuned-on <b-tuning.jsonl>'}`,
    );
  return 0;
}
