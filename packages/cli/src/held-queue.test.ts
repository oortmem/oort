/** What the hook queue does with a Drex call that fails (CON-216), through the real drain. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHookLogger, enqueueObservations } from '@oortmem/claude-code';
import { DECIDE_VENDORS, localScope, type Observation } from '@oortmem/core';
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
const hookChecks = async (m: Machine): Promise<Record<string, unknown>[]> =>
  (data((await m.run(['doctor', '--json'])).stdout)['checks'] as Record<string, unknown>[]).filter(
    (c) => c['group'] === 'hooks',
  );
const queueRow = async (m: Machine): Promise<Record<string, unknown> | undefined> =>
  (await hookChecks(m)).find((c) => c['name'] === 'queue');

afterEach(() => {
  vi.useRealTimers();
});

describe('doctor.the-queue-row-follows-the-last-drain', () => {
  const since = '2026-11-03 10:00 UTC';
  const waits = (because: string) =>
    `turns have been waiting to be saved since ${since} because ${because}; Oort tries again after the next Claude Code turn`;

  it.each<[string, [outcome: string, error?: string][], Record<string, unknown> | undefined]>([
    [
      'Oort Cloud signed out',
      [['held', 'OortCloudError:unauthorized:401']],
      { detail: waits('you are signed out of Oort Cloud'), fixCommand: 'oort login' },
    ],
    ['a hold with no reason', [['held']], { detail: waits('of an error (held)') }],
    [
      'a later drain that left the work to another',
      [['held', 'OortCloudError:busy:503'], ['locked']],
      { detail: waits('Oort Cloud did not answer') },
    ],
    ['a later drain that ran', [['held', 'DecideError:no-credit:402'], ['ok']], undefined],
    ['no drain yet', [], undefined],
  ])('%s', async (_name, drains, row) => {
    const m = machine();
    const at = new Date('2026-11-03T10:00:00.000Z');
    enqueueObservations(m.oortHome, 'session-1', localScope(), [turn(FACTS[0]!)], at);
    const log = createHookLogger(m.oortHome);
    for (const [outcome, error] of drains)
      log.write({
        event: 'drain',
        session: null,
        project: null,
        outcome,
        counts: {},
        timings: {},
        ...(error !== undefined && { error }),
      });
    const checks = await hookChecks(m);
    const found = checks.find((c) => c['name'] === 'queue');
    if (row === undefined) expect(found).toBeUndefined();
    else {
      expect(found).toMatchObject({ status: 'warn', ...row });
      expect(found?.['fixCommand']).toBe(row['fixCommand']);
      // Never "run: oort doctor" in doctor.
      expect(found?.['fix'] ?? '').not.toContain('doctor');
    }
    // One cause, one row, also once the queue has waited for over a day.
    expect(checks.filter((c) => c['name'] === 'hook runs')).toEqual([]);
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
    expect(lastDrain(m)).toBe('held');
    const row = await queueRow(m);
    expect(row).toMatchObject({
      status: 'warn',
      fix: `To check your account, go to: ${DECIDE_VENDORS.drex.keyUrl}`,
    });
    expect(row?.['detail']).toContain('your Nace.AI account has no credit or an unpaid invoice');

    m.answer(adds);
    await m.run(['hook', 'drain']);
    expect(waiting(m)).toEqual([]);
    expect(await saved(m)).toEqual([...FACTS].sort());
    expect(await queueRow(m)).toBeUndefined();
  });

  it.each([
    [401, 'Nace.AI refused your key', 'oort keys set nace'],
    [429, 'Nace.AI is limiting your requests', undefined],
    [529, 'Nace.AI is busy or cannot be reached', undefined],
  ])('queue.a-%i-keeps-every-turn-too', async (status, why, fix) => {
    const m = queued();
    m.answer(refusing(status));
    for (let i = 0; i < 4; i++) await m.run(['hook', 'drain']);
    expect(waiting(m).map((l) => l['attempts'])).toEqual([0, 0]);
    expect(lastDrain(m)).toBe('held');
    const row = await queueRow(m);
    expect(row).toMatchObject({
      status: 'warn',
      detail: expect.stringContaining(`because ${why};`) as string,
    });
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
    // Two a drain: the second turn shows that it is not the first one's fault.
    expect(m.requests).toHaveLength(8);
    expect(waiting(m).map((l) => l['attempts'])).toEqual([0, 0]);
    expect(waiting(m).map((l) => (l['obs'] as Observation).userText)).toEqual(
      FACTS.map((f) => turn(f).userText),
    );
    expect(dead(m)).toEqual([]);

    m.answer(adds);
    await m.run(['hook', 'drain']);
    expect(await saved(m)).toEqual([...FACTS].sort());
  });
});
