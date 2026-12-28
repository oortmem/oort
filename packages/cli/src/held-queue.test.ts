/** What the hook queue does with a Drex call that fails (CON-216), through the real drain. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHookLogger, enqueueObservations } from '@oortmem/claude-code';
import { localScope, type Observation } from '@oortmem/core';
import { answering, machine, refusing, type Reply } from '../test/fake-nace.js';
import { data } from '../test/helpers.js';
import { heldQueueChecks } from './commands/held-queue.js';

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
const queueRow = async (m: Machine): Promise<Record<string, unknown> | undefined> =>
  (data((await m.run(['doctor', '--json'])).stdout)['checks'] as Record<string, unknown>[]).find(
    (c) => c['group'] === 'hooks' && c['name'] === 'queue',
  );

afterEach(() => {
  vi.useRealTimers();
});

describe('doctor.the-queue-row-follows-the-last-drain', () => {
  /** One turn waits, and the log ends with these drain outcomes. */
  const rowAfter = (...outcomes: string[]) => {
    const { oortHome } = machine();
    enqueueObservations(oortHome, 'session-1', localScope(), [turn(FACTS[0]!)]);
    const log = createHookLogger(oortHome);
    for (const outcome of outcomes)
      log.write({ event: 'drain', session: null, project: null, outcome, counts: {}, timings: {} });
    return heldQueueChecks(oortHome);
  };
  const waitingRow = { detail: expect.stringMatching(/^1 turn waiting to be saved; /) as string };

  it.each([
    ['Oort Cloud refused the account', ['held:payment-required'], [waitingRow]],
    ['a hold that gave no reason', ['held'], [waitingRow]],
    ['a later drain that left the work to another', ['held:busy', 'locked'], [waitingRow]],
    ['a later drain that ran', ['held:no-credit', 'ok'], []],
    ['no drain yet', [], []],
  ])('%s', (_name, outcomes, rows) => {
    const got = rowAfter(...outcomes);
    expect(got).toMatchObject(rows);
    expect(got).toHaveLength(rows.length);
    expect(JSON.stringify(got)).not.toContain('Nace');
  });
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
    expect(lastDrain(m)).toBe('held:no-credit');
    expect(await queueRow(m)).toMatchObject({
      status: 'warn',
      detail:
        '2 turns waiting to be saved (the Nace.AI account has no credit); Oort tries again after the next Claude Code turn',
      fix: 'add credit at https://console.nace.ai',
    });

    m.answer(adds);
    await m.run(['hook', 'drain']);
    expect(waiting(m)).toEqual([]);
    expect(await saved(m)).toEqual([...FACTS].sort());
    expect(await queueRow(m)).toBeUndefined();
  });

  it.each([
    [401, 'held:auth', 'oort keys set nace'],
    [429, 'held:rate-limit', undefined],
    [529, 'held:server', undefined],
  ])('queue.a-%i-keeps-every-turn-too', async (status, outcome, fix) => {
    const m = queued();
    m.answer(refusing(status));
    for (let i = 0; i < 4; i++) await m.run(['hook', 'drain']);
    expect(waiting(m).map((l) => l['attempts'])).toEqual([0, 0]);
    expect(lastDrain(m)).toBe(outcome);
    const row = await queueRow(m);
    expect(row?.['status']).toBe('warn');
    expect(row?.['fixCommand']).toBe(fix);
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
      expect(await queueRow(m)).toBeUndefined();
    });

    it('a timeout', async () => {
      const m = queued();
      m.answer(
        failingOn(
          (_q, { signal }) =>
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason as Error)),
            ),
        ),
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      for (let i = 0; i < 3; i++) {
        let done = false;
        const drain = m.run(['hook', 'drain']).finally(() => (done = true));
        while (!done) await vi.advanceTimersByTimeAsync(1_000);
        await drain;
      }
      vi.useRealTimers();
      expect(dead(m).map((l) => l['attempts'])).toEqual([3]);
      expect(await saved(m)).toEqual([FACTS[1]]);
    });
  });
});
