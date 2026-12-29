import * as path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { setAgentStar } from '@oortmem/core';
import { tmpdir } from '../../test/helpers.js';
import { fakeAdapters } from '../../test/helpers/sdk-fakes.js';
import { AGENT_JUDGMENTS_PER_DAY, reserveAgentJudgment } from '../judge-cap.js';
import { createOortWith } from './create.js';
import type { Oort } from './types.js';

/** Predictions from code: judge.apply keeps one, judge.resolve closes it, evalLive reports. */

// In the past: the store lists memories valid at the real time.
const NOW = new Date('2026-11-01T12:00:00.000Z');

async function handles(): Promise<{
  expert: Oort;
  agent: Oort;
  /** Another expert handle on the same home, held by `operator`, opened at `now`. */
  person: (operator: string, now?: Date) => Promise<Oort>;
  home: string;
}> {
  const root = tmpdir('oort-sdk-predictions-');
  const base = {
    mode: 'local' as const,
    home: path.join(root, 'home'),
    env: { HOME: root, OORT_NO_KEYCHAIN: '1' },
    config: { judge: { experts: ['ada'] } },
  };
  const deps = { adapters: fakeAdapters(), now: () => NOW };
  const expert = await createOortWith({ ...base, judge: { role: 'expert' } }, deps as never);
  const agent = await createOortWith(base, deps as never);
  const person = (operator: string, now = NOW) =>
    createOortWith({ ...base, judge: { role: 'expert', operator } }, {
      ...deps,
      now: () => now,
    } as never);
  return { expert, agent, person, home: base.home };
}

async function seed(oort: Oort): Promise<void> {
  for (const subject of [
    'Post says a vitamin cures the flu',
    'Post says a vitamin cures colds overnight',
    'Post says a miracle remedy cures the flu',
  ]) {
    await oort.judge.record({
      subject,
      verdict: 'rejected',
      reason: 'Health claim with no cited source.',
      criteria: ['no-source'],
      domain: 'content',
      by: 'ada',
    });
  }
}

/**
 * A copy of prediction `of`, resolved by an agent and unconfirmed, written straight into the
 * store file under an id that starts with `like`'s first eight characters. Returns its id.
 */
function agentResolvedCopy(home: string, of: string, like: string): string {
  const c = like.slice(9, 13) === 'ffff' ? '0000' : 'ffff';
  const pid = `${like.slice(0, 8)}-${c}-4000-8000-000000000000`;
  const db = new Database(path.join(home, 'oort.sqlite'));
  try {
    const row = db.prepare('SELECT record FROM predictions WHERE id = ?').get(of) as {
      record: string;
    };
    const record = {
      ...(JSON.parse(row.record) as object),
      id: pid,
      resolution: {
        verdict: 'approved',
        criteria: [],
        by: 'ada',
        at: NOW.toISOString(),
        via: 'mcp',
        agrees: false,
      },
    };
    db.prepare(
      `INSERT INTO predictions SELECT ?, level, org_id, customer_id, agent_id, hive_id, run_id,
         project_id, author_agent_id, created_at, expires_at, 1, ? FROM predictions WHERE id = ?`,
    ).run(pid, JSON.stringify(record), of);
  } finally {
    db.close();
  }
  return pid;
}

const item = { summary: 'Post says a vitamin cures the flu fast', domain: 'content' };

