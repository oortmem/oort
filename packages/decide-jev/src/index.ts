import {
  APIConnectionError,
  APITimeoutError,
  AuthenticationError,
  InternalServerError,
  PermissionDeniedError,
  RateLimitError,
  TypeSafeClient,
} from '@typesafe-ai/sdk';
import { DECIDE_VENDORS, MissingCredentialError, type DecisionController } from '@oortmem/core';
import { DecideError, isObj, systemOneController, type Ask } from './controller.js';

export { DecideError, type DecideErrorDetail, type DecideErrorKind } from './controller.js';
export { drexDecider, type DrexDeciderOptions } from './nace.js';

/** The slice of the TypeSafe client this adapter uses; inject a stub in tests. */
export interface SystemOneClient {
  systemOne(req: {
    state: unknown;
    questions: Record<string, unknown>;
    model?: string;
  }): Promise<{ answers: Record<string, any> }>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** The `error` string of a relay refusal body, cleaned and cut short; undefined for anything else. */
function relayMessageOf(body: unknown): string | undefined {
  const msg = (body as { error?: unknown } | null)?.error;
  if (typeof msg !== 'string') return undefined;
  // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
  const clean = msg.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean === '' ? undefined : clean.slice(0, 400);
}

/**
 * The Jev model the Oort Pro relay serves (`MODELS.decide` in apps/relay/src/relay.ts): the SDK's
 * own default. Relay mode pins it, so `TYPESAFE_DEFAULT_MODEL` cannot pick a model the relay refuses.
 */
export const RELAY_MODEL = 'jev-latest';

/** HTTP statuses the SDK retries on its own in relay mode: its default set, minus 429. */
const RELAY_RETRY_STATUSES = new Set([408, ...Array.from({ length: 100 }, (_, i) => 500 + i)]);
const MAX_RETRY_AFTER_MS = 5_000;

function fromStatus(status: number): DecideError {
  if (status === 401 || status === 403) return new DecideError('auth', status);
  if (status === 429) return new DecideError('rate-limit', status);
  if (status >= 500) return new DecideError('server', status);
  return new DecideError('bad-response', status);
}

/** Maps anything the SDK or client throws to a DecideError, dropping its message and cause. */
function wrap(e: unknown, relay = false): DecideError {
  if (e instanceof DecideError) return e;
  if (e instanceof RateLimitError && relay) {
    return new DecideError('rate-limit', e.status, relayMessageOf(e.body));
  }
  if (e instanceof AuthenticationError || e instanceof PermissionDeniedError) {
    return new DecideError('auth', e.status);
  }
  if (e instanceof RateLimitError) return new DecideError('rate-limit', e.status);
  if (e instanceof InternalServerError) return new DecideError('server', e.status);
  if (e instanceof APITimeoutError) return new DecideError('timeout');
  if (e instanceof APIConnectionError) return new DecideError('network');
  if (typeof e === 'object' && e !== null) {
    const status = (e as { status?: unknown }).status;
    if (typeof status === 'number') return fromStatus(status);
    const name = (e as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return new DecideError('timeout');
  }
  return new DecideError('network');
}

export interface JevDeciderOptions {
  /** Defaults to `process.env.TYPESAFE_API_KEY`. Ignored when `client` is given. */
  apiKey?: string;
  client?: SystemOneClient;
  model?: string;
  /**
   * The TypeSafe SDK's `baseURL` (its default is `https://api.typesafe.ai`, or
   * `TYPESAFE_BASE_URL`). The Oort Pro relay is `https://relay.oortcloud.dev/v1/typesafe`,
   * with an Oort key as `apiKey` (the SDK sends `Authorization: Bearer`). Ignored with `client`.
   */
  baseURL?: string;
  /** The SDK's fetch, for tests. Ignored with `client`. */
  fetch?: typeof fetch;
  /**
   * The calls go through the Oort Pro relay. A 429 with `Retry-After` is retried once, as
   * before; a 429 without it (the monthly cap) is not retried, and the relay's message is kept on
   * the error as `relayMessage`.
   */
  relay?: boolean;
}

/** System One controller backed by TypeSafe's Jev model. One `systemOne` call per stage. */
export function jevDecider(opts: JevDeciderOptions = {}): DecisionController {
  let client = opts.client;
  if (client === undefined) {
    const apiKey = opts.apiKey ?? process.env['TYPESAFE_API_KEY'];
    if (apiKey === undefined || apiKey === '') {
      throw new MissingCredentialError('TYPESAFE_API_KEY', 'decide.apiKey');
    }
    client = new TypeSafeClient({
      apiKey,
      ...(opts.baseURL !== undefined && { baseURL: opts.baseURL }),
      ...(opts.fetch !== undefined && { fetch: opts.fetch }),
      // The SDK would retry every 429 (twice); here a cap 429 must not be retried. It keeps its
      // retries for 408 and 5xx, and `ask` makes the one retry for a 429 with Retry-After.
      // The relay checks the body, so it takes only plain JSON (no zstd) and its pinned model.
      ...(opts.relay === true && {
        retry: { httpStatuses: RELAY_RETRY_STATUSES },
        compression: false,
        defaultModel: RELAY_MODEL,
      }),
    }) as unknown as SystemOneClient;
  }
  const c = client;

  const ask: Ask = async (state, questions) => {
    try {
      const req = { state, questions, ...(opts.model === undefined ? {} : { model: opts.model }) };
      let res: Awaited<ReturnType<SystemOneClient['systemOne']>>;
      try {
        res = await c.systemOne(req);
      } catch (e) {
        const wait =
          e instanceof RateLimitError && opts.relay === true ? e.retryAfterMs : undefined;
        if (wait === undefined) throw e;
        await new Promise((r) => setTimeout(r, Math.min(wait, MAX_RETRY_AFTER_MS)));
        res = await c.systemOne(req);
      }
      if (!isObj(res) || !isObj(res.answers)) throw new DecideError('bad-response');
      return res.answers as Record<string, unknown>;
    } catch (e) {
      throw wrap(e, opts.relay === true);
    }
  };

  return systemOneController(DECIDE_VENDORS.jev, ask);
}
