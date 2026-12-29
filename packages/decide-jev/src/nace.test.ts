import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MissingCredentialError,
  VERSION,
  type DecisionController,
  type Observation,
} from '@oortmem/core';
import { DecideError, drexDecider } from './index.js';

const KEY = 'fake-nace-key';
const VENDOR_BODY = 'vendor-body-that-must-not-be-shown';

const obs: Observation = {
  userText: 'we use pnpm, never npm',
  assistantText: 'Noted, using pnpm.',
  toolSummaries: [],
  at: '2026-11-03T10:00:00.000Z',
};

type Questions = Record<string, { type: string; criteria?: unknown }>;

/** A well-formed answer to every question, as Nace.AI documents them: each with a `confidence`. */
function answersTo(questions: Questions, legend: 'array' | 'object' = 'array') {
  return Object.fromEntries(
    Object.entries(questions).map(([id, q]) => {
      if (q.type === 'noul') return [id, { type: 'noul', noul: 0.9, confidence: 0.8 }];
      const labels = Array.isArray(q.criteria)
        ? q.criteria.map((_, i) => String(i))
        : Object.keys(q.criteria as object);
      const probabilities = Object.fromEntries(labels.map((l) => [l, 1 / labels.length]));
      return q.type === 'score'
        ? [
            id,
            {
              type: 'score',
              score: 2,
              confidence: 0.9,
              probabilities,
              legend:
                legend === 'array'
                  ? q.criteria
                  : Object.fromEntries((q.criteria as string[]).map((c, i) => [String(i), c])),
            },
          ]
        : [id, { type: 'choice', choice: labels[0], confidence: 0.9, probabilities }];
    }),
  );
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

interface Sent {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
  body: string;
}

/** A fetch that answers with `replies` in turn, then well; each reply is a response or a throw. */
function fakeNace(...replies: (() => Response | Promise<Response>)[]) {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body);
    sent.push({
      url: String(url),
      init: init!,
      headers: Object.fromEntries(new Headers(init?.headers)),
      body,
    });
    const reply = replies[sent.length - 1];
    if (reply !== undefined) return reply();
    return json({
      model: 'drex-max-v2.5',
      answers: answersTo((JSON.parse(body) as { questions: Questions }).questions),
    });
  }) as typeof fetch;
  return { sent, drex: drexDecider({ apiKey: KEY, fetch: fetchFn }), fetchFn };
}

const failure = async (p: Promise<unknown>): Promise<DecideError> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(DecideError);
  return e as DecideError;
};

afterEach(() => {
  vi.useRealTimers();
});