describe('sdk predictions', () => {
  it('sdk.predictions.apply-resolve-and-eval', async () => {
    const { expert, agent } = await handles();
    await seed(expert);
    const r = await expert.judge.apply(item);
    expect(r.predictionId).toEqual(expect.any(String));
    const pending = await expert.judge.listPredictions();
    expect(pending.predictions.map((p) => p.id)).toEqual([r.predictionId]);
    expect(pending.predictions[0]).toMatchObject({
      state: 'pending',
      item: { summary: item.summary, domain: 'content' },
      verdicts: ['approved', 'rejected'],
    });

    const reason = 'Satire account, labelled as parody.';
    const resolved = await expert.judge.resolve(r.predictionId!, {
      verdict: 'approved',
      reason,
      by: 'ada',
    });
    expect(resolved.agrees).toBe(r.prediction === undefined ? null : false);
    expect(resolved.judgment).toMatchObject({ outcome: 'added', status: 'recorded' });
    expect(resolved.prediction).toMatchObject({
      state: 'resolved',
      resolution: { verdict: 'approved', reason, by: 'ada', via: 'sdk', agentRecorded: false },
    });
    const listed = await expert.judge.list();
    expect(listed.judgments.find((j) => j.id === resolved.judgment!.id)).toMatchObject({ reason });

    await expect(
      expert.judge.resolve(r.predictionId!, { verdict: 'approved', by: 'ada' }),
    ).rejects.toMatchObject({ code: 'refused', reason: 'already-resolved' });
    await expect(
      expert.judge.resolve('00000000-dead', { verdict: 'approved', by: 'ada' }),
    ).rejects.toMatchObject({ code: 'not-found' });

    const report = await expert.judge.evalLive();
    expect(report.resolved).toBe(1);
    expect(report.pending).toBe(0);
    expect((await expert.judge.getPrediction(r.predictionId!)).state).toBe('resolved');
    expect(await expert.judge.forgetPrediction(r.predictionId!)).toEqual({
      id: r.predictionId,
      forgotten: true,
    });
    await expect(expert.judge.getPrediction(r.predictionId!)).rejects.toMatchObject({
      code: 'not-found',
    });
    await expert.close();
    await agent.close();
  });

  it('sdk.predictions.a-resolve-says-what-it-recorded-and-can-be-sent-again', async () => {
    const { expert, agent, person } = await handles();
    // The first item of a domain with verdicts of its own.
    const r = await expert.judge.apply(
      { summary: 'Contract without a liability cap', domain: 'legal' },
      { verdicts: ['sign', 'escalate'] },
    );
    expect(r).toMatchObject({ why: 'no-precedents', kept: true });
    expect((await expert.judge.getPrediction(r.predictionId!)).verdicts).toEqual([
      'sign',
      'escalate',
    ]);
    const input = { verdict: 'escalate', reason: 'No cap on liability.', by: 'ada' };
    const first = await expert.judge.resolve(r.predictionId!, input);
    expect(first).toMatchObject({ changed: true, recorded: true, judgment: { outcome: 'added' } });
    expect(first).not.toHaveProperty('notRecorded');
    expect(await expert.judge.resolve(r.predictionId!, input)).toEqual({
      ...first,
      changed: false,
      judgment: { ...first.judgment, outcome: 'unchanged' },
    });
    // Another person who decides the same thing is told that it was decided already.
    const grace = await person('grace');
    for (const [h, i] of [
      [grace, input],
      [expert, { ...input, by: 'bo' }],
      [expert, { ...input, reviewer: 'desk-2' }],
    ] as const) {
      await expect(h.judge.resolve(r.predictionId!, i)).rejects.toMatchObject({
        code: 'refused',
        reason: 'already-resolved',
      });
    }

    const next = await expert.judge.apply(item);
    expect(
      await expert.judge.resolve(next.predictionId!, { verdict: 'approved', by: 'ada' }),
    ).toMatchObject({ changed: true, recorded: false, notRecorded: 'no-reason' });
    await expect(expert.judge.apply(item, { verdicts: ['one'] })).rejects.toMatchObject({
      code: 'usage',
      reason: 'invalid-argument',
    });
    await expert.close();
    await agent.close();
    await grace.close();
  });

  it('sdk.predictions.an-agent-can-send-its-resolve-again-with-no-slot-left', async () => {
    const { expert, agent, home } = await handles();
    await seed(expert);
    const r = await agent.judge.apply(item);
    const input = { verdict: 'approved', reason: 'Labelled satire.', by: 'ada' };
    const first = await agent.judge.resolve(r.predictionId!, input);
    const day = NOW.toISOString().slice(0, 10);
    for (let i = 1; i < AGENT_JUDGMENTS_PER_DAY; i++) await reserveAgentJudgment(home, day);
    expect(await agent.judge.resolve(r.predictionId!, input)).toMatchObject({
      changed: false,
      judgment: { id: first.judgment!.id, status: 'agent-recorded' },
    });
    await expert.close();
    await agent.close();
  });

  it('sdk.predictions.a-person-overrules-an-agents-resolve-after-the-30-days', async () => {
    const { expert, agent, person } = await handles();
    await seed(expert);
    const summary = 'Satire post about a vitamin that cures the flu';
    const answered = (await agent.judge.apply({ summary, domain: 'content' })).predictionId!;
    const open = (await agent.judge.apply({ summary, domain: 'content' })).predictionId!;
    const decision = { verdict: 'approved', reason: 'Satire.', by: 'ada' };
    await agent.judge.resolve(answered, decision);

    const late = await person('grace', new Date('2026-12-11T12:00:00.000Z'));
    const r = await late.judge.resolve(answered, { verdict: 'rejected', by: 'ada' });
    expect(r).toMatchObject({ changed: true, prediction: { resolution: { verdict: 'rejected' } } });
    // One nobody decided still expires.
    await expect(late.judge.resolve(open, decision)).rejects.toMatchObject({ reason: 'expired' });
  });

  it('sdk.predictions.an-agent-resolve-is-unconfirmed-until-an-expert-confirms', async () => {
    const { expert, agent } = await handles();
    await seed(expert);
    const r = await agent.judge.apply(item);
    await expect(
      agent.judge.resolve(r.predictionId!, { verdict: 'approved', by: 'bo', reason: 'No.' }),
    ).rejects.toMatchObject({ code: 'refused', reason: 'not-an-expert' });
    // The agent role names a prediction by its whole id.
    await expect(
      agent.judge.resolve(r.predictionId!.slice(0, 8), { verdict: 'approved', by: 'ada' }),
    ).rejects.toMatchObject({ code: 'not-found' });
    // It may forget a pending prediction, never a resolved one.
    const spare = await agent.judge.apply({ ...item, summary: 'Post says a vitamin cures colds' });
    expect(await agent.judge.forgetPrediction(spare.predictionId!)).toEqual({
      id: spare.predictionId,
      forgotten: true,
    });
    const resolved = await agent.judge.resolve(r.predictionId!, {
      verdict: 'approved',
      by: 'ada',
      reason: 'Labelled satire.',
    });
    expect(resolved.prediction.resolution).toMatchObject({ via: 'mcp', agentRecorded: true });
    expect(resolved.judgment?.status).toBe('agent-recorded');
    expect((await expert.judge.evalLive()).agentResolvedExcluded).toBe(1);
    await expect(agent.judge.forgetPrediction(r.predictionId!)).rejects.toMatchObject({
      code: 'refused',
      reason: 'expert-only',
    });
    await expect(agent.judge.confirm(r.predictionId!)).rejects.toMatchObject({
      reason: 'expert-only',
    });
    expect(await expert.judge.confirm(r.predictionId!)).toEqual({
      id: r.predictionId,
      changed: true,
    });
    const after = await expert.judge.evalLive();
    expect(after.resolved).toBe(1);
    expect(after.agentResolvedExcluded).toBe(0);
    const j = (await expert.judge.list()).judgments.find((x) => x.id === resolved.judgment!.id);
    expect(j?.confirmed).toBe(true);
    await expert.close();
    await agent.close();
  });
  it('sdk.predictions.confirm-refuses-a-prefix-of-both-a-judgment-and-a-prediction', async () => {
    const { expert, agent, home } = await handles();
    await seed(expert);
    const jid = (await expert.judge.list()).judgments[0]!.id;
    const r = await expert.judge.apply(item);
    // A copy of that prediction, resolved by an agent, whose id starts like the judgment's.
    const pid = agentResolvedCopy(home, r.predictionId!, jid);
    await expect(expert.judge.confirm(jid.slice(0, 8))).rejects.toMatchObject({
      code: 'ambiguous-id',
      message: expect.stringMatching(/both a judgment and a prediction/),
    });
    expect((await expert.judge.getPrediction(pid)).resolution?.agentRecorded).toBe(true);
    expect((await expert.judge.evalLive()).agentResolvedExcluded).toBe(1);
    expect(await expert.judge.confirm(pid)).toEqual({ id: pid, changed: true });
    expect((await expert.judge.evalLive()).agentResolvedExcluded).toBe(0);
    await expert.close();
    await agent.close();
  });
  it('sdk.predictions.confirm-with-a-prefix-of-another-kind-of-memory-confirms-the-prediction', async () => {
    const { expert, agent, home } = await handles();
    await seed(expert);
    const fact = (await expert.remember(['The team ships on Fridays.'])).results[0]!.id!;
    expect(fact).toEqual(expect.any(String));
    const r = await expert.judge.apply(item);
    const pid = agentResolvedCopy(home, r.predictionId!, fact);
    // The prefix names a memory that is not a judgment, and a prediction: the prediction.
    expect(await expert.judge.confirm(fact.slice(0, 8))).toEqual({ id: pid, changed: true });
    expect((await expert.judge.getPrediction(pid)).resolution?.agentRecorded).toBe(false);
    await expert.close();
    await agent.close();
  });
});

