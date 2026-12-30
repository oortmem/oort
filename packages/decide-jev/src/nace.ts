import {
  DECIDE_VENDORS,
  MissingCredentialError,
  VERSION,
  type DecisionController,
} from '@oortmem/core';
import {
  DecideError,
  isObj,
  systemOneController,
  type Ask,
  type DecideErrorKind,
} from './controller.js';

const DREX = DECIDE_VENDORS.drex;
/** The names Nace.AI gives its models. What a reply says is shown to people, so nothing else is. */
const MODEL_NAME = /^drex-[A-Za-z0-9.-]{1,64}$/;
const DEFAULT_RETRY_MS = 500;
/** A vendor that asks for a longer wait than this is not worth waiting for inside one call. */
const MAX_RETRY_MS = 5_000;

/**
 * How sure each model must be that a turn is worth keeping before it is stored
 * (`GateDecision.storeAt`). At 0.5 this one skipped 39 of the 192 test turns worth keeping, at 0.07
 * it skipped 1 (packages/bench/baselines/2026-12-29-gate-threshold-drex.md). A number holds for one
 * model asked in one wording: `nace.test.ts` fails when either changes.
 */
const STORE_AT: Readonly<Record<string, number>> = { 'drex-max-v2.5': 0.07 };

export interface DrexDeciderOptions {
  /** Defaults to `process.env.NACE_API_KEY`. */
  apiKey?: string;
  /**
   * Defaults to the version Oort was checked with; the vendor's `drex-latest` moves on its own.
   * Another one needs `storeAt`.
   */
  model?: string;
  /**
   * A turn is stored when the model is at least this sure that it is worth keeping: above 0, at
   * most 1. Oort knows it for its default model only, and refuses another without it.
   */
  storeAt?: number;
  /**
   * Called with the model that says how sure it is that a turn is worth keeping, the answer that
   * `storeAt` is applied to; no other question's reply is reported. Nace.AI answers for a retired
   * model with a newer one, which `storeAt` was not measured on. It does not say when a model changes
   * under the same name. A reply that names no model is not reported. What this throws is ignored.
   */
  onModel?: (model: string) => void;
  /** https, or http on this machine. */
  baseURL?: string;
  fetch?: typeof fetch;
  /** The whole call, with its retry and waits. */
  timeoutMs?: number;
}

/** What went wrong with one attempt, and what should follow. */
interface Failure {
  kind: DecideErrorKind;
  status?: number;
  /** One more attempt can help. */
  retry: boolean;
  /** No turn could be saved right now: `DecideError.holdQueue`. */
  hold: boolean;
  fix?: string;
}

const REJECTED_KEY = `${DREX.company} did not accept the key. Store a valid one with \`oort keys set ${DREX.key}\`, or correct ${DREX.envVar} where it is set.`;
const NO_CREDIT = `The ${DREX.company} account has no credit or an unpaid invoice. Add credit or pay it at ${DREX.keyUrl}.`;
const LIMITED = `${DREX.company} is limiting your requests. Wait a little, then try again.`;
const BUSY = `${DREX.company} is busy or has a problem. Try again later.`;
const NOT_REACHED = `${DREX.company} could not be reached. Check your internet connection, then try again.`;
const TOO_SLOW = `${DREX.company} gave no answer in time. Try again later.`;

function refusal(status: number): Failure {
  switch (status) {
    case 401:
    case 403:
      return { kind: 'auth', status, retry: false, hold: true, fix: REJECTED_KEY };
    case 402:
      return { kind: 'no-credit', status, retry: false, hold: true, fix: NO_CREDIT };
    case 429:
      return { kind: 'rate-limit', status, retry: true, hold: true, fix: LIMITED };
    case 502:
    case 503:
    case 504:
    case 529:
      return { kind: 'server', status, retry: true, hold: true, fix: BUSY };
    default:
      return status >= 500
        ? { kind: 'server', status, retry: true, hold: false, fix: BUSY }
        : { kind: 'bad-response', status, retry: false, hold: false };
  }
}

/** A readable reply; `model` is whatever the vendor sent. */
interface Reply {
  answers: Record<string, unknown>;
  model: unknown;
}

