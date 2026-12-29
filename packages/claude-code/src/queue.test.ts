import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { localScope, type Observation } from '@oortmem/core';
import {
  AWS_KEY,
  SESSION,
  fakeWriter,
  makeDeps,
  newCalls,
  queueLines,
  readLog,
  tempHome,
  writeTranscript,
  type TempHome,
} from '../test/helpers.js';
import { handleStop } from './hooks.js';
import { drainQueue, enqueueObservations } from './queue.js';
import { localGrant } from '@oortmem/core';

function obs(i: number, session = SESSION): Observation {
  return {
    userText: `question ${i}`,
    assistantText: `answer ${i}`,
    toolSummaries: [],
    sessionId: session,
    turnRef: `a${i}`,
    at: new Date(Date.UTC(2026, 9, 1, 12, 0, i)).toISOString(),
  };
}

function enqueue(t: TempHome, n: number, session = SESSION, from = 0): void {
  enqueueObservations(
    t.config.home,
    session,
    localScope(),
    Array.from({ length: n }, (_, i) => obs(from + i, session)),
  );
}

const lockFile = (t: TempHome) => path.join(t.home, 'queue', '.lock');

describe('drainQueue', () => {
  it('drain.observes-and-removes-lines', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    await handleStop(
      { transcript_path: transcript, session_id: SESSION, cwd: t.cwd, stop_hook_active: false },
      deps,
    );
    const r = await drainQueue(deps);
    expect(r).toEqual({ processed: 5, failed: 0, remaining: 0 });
    expect(fs.existsSync(path.join(t.home, 'queue', `${SESSION}.jsonl`))).toBe(false);
    const stored = await deps.store.list(
      localGrant({
        orgId: 'local',
        customerId: 'self',
        agentId: 'claude-code',
        projectIds: [null],
      }),
    );
    expect(stored).toHaveLength(5);
    expect(stored.every((m) => m.source.harness === 'claude-code')).toBe(true);
    expect(stored.map((m) => m.source.turnRef).sort()).toEqual([
      'a-0001c',
      'a-0002',
      'a-0003b',
      'a-0014',
      'a-0015',
    ]);
    expect(fs.existsSync(lockFile(t))).toBe(false);
    expect(readLog(t.home).at(-1)).toMatchObject({
      event: 'drain',
      outcome: 'ok',
      counts: { processed: 5, failed: 0, remaining: 0 },
    });
  });

  it('drain.writes-to-claude-codes-star-when-it-keeps-one', async () => {
    // CON-62: `oort connect claude-code --star` keeps Claude Code's new memories in its Star.
    const t = tempHome();
    const deps = { ...makeDeps(t), home: 'star' as const };
    enqueue(t, 2);
    expect(await drainQueue(deps)).toEqual({ processed: 2, failed: 0, remaining: 0 });
    const person = { orgId: 'local', customerId: 'self', projectIds: [null] };
    const stored = await deps.store.list(localGrant({ ...person, agentId: 'claude-code' }));
    expect(stored).toHaveLength(2);
    expect(stored.every((m) => m.address?.level === 'agent')).toBe(true);
    // Another agent of the same person reads the Planet, never Claude Code's Star.
    expect(await deps.store.list(localGrant({ ...person, agentId: 'codex' }))).toEqual([]);
  });

  it('drain.a-star-agent-in-cloud-mode-saves-nothing-and-keeps-the-queue', async () => {
    // Oort Cloud has no Stars: saving would put Claude Code's private memories on the Planet.
    const t = tempHome();
    const observed: unknown[] = [];
    const deps = {
      ...makeDeps(t),
      home: 'star' as const,
      remote: {
        recall: async () => ({ memories: [], timings: {} }),
        sessionMemories: async () => [],
        observe: async (o: Observation) => void observed.push(o),
      },
    };
    enqueue(t, 2);
    expect(await drainQueue(deps)).toEqual({ processed: 0, failed: 0, remaining: 2 });
    expect(observed).toEqual([]);
    expect(readLog(t.home).at(-1)).toMatchObject({ outcome: 'drain-skipped:star-in-cloud' });
    // A Planet agent drains to the cloud as before.
    expect(await drainQueue({ ...deps, home: 'planet' })).toMatchObject({ processed: 2 });
    expect(observed).toHaveLength(2);
  });

  it('drain.oldest-file-first', async () => {
    const t = tempHome();
    const calls = newCalls();
    const deps = makeDeps(t, { calls });
    enqueue(t, 1, 'session-new', 50);
    enqueue(t, 1, 'session-old', 10);
    const q = path.join(t.home, 'queue');
    fs.utimesSync(path.join(q, 'session-new.jsonl'), new Date(), new Date());
    fs.utimesSync(path.join(q, 'session-old.jsonl'), new Date(0), new Date(0));
    await drainQueue(deps);
    expect(calls.written.map((o) => o.turnRef)).toEqual(['a10', 'a50']);
  });

  it('drain.lock-prevents-concurrent', async () => {
    const t = tempHome();
    enqueue(t, 3);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const calls = newCalls();
    const slow = makeDeps(t, { calls });
    const blocking = {
      ...slow,
      write: {
        async write(o: Observation, a: 'ADD' | 'UPDATE' | 'SUPERSEDE') {
          await gate;
          return fakeWriter(calls).write(o, a);
        },
      },
    };
    const first = drainQueue(blocking);
    await new Promise((r) => setTimeout(r, 20));
    expect(fs.existsSync(lockFile(t))).toBe(true);
    const second = await drainQueue(makeDeps(t));
    expect(second).toEqual({ processed: 0, failed: 0, remaining: 3 });
    release();
    expect(await first).toEqual({ processed: 3, failed: 0, remaining: 0 });
    expect(readLog(t.home).map((l) => l.outcome)).toEqual(['locked', 'ok']);
  });

  it('drain.breaks-stale-lock', async () => {
    const t = tempHome();
    enqueue(t, 2);
    fs.writeFileSync(lockFile(t), '12345\n');
    const old = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(lockFile(t), old, old);
    expect(await drainQueue(makeDeps(t))).toEqual({ processed: 2, failed: 0, remaining: 0 });

    fs.writeFileSync(lockFile(t), '12345\n');
    enqueue(t, 1);
    expect(await drainQueue(makeDeps(t))).toEqual({ processed: 0, failed: 0, remaining: 1 });
  });

  it('drain.dead-letters-after-3-failures', async () => {
    const t = tempHome();
    enqueue(t, 1);
    enqueue(t, 1, 'other', 7);
    const calls = newCalls();
    const deps = makeDeps(t, { calls });
    const failing = { ...deps, write: fakeWriter(calls, () => true) };
    expect(await drainQueue(failing)).toEqual({ processed: 0, failed: 2, remaining: 2 });
    expect(queueLines(t.home)[0]).toMatchObject({ attempts: 1 });
    expect(await drainQueue(failing)).toEqual({ processed: 0, failed: 2, remaining: 2 });
    expect(await drainQueue(failing)).toEqual({ processed: 0, failed: 2, remaining: 0 });
    expect(queueLines(t.home)).toEqual([]);
    const dead = path.join(t.home, 'queue', 'dead', `${SESSION}.jsonl`);
    const deadLines = fs.readFileSync(dead, 'utf8').trim().split('\n');
    expect(deadLines).toHaveLength(1);
    expect(JSON.parse(deadLines[0] ?? '')).toMatchObject({ attempts: 3, obs: { turnRef: 'a0' } });
    if (process.platform !== 'win32') {
      expect(fs.statSync(dead).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(dead)).mode & 0o777).toBe(0o700);
    }
    const deadLog = readLog(t.home).filter((l) => l.outcome === 'dead-lettered');
    expect(deadLog).toHaveLength(1);
    expect(deadLog[0]?.counts).toEqual({ lines: 2 });
    expect(deadLog[0]?.ids).toHaveLength(2);
    const raw = fs.readFileSync(path.join(t.home, 'logs', 'hooks.log'), 'utf8');
    expect(raw).not.toContain('question');
  });

  it('drain.skips-without-adapters', async () => {
    const t = tempHome();
    enqueue(t, 2);
    const before = fs.readFileSync(path.join(t.home, 'queue', `${SESSION}.jsonl`), 'utf8');
    for (const missing of ['decide', 'write', 'embed'] as const) {
      const { [missing]: _gone, ...deps } = makeDeps(t);
      expect(await drainQueue(deps)).toEqual({ processed: 0, failed: 0, remaining: 2 });
    }
    expect(fs.readFileSync(path.join(t.home, 'queue', `${SESSION}.jsonl`), 'utf8')).toBe(before);
    expect(readLog(t.home).map((l) => l.outcome)).toEqual(
      Array(3).fill('drain-skipped:missing-adapters'),
    );
  });

  it('drain.at-most-50-per-run', async () => {
    const t = tempHome();
    enqueue(t, 35, 's1');
    enqueue(t, 25, 's2', 100);
    const calls = newCalls();
    expect(await drainQueue(makeDeps(t, { calls }))).toEqual({
      processed: 50,
      failed: 0,
      remaining: 10,
    });
    expect(await drainQueue(makeDeps(t, { calls }))).toEqual({
      processed: 10,
      failed: 0,
      remaining: 0,
    });
    expect(calls.write).toBe(60);
  });

  it('drain.keeps-lines-appended-during-drain', async () => {
    const t = tempHome();
    enqueue(t, 2);
    const calls = newCalls();
    const deps = makeDeps(t, { calls });
    let appended = false;
    const appending = {
      ...deps,
      write: {
        async write(o: Observation, a: 'ADD' | 'UPDATE' | 'SUPERSEDE') {
          if (!appended) {
            appended = true;
            enqueue(t, 1, SESSION, 99);
          }
          return fakeWriter(calls).write(o, a);
        },
      },
    };
    expect(await drainQueue(appending)).toEqual({ processed: 2, failed: 0, remaining: 1 });
    expect(queueLines(t.home).map((l) => (l['obs'] as { turnRef: string }).turnRef)).toEqual([
      'a99',
    ]);
  });

  it('drain.dead-letters-corrupt-lines', async () => {
    const t = tempHome();
    enqueue(t, 1);
    fs.appendFileSync(path.join(t.home, 'queue', `${SESSION}.jsonl`), 'garbage line\n{"v":1}\n');
    const r = await drainQueue(makeDeps(t));
    expect(r).toEqual({ processed: 1, failed: 2, remaining: 0 });
    const dead = fs.readFileSync(path.join(t.home, 'queue', 'dead', `${SESSION}.jsonl`), 'utf8');
    expect(dead.trim().split('\n')).toHaveLength(2);
  });

  it('drain.empty-queue', async () => {
    const t = tempHome();
    expect(await drainQueue(makeDeps(t))).toEqual({ processed: 0, failed: 0, remaining: 0 });
  });
});

