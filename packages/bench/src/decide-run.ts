import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import { zstdDecompressSync } from 'node:zlib';
import type { DecisionController, MemoryType } from '@oortmem/core';
import {
  actionOf,
  memoriesOf,
  observationOf,
  questionsHash,
  type Action,
  type DecisionRow,
} from './decide-rows.js';

/** One row's answer in one run. Answers are saved, not scores, so a corrected label rescores them. */
export interface RowAnswer {
  run: number;
  id: string;
  /** The gate's probability that the turn is worth storing. */
  store?: number;
  types?: Partial<Record<MemoryType, number>>;
  volatile?: number;
  /** Reconcile: one per memory. Novel: one. */
  answers?: [Action, number][];
  /** Input tokens the vendor counted. */
  tokens?: number;
  /** HTTP attempts, when more than one. */
  attempts?: number;
  /** Wall time of the controller call; absent when the machine was too busy to time it. */
  ms?: number;
  /** The kind of a failed call, which is scored as a wrong answer. */
  error?: string;
}

/** What one run saw besides the answers. */
export interface RunInfo {
  run: number;
  startedAt: string;
  wallMs: number;
  /** 1-minute load average before and after. */
  load: [number, number];
  calls: number;
  attempts: number;
  /** Attempts that ended in each non-2xx status, or `network` when no response came. */
  failedAttempts: Record<string, number>;
  /** Request body bytes as sent (the TypeSafe SDK compresses bodies over 1 KiB). */
  wireBytes: number;
  /** Model ids the vendor named in its responses. */
  models: string[];
}

/** Waits for a turn to start a call. */
export type Pace = () => Promise<void>;

/**
 * Turns at least a minute / `perMinute` apart, each counted from when the last one was given, not
 * from a schedule: a slow stretch is not made up for with a burst.
 */
export function pacer(perMinute: number): Pace {
  const gap = 60_000 / perMinute;
  let last = Promise.resolve(-Infinity);
  return async () => {
    last = last.then(async (started) => {
      const wait = started + gap - performance.now();
      if (wait > 0) await new Promise((done) => setTimeout(done, Math.ceil(wait)));
      return performance.now();
    });
    await last;
  };
}

/**
 * Calls in flight under a pace: few enough that a retry waits at most 3 s for its turn. It waits
 * inside the client's `fetch`, where the client's own timeout (10 s for TypeSafe) already runs.
 * Below 20 a minute one call is in flight, and a retry can wait as long as the gap between two.
 */
export const callsAtOnce = (asked: number, perMinute: number | undefined): number =>
  perMinute === undefined ? asked : Math.min(asked, Math.max(1, Math.floor(perMinute / 20)));

interface Meter {
  /** The first attempt has had its turn when the row starts; a client's retries take theirs here. */
  pace: Pace | undefined;
  /** Time retries spent waiting for a turn, which is not the vendor's. */
  waited: number;
  attempts: number;
  failed: string[];
  wireBytes: number;
  tokens: number | undefined;
  model: string | undefined;
}

const meter = new AsyncLocalStorage<Meter>();

/**
 * `fetch` that notes, for the row being asked, each attempt, its status, and the `model` and
 * `usage.input_tokens` of the response, which `DecisionController` does not pass on. It never
 * reads headers, where the key is.
 */
export function meteredFetch(base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const m = meter.getStore();
    if (m === undefined) return base(input, init);
    m.attempts++;
    if (m.attempts > 1 && m.pace !== undefined) {
      const from = performance.now();
      await m.pace();
      m.waited += performance.now() - from;
    }
    const body = init?.body;
    if (typeof body === 'string') m.wireBytes += Buffer.byteLength(body);
    else if (body instanceof Uint8Array) m.wireBytes += body.byteLength;
    let res: Response;
    try {
      res = await base(input, init);
    } catch (e) {
      m.failed.push('network');
      throw e;
    }
    if (!res.ok) {
      m.failed.push(String(res.status));
      return res;
    }
    const answer = (await res
      .clone()
      .json()
      .catch(() => undefined)) as
      { model?: unknown; usage?: { input_tokens?: unknown } } | undefined;
    if (typeof answer?.model === 'string') m.model = answer.model;
    if (typeof answer?.usage?.input_tokens === 'number') m.tokens = answer.usage.input_tokens;
    return res;
  };
}

