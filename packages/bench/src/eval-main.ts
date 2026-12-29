import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveConfig, resolveHome, type Embedder, type Reranker } from '@oortmem/core';
import { voyageEmbedder } from '@oortmem/embed-voyage';
import {
  DEFAULT_EMBED_MODEL,
  DEFAULT_RERANK_MODEL,
  localEmbedder,
  localReranker,
} from '@oortmem/local-models';
import { voyageReranker } from '@oortmem/rerank-voyage';
import { openSqliteStore, VECTOR_INDEXES, type VectorIndex } from '@oortmem/store-sqlite';
import { belowMinRecall10, loadEvalRows, renderRun, runEval, type EvalRun } from './eval.js';
import { compareFiles } from './compare.js';
import { decisionsMain } from './decide-main.js';
import { sweepFile } from './gate-sweep.js';
import { linkModesFor } from './links.js';
import { outputPaths, writeQuestionsJsonl } from './per-question.js';
import { publicMain } from './public-main.js';
import { whoSpokeMain } from './who-spoke.js';
import { fakeEmbedder } from './fake-embed.js';
import { demoMemories } from './fixture.js';
import {
  CONDITIONS,
  LANGUAGES,
  renderMultilingual,
  runMultilingual,
  type Condition,
  type Language,
} from './multilingual.js';
import { EMBEDDING_DIMENSION, GENERATOR_NOW } from './generate.js';
import { seedStore } from './seed.js';

const USAGE = `usage: pnpm eval <file.jsonl> [--store <path>] [--cold-dir <dir>] [--k 5,10]
                 [--min-recall10 <0..1>] [--dimension <n>] [--dense] [--now <iso>]
                 [--abstain-threshold <n>] [--no-gate] [--json]
                 [--vector-index auto|int8|binary|rabitq] [--cold-share <0..1>] [--no-adaptive-stop]
                 [--warm-up <file.jsonl>] [--links off|user|<kind>|all|grid]
                 [--out <file.json>] [--questions <file.jsonl>]
       pnpm eval --demo [--hook] [--json]    synthetic 1512-memory store + the bundled 29-row
                 fixture (--hook: the 15-row hook-shaped set instead)
       pnpm eval --set multilingual [--embed none|fake|local[:model]|voyage[:model]]
                 [--rerank none|local[:model]|voyage[:model]] [--home <dir>]
                 [--lang en,ja,...] [--condition mono,cross,mixed] [--json] [--out <file>]
                 [--vector-index auto|int8|binary|rabitq]
       pnpm eval --set locomo|longmemeval [--fetch] [--plan] [--yes] [<file.json> --unpinned]
                 [--embed none|fake|local[:model]|voyage[:model]] [--rerank none|local|voyage]
                 [--limit <haystacks>] [--links <modes>] [--speed full|fast|grid]
                 [--entities none|writer[:model]] [--no-gate] [--k 5,10] [--json]
                 [--out <file.json>] [--questions <file.jsonl>]
                 (eval/public/README.md: never bundled; paid models print a plan and need --yes)
       pnpm eval compare <a.questions.jsonl> <b.questions.jsonl> [--run-a <run>] [--run-b <run>]
                 [--resamples 10000] [--seed 1] [--json]
                 paired bootstrap interval and sign test per metric and group (eval/format.md)
       pnpm eval sweep-gate <run.questions.jsonl> [--run <run>] [--step 0.05]
                 [--margins 0.02,0.05,0.1,0.2] [--resamples 10000] [--seed 1] [--json]
                 replays the relevance gate at many thresholds from a --no-gate run (eval/format.md)
       pnpm eval decisions run|report|compare|thresholds|gate    how a decision model stores,
                 rewrites and ends memories, on labelled rows, and choosing a gate threshold
                 (eval/decisions/README.md; --help for its options)
       pnpm eval who-spoke [--yes] [--runs 3] [--writer <folder>]    whether the writer takes the
                 assistant's or a tool's words for the user's; prints the cost, --yes runs it

Runs recall for each row against a temp copy of the store (the live store is never written).`;

/** Relative paths resolve against where `pnpm` was invoked, not the package directory. */
const fromUser = (p: string): string => path.resolve(process.env['INIT_CWD'] ?? process.cwd(), p);

