/**
 * Saving with a Nace key and neither a TypeSafe key nor an Oort login (CON-216), through the real
 * wiring, the real Drex client and a real store. Embedding and writing are fakes; Nace.AI is a fake
 * `fetch`, and any request to another host fails the test.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Embedder, MemoryWriter } from '@oortmem/core';
import { data, failed, fakeIo, tmpdir } from '../test/helpers.js';
import { runCli } from './program.js';
import { wire } from './wire.js';

const KEY = 'fake-nace-key';
const VENDOR_BODY = 'vendor-body-that-must-not-be-shown';

interface Question {
  type: 'noul' | 'score' | 'choice';
  criteria?: Record<string, string> | string[];
}
type Reply = (questions: Record<string, Question>) => Response;

/** Answers as Nace.AI documents them. `choose` picks a choice's label; every "keep it?" is a yes. */
const answering =
  (choose: (id: string, labels: string[]) => string): Reply =>
  (questions) =>
    Response.json({
      model: 'drex-max-v2.5',
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, q]) => {
          if (q.type === 'noul') return [id, { type: 'noul', noul: 0.95, confidence: 0.9 }];
          const labels = Object.keys(q.criteria ?? {});
          const pick = q.type === 'score' ? labels.at(-1)! : choose(id, labels);
          const probabilities = Object.fromEntries(
            labels.map((l) => [l, l === pick ? 0.9 : 0.1 / (labels.length - 1)]),
          );
          return q.type === 'score'
            ? [id, { type: 'score', score: Number(pick), confidence: 0.9, probabilities }]
            : [id, { type: 'choice', choice: pick, confidence: 0.9, probabilities }];
        }),
      ),
    });

const refusing =
  (status: number): Reply =>
  () =>
    Response.json(
      { error: { message: `${VENDOR_BODY} ${KEY}` } },
      { status, headers: { 'retry-after-ms': '1' } },
    );

/** One vector for every text, so each new fact has the others as candidates. */
const embedder: Embedder = {
  dimension: 512,
  embed: async (texts) => texts.map(() => new Int8Array(512).fill(10)),
};

/** Writes the fact it was told, so what is stored can be read back. */
const writer: MemoryWriter = {
  async write(obs) {
    const text = obs.assistantText.replace(/^Noted: /, '');
    return { text, stub: text.slice(0, 20), entities: [], type: 'semantic' };
  },
};

function machine(home?: unknown) {
  const root = tmpdir('oort-nace-');
  const cwd = path.join(root, 'project');
  const oortHome = path.join(root, 'oort-home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(oortHome, { mode: 0o700 });
  if (home !== undefined)
    fs.writeFileSync(path.join(oortHome, 'config.json'), JSON.stringify(home));
  const requests: { url: string; authorization: string | null }[] = [];
  let reply = answering((_id, labels) => labels[0]!);
  const naceOnly = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    if (new URL(url).host !== 'console.nace.ai') throw new Error(`a request went to ${url}`);
    return reply(
      (JSON.parse(String(init?.body)) as { questions: Record<string, Question> }).questions,
    );
  }) as typeof fetch;
  const run = async (args: string[]) => {
    const io = fakeIo({
      cwd,
      env: { HOME: root, OORT_HOME: oortHome, OORT_NO_KEYCHAIN: '1', NACE_API_KEY: KEY },
    });
    const code = await runCli(args, io, async (dir, opts) => {
      const w = await wire(dir, { ...opts, keychain: async () => undefined, fetch: naceOnly });
      return Object.assign(w, { embed: embedder, write: writer });
    });
    return { code, stdout: io.stdout, stderr: io.stderr };
  };
  return { requests, run, oortHome, answer: (r: Reply) => void (reply = r) };
}

const memories = (stdout: string): string[] =>
  (data(stdout)['memories'] as { text: string }[]).map((m) => m.text);

describe('a Nace key and no other way to decide', () => {
  it('nace-only.saves-a-memory-reconciles-the-next-and-recalls-both', async () => {
    const m = machine();
    const first = await m.run(['remember', 'The auth service listens on port 5582.', '--json']);
    expect(first.code).toBe(0);
    expect(data(first.stdout)).toMatchObject({ results: [{ outcome: 'added' }] });
    const afterFirst = m.requests.length;

    m.answer(answering((_id, labels) => labels.find((l) => /^add/i.test(l)) ?? labels[0]!));
    const second = await m.run(['remember', 'The billing service listens on port 7000.', '--json']);
    expect(data(second.stdout)).toMatchObject({ results: [{ outcome: 'added' }] });
    // The gate, then the reconcile against the first memory.
    expect(m.requests.length - afterFirst).toBe(2);

    const back = await m.run(['recall', 'service port', '--json']);
    expect(memories(back.stdout).sort()).toEqual([
      'The auth service listens on port 5582.',
      'The billing service listens on port 7000.',
    ]);
    for (const r of m.requests) {
      expect(r).toEqual({
        url: 'https://console.nace.ai/v1/systemone',
        authorization: `Bearer ${KEY}`,
      });
    }
  });

  it.each([
    [402, 1, /credit.*https:\/\/console\.nace\.ai/],
    [422, 1, /HTTP 422/],
    [429, 2, /HTTP 429/],
    [529, 2, /HTTP 529/],
  ])('nace-only.a-%i-saves-nothing-and-says-why', async (status, requests, said) => {
    const m = machine();
    m.answer(refusing(status));
    for (const json of [false, true]) {
      const before = m.requests.length;
      const r = await m.run([
        'remember',
        'The auth service listens on port 5582.',
        ...(json ? ['--json'] : []),
      ]);
      expect(r.code).not.toBe(0);
      const message = json ? failed(r, 'internal').message : r.stderr;
      expect(message).toMatch(/Drex/);
      expect(message).toMatch(said);
      expect(m.requests.length - before).toBe(requests);
      expect(r.stdout + r.stderr).not.toContain(KEY);
      expect(r.stdout + r.stderr).not.toContain(VENDOR_BODY);
      expect(r.stdout + r.stderr).not.toMatch(/typesafe|\bjev\b/i);
    }
    m.answer(answering((_id, labels) => labels[0]!));
    expect(memories((await m.run(['recall', 'port', '--json'])).stdout)).toEqual([]);
  });
});