/** Asks one row the way `observe` does: `reconcileMany` when the controller has it. */
async function ask(c: DecisionController, r: DecisionRow): Promise<Omit<RowAnswer, 'run' | 'id'>> {
  const obs = observationOf(r);
  if (r.kind === 'gate') {
    const g = await c.gate(obs);
    return {
      store: g.shouldStore,
      types: g.types,
      ...(g.volatile !== undefined && { volatile: g.volatile }),
    };
  }
  const candidates = r.kind === 'reconcile' ? memoriesOf(r) : [];
  const [ds] =
    c.reconcileMany !== undefined
      ? await c.reconcileMany([{ obs, candidates }])
      : [await c.reconcile(obs, candidates)];
  const ids: (string | null)[] = candidates.length === 0 ? [null] : candidates.map((m) => m.id);
  return {
    answers: ids.map((id) => {
      const d = ds?.find((x) => x.candidateId === id);
      if (d === undefined)
        throw Object.assign(new Error('no answer for a memory'), { kind: 'gap' });
      return [actionOf(d.action), d.probability];
    }),
  };
}

/** Above this many runnable threads per core, a wall time says more about the machine. */
const BUSY_PER_CORE = 1;

export const tooBusyToTime = (
  load: readonly number[],
  cores = os.availableParallelism(),
): boolean => Math.max(...load) > cores * BUSY_PER_CORE;

export interface RunOptions {
  run: number;
  concurrency: number;
  /** Shared by the runs of a file, for a vendor that limits calls. */
  pace?: Pace;
  /** The 1-minute load average; injected by tests. */
  load?: () => number;
}

/** Asks every row once, `concurrency` at a time. A refused key stops the run. */
export async function askRows(
  controller: DecisionController,
  rows: readonly DecisionRow[],
  opts: RunOptions,
): Promise<{ answers: RowAnswer[]; info: RunInfo }> {
  const load = opts.load ?? (() => os.loadavg()[0] as number);
  const before = load();
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const answers: RowAnswer[] = Array(rows.length);
  const meters: Meter[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < rows.length; i = next++) {
      const r = rows[i] as DecisionRow;
      await opts.pace?.();
      const m: Meter = {
        pace: opts.pace,
        waited: 0,
        attempts: 0,
        failed: [],
        wireBytes: 0,
        tokens: undefined,
        model: undefined,
      };
      meters.push(m);
      const start = performance.now();
      const at = { run: opts.run, id: r.id };
      try {
        const a = await meter.run(m, () => ask(controller, r));
        answers[i] = {
          ...at,
          ...a,
          ...(m.tokens !== undefined && { tokens: m.tokens }),
          ...(m.attempts > 1 && { attempts: m.attempts }),
          ms: Math.round(performance.now() - start - m.waited),
        };
      } catch (e) {
        const kind = (e as { kind?: unknown }).kind;
        if (kind === 'auth') throw e;
        answers[i] = { ...at, error: typeof kind === 'string' ? kind : 'unknown' };
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency }, worker));
  const failedAttempts: Record<string, number> = {};
  for (const s of meters.flatMap((m) => m.failed)) failedAttempts[s] = (failedAttempts[s] ?? 0) + 1;
  const info: RunInfo = {
    run: opts.run,
    startedAt,
    wallMs: Math.round(performance.now() - t0),
    load: [before, load()],
    calls: rows.length,
    attempts: meters.reduce((s, m) => s + m.attempts, 0),
    failedAttempts,
    wireBytes: meters.reduce((s, m) => s + m.wireBytes, 0),
    models: [...new Set(meters.flatMap((m) => m.model ?? []))].sort(),
  };
  return { answers, info };
}

/** The first line of a saved file; the answers follow, one per row per run. */
export interface SavedHeader {
  format: 1;
  decider: string;
  /** The model asked for, and every model the vendor said answered. */
  requested: string;
  models: string[];
  client: { adapter: string; sdk: string; settings: string };
  node: string;
  date: string;
  concurrency: number;
  /** Calls started per minute at most; absent when they were not paced. */
  perMinute?: number;
  /** `questionsHash` of the rows asked. */
  questions: string;
  /** `instructionsHash` of the client that asked them. */
  instructions: string;
  runs: RunInfo[];
  /** Why the answers carry no wall times; absent when they do. */
  latencyNotMeasured?: string;
}

