import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DecisionController } from '@oortmem/core';
import { jevDecider } from './index.js';

/**
 * The exact requests Oort sends to Jev, recorded from `jevDecider` before a second vendor existed.
 * A setup with a TypeSafe key, or with Oort Pro, must keep sending these bytes, so the fixture is
 * read here and never written: a change to it is a change to what those people send.
 *
 * Bodies are compared as text, because comparing parsed JSON would miss a reordered request. Only
 * `X-TypeSafe-Runtime` is normalised (it names the Node version and the OS). A body too long to
 * keep is held as its SHA-256.
 */
const GOLDEN = path.join(import.meta.dirname, '..', 'test', 'fixtures', 'jev-requests.json');

interface Recorded {
  method: string;
  url: string;
  redirect: string | null;
  headers: Record<string, string>;
  body?: string;
  bodySha256?: string;
}
interface Golden {
  inputs: Record<string, { call: string; args: unknown[]; repeat?: Record<string, number> }>;
  requests: Record<'direct' | 'relay', Record<string, Recorded[]>>;
}
const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Golden;

/** A well-formed answer to every question in a request. */
function answersTo(questions: Record<string, { type: string; criteria?: unknown }>) {
  return Object.fromEntries(
    Object.entries(questions).map(([id, q]) => {
      if (q.type === 'noul') return [id, { type: 'noul', noul: 0.9 }];
      const labels = Array.isArray(q.criteria)
        ? q.criteria.map((_, i) => String(i))
        : Object.keys(q.criteria as object);
      const probabilities = Object.fromEntries(labels.map((l) => [l, 1 / labels.length]));
      return q.type === 'score'
        ? [id, { type: 'score', score: 2, confidence: 0.9, probabilities }]
        : [id, { type: 'choice', choice: labels[0], confidence: 0.9, probabilities }];
    }),
  );
}

function recorder() {
  const seen: Recorded[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (headers.has('x-typesafe-runtime')) headers.set('x-typesafe-runtime', '<runtime>');
    const raw = init?.body as string | Uint8Array;
    const body =
      headers.get('content-encoding') === 'zstd'
        ? zstdDecompressSync(raw as Uint8Array).toString('utf8')
        : Buffer.from(raw as string).toString('utf8');
    seen.push({
      method: String(init?.method),
      url: String(url),
      redirect: init?.redirect ?? null,
      headers: Object.fromEntries([...headers].sort(([a], [b]) => (a < b ? -1 : 1))),
      ...(body.length > 8_000
        ? { bodySha256: createHash('sha256').update(body).digest('hex') }
        : { body }),
    });
    const { questions } = JSON.parse(body) as { questions: Parameters<typeof answersTo>[0] };
    return new Response(JSON.stringify({ model: 'jev-test', answers: answersTo(questions) }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { seen, fetchFn };
}

/** `repeat` makes a long text out of a short one, so the fixture does not hold it. */
function argsOf(input: Golden['inputs'][string]): unknown[] {
  const grow = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(grow)
      : typeof v === 'object' && v !== null
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => [
              k,
              typeof x === 'string' ? x.repeat(input.repeat?.[k] ?? 1) : grow(x),
            ]),
          )
        : v;
  return input.args.map(grow);
}

const MODES = {
  direct: { apiKey: 'fake-typesafe-key' },
  relay: {
    apiKey: 'fake-oort-key',
    baseURL: 'https://relay.oortcloud.dev/v1/typesafe',
    relay: true,
  },
} as const;

/** What the SDK would read from this machine's environment. */
const SDK_ENV = [
  'TYPESAFE_API_KEY',
  'TYPESAFE_BASE_URL',
  'TYPESAFE_DEFAULT_MODEL',
  'TYPESAFE_LOG_LEVEL',
];

describe('decide-jev.jev-requests-match-the-golden', () => {
  const saved = new Map(SDK_ENV.map((k) => [k, process.env[k]]));
  beforeAll(() => {
    for (const k of SDK_ENV) delete process.env[k];
  });
  afterAll(() => {
    for (const [k, v] of saved) if (v !== undefined) process.env[k] = v;
  });

  const names = Object.keys(golden.inputs);

  it('covers every decision Oort asks for, in both modes', () => {
    expect([...new Set(Object.values(golden.inputs).map((i) => i.call))].sort()).toEqual(
      ['gate', 'judge', 'reconcile', 'reconcileMany', 'sufficient'].sort(),
    );
    expect(Object.keys(golden.requests.direct)).toEqual(names);
    expect(Object.keys(golden.requests.relay)).toEqual(names);
  });

  for (const mode of ['direct', 'relay'] as const) {
    it.each(names)(`${mode}: %s`, async (name) => {
      const input = golden.inputs[name]!;
      const { seen, fetchFn } = recorder();
      const decider = jevDecider({ ...MODES[mode], fetch: fetchFn });
      const call = decider[input.call as keyof DecisionController] as (
        ...args: unknown[]
      ) => Promise<unknown>;
      await call.apply(decider, argsOf(input));
      expect(seen).toEqual(golden.requests[mode][name]);
    });
  }
});
