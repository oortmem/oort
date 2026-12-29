import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Embedder, MemoryWriter } from '@oortmem/core';
import { runCli } from '../src/program.js';
import { wire, type WireFn } from '../src/wire.js';
import { fakeIo, tmpdir } from './helpers.js';

export const KEY = 'fake-nace-key';
export const VENDOR_BODY = 'vendor-body-that-must-not-be-shown';

interface Question {
  type: 'noul' | 'score' | 'choice';
  criteria?: Record<string, string> | string[];
}
/** `request` is the body as sent, and the signal that ends the call. */
export type Reply = (
  questions: Record<string, Question>,
  request: { body: string; signal: AbortSignal },
) => Response | Promise<Response>;

/**
 * Answers as Nace.AI documents them. `choose` picks a choice's label, `shouldStore` is how sure it
 * is that a turn is worth keeping, and `model` is the one it says answered (null: it says none).
 */
export const answering =
  (
    choose: (id: string, labels: string[]) => string,
    shouldStore = 0.95,
    model: string | null = 'drex-max-v2.5',
  ): Reply =>
  (questions) =>
    Response.json({
      ...(model !== null && { model }),
      answers: Object.fromEntries(
        Object.entries(questions).map(([id, q]) => {
          if (q.type === 'noul') {
            const noul = id === 'should_store' ? shouldStore : 0.95;
            return [id, { type: 'noul', noul, confidence: 0.9 }];
          }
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

export const refusing =
  (status: number): Reply =>
  () =>
    Response.json(
      { error: { message: `${VENDOR_BODY} ${KEY}` } },
      { status, headers: { 'retry-after-ms': '1' } },
    );

/** One vector for every text, so each new fact has the others as candidates. */
export const embedder: Embedder = {
  dimension: 512,
  embed: async (texts) => texts.map(() => new Int8Array(512).fill(10)),
};

/** Writes the fact it was told, so what is stored can be read back. */
export const writer: MemoryWriter = {
  async write(obs) {
    const text = obs.assistantText.replace(/^Noted: /, '');
    return { text, stub: text.slice(0, 20), entities: [], type: 'semantic' };
  },
};

export const CHOSE_DREX = { decide: { provider: 'drex' } };

/**
 * A machine that chose Drex and whose only key is Nace.AI's, answered by a fake that throws on a
 * request to any other host. The first label is chosen until `answer` says otherwise.
 */
export function machine() {
  const root = tmpdir('oort-nace-');
  const cwd = path.join(root, 'project');
  const oortHome = path.join(root, 'oort-home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(oortHome, { mode: 0o700 });
  fs.writeFileSync(path.join(oortHome, 'config.json'), JSON.stringify(CHOSE_DREX));
  const requests: { url: string; authorization: string | null }[] = [];
  let reply = answering((_id, labels) => labels[0]!);
  const naceOnly = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    if (new URL(url).host !== 'console.nace.ai') throw new Error(`a request went to ${url}`);
    const body = String(init?.body);
    const { questions } = JSON.parse(body) as { questions: Record<string, Question> };
    return reply(questions, { body, signal: init!.signal! });
  }) as typeof fetch;
  const wired: WireFn = async (dir, opts) => {
    const w = await wire(dir, { ...opts, keychain: async () => undefined, fetch: naceOnly });
    return Object.assign(w, { embed: embedder, write: writer });
  };
  const run = async (args: string[], env: Record<string, string> = { NACE_API_KEY: KEY }) => {
    const io = fakeIo({
      cwd,
      env: { HOME: root, OORT_HOME: oortHome, OORT_NO_KEYCHAIN: '1', ...env },
    });
    const code = await runCli(args, io, wired);
    return { code, stdout: io.stdout, stderr: io.stderr, io };
  };
  return { requests, run, cwd, oortHome, answer: (r: Reply) => void (reply = r) };
}