export interface Saved {
  header: SavedHeader;
  answers: RowAnswer[];
}

export const toSaved = (s: Saved): string =>
  [s.header, ...s.answers].map((x) => `${JSON.stringify(x)}\n`).join('');

/** A request body as JSON text; the TypeSafe SDK compresses the longer ones. */
function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (!(body instanceof Uint8Array)) throw new Error('the client sent a body the eval cannot read');
  const zstd = Buffer.from(body.subarray(0, 4)).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]));
  return Buffer.from(zstd ? zstdDecompressSync(body) : body).toString('utf8');
}

/**
 * A hash of how a client words its questions: every request without the state and the model. No
 * request leaves: `open` gets a fetch that keeps the body and refuses.
 */
export async function instructionsHash(
  open: (offline: typeof fetch) => Promise<DecisionController>,
  rows: readonly DecisionRow[],
): Promise<string> {
  const wordings = new Set<string>();
  const c = await open(async (_url, init) => {
    const { state: _state, model: _model, ...wording } = JSON.parse(bodyText(init?.body));
    wordings.add(JSON.stringify(wording));
    return new Response('{}', { status: 400 });
  });
  for (const r of rows) await ask(c, r).catch(() => {});
  if (wordings.size === 0)
    throw new Error('the client does not send through the fetch it is given');
  return createHash('sha256')
    .update([...wordings].sort().join('\n'))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Reads saved answers. Refuses them when the rows have changed since, and when a row is missing,
 * repeated or unknown in any run: a gap would count for the model that left it.
 */
export function parseSaved(text: string, where: string, rows: readonly DecisionRow[]): Saved {
  const [first, ...rest] = text.split('\n').filter((l) => l.trim() !== '');
  const header = JSON.parse(first ?? 'null') as SavedHeader | null;
  if (header?.format !== 1 || !header.instructions)
    throw new Error(`${where}: not a saved decisions run`);
  if (header.questions !== questionsHash(rows))
    throw new Error(`${where}: asked other questions than the rows here (${header.questions})`);
  const answers = rest.map((l) => JSON.parse(l) as RowAnswer);
  const key = (run: number, id: string): string => `${id} in run ${run}`;
  const times = new Map(header.runs.flatMap((r) => rows.map((row) => [key(r.run, row.id), 0])));
  for (const a of answers) {
    const n = times.get(key(a.run, a.id));
    if (n === undefined) throw new Error(`${where}: does not expect ${key(a.run, a.id)}`);
    times.set(key(a.run, a.id), n + 1);
  }
  for (const [k, n] of times) if (n !== 1) throw new Error(`${where}: ${n} answers for ${k}`);
  return { header, answers };
}

/** More failed calls than this and a run says nothing about the model. */
const MAX_FAILED = 0.01;

/** Why these answers say nothing about one model; `undefined` when they do. */
export function voidReason({ header, answers }: Saved): string | undefined {
  const failed = answers.filter((a) => a.error !== undefined);
  if (failed.length > answers.length * MAX_FAILED) {
    const kinds = [...new Set(failed.map((a) => a.error))].join(', ');
    return `${failed.length} of ${answers.length} calls failed (${kinds})`;
  }
  if (header.models.length !== 1)
    return `expected one model to answer, got: ${header.models.join(', ') || 'none named'}`;
  return undefined;
}

/** Checks that make a run count, then drops wall times taken on a busy machine. */
export function finish(header: SavedHeader, answers: RowAnswer[]): Saved {
  const why = voidReason({ header, answers });
  if (why !== undefined) throw new Error(`${why}; not saved`);
  const loads = header.runs.flatMap((r) => r.load);
  if (!tooBusyToTime(loads)) return { header, answers };
  return {
    header: {
      ...header,
      latencyNotMeasured: `load average up to ${Math.max(...loads).toFixed(0)}: run it again on an idle machine`,
    },
    answers: answers.map(({ ms: _ms, ...a }) => a),
  };
}