describe('sdk predictions: a judgment the handle may not change', () => {
  it('sdk.predictions.a-refused-withdraw-purges-nothing', async () => {
    const root = tmpdir('oort-sdk-predictions-');
    const home = path.join(root, 'home');
    setAgentStar(home, 'cursor', true);
    const options = {
      mode: 'local' as const,
      home,
      env: { HOME: root, OORT_NO_KEYCHAIN: '1' },
      judge: { role: 'expert' as const },
    };
    const deps = { adapters: fakeAdapters(), now: () => NOW };
    const person = await createOortWith(options, deps as never);
    // It reads the person's Planet and writes its own Star.
    const star = await createOortWith({ ...options, agent: 'cursor' }, deps as never);
    await seed(person);
    const kept = (await person.judge.apply(item)).predictionId!;
    const ids = (await person.judge.list()).judgments.map((j) => j.id);
    for (const id of ids) {
      await expect(star.judge.withdraw(id)).rejects.toMatchObject({
        code: 'refused',
        reason: 'scope-denied',
      });
    }
    const p = await person.judge.getPrediction(kept);
    expect(p).toMatchObject({ state: 'pending', item: { summary: item.summary } });
    expect(await person.judge.resolve(kept, { verdict: 'approved', by: 'ada' })).toMatchObject({
      changed: true,
    });
    expect((await person.judge.list()).judgments).toHaveLength(ids.length);
  });
});

