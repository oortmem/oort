import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compareRuns } from './compare.js';
import { deciderNamed, keyFor } from './deciders.js';
import { parseDecisionRows, questionsHash } from './decide-rows.js';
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

Sends the synthetic rows in eval/decisions/rows.jsonl to the vendor. The key comes from the
environment (TYPESAFE_API_KEY, NACE_API_KEY) or, on macOS, from the Keychain item the CLI uses.`;

const ROWS = fileURLToPath(new URL('../eval/decisions/rows.jsonl', import.meta.url));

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
      help: { type: 'boolean', default: false },
    },
  });
  const [command, ...files] = positionals;
  const rows = parseDecisionRows(fs.readFileSync(ROWS, 'utf8'));
  const read = (f: string): Saved => parseSaved(fs.readFileSync(fromUser(f), 'utf8'), f, rows);
  const print = (s: string): void => void process.stdout.write(`${s}\n`);
  if (values.help) {
    print(USAGE);
    return 0;
  }
  if (command === 'report' && files.length === 1) {
    print(renderReport(read(files[0] as string), rows));
    return 0;
  }
  if (command === 'compare' && files.length === 2) {
    const [a, b] = files.map((f) => {
      const s = read(f);
      const label = `${s.header.decider} ${s.header.models.join(', ')} (${s.header.date})`;
      const { instructions } = s.header;
      const lines = pairedLines(label, rows, s.answers);
      return { label, lines, answers: s.answers, instructions };
    }) as [Side, Side];
    print(renderCompare(a, b, compareRuns(a.lines, b.lines, { labels: [a.label, b.label] }), rows));
    return 0;
  }
  if (command !== 'run' || files.length > 0) throw new Error(USAGE);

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
  print(renderReport(saved, rows));
  return 0;
}
