/** What the hook queue does with a Drex call that fails (CON-216), through the real drain. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueObservations } from '@oortmem/claude-code';
import { localScope, type Observation } from '@oortmem/core';
import { answering, machine, refusing, type Reply } from '../test/fake-nace.js';
import { data } from '../test/helpers.js';

const FACTS = ['The auth service listens on port 5582.', 'The team deploys on Tuesdays.'];
const turn = (fact: string): Observation => ({
  userText: `Remember this: ${fact}`,
  assistantText: `Noted: ${fact}`,
  toolSummaries: [],
  at: '2026-11-03T10:00:00.000Z',
});
const adds = answering((_id, labels) => labels.find((l) => /^add/i.test(l)) ?? labels[0]!);

type Machine = ReturnType<typeof machine>;

function queued(): Machine {
  const m = machine();
  enqueueObservations(m.oortHome, 'session-1', localScope(), FACTS.map(turn));
  return m;
}
const lines = (dir: string): Record<string, unknown>[] =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n'))
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
    : [];
const waiting = (m: Machine) => lines(path.join(m.oortHome, 'queue'));
const dead = (m: Machine) => lines(path.join(m.oortHome, 'queue', 'dead'));
const lastDrain = (m: Machine): unknown =>
  fs
    .readFileSync(path.join(m.oortHome, 'logs', 'hooks.log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { event: string; outcome: string })
    .findLast((l) => l.event === 'drain')?.outcome;
const saved = async (m: Machine): Promise<string[]> =>
  (
    data((await m.run(['recall', 'auth port team deploys', '--json'])).stdout)['memories'] as {
      text: string;
    }[]
  )
    .map((x) => x.text)
    .sort();

afterEach(() => {
  vi.useRealTimers();
});

describe('the hook queue with Drex', () => {
  it('queue.an-account-out-of-credit-keeps-every-turn', async () => {
    const m = queued();
    m.answer(refusing(402));
    for (let i = 0; i < 5; i++) await m.run(['hook', 'drain']);
    // One request a drain, and no attempt is counted.
    expect(m.requests).toHaveLength(5);
    expect(waiting(m).map((l) => l['attempts'])).toEqual([0, 0]);
    expect(dead(m)).toEqual([]);
    expect(lastDrain(m)).toBe('held');

    m.answer(adds);
    await m.run(['hook', 'drain']);
    expect(waiting(m)).toEqual([]);
    expect(await saved(m)).toEqual([...FACTS].sort());
  });

  it.each([401, 429, 529])('queue.a-%i-keeps-every-turn-too', async (status) => {
    const m = queued();
    m.answer(refusing(status));
    for (let i = 0; i < 4; i++) await m.run(['hook', 'drain']);
    expect(waiting(m).map((l) => l['attempts'])).toEqual([0, 0]);
    expect(lastDrain(m)).toBe('held');
  });

  describe('queue.a-turn-that-always-fails-does-not-block-the-next', () => {
    /** Fails on the first fact, whatever the question, and answers the rest. */
    const failingOn =
      (how: Reply): Reply =>
      (questions, request) =>
        request.body.includes('5582') ? how(questions, request) : adds(questions, request);

    it.each([500, 422])('%i', async (status) => {
      const m = queued();
      m.answer(failingOn(refusing(status)));
      for (let i = 0; i < 3; i++) await m.run(['hook', 'drain']);
      expect(dead(m).map((l) => l['attempts'])).toEqual([3]);
      expect(waiting(m)).toEqual([]);
      expect(await saved(m)).toEqual([FACTS[1]]);
    });
  });

  it('queue.a-drain-that-gets-no-answer-keeps-every-turn', async () => {
    const m = queued();
    m.answer(
      (_q, { signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason as Error)),
        ),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (let i = 0; i < 4; i++) {
      let done = false;
      const drain = m.run(['hook', 'drain']).finally(() => (done = true));
      while (!done) await vi.advanceTimersByTimeAsync(1_000);
      await drain;
    }
    vi.useRealTimers();
    expect(m.requests).toHaveLength(4);
    expect(waiting(m).map((l) => l['attempts'])).toEqual([0, 0]);
    expect(dead(m)).toEqual([]);

    m.answer(adds);
    await m.run(['hook', 'drain']);
    expect(await saved(m)).toEqual([...FACTS].sort());
  });
});