describe('sdk predictions: a purge that failed', () => {
  it('sdk.predictions.the-same-withdraw-finishes-a-purge-that-failed', async () => {
    const { createMemoryStore, localGrant, recordJudgment } = await import('@oortmem/core');
    const { makePrediction } = await import('@oortmem/core/store-conformance');
    const { withdraw } = await import('./judge.js');
    const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
    const grant = localGrant({ ...scope, projectIds: [null] });
    const store = createMemoryStore({ now: () => NOW });
    const { memory } = await recordJudgment(
      { subject: 'Post', verdict: 'rejected', reason: 'No source.', domain: 'content', by: 'ada' },
      { store, grant, scope, now: NOW, via: 'sdk' },
    );
    const purge = store.purgePredictionsCiting!.bind(store);
    let calls = 0;
    const failing = {
      ...store,
      async purgePredictionsCiting(...args: Parameters<typeof purge>) {
        calls++;
        return calls === 2 ? { purged: [], leftover: ['p1'] } : purge(...args);
      },
    };
    const ctx = {
      engine: { mode: 'local', store: failing },
      principal: { grant },
      judge: { role: 'expert', operator: 'grace' },
      now: () => NOW,
    };
    await expect(withdraw(ctx as never, memory.id)).rejects.toMatchObject({
      name: 'PredictionPurgeError',
    });
    // Written past the store's own check, as the text the failed purge left behind.
    await store.putPrediction!(grant, makePrediction({ id: 'p1', precedentIds: [memory.id] }));
    expect(await withdraw(ctx as never, memory.id)).toMatchObject({ changed: false, by: null });
    expect((await store.getPrediction!(grant, 'p1'))?.purged?.by).toBe('grace');
  });
});