describe('drexDecider', () => {
  describe('drex.sends-the-same-questions-as-jev', () => {
    const golden = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, '..', 'test', 'fixtures', 'jev-requests.json'),
        'utf8',
      ),
    ) as {
      inputs: Record<string, { call: string; args: unknown[]; repeat?: Record<string, number> }>;
      requests: { direct: Record<string, { body?: string; bodySha256?: string }[]> };
    };
    const grow = (v: unknown, repeat: Record<string, number>): unknown =>
      Array.isArray(v)
        ? v.map((x) => grow(x, repeat))
        : typeof v === 'object' && v !== null
          ? Object.fromEntries(
              Object.entries(v).map(([k, x]) => [
                k,
                typeof x === 'string' ? x.repeat(repeat[k] ?? 1) : grow(x, repeat),
              ]),
            )
          : v;

    it.each(Object.keys(golden.inputs))('%s', async (name) => {
      const input = golden.inputs[name]!;
      const { sent, drex } = fakeNace();
      const call = drex[input.call as keyof DecisionController] as (
        ...args: unknown[]
      ) => Promise<unknown>;
      await call.apply(
        drex,
        input.args.map((a) => grow(a, input.repeat ?? {})),
      );
      // The same text, with Drex's model where Jev's was.
      const asJev = sent.map((s) => {
        expect(s.body).toMatch(/"model":"drex-max-v2\.5"\}$/);
        const body = s.body.replace(/"model":"[^"]+"\}$/, '"model":"jev-latest"}');
        return body.length > 8_000
          ? { bodySha256: createHash('sha256').update(body).digest('hex') }
          : { body };
      });
      expect(asJev).toEqual(
        golden.requests.direct[name]!.map(({ body, bodySha256 }) =>
          body === undefined ? { bodySha256 } : { body },
        ),
      );
      for (const s of sent) {
        expect(s.url).toBe('https://console.nace.ai/v1/systemone');
        expect(s.init.method).toBe('POST');
        expect(s.headers).toEqual({
          accept: 'application/json',
          authorization: `Bearer ${KEY}`,
          'content-type': 'application/json',
          'user-agent': `oortmem/${VERSION}`,
        });
      }
    });
  });

  it.each(['array', 'object'] as const)('drex.accepts-%s-legends', async (legend) => {
    const f = (async (_u: unknown, init?: RequestInit) =>
      json({
        answers: answersTo(
          (JSON.parse(String(init?.body)) as { questions: Questions }).questions,
          legend,
        ),
      })) as typeof fetch;
    const g = await drexDecider({ apiKey: KEY, fetch: f }).gate(obs);
    expect(g.shouldStore).toBe(0.9);
    expect(g.salience).toBeCloseTo(0.7);
  });

  describe('drex.says-which-model-answered', () => {
    async function told(...models: unknown[]): Promise<string[]> {
      const names: string[] = [];
      let n = 0;
      const f = (async (_u: unknown, init?: RequestInit) => {
        const { questions } = JSON.parse(String(init?.body)) as { questions: Questions };
        return json({ model: models[n++], answers: answersTo(questions) });
      }) as typeof fetch;
      const drex = drexDecider({ apiKey: KEY, fetch: f, onModel: (m) => void names.push(m) });
      for (const _ of models) expect((await drex.gate(obs)).shouldStore).toBe(0.9);
      return names;
    }

    it('by the name in each reply', async () => {
      expect(await told('drex-max-v2.5', 'drex-max-v3')).toEqual(['drex-max-v2.5', 'drex-max-v3']);
    });

    it('and nothing when the reply names none that can be shown', async () => {
      const unusable = [
        undefined,
        7,
        ['drex-max-v3'],
        '',
        'jev-1',
        'drex-\u001b[2J',
        `drex-${'x'.repeat(100)}`,
      ];
      expect(await told(...unusable)).toEqual([]);
    });

    it('for the gate only, whose answer the cut-off is applied to', async () => {
      const names: string[] = [];
      const { fetchFn, sent } = fakeNace();
      const drex = drexDecider({ apiKey: KEY, fetch: fetchFn, onModel: (m) => void names.push(m) });
      await drex.reconcile(obs, []);
      await drex.sufficient!({ query: 'which port', memories: [], cold: [] });
      expect([sent.length, names]).toEqual([2, []]);
      await drex.gate(obs);
      expect(names).toEqual(['drex-max-v2.5']);
    });

    it('and keeps the answers when the listener throws', async () => {
      const { fetchFn, sent } = fakeNace();
      const onModel = () => {
        throw new Error('the listener broke');
      };
      const g = await drexDecider({ apiKey: KEY, fetch: fetchFn, onModel }).gate(obs);
      expect([g.shouldStore, sent.length]).toEqual([0.9, 1]);
    });

    it('not from a reply that failed', async () => {
      const names: string[] = [];
      const { fetchFn } = fakeNace(() =>
        json({ model: 'drex-max-v3' }, 529, { 'retry-after-ms': '1' }),
      );
      await drexDecider({ apiKey: KEY, fetch: fetchFn, onModel: (m) => void names.push(m) }).gate(
        obs,
      );
      expect(names).toEqual(['drex-max-v2.5']);
    });
  });

  describe('drex.the-cut-off-for-saving-a-turn', () => {
    /** Every yes or no question answered with `p`. */
    const sure = (p: number, sent: { body?: string } = {}) =>
      (async (_u: unknown, init?: RequestInit) => {
        sent.body = String(init?.body);
        const answers = answersTo((JSON.parse(sent.body) as { questions: Questions }).questions);
        for (const a of Object.values(answers) as { type: string; noul?: number }[])
          if (a.type === 'noul') a.noul = p;
        return json({ answers });
      }) as typeof fetch;

    /**
     * 0.07 was measured for one model, asked in one wording
     * (packages/bench/baselines/2026-12-29-gate-threshold-drex.md). `asked` is the hash that the
     * measured answers carry as `instructions`. When this fails, do not paste the new value: choose
     * and judge a threshold again by the rule in packages/bench/eval/decisions/README.md.
     */
    it('holds for the model and the wording it was measured with', async () => {
      const sent: { body?: string } = {};
      const g = await drexDecider({ apiKey: KEY, fetch: sure(0.9, sent) }).gate(obs);
      const { state, model, ...wording } = JSON.parse(sent.body!) as Record<string, unknown>;
      const asked = createHash('sha256').update(JSON.stringify(wording)).digest('hex').slice(0, 16);
      expect({ model, asked, state: Object.keys(state as object), storeAt: g.storeAt }).toEqual({
        model: 'drex-max-v2.5',
        asked: '19e84914380650e3',
        state: ['user', 'assistant', 'tools', 'at'],
        storeAt: 0.07,
      });
    });

    it.each([
      [0.2, 'yes'],
      [0.07, 'yes'],
      [0.069, 'no'],
    ])('records %d as %s, and moves no other question', async (p, answer) => {
      const g = await drexDecider({ apiKey: KEY, fetch: sure(p) }).gate(obs);
      expect(g).toMatchObject({ shouldStore: p, storeAt: 0.07 });
      const said = Object.fromEntries(g.decisions.map((d) => [d.question, d.answer]));
      expect(said).toEqual({
        should_store: answer,
        salience: 'important',
        type_semantic: 'no',
        type_episodic: 'no',
        type_procedural: 'no',
        type_preference: 'no',
        volatile: 'no',
      });
    });

    it('is asked for with a model that was not measured', async () => {
      const other = { apiKey: KEY, fetch: sure(0.2), model: 'drex-next' };
      expect(() => drexDecider(other)).toThrow(/`storeAt`.*"drex-next".*drex-max-v2\.5 only/);
      for (const storeAt of [0, -1, 1.1, NaN])
        expect(() => drexDecider({ ...other, storeAt }), String(storeAt)).toThrow(/`storeAt`/);
      const g = await drexDecider({ ...other, storeAt: 0.3 }).gate(obs);
      expect(g.storeAt).toBe(0.3);
      expect(g.decisions[0]).toMatchObject({ question: 'should_store', answer: 'no' });
    });
  });

  /** Two bad answers in a row: what each status becomes, how often it was asked, and the wait. */
  it.each([
    // status, headers, kind, requests, ms waited, holdQueue
    [401, {}, 'auth', 1, 0, true],
    [403, {}, 'auth', 1, 0, true],
    [402, {}, 'no-credit', 1, 0, true],
    [429, {}, 'rate-limit', 2, 500, true],
    [429, { 'retry-after-ms': '120' }, 'rate-limit', 2, 120, true],
    [429, { 'retry-after': '2' }, 'rate-limit', 2, 2_000, true],
    [429, { 'retry-after-ms': '120', 'retry-after': '3' }, 'rate-limit', 2, 120, true],
    [429, { 'retry-after': '6' }, 'rate-limit', 1, 0, true],
    [500, {}, 'server', 2, 500, false],
    [502, {}, 'server', 2, 500, true],
    [503, {}, 'server', 2, 500, true],
    [504, {}, 'server', 2, 500, true],
    [529, { 'retry-after-ms': '4000' }, 'server', 2, 4_000, true],
    [529, { 'retry-after-ms': '9000' }, 'server', 1, 0, true],
    [400, {}, 'bad-response', 1, 0, false],
    [404, {}, 'bad-response', 1, 0, false],
    [413, {}, 'bad-response', 1, 0, false],
    [422, {}, 'bad-response', 1, 0, false],
  ] as const)(
    'drex.maps-each-status: %i %o is %s, asked %i time(s)',
    async (status, headers, kind, requests, waited, hold) => {
      vi.useFakeTimers();
      const start = Date.now();
      const refuse = () => json({ error: { message: VENDOR_BODY, key: KEY } }, status, headers);
      const { sent, drex } = fakeNace(refuse, refuse, refuse);
      const failed = failure(drex.gate(obs));
      await vi.runAllTimersAsync();
      const e = await failed;
      expect(e).toMatchObject({ kind, status, holdQueue: hold });
      expect(sent).toHaveLength(requests);
      expect(Date.now() - start).toBe(waited);
      expect(e.message).toMatch(/^Drex decision call failed/);
      for (const text of [e.message, e.stack ?? '', JSON.stringify(e)]) {
        expect(text).not.toContain(KEY);
        expect(text).not.toContain(VENDOR_BODY);
        expect(text).not.toContain(obs.userText);
      }
    },
  );

  it.each([
    [401, /Nace\.AI did not accept the key\. Store a valid one with `oort keys set nace`/],
    [402, /The Nace\.AI account has no credit .*https:\/\/console\.nace\.ai/],
    [429, /Nace\.AI is limiting your requests\. .*try again/],
    [500, /Nace\.AI is busy or has a problem\. Try again later/],
    [503, /Nace\.AI is busy or has a problem\. Try again later/],
    ['network', /Nace\.AI could not be reached\. .*try again/],
    ['timeout', /Nace\.AI gave no answer in time\. Try again later/],
  ] as const)('drex.names-the-company-and-what-to-do: %s', async (what, said) => {
    vi.useFakeTimers();
    const reply = (): Response | Promise<Response> => {
      if (typeof what === 'number') return json({}, what);
      if (what === 'network') return Promise.reject(new TypeError('fetch failed'));
      return new Promise((_, reject) => {
        const { signal } = nace.sent.at(-1)!.init;
        signal!.addEventListener('abort', () => reject(signal!.reason as Error));
      });
    };
    const nace = fakeNace(reply, reply);
    const failed = failure(nace.drex.gate(obs));
    await vi.runAllTimersAsync();
    const e = await failed;
    expect(e.message).toMatch(said);
    expect(e.message).toMatch(/^Drex decision call failed/);
  });

  it('drex.a-retry-that-works-is-the-answer', async () => {
    vi.useFakeTimers();
    for (const first of [
      () => json({}, 503),
      () => json({}, 429),
      () => Promise.reject(new TypeError('fetch failed')),
    ]) {
      const { sent, drex } = fakeNace(first);
      const g = drex.gate(obs);
      await vi.runAllTimersAsync();
      expect((await g).shouldStore).toBe(0.9);
      expect(sent).toHaveLength(2);
      expect(sent[1]!.body).toBe(sent[0]!.body);
    }
  });

  it('drex.a-network-failure-is-retried-once-and-holds-the-queue', async () => {
    vi.useFakeTimers();
    const down = () => Promise.reject(new TypeError(`connect failed with ${KEY}`));
    const { sent, drex } = fakeNace(down, down, down);
    const failed = failure(drex.gate(obs));
    await vi.runAllTimersAsync();
    const e = await failed;
    expect(e).toMatchObject({ kind: 'network', status: undefined, holdQueue: true });
    expect(sent).toHaveLength(2);
  });

  describe('drex.one-deadline-covers-the-retry', () => {
    /** A request that never answers, and ends only when its signal does. */
    const silent = (sent: Sent[]) => (): Promise<Response> =>
      new Promise((_, reject) => {
        const { signal } = sent.at(-1)!.init;
        signal!.addEventListener('abort', () => reject(signal!.reason as Error));
      });

    it('a call that never answers ends at 30 s and is not retried', async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const replies: (() => Promise<Response>)[] = [];
      const { sent, drex } = fakeNace(() => replies[0]!());
      replies.push(silent(sent));
      const failed = failure(drex.gate(obs));
      await vi.runAllTimersAsync();
      expect(await failed).toMatchObject({ kind: 'timeout', holdQueue: true });
      expect(Date.now() - start).toBe(30_000);
      expect(sent).toHaveLength(1);
    });

    it('the retry has only what is left of the 30 s', async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const replies: (() => Promise<Response>)[] = [];
      const { sent, drex } = fakeNace(
        () =>
          new Promise((r) =>
            setTimeout(() => r(json({}, 503, { 'retry-after-ms': '4000' })), 20_000),
          ),
        () => replies[0]!(),
      );
      replies.push(silent(sent));
      const failed = failure(drex.gate(obs));
      await vi.runAllTimersAsync();
      expect(await failed).toMatchObject({ kind: 'timeout' });
      expect(Date.now() - start).toBe(30_000);
      expect(sent).toHaveLength(2);
    });

    it('a wait that would pass the deadline is not started', async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const { sent, drex } = fakeNace(
        () =>
          new Promise((r) =>
            setTimeout(() => r(json({}, 503, { 'retry-after-ms': '4000' })), 27_000),
          ),
      );
      const failed = failure(drex.gate(obs));
      await vi.runAllTimersAsync();
      expect(await failed).toMatchObject({ kind: 'server', status: 503 });
      expect(Date.now() - start).toBe(27_000);
      expect(sent).toHaveLength(1);
    });
  });

  describe('against a server on this machine', () => {
    let server: Server | undefined;
    const listen = async (handler: RequestListener): Promise<string> => {
      server = createServer(handler);
      await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    afterEach(async () => {
      server?.closeAllConnections();
      await new Promise((r) => (server === undefined ? r(undefined) : server.close(r)));
      server = undefined;
    });

    it('drex.refuses-a-redirect', async () => {
      const seen: string[] = [];
      const baseURL = await listen((req, res) => {
        seen.push(req.url ?? '');
        res.writeHead(307, { location: '/elsewhere' }).end();
      });
      const e = await failure(drexDecider({ apiKey: KEY, baseURL }).gate(obs));
      expect(e.kind).toBe('network');
      expect(new Set(seen)).toEqual(new Set(['/v1/systemone']));
    });

    it('drex.the-deadline-covers-a-body-that-never-ends', async () => {
      const baseURL = await listen((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' }).write('{"answers":');
      });
      const e = await failure(drexDecider({ apiKey: KEY, baseURL, timeoutMs: 300 }).gate(obs));
      expect(e.kind).toBe('timeout');
    });
  });

  it('drex.refuses-a-plain-http-host', () => {
    for (const baseURL of ['http://console.nace.ai', 'http://127.0.0.1.example.test', 'ftp://x']) {
      expect(() => drexDecider({ apiKey: KEY, baseURL }), baseURL).toThrow(/https/);
    }
    for (const baseURL of ['https://nace.example.test/', 'http://localhost:9', 'http://[::1]:9']) {
      expect(() => drexDecider({ apiKey: KEY, baseURL }), baseURL).not.toThrow();
    }
  });

  it('drex.a-malformed-answer-names-drex', async () => {
    const replies: (() => Response)[] = [
      () => new Response('<html>', { status: 200 }),
      () => json({ hello: 'world' }),
      () => json({ answers: { should_store: { type: 'noul', noul: 'yes' } } }),
    ];
    for (const reply of replies) {
      const { sent, drex } = fakeNace(reply);
      const e = await failure(drex.gate(obs));
      expect(e).toMatchObject({ kind: 'bad-response', holdQueue: false });
      expect(e.message).toMatch(/^Drex decision call failed \(bad-response/);
      expect(sent).toHaveLength(1);
    }
    const e = await failure(
      fakeNace().drex.judge!({ item: { summary: 'x' }, verdicts: ['one'], precedents: [] }),
    );
    expect(e.message).toBe('Drex decision call failed (bad-response)');
  });

  it('drex.a-missing-key-names-nace', () => {
    vi.stubEnv('NACE_API_KEY', '');
    vi.stubEnv('TYPESAFE_API_KEY', 'fake-typesafe-key');
    try {
      const make = () => drexDecider();
      expect(make).toThrow(MissingCredentialError);
      expect(make).toThrow(/^Missing NACE_API_KEY\. Set it with: oort keys set nace /);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('DecideError', () => {
  it('decide-error.jev-messages-are-as-they-were-and-never-hold-the-queue', () => {
    expect(new DecideError('server', 503).message).toBe(
      'Jev decision call failed (server, HTTP 503)',
    );
    expect(new DecideError('timeout').message).toBe('Jev decision call failed (timeout)');
    expect(new DecideError('rate-limit', 429, 'slow down').message).toBe('slow down');
    expect(new DecideError('auth', 401).holdQueue).toBe(false);
  });
});