/** Only Drex's failures hold the queue. A held timeout is an outage, or one turn that is too slow. */
describe('drainQueue, when the decider times out (CON-216)', () => {
  const failure = (kind: string, holdQueue: boolean) =>
    Object.assign(new Error(kind), { name: 'DecideError', kind, holdQueue });
  const TIMEOUT = failure('timeout', true);

  /** A queue and a decider that fails as `answer` says; it answers where that is undefined. */
  function setup(files: Record<string, number[]>) {
    const t = tempHome();
    const calls = newCalls();
    let asked: number[] = [];
    let answer: (turn: number) => Error | undefined = () => undefined;
    const base = makeDeps(t, { calls });
    const deps = {
      ...base,
      decide: {
        ...base.decide!,
        async gate(o: Observation) {
          const turn = Number(o.turnRef!.slice(1));
          asked.push(turn);
          const e = answer(turn);
          if (e !== undefined) throw e;
          return base.decide!.gate(o);
        },
      },
    };
    const file = (session: string) => path.join(t.home, 'queue', `${session}.jsonl`);
    const add = (session: string, ...turns: number[]): void => {
      for (const i of turns)
        enqueueObservations(t.config.home, session, localScope(), [obs(i, session)]);
    };
    // Each file is older than the next one.
    for (const [at, [session, turns]] of Object.entries(files).entries()) {
      add(session, ...turns);
      fs.utimesSync(file(session), new Date(at * 1000), new Date(at * 1000));
    }
    return {
      t,
      add,
      file,
      saved: () => calls.written.map((o) => Number(o.turnRef!.slice(1))),
      /** What waits, as `turn` or `turn/attempts`, in the order of the file. */
      waits: (session: string) =>
        queueLines(t.home, session).map((l) => {
          const turn = (l['obs'] as { turnRef: string }).turnRef.slice(1);
          return l['attempts'] === 0 ? turn : `${turn}/${String(l['attempts'])}`;
        }),
      dead: () => {
        const dir = path.join(t.home, 'queue', 'dead');
        return fs.existsSync(dir)
          ? fs.readdirSync(dir).flatMap((f) =>
              fs
                .readFileSync(path.join(dir, f), 'utf8')
                .trim()
                .split('\n')
                .map((l) => Number((JSON.parse(l) as { obs: Observation }).obs.turnRef!.slice(1))),
            )
          : [];
      },
      /** One drain; returns the turns the decider was asked about. */
      async drain(how: (turn: number) => Error | undefined): Promise<number[]> {
        answer = how;
        asked = [];
        await drainQueue(deps);
        return asked;
      },
      outcome: () => readLog(t.home).findLast((l) => l.event === 'drain')?.outcome,
      /** The error the last drain logged: the notice and doctor say why from this. */
      error: () => readLog(t.home).findLast((l) => l.event === 'drain')?.error,
    };
  }
  const slow =
    (...turns: number[]) =>
    (turn: number) =>
      turns.includes(turn) ? TIMEOUT : undefined;

  it('timeout.an-outage-over-five-drains-keeps-the-order-and-the-attempts', async () => {
    const s = setup({ a: [1, 2, 3, 4, 5] });
    const before = fs.readFileSync(s.file('a'), 'utf8');
    const asked: number[][] = [];
    for (let i = 0; i < 5; i++) {
      asked.push(await s.drain(() => TIMEOUT));
      expect(s.outcome()).toBe('held');
      // After each one: five moves to the back would put five turns in order again.
      expect(s.waits('a')).toEqual(['1', '2', '3', '4', '5']);
    }
    expect(fs.readFileSync(s.file('a'), 'utf8')).toBe(before);
    expect(asked).toEqual(Array(5).fill([1, 2]));
    await s.drain(() => undefined);
    expect(s.saved()).toEqual([1, 2, 3, 4, 5]);
  });

  it('timeout.an-outage-that-starts-after-two-saved-turns-counts-nothing', async () => {
    const s = setup({ a: [1, 2, 3, 4, 5], b: [6] });
    const asked = await s.drain((turn) => (turn > 2 ? TIMEOUT : undefined));
    expect(s.saved()).toEqual([1, 2]);
    expect(s.waits('a')).toEqual(['3', '4', '5']);
    expect(s.waits('b')).toEqual(['6']);
    expect(asked).toEqual([1, 2, 3, 4]);
    expect(s.outcome()).toBe('held');
  });

  it('timeout.an-outage-across-files-of-one-turn-counts-nothing', async () => {
    const s = setup({ a: [1], b: [2], c: [3] });
    const asked: number[] = [];
    for (let i = 0; i < 5; i++) asked.push((await s.drain(() => TIMEOUT)).length);
    expect(['a', 'b', 'c'].map(s.waits)).toEqual([['1'], ['2'], ['3']]);
    expect(asked).toEqual([2, 2, 2, 2, 2]);
  });

  it.each<[string, Record<string, number[]>, turn: number, saved: number[], inPlace: string[]]>([
    ['first', { a: [1, 2, 3] }, 1, [2, 3], ['1/1']],
    ['in the middle', { a: [1, 2, 3] }, 2, [1, 3], ['2/1']],
    // Nothing comes after it that could show whose fault it is.
    ['last', { a: [1, 2, 3] }, 3, [1, 2], ['3']],
    ['last, with another file waiting', { a: [1, 2], b: [3, 4] }, 2, [1, 3, 4], ['2/1']],
    ['alone, with other files waiting', { a: [1], b: [2, 3], c: [4] }, 1, [2, 3, 4], ['1/1']],
  ])(
    'timeout.one-slow-turn-%s-blocks-no-other-and-is-set-aside',
    async (_, files, turn, ok, left) => {
      const s = setup(files);
      await s.drain(slow(turn));
      expect(s.saved()).toEqual(ok);
      expect(s.waits('a')).toEqual(left);
      // Alone it waits, however often it is tried. Each turn saved after it counts one attempt.
      for (let i = 0; i < 3; i++) await s.drain(slow(turn));
      expect(s.waits('a')).toEqual(left);
      const more = [11, 12, 13].slice(left[0]!.includes('/') ? 1 : 0);
      for (const next of more) {
        expect(s.dead()).toEqual([]);
        s.add('z', next);
        await s.drain(slow(turn));
      }
      expect(s.saved()).toEqual([...ok, ...more]);
      expect(s.dead()).toEqual([turn]);
      expect(fs.existsSync(s.file('a'))).toBe(false);
    },
  );

  it('timeout.a-slow-turn-keeps-its-place-while-the-run-goes-on', async () => {
    const s = setup({ a: [1, 2, 3, 4] });
    // 2 is too slow, 3 is saved, and 4 fails by itself.
    await s.drain((turn) => (turn === 4 ? failure('bad-response', false) : slow(2)(turn)));
    expect(s.saved()).toEqual([1, 3]);
    expect(s.waits('a')).toEqual(['2/1', '4/1']);
    expect(s.outcome()).toBe('ok');
  });

  it.each([
    ['held for another reason', failure('no-credit', true), ['1', '2', '3'], [1, 2]],
    ['failed by itself', failure('server', false), ['1', '2/1', '3/1'], [1, 2, 3]],
  ])('timeout.a-next-turn-that-is-%s-shows-nothing', async (_, next, left, asked) => {
    const s = setup({ a: [1, 2, 3] });
    expect(await s.drain((turn) => (turn === 1 ? TIMEOUT : next))).toEqual(asked);
    expect(s.waits('a')).toEqual(left);
    expect(s.outcome()).toBe('held');
  });

  /** What the writer's vendor answers: a failure that never holds the queue. */
  const WRITER = Object.assign(new Error('no'), { name: 'APIError', status: 529 });
  const NO_CREDIT = Object.assign(failure('no-credit', true), { status: 402 });
  // One entry a turn; `undefined` is a turn that is saved.
  it.each<[string, turns: (Error | undefined)[], outcome: string, error: string]>([
    ['the slow turn, not a later failure', [TIMEOUT, WRITER], 'held', 'DecideError:timeout'],
    ['a second timeout', [TIMEOUT, WRITER, TIMEOUT], 'held', 'DecideError:timeout'],
    ['another hold', [TIMEOUT, WRITER, NO_CREDIT], 'held', 'DecideError:no-credit:402'],
    ['three failures in a row', [TIMEOUT, WRITER, WRITER, WRITER], 'held', 'APIError:529'],
    ['a run that was not held', [TIMEOUT, undefined, WRITER], 'ok', 'APIError:529'],
  ])('timeout.the-log-names-what-stopped-the-run: %s', async (_, turns, outcome, error) => {
    const s = setup({ a: turns.map((_e, i) => i + 1) });
    await s.drain((turn) => turns[turn - 1]);
    expect([s.outcome(), s.error()]).toEqual([outcome, error]);
  });

  it('timeout.a-next-turn-that-was-dropped-without-a-question-shows-nothing', async () => {
    const s = setup({ a: [1, 2, 3] });
    // A rule newer than the line finds it all secret, so `observe` ends without asking anyone.
    const lines = fs.readFileSync(s.file('a'), 'utf8').split('\n');
    lines[1] = lines[1]!.replace('question 2', AWS_KEY).replace('answer 2', AWS_KEY);
    fs.writeFileSync(s.file('a'), lines.join('\n'));
    expect(await s.drain(() => TIMEOUT)).toEqual([1, 3]);
    expect(s.waits('a')).toEqual(['1', '3']);
  });

  it('timeout.two-slow-turns-side-by-side-look-like-an-outage-and-hold-only-their-own-file', async () => {
    const s = setup({ a: [1, 2, 3], b: [4, 5] });
    for (let i = 0; i < 6; i++) await s.drain(slow(1, 2));
    // A held file is written again, so it goes behind the other files.
    expect(s.saved()).toEqual([4, 5]);
    expect(s.waits('a')).toEqual(['1', '2', '3']);
  });

  it('timeout.a-turn-queued-behind-a-slow-one-meanwhile-is-kept', async () => {
    const s = setup({ a: [1], b: [2] });
    await s.drain((turn) => {
      if (turn === 2) s.add('a', 3);
      return slow(1)(turn);
    });
    expect(s.saved()).toEqual([2]);
    expect(s.waits('a')).toEqual(['1/1', '3']);
  });
});