async function main(): Promise<number> {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  if (args[0] === 'decisions') return decisionsMain(args.slice(1));
  if (args[0] === 'who-spoke') return whoSpokeMain(args.slice(1));
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      store: { type: 'string' },
      'cold-dir': { type: 'string' },
      k: { type: 'string', default: '5,10' },
      'min-recall10': { type: 'string', default: '0' },
      dimension: { type: 'string', default: String(EMBEDDING_DIMENSION) },
      dense: { type: 'boolean', default: false },
      now: { type: 'string' },
      'abstain-threshold': { type: 'string' },
      'no-gate': { type: 'boolean', default: false },
      'vector-index': { type: 'string' },
      'cold-share': { type: 'string', default: '0' },
      'no-adaptive-stop': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      demo: { type: 'boolean', default: false },
      hook: { type: 'boolean', default: false },
      'warm-up': { type: 'string' },
      links: { type: 'string', default: 'off' },
      speed: { type: 'string' },
      entities: { type: 'string' },
      questions: { type: 'string' },
      'run-a': { type: 'string' },
      'run-b': { type: 'string' },
      run: { type: 'string' },
      step: { type: 'string' },
      margins: { type: 'string' },
      resamples: { type: 'string' },
      seed: { type: 'string' },
      set: { type: 'string' },
      embed: { type: 'string', default: 'none' },
      rerank: { type: 'string', default: 'none' },
      home: { type: 'string' },
      lang: { type: 'string' },
      condition: { type: 'string' },
      out: { type: 'string' },
      fetch: { type: 'boolean', default: false },
      unpinned: { type: 'boolean', default: false },
      plan: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      limit: { type: 'string' },
      tokenizer: { type: 'string' },
      'cache-dir': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const int = (raw: string | undefined, name: string): number | undefined => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a whole number`);
    return n;
  };
  const resamples = int(values.resamples, 'resamples');
  if (resamples === 0) throw new Error('--resamples must be at least 1');
  const seed = int(values.seed, 'seed');
  if (positionals[0] === 'sweep-gate') {
    const [, file, ...extra] = positionals;
    if (file === undefined || extra.length > 0)
      throw new Error(`sweep-gate takes one per-question file\n${USAGE}`);
    const fraction = (raw: string, name: string): number => {
      const n = Number(raw.trim());
      if (raw.trim() === '' || !(n >= 0 && n < 1))
        throw new Error(`--${name}: ${raw} is not in 0..1`);
      return n;
    };
    const step = values.step !== undefined ? fraction(values.step, 'step') : undefined;
    if (step === 0) throw new Error('--step must be above 0');
    process.stdout.write(
      `${sweepFile(fromUser(file), {
        ...(values.run !== undefined && { run: values.run }),
        ...(step !== undefined && { step }),
        ...(values.margins !== undefined && {
          margins: values.margins.split(',').map((m) => fraction(m, 'margins')),
        }),
        ...(resamples !== undefined && { resamples }),
        ...(seed !== undefined && { seed }),
        json: values.json,
      })}\n`,
    );
    return 0;
  }
  if (positionals[0] === 'compare') {
    const [, a, b, ...extra] = positionals;
    if (a === undefined || b === undefined || extra.length > 0)
      throw new Error(`compare takes two per-question files\n${USAGE}`);
    process.stdout.write(
      `${compareFiles(fromUser(a), fromUser(b), {
        ...(values['run-a'] !== undefined && { runA: values['run-a'] }),
        ...(values['run-b'] !== undefined && { runB: values['run-b'] }),
        ...(resamples !== undefined && { resamples }),
        ...(seed !== undefined && { seed }),
        json: values.json,
      })}\n`,
    );
    return 0;
  }
  if (values.set === 'locomo' || values.set === 'longmemeval') {
    return publicMain(
      {
        set: values.set,
        ...(positionals[0] !== undefined && { file: fromUser(positionals[0]) }),
        fetch: values.fetch,
        unpinned: values.unpinned,
        plan: values.plan,
        yes: values.yes,
        embed: values.embed,
        rerank: values.rerank,
        ...(values.limit !== undefined && { limit: values.limit }),
        links: values.links,
        ...(values.speed !== undefined && { speed: values.speed }),
        ...(values.entities !== undefined && { entities: values.entities }),
        noGate: values['no-gate'],
        k: values.k,
        json: values.json,
        ...(values.out !== undefined && { out: fromUser(values.out) }),
        ...(values.questions !== undefined && { questions: fromUser(values.questions) }),
        ...(values.home !== undefined && { home: fromUser(values.home) }),
        ...(values.tokenizer !== undefined && { tokenizer: fromUser(values.tokenizer) }),
        ...(values['cache-dir'] !== undefined && { cacheDir: fromUser(values['cache-dir']) }),
      },
      (m) => process.stderr.write(`eval: ${m}\n`),
    );
  }
  if (values.speed !== undefined || values.entities !== undefined) {
    throw new Error('--speed and --entities go with --set locomo or --set longmemeval');
  }
  if (values.set !== undefined) {
    if (values.set !== 'multilingual') throw new Error(`unknown --set "${values.set}"`);
    const vi = values['vector-index'];
    if (vi !== undefined && !VECTOR_INDEXES.includes(vi as VectorIndex))
      throw new Error(`--vector-index must be auto, int8, binary or rabitq, got "${vi}"`);
    return multilingual(values);
  }
  const ks = values.k.split(',').map((s) => Number(s.trim()));
  if (ks.some((k) => !Number.isInteger(k) || k <= 0))
    throw new Error(`--k must be positive integers, got "${values.k}"`);
  const vectorIndex = values['vector-index'];
  if (vectorIndex !== undefined && !VECTOR_INDEXES.includes(vectorIndex as VectorIndex))
    throw new Error(`--vector-index must be auto, int8, binary or rabitq, got "${vectorIndex}"`);
  const coldShare = Number(values['cold-share']);
  if (!(coldShare >= 0 && coldShare <= 1)) throw new Error('--cold-share must be between 0 and 1');
  const linkModes = linkModesFor(values.links);
  if (values.hook && !values.demo)
    throw new Error('--hook goes with --demo; pass a file otherwise');
  // Checked before anything runs: the per-question lines must not overwrite the totals.
  const outputs = outputPaths(
    values.out !== undefined ? fromUser(values.out) : undefined,
    values.questions !== undefined ? fromUser(values.questions) : undefined,
  );
  const questionsFile = outputs.questions;
  const minRecall10 = Number(values['min-recall10']);
  if (!(minRecall10 >= 0 && minRecall10 <= 1))
    throw new Error('--min-recall10 must be between 0 and 1');

  let tmp: string | undefined;
  try {
    let storePath: string;
    let coldDir: string;
    let rowsFile: string;
    let now = values.now !== undefined ? new Date(values.now) : undefined;
    let dense = values.dense;
    let dimension = Number(values.dimension);
    if (values.demo) {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-eval-demo-'));
      storePath = path.join(tmp, 'oort.sqlite');
      coldDir = path.join(tmp, 'cold');
      const store = await openSqliteStore({
        path: storePath,
        coldDir,
        dimension: EMBEDDING_DIMENSION,
        log: () => {},
      });
      await seedStore(store, demoMemories());
      await store.close();
      rowsFile = fileURLToPath(
        new URL(`../eval/${values.hook ? 'hook' : 'fixture'}.jsonl`, import.meta.url),
      );
      now ??= GENERATOR_NOW;
      dimension = EMBEDDING_DIMENSION;
    } else {
      const file = positionals[0];
      if (file === undefined) throw new Error(`missing eval file\n${USAGE}`);
      rowsFile = fromUser(file);
      storePath =
        values.store !== undefined
          ? fromUser(values.store)
          : path.join(resolveHome(), 'oort.sqlite');
      coldDir =
        values['cold-dir'] !== undefined
          ? fromUser(values['cold-dir'])
          : path.join(path.dirname(storePath), 'cold');
    }
    if (now !== undefined && Number.isNaN(now.getTime()))
      throw new Error('--now must be an ISO timestamp');
    const loaded = loadEvalRows(fs.readFileSync(rowsFile, 'utf8'));
    const warmUp =
      values['warm-up'] !== undefined
        ? loadEvalRows(fs.readFileSync(fromUser(values['warm-up']), 'utf8')).rows
        : undefined;
    const runs: EvalRun[] = [];
    for (const links of linkModes) {
      runs.push(
        await runEval({
          rows: loaded.rows,
          skippedEmpty: loaded.skippedEmpty,
          storePath,
          coldDir,
          dimension,
          ks,
          links,
          ...(warmUp !== undefined && { warmUp }),
          ...(now !== undefined ? { now } : {}),
          ...(dense ? { embed: fakeEmbedder(dimension) } : {}),
          ...(values['no-gate'] && { gate: false }),
          ...(vectorIndex !== undefined && { vectorIndex: vectorIndex as VectorIndex }),
          ...(coldShare > 0 && { coldShare }),
          ...(values['no-adaptive-stop'] && { recall: { adaptiveStop: 'off' as const } }),
          ...(values['abstain-threshold'] !== undefined
            ? { abstainThreshold: Number(values['abstain-threshold']) }
            : {}),
        }),
      );
    }
    const perQuestion = runs.flatMap((r) => r.perQuestion ?? []);
    // The totals leave the per-question lines out: those go to their own file.
    const totals = runs.map((r) => {
      const t = { ...r };
      delete t.perQuestion;
      return t;
    });
    const single = totals.length === 1 ? totals[0] : undefined;
    const json = `${JSON.stringify(single ?? totals, null, 2)}\n`;
    if (outputs.out !== undefined) fs.writeFileSync(outputs.out, json);
    if (questionsFile !== undefined) {
      writeQuestionsJsonl(questionsFile, perQuestion);
      process.stderr.write(`eval: per-question results: ${questionsFile}\n`);
    }
    process.stdout.write(values.json ? json : `${runs.map(renderRun).join('\n\n')}\n`);
    const below = belowMinRecall10(runs, minRecall10);
    if (below.length > 0) {
      process.stderr.write(`eval: below --min-recall10 ${minRecall10}: ${below.join('; ')}\n`);
      return 1;
    }
    return 0;
  } finally {
    if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** A comma list, each item checked against `allowed`. */
function list<T extends string>(raw: string | undefined, allowed: readonly T[], what: string): T[] {
  if (raw === undefined) return [...allowed];
  const items = raw.split(',').map((s) => s.trim());
  const bad = items.filter((s) => !(allowed as readonly string[]).includes(s));
  if (bad.length > 0) throw new Error(`unknown ${what}: ${bad.join(', ')}`);
  return items as T[];
}

/**
 * `--set multilingual` (CON-110): the multilingual eval in `eval/multilingual/`. `--embed` and
 * `--rerank` pick the models: `local` reads already-pulled models from `--home` (default
 * `$OORT_HOME`) and never downloads; `voyage` needs `VOYAGE_API_KEY` and is run by hand.
 */
async function multilingual(values: {
  'vector-index'?: string | undefined;
  embed: string;
  rerank: string;
  home?: string | undefined;
  lang?: string | undefined;
  condition?: string | undefined;
  json: boolean;
  out?: string | undefined;
}): Promise<number> {
  const home = values.home !== undefined ? fromUser(values.home) : resolveHome();
  const defaults = resolveConfig(home, { OORT_HOME: home }, { projectConfig: false });
  const [embedKind, embedModel] = values.embed.split(/:(.*)/s) as [string, string | undefined];
  const [rerankKind, rerankModel] = values.rerank.split(/:(.*)/s) as [string, string | undefined];
  let embed: Embedder | undefined;
  if (embedKind === 'fake') embed = fakeEmbedder(EMBEDDING_DIMENSION);
  else if (embedKind === 'local') {
    embed = localEmbedder({
      home,
      model: embedModel ?? DEFAULT_EMBED_MODEL,
      dimension: EMBEDDING_DIMENSION,
    });
  } else if (embedKind === 'voyage') {
    embed = voyageEmbedder({
      model: embedModel ?? defaults.embed.model,
      dimension: EMBEDDING_DIMENSION,
    });
  } else if (embedKind !== 'none') throw new Error(`unknown --embed "${values.embed}"`);
  let rerank: Reranker | undefined;
  if (rerankKind === 'local') {
    rerank = localReranker({ home, model: rerankModel ?? DEFAULT_RERANK_MODEL });
  } else if (rerankKind === 'voyage') {
    rerank = voyageReranker({ model: rerankModel ?? defaults.rerank.model });
  } else if (rerankKind !== 'none') throw new Error(`unknown --rerank "${values.rerank}"`);
  const report = await runMultilingual({
    languages: list<Language>(values.lang, LANGUAGES, 'language'),
    conditions: list<Condition>(values.condition, CONDITIONS, 'condition'),
    ...(embed !== undefined && { embed }),
    ...(rerank !== undefined && { rerank }),
    ...(values['vector-index'] !== undefined && {
      vectorIndex: values['vector-index'] as VectorIndex,
    }),
    log: (m) => process.stderr.write(`${m}\n`),
  });
  const json = `${JSON.stringify({ embed: values.embed, rerank: values.rerank, ...report }, null, 2)}\n`;
  if (values.out !== undefined) fs.writeFileSync(fromUser(values.out), json);
  process.stdout.write(values.json ? json : `${renderMultilingual(report)}\n`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (e) {
  process.stderr.write(`eval: ${(e as Error).message}\n`);
  process.exitCode = 2;
}