describe('sdk predictions: a judgment that keeps changing', () => {
  it('sdk.predictions.a-withdraw-that-could-not-land-is-a-retryable-conflict', async () => {
    const { createMemoryStore, localGrant, recordJudgment } = await import('@oortmem/core');
    const { withdraw } = await import('./judge.js');
    const { toOortError } = await import('./errors.js');
    const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
    const grant = localGrant({ ...scope, projectIds: [null] });
    const store = createMemoryStore({ now: () => NOW });
    const { memory } = await recordJudgment(
      { subject: 'Post', verdict: 'rejected', reason: 'No source.', domain: 'content', by: 'ada' },
      { store, grant, scope, now: NOW, via: 'sdk' },
    );
    const busy = {
      ...store,
      // As when another write always lands first.
      upsertManyIfUnchanged: async () => ({ skipped: [memory.id] }),
    };
    const ctx = {
      engine: { mode: 'local', store: busy },
      principal: { grant },
      judge: { role: 'expert', operator: 'grace' },
      now: () => NOW,
    };
    const e = await withdraw(ctx as never, memory.id).then(() => undefined, toOortError);
    expect(e).toMatchObject({ code: 'refused', reason: 'conflict', retryable: true });
    expect(e?.message).toMatch(/judgment/);
    expect((await store.get(grant, memory.id))?.judgment?.withdrawn).toBeUndefined();
  });
});

describe('sdk predictions: an agent forget', () => {
  it('sdk.predictions.an-agent-forget-leaves-a-prediction-resolved-meanwhile', async () => {
    const { createMemoryStore, localGrant } = await import('@oortmem/core');
    const { makePrediction } = await import('@oortmem/core/store-conformance');
    const { forgetPrediction } = await import('./judge.js');
    const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
    const grant = localGrant({ ...scope, projectIds: [null] });
    const store = createMemoryStore({ now: () => NOW });
    const id = '0d6f3c1e-2b4a-4c8d-9e7f-1a2b3c4d5e6f';
    await store.putPrediction!(grant, makePrediction({ id, scope }), { revision: null });
    // A person resolves it after the agent read it, before the agent's delete runs.
    const racing = {
      ...store,
      async forgetPrediction(g: typeof grant, pid: string, expect?: { revision: number }) {
        const p = (await store.getPrediction!(g, pid))!;
        const resolution = {
          verdict: 'approved',
          criteria: [],
          by: 'ada',
          at: NOW.toISOString(),
          via: 'cli' as const,
          agrees: false,
        };
        await store.putPrediction!(
          g,
          { ...p, resolution, revision: p.revision + 1 },
          { revision: p.revision },
        );
        return store.forgetPrediction!(g, pid, expect);
      },
    };
    const ctx = {
      engine: { mode: 'local', store: racing },
      principal: { grant },
      judge: { role: 'agent' },
    };
    await expect(forgetPrediction(ctx as never, id)).rejects.toMatchObject({
      reason: 'expert-only',
    });
    expect((await store.getPrediction!(grant, id))?.resolution?.by).toBe('ada');
  });
});