const UNREADABLE: Failure = { kind: 'bad-response', status: 200, retry: false, hold: false };
const UNREACHABLE: Failure = { kind: 'network', retry: true, hold: true, fix: NOT_REACHED };
/**
 * Held, as 529 is: Nace.AI waits up to 90 s for its model before it answers 529 (its error
 * reference), so a slow service shows here as a timeout.
 */
const TIMED_OUT: Failure = { kind: 'timeout', retry: false, hold: true, fix: TOO_SLOW };

const errorFor = (f: Failure): DecideError =>
  new DecideError(f.kind, f.status, undefined, { ...f, vendor: DREX });

/** How long the vendor asks to wait before another attempt, in ms. */
function retryWait(headers: Headers): number {
  for (const [name, unit] of [
    ['retry-after-ms', 1],
    ['retry-after', 1000],
  ] as const) {
    const raw = headers.get(name);
    if (raw !== null && /^\d+(\.\d+)?$/.test(raw.trim())) return Number(raw) * unit;
  }
  return DEFAULT_RETRY_MS;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The key travels in every request, so nothing but https, or http on this machine, is accepted. */
function endpoint(baseURL: string): string {
  const u = new URL(baseURL);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new Error(`The ${DREX.modelName} baseURL must be https, or http on this machine.`);
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}/v1/systemone`;
}

/** The same decisions as `jevDecider`, from Nace.AI's Drex model. One request per stage. */
export function drexDecider(opts: DrexDeciderOptions = {}): DecisionController {
  const apiKey = opts.apiKey ?? process.env[DREX.envVar];
  if (apiKey === undefined || apiKey === '') {
    throw new MissingCredentialError(DREX.envVar, 'decide.apiKey');
  }
  const url = endpoint(opts.baseURL ?? DREX.transport.baseUrl);
  const model = opts.model ?? DREX.transport.model;
  const storeAt = opts.storeAt ?? STORE_AT[model];
  if (storeAt === undefined || !(storeAt > 0 && storeAt <= 1)) {
    throw new Error(
      `Give \`storeAt\`, above 0 and at most 1: how sure "${model}" must be that a turn is worth keeping before Oort stores it. Oort has measured it for ${Object.keys(STORE_AT).join(', ')} only.`,
    );
  }
  const timeoutMs = opts.timeoutMs ?? DREX.transport.timeoutMs;
  const doFetch = opts.fetch ?? fetch;

  /** One request: its answers, or why there are none and how long to wait before another. */
  async function attempt(
    body: string,
    signal: AbortSignal,
  ): Promise<Reply | { failure: Failure; waitMs: number }> {
    let text: string;
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'User-Agent': `oortmem/${VERSION}`,
        },
        body,
        redirect: 'error',
        signal,
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined); // free the connection; never block on it
        return { failure: refusal(res.status), waitMs: retryWait(res.headers) };
      }
      text = await res.text();
    } catch {
      return { failure: signal.aborted ? TIMED_OUT : UNREACHABLE, waitMs: DEFAULT_RETRY_MS };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObj(parsed) && isObj(parsed['answers']))
        return { answers: parsed['answers'], model: parsed['model'] };
    } catch {
      // Not JSON: unreadable, as a body without answers is.
    }
    return { failure: UNREADABLE, waitMs: 0 };
  }

  const report = (model: unknown): void => {
    if (typeof model !== 'string' || !MODEL_NAME.test(model)) return;
    try {
      opts.onModel?.(model);
    } catch {
      // The reply is good, whatever the listener made of it.
    }
  };

  const ask: Ask = async (state, questions) => {
    const body = JSON.stringify({ state, questions, model });
    const read = (reply: Reply): Record<string, unknown> => {
      if ('should_store' in questions) report(reply.model);
      return reply.answers;
    };
    const deadline = new AbortController();
    const endsAt = Date.now() + timeoutMs;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      const first = await attempt(body, deadline.signal);
      if ('answers' in first) return read(first);
      const { failure, waitMs } = first;
      if (!failure.retry || waitMs > MAX_RETRY_MS || Date.now() + waitMs >= endsAt) {
        throw errorFor(failure);
      }
      await new Promise((r) => setTimeout(r, waitMs));
      const second = await attempt(body, deadline.signal);
      if ('answers' in second) return read(second);
      throw errorFor(second.failure);
    } finally {
      clearTimeout(timer);
    }
  };

  return systemOneController(DREX, ask, storeAt);
}
