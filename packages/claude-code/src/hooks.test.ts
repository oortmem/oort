import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  confirmFeedback,
  dismissFeedback,
  linkProject,
  localScope,
  recordFeedback,
  retireFeedback,
  projectIdFor,
  type Embedder,
  type MemoryStore,
  type Reranker,
} from '@oortmem/core';
import { makeMemory, vec } from '@oortmem/core/store-conformance';
import {
  AWS_KEY,
  SESSION,
  fixtureText,
  makeDeps,
  mode,
  queueLines,
  readLog,
  tempHome,
  writeTranscript,
  type TempHome,
} from '../test/helpers.js';
import { random } from '../test/random-transcript.js';
import { fileOf, rowsOf } from '../test/rows.js';
import {
  RECALL_TIMEOUT_MS,
  STOP_MAX_BACKLOG,
  handleSessionStart,
  handleStop,
  handleUserPromptSubmit,
  runHook,
} from './hooks.js';
import { importTranscripts } from './import.js';
import { createHookLogger, errorCode } from './log.js';
import { READ_LIMITS } from './transcript-file.js';
import { TG } from '@oortmem/core/store-conformance';

const PORT_MEMORY = makeMemory({
  id: 'm-port',
  text: 'The auth service listens on port 4471.',
  stub: 'auth port 4471',
  entities: ['auth'],
  embedding: vec(100, 1, 1, 10),
});

async function withMemories(t: TempHome, ...ms: ReturnType<typeof makeMemory>[]) {
  const deps = makeDeps(t);
  for (const m of ms) await deps.store.upsert(TG, m);
  return deps;
}

/** The port memory with a person's link to a memory that holds no word of the prompt. */
async function linkedDeps(t: TempHome) {
  const deps = await withMemories(
    t,
    PORT_MEMORY,
    makeMemory({ id: 'm-db', text: 'It runs on Postgres 16.', stub: 'storage engine' }),
  );
  await deps.store.link!(TG, 'm-port', 'm-db', { assertedBy: 'user' });
  return deps;
}

/** Scores both memories above the relevance gate. */
const LINK_RERANK: Reranker = {
  rerank: async (_q, docs) => docs.map((d) => ({ id: d.id, score: d.id === 'm-port' ? 0.9 : 0.6 })),
};

function context(stdout: string, event: string): string {
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput: { hookEventName: string; additionalContext: string };
  };
  expect(Object.keys(parsed)).toEqual(['hookSpecificOutput']);
  expect(parsed.hookSpecificOutput.hookEventName).toBe(event);
  return parsed.hookSpecificOutput.additionalContext;
}

/** A store whose every method call is counted. */
function counted(store: MemoryStore): { store: MemoryStore; calls: string[] } {
  const calls: string[] = [];
  const proxy = new Proxy(store, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store: proxy, calls };
}

const prompt = (t: TempHome, text: string) => ({ prompt: text, cwd: t.cwd, session_id: SESSION });
const stopInput = (t: TempHome, transcript: string, active = false) => ({
  transcript_path: transcript,
  session_id: SESSION,
  cwd: t.cwd,
  stop_hook_active: active,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('UserPromptSubmit', () => {
  it('hook.prompt-emits-additional-context', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    const out = await handleUserPromptSubmit(
      prompt(t, 'which port does the auth service use?'),
      deps,
    );
    expect(out.exitCode).toBe(0);
    const ctx = context(out.stdout, 'UserPromptSubmit');
    expect(ctx).toContain('<oort-memory>');
    expect(ctx).toContain('The auth service listens on port 4471.');
    const [line] = readLog(t.home);
    expect(line).toMatchObject({
      event: 'UserPromptSubmit',
      session: SESSION,
      outcome: 'injected',
    });
    expect(line?.counts['memories']).toBe(1);
  });

  it('hook.prompt-records-access-only-for-injected-memories (CON-47)', async () => {
    const t = tempHome();
    const second = makeMemory({
      id: 'm-port-2',
      text: `The auth service port 4471 note ${'x'.repeat(400)}`,
      stub: 'auth port 4471',
    });
    const deps = await withMemories(t, PORT_MEMORY, second);
    // Room for one line: the second recalled memory is cut by the injection budget.
    const config = { ...t.config, recall: { ...t.config.recall, budgetChars: 120 } };
    const out = await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
      ...deps,
      config,
    });
    const ctx = context(out.stdout, 'UserPromptSubmit');
    expect(ctx).toContain('The auth service listens on port 4471.');
    expect(ctx).not.toContain('note');
    expect((await deps.store.get(TG, 'm-port'))?.accessLog.count).toBe(1);
    expect((await deps.store.get(TG, 'm-port-2'))?.accessLog.count).toBe(0);
    expect(readLog(t.home)[0]?.counts['memories']).toBe(1);
  });

  it.each(['fast', 'lexical'] as const)(
    'hook.prompt-in-%s-mode-takes-no-hop-along-links (CON-149)',
    async (promptMode) => {
      const t = tempHome();
      const deps = await linkedDeps(t);
      // Everything that could follow a link is on: the flag, a reranker, a person's link.
      const config = {
        ...t.config,
        recall: {
          ...t.config.recall,
          promptMode,
          skipRerankWhenConfident: false,
          links: { ...t.config.recall.links, enabled: true },
        },
      };
      const { store, calls } = counted(deps.store);
      const out = await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
        ...deps,
        store,
        config,
        rerank: LINK_RERANK,
      });
      const ctx = context(out.stdout, 'UserPromptSubmit');
      expect(ctx).toContain('The auth service listens on port 4471.');
      expect(ctx).not.toContain('Postgres');
      expect(ctx).not.toContain('linked');
      expect(calls).not.toContain('neighbours');
      expect(readLog(t.home)[0]?.timings['linksMs']).toBeUndefined();
    },
  );

  it("hook.prompt-in-full-mode-follows-a-person's-link-and-labels-it (CON-149)", async () => {
    const t = tempHome();
    const deps = await linkedDeps(t);
    const config = {
      ...t.config,
      recall: { ...t.config.recall, promptMode: 'full' as const, skipRerankWhenConfident: false },
    };
    const { store, calls } = counted(deps.store);
    const out = await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
      ...deps,
      store,
      config,
      rerank: LINK_RERANK,
    });
    const ctx = context(out.stdout, 'UserPromptSubmit');
    expect(ctx).toMatch(/- \[semantic, [^\]]*\] The auth service listens on port 4471\./);
    expect(ctx).toMatch(/- \[semantic, [^\]]*, linked\] It runs on Postgres 16\./);
    expect(calls.filter((c) => c === 'neighbours')).toHaveLength(1);
    expect(typeof readLog(t.home)[0]?.timings['linksMs']).toBe('number');
    // Without a reranker the same prompt follows nothing: the default needs a rerank.
    const plain = counted(deps.store);
    const none = await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
      ...deps,
      store: plain.store,
      config,
    });
    expect(context(none.stdout, 'UserPromptSubmit')).not.toContain('Postgres');
    expect(plain.calls).not.toContain('neighbours');
  });

  it('hook.prompt-under-a-budget-fits-hits-first-and-never-a-linked-line-alone (CON-149)', async () => {
    const t = tempHome();
    const deps = await linkedDeps(t);
    // The linked memory outranks the hit it came from.
    const rerank: Reranker = {
      rerank: async (_q, docs) =>
        docs.map((d) => ({ id: d.id, score: d.id === 'm-db' ? 0.9 : 0.6 })),
    };
    const block = async (budgetChars: number) => {
      const config = {
        ...t.config,
        recall: {
          ...t.config.recall,
          promptMode: 'full' as const,
          skipRerankWhenConfident: false,
          budgetChars,
        },
      };
      const out = await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
        ...deps,
        config,
        rerank,
      });
      return out.stdout === '' ? '' : context(out.stdout, 'UserPromptSubmit');
    };
    const roomy = (await block(2000)).split('\n');
    expect(roomy[1]).toMatch(/linked\] It runs on Postgres 16\./);
    expect(roomy[2]).toContain('The auth service listens on port 4471.');
    // Room for one line only: the hit, though the linked memory ranks first and is shorter.
    const hit = roomy[2]!.length;
    const tight = await block(29 + hit);
    expect(tight).toContain('The auth service listens on port 4471.');
    expect(tight).not.toContain('Postgres');
    expect(tight).not.toContain('linked');
    // Room for the linked line but not the hit: nothing, never the linked line by itself.
    const none = await block(29 + roomy[1]!.length);
    expect(none).not.toContain('Postgres');
  });

  it('hook.prompt-labels-a-contested-memory-until-a-person-resolves-it', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    const ask = async () =>
      context(
        (await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), deps))
          .stdout,
        'UserPromptSubmit',
      );
    const scope = { orgId: 'local', customerId: 'self', agentId: 'claude-code' };
    const give = (via: 'cli' | 'mcp', note: string) =>
      recordFeedback(
        { memoryId: 'm-port', signal: 'wrong', by: 'local-user', note },
        { store: deps.store, grant: TG, scope, via },
      );
    // An agent's feedback changes nothing until a person confirms it.
    const pending = await give('mcp', 'It moved to 4472.');
    expect(await ask()).not.toContain('contested');
    if (!pending.kept) throw new Error('not kept');
    await confirmFeedback(pending.feedback.id, { store: deps.store, grant: TG, by: 'local-user' });
    expect(await ask()).toContain(
      'The auth service listens on port 4471. (contested: wrong, note: "It moved to 4472.")',
    );
    // Dismissed: the label goes and the memory stays.
    await dismissFeedback(pending.feedback.id, { store: deps.store, grant: TG, by: 'local-user' });
    const after = await ask();
    expect(after).toContain('The auth service listens on port 4471.');
    expect(after).not.toContain('contested');
    // Retired by a person: only now is it gone from the hook's context.
    const wrong = await give('cli', 'It moved to 4472.');
    if (!wrong.kept) throw new Error('not kept');
    expect(await ask()).toContain('(contested: wrong');
    await retireFeedback(wrong.feedback.id, { store: deps.store, grant: TG, by: 'local-user' });
    const out = await handleUserPromptSubmit(
      prompt(t, 'which port does the auth service use?'),
      deps,
    );
    expect(out.stdout).not.toContain('4471');
  });

  it('hook.prompt-skips-trivial-silently', async () => {
    const t = tempHome();
    const base = await withMemories(t, PORT_MEMORY);
    const { store, calls } = counted(base.store);
    for (const p of ['ok', '/model', 'sounds good!']) {
      const out = await handleUserPromptSubmit(prompt(t, p), { ...base, store });
      expect(out).toEqual({ stdout: '', exitCode: 0 });
    }
    expect(calls).toEqual([]);
    expect(readLog(t.home).map((l) => l.outcome)).toEqual([
      'skipped:too-short',
      'skipped:slash-command',
      'skipped:acknowledgment',
    ]);
  });

  it('hook.prompt-empty-when-nothing-recalled', async () => {
    const t = tempHome();
    const out = await handleUserPromptSubmit(
      prompt(t, 'which port does the auth service use?'),
      makeDeps(t),
    );
    expect(out).toEqual({ stdout: '', exitCode: 0 });
    expect(readLog(t.home)[0]?.outcome).toBe('empty');
  });

  it('hook.prompt-injects-nothing-when-recall-abstains', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    // "auth" matches, but the memory says nothing about a rollback plan or a budget.
    const out = await handleUserPromptSubmit(
      prompt(t, 'what is the rollback plan for the auth migration budget?'),
      deps,
    );
    expect(out).toEqual({ stdout: '', exitCode: 0 });
    const [line] = readLog(t.home);
    expect(line?.outcome).toBe('abstained');
    expect(line?.counts).toMatchObject({ memories: 0, abstained: 1, gateDropped: 1 });
  });

  it('hook.log-records-per-stage-timings', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), deps);
    const [line] = readLog(t.home);
    for (const k of ['embedMs', 'lexicalMs', 'denseMs', 'hydrateMs', 'fuseMs', 'rerankMs']) {
      expect(typeof line?.timings[k]).toBe('number');
    }
    expect(typeof line?.timings['recallMs']).toBe('number');
  });

  it('hook.degrades-without-network', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    const down: Embedder = {
      dimension: 4,
      embed: () => Promise.reject(new Error('ECONNREFUSED')),
    };
    const out = await handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
      ...deps,
      // Rerank and the embed are forced on: one memory holding every prompt word would skip both.
      config: {
        ...deps.config,
        recall: { ...deps.config.recall, skipRerankWhenConfident: false, lexicalFirst: false },
      },
      embed: down,
      rerank: { rerank: () => Promise.reject(new Error('ECONNREFUSED')) },
    });
    expect(out.exitCode).toBe(0);
    expect(context(out.stdout, 'UserPromptSubmit')).toContain('port 4471');
    const [line] = readLog(t.home);
    expect(line?.outcome).toBe('injected');
    expect(line?.degraded).toEqual(expect.arrayContaining(['embed-failed', 'rerank-failed']));
  });

  it('hook.prompt-falls-back-to-lexical-on-timeout', async () => {
    vi.useFakeTimers();
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    let embedCalls = 0;
    const hanging: Embedder = {
      dimension: 4,
      embed: () => {
        embedCalls++;
        return new Promise<Int8Array[]>(() => {});
      },
    };
    let reranked = 0;
    const pending = handleUserPromptSubmit(prompt(t, 'which port does the auth service use?'), {
      ...deps,
      // The embed is forced on: lexical-first would skip it for this one clear memory.
      config: { ...deps.config, recall: { ...deps.config.recall, lexicalFirst: false } },
      embed: hanging,
      rerank: {
        async rerank(_q, docs) {
          reranked++;
          return docs.map((d) => ({ id: d.id, score: 1 }));
        },
      },
    });
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(RECALL_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const out = await pending;
    expect(RECALL_TIMEOUT_MS).toBe(1500);
    expect(out.exitCode).toBe(0);
    expect(context(out.stdout, 'UserPromptSubmit')).toContain('port 4471');
    // The lexical retry used neither the embedder nor the reranker.
    expect(embedCalls).toBe(1);
    expect(reranked).toBe(0);
    const [line] = readLog(t.home);
    expect(line?.degraded).toContain('timeout');
  });

  it('hook.prompt-lexical-retry-after-throw', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    // Recall degrades a dense failure itself; only a lexical failure makes it throw.
    const flaky = (method: 'lexical' | 'dense') => {
      let first = true;
      return new Proxy(deps.store, {
        get(target, prop, receiver) {
          const v = Reflect.get(target, prop, receiver) as unknown;
          const bound = typeof v === 'function' ? (v as () => unknown).bind(target) : v;
          if (prop !== method) return bound;
          return (...args: unknown[]) => {
            if (first) {
              first = false;
              return Promise.reject(new Error(`${method} index broken`));
            }
            return (bound as (...a: unknown[]) => unknown)(...args);
          };
        },
      });
    };
    const ask = 'which port does the auth service use?';
    let out = await handleUserPromptSubmit(prompt(t, ask), { ...deps, store: flaky('lexical') });
    expect(context(out.stdout, 'UserPromptSubmit')).toContain('port 4471');
    expect(readLog(t.home)[0]?.degraded).toContain('error');

    // The embed is forced on, so the dense search runs: lexical-first would skip it here.
    out = await handleUserPromptSubmit(prompt(t, ask), {
      ...deps,
      store: flaky('dense'),
      config: { ...deps.config, recall: { ...deps.config.recall, lexicalFirst: false } },
    });
    expect(context(out.stdout, 'UserPromptSubmit')).toContain('port 4471');
    expect(readLog(t.home)[1]?.degraded).toContain('dense-failed');
    expect(readLog(t.home)[1]?.degraded).not.toContain('error');
  });

  it('hook.prompt-respects-project-scope', async () => {
    const t = tempHome();
    fs.mkdirSync(path.join(t.cwd, '.git'));
    const projectId = projectIdFor(t.cwd);
    expect(projectId).toBeDefined();
    const mine = {
      ...PORT_MEMORY,
      id: 'mine',
      scope: localScope(projectId),
      text: 'auth port is 4471 here',
    };
    const global = { ...PORT_MEMORY, id: 'global', text: 'auth port global default 9000' };
    const other = {
      ...PORT_MEMORY,
      id: 'other',
      scope: localScope('p-private'),
      text: 'auth port private 7777',
    };
    const deps = await withMemories(t, mine, global, other);
    const out = await handleUserPromptSubmit(prompt(t, 'which auth port do we use?'), deps);
    const ctx = context(out.stdout, 'UserPromptSubmit');
    expect(ctx).toContain('4471');
    expect(ctx).toContain('9000');
    expect(ctx).not.toContain('7777');
    expect(readLog(t.home)[0]?.project).toBe(projectId);
  });

  it('hook.prompt-config-project-id-needs-link', async () => {
    const t = tempHome();
    fs.mkdirSync(path.join(t.cwd, '.git'));
    fs.writeFileSync(
      path.join(t.cwd, 'oort.config.json'),
      JSON.stringify({ project: { id: 'shared-checkout' } }),
    );
    const linked = {
      ...PORT_MEMORY,
      id: 'linked',
      scope: localScope('cfg:shared-checkout'),
      text: 'auth port is 4471 here',
    };
    const derived = {
      ...PORT_MEMORY,
      id: 'derived',
      scope: localScope(projectIdFor(t.cwd)),
      text: 'auth port derived 7777',
    };
    const deps = await withMemories(t, linked, derived);
    const ask = async (): Promise<string> =>
      context(
        (await handleUserPromptSubmit(prompt(t, 'which auth port do we use?'), deps)).stdout,
        'UserPromptSubmit',
      );
    // Untrusted: the repository file cannot pick the scope.
    let ctx = await ask();
    expect(ctx).toContain('7777');
    expect(ctx).not.toContain('4471');
    expect(readLog(t.home)[0]?.project).toBe(projectIdFor(t.cwd));
    // After the user links it, it does.
    linkProject(t.home, t.cwd, 'shared-checkout');
    ctx = await ask();
    expect(ctx).toContain('4471');
    expect(ctx).not.toContain('7777');
    expect(readLog(t.home)[1]?.project).toBe('cfg:shared-checkout');
  });
});

describe('Stop', () => {
  it('hook.stop-noop-when-active', async () => {
    const t = tempHome();
    const transcript = writeTranscript(path.join(t.root, 'projects', 'p'), t.cwd);
    const deps = makeDeps(t);
    let spawned = 0;
    const out = await handleStop(stopInput(t, transcript, true), {
      ...deps,
      spawnDrain: () => spawned++,
    });
    expect(out).toEqual({ stdout: '', exitCode: 0 });
    expect(queueLines(t.home)).toEqual([]);
    expect(await deps.store.getCursor(TG, `claude-code:${SESSION}`)).toBeNull();
    expect(spawned).toBe(0);
    expect(readLog(t.home)[0]?.outcome).toBe('skipped:stop-hook-active');
  });

  it('hook.stop-advances-cursor', async () => {
    const t = tempHome();
    const dir = path.join(t.root, 'projects', 'p');
    const transcript = writeTranscript(dir, t.cwd);
    const deps = makeDeps(t);
    const key = `claude-code:${SESSION}`;

    await handleStop(stopInput(t, transcript), deps);
    expect(queueLines(t.home).map((l) => (l['obs'] as { turnRef: string }).turnRef)).toEqual([
      'a-0001c',
      'a-0002',
      'a-0003b',
      'a-0014',
      'a-0015',
    ]);
    expect(await deps.store.getCursor(TG, key)).toBe('a-0015');

    // Nothing new: nothing queued, cursor unchanged.
    await handleStop(stopInput(t, transcript), deps);
    expect(queueLines(t.home)).toHaveLength(5);

    const more = [
      {
        type: 'user',
        uuid: 'u-0004',
        parentUuid: 'a-0015',
        timestamp: '2026-10-01T09:06:00.000Z',
        sessionId: SESSION,
        cwd: t.cwd,
        isSidechain: false,
        message: { role: 'user', content: 'And where are the auth docs?' },
      },
      {
        type: 'assistant',
        uuid: 'a-0004',
        parentUuid: 'u-0004',
        timestamp: '2026-10-01T09:06:01.000Z',
        sessionId: SESSION,
        cwd: t.cwd,
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: 'In docs/auth.md.' }] },
      },
    ];
    fs.appendFileSync(transcript, more.map((r) => JSON.stringify(r)).join('\n') + '\n');
    await handleStop(stopInput(t, transcript), deps);
    const lines = queueLines(t.home);
    expect(lines).toHaveLength(6);
    expect(lines[5]).toMatchObject({
      obs: { turnRef: 'a-0004', assistantText: 'In docs/auth.md.' },
    });
    expect(await deps.store.getCursor(TG, key)).toBe('a-0004');
    expect(readLog(t.home).map((l) => l.counts['queued'])).toEqual([5, 0, 1]);
  });

  it('hook.stop-reprocesses-grown-turn', async () => {
    const t = tempHome();
    const row = (type: string, uuid: string, parentUuid: string | null, content: unknown) =>
      JSON.stringify({
        type,
        uuid,
        parentUuid,
        timestamp: `2026-10-01T10:00:0${uuid.length % 10}.000Z`,
        sessionId: SESSION,
        cwd: t.cwd,
        message: { role: type, content },
      });
    const transcript = writeTranscript(
      path.join(t.root, 'p'),
      t.cwd,
      SESSION,
      [
        row('user', 'u1', null, 'Please look up the auth port'),
        row('assistant', 'a1a', 'u1', [
          { type: 'tool_use', id: 'x', name: 'Grep', input: { pattern: 'PORT' } },
        ]),
      ].join('\n') + '\n',
    );
    const deps = makeDeps(t);
    await handleStop(stopInput(t, transcript), deps);
    expect(await deps.store.getCursor(TG, `claude-code:${SESSION}`)).toBe('a1a');
    // The transcript lagged: the rest of the turn lands after the first Stop.
    fs.appendFileSync(
      transcript,
      [
        row('user', 'r1', 'a1a', [
          { type: 'tool_result', tool_use_id: 'x', content: 'PORT = 4471' },
        ]),
        row('assistant', 'a1b', 'r1', [{ type: 'text', text: 'It is 4471.' }]),
      ].join('\n') + '\n',
    );
    await handleStop(stopInput(t, transcript), deps);
    const lines = queueLines(t.home);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ obs: { turnRef: 'a1b', assistantText: 'It is 4471.' } });
    expect(await deps.store.getCursor(TG, `claude-code:${SESSION}`)).toBe('a1b');
  });

  it("hook.stop-saves-the-reply-to-a-subagent's-report-alone (CON-236)", async () => {
    const t = tempHome();
    const r = rowsOf(t.cwd);
    const transcript = writeTranscript(
      path.join(t.root, 'p'),
      t.cwd,
      SESSION,
      fileOf(r.typed('u1', 'Write the changelog.'), r.reply('a1', 'Written. Shall I release?')),
    );
    const deps = makeDeps(t);
    const saved = () =>
      queueLines(t.home).map((l) => {
        const o = l['obs'] as { userText: string; assistantText: string };
        return [o.userText, o.assistantText];
      });
    await handleStop(stopInput(t, transcript), deps);
    // Claude Code ends each reply to a report with a Stop of its own.
    for (const i of [2, 3]) {
      fs.appendFileSync(
        transcript,
        fileOf(r.report(`p${i}`, 'done'), r.reply(`a${i}`, `Report ${i} is in. Shall I release?`)),
      );
      await handleStop(stopInput(t, transcript), deps);
    }
    expect(saved()).toEqual([
      ['Write the changelog.', 'Written. Shall I release?'],
      ['', 'Report 2 is in. Shall I release?'],
      ['', 'Report 3 is in. Shall I release?'],
    ]);
    expect(await deps.store.getCursor(TG, `claude-code:${SESSION}`)).toBe('a3');
    // The last Stop read from where the turn before it starts, not the whole session.
    expect(readLog(t.home).at(-1)?.counts).toMatchObject({ incremental: 1, observations: 1 });
  });

  it('hook.stop-after-an-update-in-mid-session-saves-nothing-twice (CON-236)', async () => {
    const t = tempHome();
    const r = rowsOf(t.cwd);
    const transcript = writeTranscript(
      path.join(t.root, 'p'),
      t.cwd,
      SESSION,
      fileOf(
        r.typed('u1', 'Write the changelog.'),
        r.reply('a1', 'Written.'),
        r.report('p2', 'done'),
        r.reply('a2', 'Report 2 is in.'),
      ),
    );
    const deps = makeDeps(t);
    // Where 0.12.0 was: it saved both replies as one turn, which starts at the prompt.
    await deps.store.setCursor(TG, `claude-code:${SESSION}`, 'a2');
    await deps.store.setCursor(
      TG,
      `claude-code-offset:${SESSION}`,
      JSON.stringify({ cursor: 'a2', offset: 0 }),
    );
    await handleStop(stopInput(t, transcript), deps);
    expect(queueLines(t.home)).toEqual([]);
    fs.appendFileSync(transcript, fileOf(r.report('p3', 'done'), r.reply('a3', 'Report 3 is in.')));
    await handleStop(stopInput(t, transcript), deps);
    expect(queueLines(t.home).map((l) => l['obs'])).toMatchObject([
      { userText: '', assistantText: 'Report 3 is in.', turnRef: 'a3' },
    ]);
  });

  /** A Stop after each part of a session's rows; `at` is where an older version left the session. */
  async function stops(parts: string[][], at?: { cursor: string; offset: number }) {
    const t = tempHome();
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd, SESSION, '');
    const deps = makeDeps(t);
    if (at !== undefined) {
      await deps.store.setCursor(TG, `claude-code:${SESSION}`, at.cursor);
      await deps.store.setCursor(TG, `claude-code-offset:${SESSION}`, JSON.stringify(at));
    }
    for (const rows of parts) {
      fs.appendFileSync(transcript, fileOf(...rows));
      await handleStop(stopInput(t, transcript), deps);
    }
    const file = path.join(t.home, 'queue', `${SESSION}.jsonl`);
    return {
      raw: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '',
      saved: queueLines(t.home).map((l) => {
        const o = l['obs'] as { userText: string; assistantText: string; turnRef: string };
        return [o.turnRef, o.userText, o.assistantText];
      }),
    };
  }

  it('hook.stop-saves-what-was-typed-while-claude-worked (CON-237)', async () => {
    const r = rowsOf('/synthetic/project');
    const { saved } = await stops([
      [
        r.typed('u1', 'Start the server.'),
        r.call('c1', 'Bash', { command: 'serve' }),
        r.result('t1', 'up', 'c1'),
        r.queued('q1', 'Use port 4471.'),
        r.reply('a1', 'It runs on 4471.'),
      ],
      [r.command('u2', 'ship', 'merge PR 12 into main now'), r.reply('a2', 'PR 12 is merged.')],
      [],
    ]);
    expect(saved).toEqual([
      ['a1', 'Start the server.\nUse port 4471.', 'It runs on 4471.'],
      ['a2', '/ship merge PR 12 into main now', 'PR 12 is merged.'],
    ]);
  });

  it('hook.stop-after-each-turn-saves-what-one-stop-after-all-of-them-does (CON-237)', async () => {
    const r = rowsOf('/synthetic/project');
    const first = [
      r.typed('u1', 'Check the pull request.'),
      r.reply('a1', 'It is fine. Shall I merge it?'),
      r.call('c1', 'Bash', { command: 'gh pr checks' }),
      r.result('t1', 'pass', 'c1'),
      r.queued('q1', 'yes'),
      r.reply('a2', 'Merged. Shall I delete the branch?'),
    ];
    const second = [r.typed('u2', 'yes'), r.reply('a3', 'Deleted.')];
    const each = await stops([first, second]);
    expect(each.saved.map(([id, user]) => [id, user])).toEqual([
      ['a2', 'Check the pull request.\nyes'],
      ['a3', 'yes'],
    ]);
    expect((await stops([[...first, ...second]])).saved).toEqual(each.saved);
  });

  it('hook.stop-saves-a-message-that-had-to-wait-once-and-with-its-reply (CON-237)', async () => {
    const r = rowsOf('/synthetic/project');
    const start = [r.typed('u1', 'Start the server.'), r.reply('a1', 'It runs.')];
    const waits = [r.queued('q1', 'Use port 4471.')];
    const next = [r.typed('u2', 'Thanks.'), r.reply('a2', 'Done.')];
    // The message is the last row at a Stop, and the user speaks before Claude does.
    expect((await stops([start, waits, next, []])).saved).toEqual([
      ['a1', 'Start the server.', 'It runs.'],
      ['a2', 'Use port 4471.\nThanks.', 'Done.'],
    ]);
    // Claude goes on in the same turn: it is taken again with its new end, as without the message.
    const more = [r.reply('a1b', 'Now on 4471.')];
    const { saved } = await stops([start, waits, more, next, []]);
    expect(saved).toEqual([
      ['a1', 'Start the server.', 'It runs.'],
      ['a1b', 'Start the server.\nUse port 4471.', 'It runs.\nNow on 4471.'],
      ['a2', 'Thanks.', 'Done.'],
    ]);
    const without = await stops([start, [], more, next, []]);
    expect(saved.map(([id]) => id)).toEqual(without.saved.map(([id]) => id));
  });

  it('hook.stop-after-an-update-does-not-save-an-interrupted-turn-again (CON-237)', async () => {
    const r = rowsOf('/synthetic/project');
    const turn = (i: number): string[] => [
      r.typed(`u${i}`, `Do step ${i}.`),
      r.call(`c${i}`, 'Bash', { command: 'step' }),
      r.result(`t${i}`, 'ok', `c${i}`),
      r.queued(`q${i}`, `Not step ${i + 10}.`),
      r.reply(`a${i}`, `Step ${i} is done.`),
    ];
    // Where 0.12.0 was: it had saved the turn, without the message in it.
    const { saved } = await stops([turn(1), turn(2)], { cursor: 'a1', offset: 0 });
    expect(saved).toEqual([['a2', 'Do step 2.\nNot step 12.', 'Step 2 is done.']]);

    // Its offset is that of the prompt, past a message that had to wait.
    const old = [r.typed('u1', 'Hi.'), r.reply('a1', 'Hi.'), r.queued('q1', 'Use port 4471.')];
    const now = [r.typed('u2', 'Thanks.'), r.reply('a2', 'Done.')];
    const at = { cursor: 'a2', offset: Buffer.byteLength(fileOf(...old)) };
    const then = [r.typed('u3', 'Bye.'), r.reply('a3', 'Bye.')];
    expect((await stops([[...old, ...now], then], at)).saved).toEqual([['a3', 'Bye.', 'Bye.']]);
  });

  it('hook.stop-scrubs-what-was-typed-while-claude-worked (CON-237)', async () => {
    const r = rowsOf('/synthetic/project');
    const { raw, saved } = await stops([
      [
        r.typed('u1', 'Set up the bucket.'),
        r.call('c1', 'Bash', { command: 'setup' }),
        r.queued('q1', `The key is ${AWS_KEY} for now.`),
        r.reply('a1', 'It is set up.'),
        r.command('u2', 'deploy', `with key ${AWS_KEY} please`),
        r.reply('a2', 'Deployed.'),
      ],
    ]);
    expect(saved.map(([, user]) => user)).toEqual([
      'Set up the bucket.\nThe key is [REDACTED:aws-access-key] for now.',
      '/deploy with key [REDACTED:aws-access-key] please',
    ]);
    expect(raw).not.toContain(AWS_KEY);
  });

  it('hook.stop-never-calls-adapters', async () => {
    const t = tempHome();
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    const deps = makeDeps(t);
    const { store, calls } = counted(deps.store);
    let spawned = 0;
    const t0 = performance.now();
    const out = await handleStop(stopInput(t, transcript), {
      ...deps,
      store,
      spawnDrain: () => spawned++,
    });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(out).toEqual({ stdout: '', exitCode: 0 });
    expect(deps.calls).toMatchObject({ embed: 0, gate: 0, reconcile: 0, write: 0 });
    // The cursor and the transcript offset (CON-51): read both, write both. After parsing, the
    // cursor again (an import may have moved it) and the session's gaps (CON-214).
    expect(calls.sort()).toEqual([
      ...Array.from({ length: 4 }, () => 'getCursor'),
      'setCursor',
      'setCursor',
    ]);
    expect(spawned).toBe(1);
  });

  it('hook.stop-scrubs-before-queue', async () => {
    const t = tempHome();
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    await handleStop(stopInput(t, transcript), makeDeps(t));
    const raw = fs.readFileSync(path.join(t.home, 'queue', `${SESSION}.jsonl`), 'utf8');
    expect(fixtureText(t.cwd)).toContain(AWS_KEY);
    expect(raw).not.toContain(AWS_KEY);
    expect(raw).toContain('[REDACTED:aws-access-key]');
  });

  it('hook.stop-queue-is-owner-only', async () => {
    const t = tempHome();
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    await handleStop(stopInput(t, transcript), makeDeps(t));
    if (process.platform === 'win32') return;
    expect(mode(path.join(t.home, 'queue'))).toBe(0o700);
    expect(mode(path.join(t.home, 'queue', `${SESSION}.jsonl`))).toBe(0o600);
  });

  /** `n` user/assistant pairs from index `from`, as JSONL rows ending in a newline. */
  function pairRows(t: TempHome, from: number, n: number, session = SESSION, tag = ''): string {
    const rows: string[] = [];
    for (let i = from; i < from + n; i++) {
      const ts = new Date(Date.UTC(2026, 9, 1, 12, 0, 0, i)).toISOString();
      rows.push(
        JSON.stringify({
          type: 'user',
          uuid: `${tag}u${i}`,
          parentUuid: i === 0 ? null : `${tag}a${i - 1}`,
          timestamp: ts,
          sessionId: session,
          cwd: t.cwd,
          message: { role: 'user', content: `question number ${i}` },
        }),
      );
      rows.push(
        JSON.stringify({
          type: 'assistant',
          uuid: `${tag}a${i}`,
          parentUuid: `${tag}u${i}`,
          timestamp: ts,
          sessionId: session,
          cwd: t.cwd,
          message: { role: 'assistant', content: [{ type: 'text', text: `answer number ${i}` }] },
        }),
      );
    }
    return rows.join('\n') + '\n';
  }

  function manyPairs(t: TempHome, n: number, session = SESSION, tag = ''): string {
    return writeTranscript(path.join(t.root, 'p'), t.cwd, session, pairRows(t, 0, n, session, tag));
  }

  const refs = (t: TempHome, session = SESSION): string[] =>
    queueLines(t.home, session).map((l) => (l['obs'] as { turnRef: string }).turnRef);

  it('hook.stop-caps-at-20', async () => {
    const t = tempHome();
    const transcript = manyPairs(t, 30);
    const deps = makeDeps(t);
    await handleStop(stopInput(t, transcript), deps);
    const refs = queueLines(t.home).map((l) => (l['obs'] as { turnRef: string }).turnRef);
    expect(refs).toEqual(Array.from({ length: 20 }, (_, i) => `a${i + 10}`));
    expect(await deps.store.getCursor(TG, `claude-code:${SESSION}`)).toBe('a29');
    expect(readLog(t.home)[0]?.counts).toMatchObject({ observations: 30, queued: 20, capped: 10 });
  });

  it('hook.stop-queues-the-whole-backlog-of-an-outage (CON-214)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = manyPairs(t, 5);
    await handleStop(stopInput(t, transcript), deps);
    // Every Stop failed for 63 turns; then one works.
    fs.appendFileSync(transcript, pairRows(t, 5, 63));
    await handleStop(stopInput(t, transcript), deps);
    expect(refs(t)).toEqual(Array.from({ length: 68 }, (_, i) => `a${i}`));
    expect(readLog(t.home)[1]?.counts).toMatchObject({ observations: 63, queued: 63 });
    expect(readLog(t.home)[1]?.counts['capped']).toBeUndefined();
  });

  it('hook.stop-a-very-long-backlog-goes-on-at-the-next-stop (CON-214)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = manyPairs(t, 1);
    await handleStop(stopInput(t, transcript), deps);
    fs.appendFileSync(transcript, pairRows(t, 1, 2 * STOP_MAX_BACKLOG + 30));
    // Oldest first, and the cursor stays at the last one queued: none is lost, none comes twice.
    for (const left of [STOP_MAX_BACKLOG + 30, 30, undefined]) {
      await handleStop(stopInput(t, transcript), deps);
      expect(readLog(t.home).at(-1)?.counts['backlog']).toBe(left);
    }
    expect(refs(t)).toEqual(Array.from({ length: 2 * STOP_MAX_BACKLOG + 31 }, (_, i) => `a${i}`));
    await handleStop(stopInput(t, transcript), deps);
    expect(readLog(t.home).at(-1)?.outcome).toBe('nothing-new');
  });

  it('hook.stop-catches-up-with-its-newest-300-turns-and-leaves-older-ones-to-import (CON-214)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const gaps = async (): Promise<unknown> =>
      JSON.parse((await deps.store.getCursor(TG, `claude-code-gap:${SESSION}`)) ?? '[]');
    // The first Stop leaves a gap of its own: a0..a9.
    const transcript = manyPairs(t, 30);
    await handleStop(stopInput(t, transcript), deps);
    const at = (i: number): string => new Date(Date.UTC(2026, 9, 1, 12, 0, 0, i)).toISOString();
    const left = [{ after: null, last: 'a9', from: at(0), to: at(9) }];
    expect(await gaps()).toEqual(left);
    // 350 missed turns: the oldest 50 are left, the other 300 queued over three Stops.
    fs.appendFileSync(transcript, pairRows(t, 30, 350));
    await handleStop(stopInput(t, transcript), deps);
    expect(readLog(t.home).at(-1)?.counts).toMatchObject({
      observations: 350,
      left: 50,
      backlog: 200,
      queued: 100,
    });
    for (let i = 0; i < 3; i++) await handleStop(stopInput(t, transcript), deps);
    const both = [...left, { after: 'a29', last: 'a79', from: at(30), to: at(79) }];
    expect(await gaps()).toEqual(both);
    expect(refs(t)).toEqual([
      ...Array.from({ length: 20 }, (_, i) => `a${10 + i}`),
      ...Array.from({ length: 300 }, (_, i) => `a${80 + i}`),
    ]);
    // A Stop killed between the gap and the cursor: the next one does not count its turns twice.
    await deps.store.setCursor(
      TG,
      `claude-code-gap:${SESSION}`,
      JSON.stringify([...both, { after: 'a379', last: 'a380' }]),
    );
    fs.appendFileSync(transcript, pairRows(t, 380, 2));
    await handleStop(stopInput(t, transcript), deps);
    expect(await gaps()).toEqual(both);
    expect(refs(t).slice(-2)).toEqual(['a380', 'a381']);
  });

  it('hook.stop-goes-on-from-a-cursor-an-import-moved-while-it-read (CON-214)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = manyPairs(t, 5);
    await handleStop(stopInput(t, transcript), deps);
    fs.appendFileSync(transcript, pairRows(t, 5, 6));
    let reads = 0;
    const store: typeof deps.store = {
      ...deps.store,
      getCursor: async (g, key) => {
        // After the first read of the cursor, an import takes a5..a7.
        const v = await deps.store.getCursor(g, key);
        if (key === `claude-code:${SESSION}` && ++reads === 1)
          await deps.store.setCursor(g, key, 'a7');
        return v;
      },
    };
    await handleStop(stopInput(t, transcript), { ...deps, store });
    expect(refs(t).slice(5)).toEqual(['a8', 'a9', 'a10']);
    expect(await deps.store.getCursor(TG, `claude-code:${SESSION}`)).toBe('a10');
  });

  it('hook.stop-cursor-not-found-takes-newest-20', async () => {
    const t = tempHome();
    const transcript = manyPairs(t, 25);
    const deps = makeDeps(t);
    await deps.store.setCursor(TG, `claude-code:${SESSION}`, 'rotated-away');
    await handleStop(stopInput(t, transcript), deps);
    expect(queueLines(t.home)).toHaveLength(20);
    expect(readLog(t.home)[0]?.counts).toMatchObject({ cursorMissing: 1, queued: 20, capped: 5 });
  });

  it('hook.stop-reads-only-the-new-tail (CON-51)', async () => {
    // Two transcripts, one 50 times longer, plus a bulky non-message row: after the first Stop,
    // each turn costs the same bytes in both.
    const tails: number[] = [];
    for (const n of [100, 5000]) {
      const t = tempHome();
      const filler = JSON.stringify({ type: 'file-history-snapshot', blob: 'x'.repeat(1 << 20) });
      const transcript = writeTranscript(
        path.join(t.root, 'p'),
        t.cwd,
        SESSION,
        `${filler}\n${pairRows(t, 0, n)}`,
      );
      const deps = makeDeps(t);
      await handleStop(stopInput(t, transcript), deps);
      const size = fs.statSync(transcript).size;
      for (const i of [n, n + 1]) {
        fs.appendFileSync(transcript, pairRows(t, i, 1));
        await handleStop(stopInput(t, transcript), deps);
      }
      const [first, second, third] = readLog(t.home);
      expect(first?.counts).toMatchObject({ bytesRead: size, queued: 20 });
      expect(first?.counts['incremental']).toBeUndefined();
      expect(second?.counts).toMatchObject({ incremental: 1, observations: 1, queued: 1 });
      expect(third?.counts).toMatchObject({ incremental: 1, observations: 1, queued: 1 });
      expect(refs(t).slice(-2)).toEqual([`a${n}`, `a${n + 1}`]);
      tails.push(second?.counts['bytesRead'] ?? -1, third?.counts['bytesRead'] ?? -1);
    }
    // The previous pair (re-read to find the cursor) plus the new one.
    for (const b of tails) expect(b).toBeLessThan(1500);
    // Same bytes per turn at 100 and 5000 pairs, give or take the longer turn numbers.
    for (const k of [0, 1]) expect(Math.abs(tails[k + 2]! - tails[k]!)).toBeLessThan(64);
  });

  it('hook.stop-incremental-read-keeps-the-offset-per-session (CON-51)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const sessions = ['sess-a', 'sess-b'];
    const files = sessions.map((s, k) => manyPairs(t, 10 + k * 40, s, `${s}-`));
    const input = (k: number) => ({ ...stopInput(t, files[k]!), session_id: sessions[k]! });
    for (const k of [0, 1]) await handleStop(input(k), deps);
    for (const k of [1, 0]) {
      fs.appendFileSync(files[k]!, pairRows(t, 100, 1, sessions[k], `${sessions[k]}-`));
      await handleStop(input(k), deps);
    }
    const log = readLog(t.home);
    expect(
      log.slice(2).map((l) => [l.session, l.counts['incremental'], l.counts['queued']]),
    ).toEqual([
      ['sess-b', 1, 1],
      ['sess-a', 1, 1],
    ]);
    expect(refs(t, 'sess-a').at(-1)).toBe('sess-a-a100');
    expect(refs(t, 'sess-b').at(-1)).toBe('sess-b-a100');
  });

  it('hook.stop-truncated-transcript-falls-back-to-a-full-read (CON-51)', async () => {
    const t = tempHome();
    const transcript = manyPairs(t, 30);
    const deps = makeDeps(t);
    await handleStop(stopInput(t, transcript), deps);
    // Rewritten shorter than the saved offset (a rotation or a new file at the same path).
    fs.writeFileSync(transcript, pairRows(t, 0, 3, SESSION, 'new-'));
    await handleStop(stopInput(t, transcript), deps);
    const second = readLog(t.home)[1];
    expect(second?.counts).toMatchObject({ offsetStale: 1, cursorMissing: 1, queued: 3 });
    expect(second?.counts['bytesRead']).toBe(fs.statSync(transcript).size);
    expect(refs(t).slice(-3)).toEqual(['new-a0', 'new-a1', 'new-a2']);
    // From here on it is incremental again.
    fs.appendFileSync(transcript, pairRows(t, 3, 1, SESSION, 'new-'));
    await handleStop(stopInput(t, transcript), deps);
    expect(readLog(t.home)[2]?.counts).toMatchObject({ incremental: 1, queued: 1 });
  });

  it('hook.stop-rewritten-transcript-falls-back-to-a-full-read (CON-51)', async () => {
    const t = tempHome();
    const transcript = manyPairs(t, 30);
    const deps = makeDeps(t);
    await handleStop(stopInput(t, transcript), deps);
    // Longer than before, but different content: the saved offset no longer leads to the cursor.
    fs.writeFileSync(transcript, pairRows(t, 0, 60, SESSION, 'z-'));
    await handleStop(stopInput(t, transcript), deps);
    const second = readLog(t.home)[1];
    expect(second?.counts).toMatchObject({ offsetStale: 1, cursorMissing: 1, queued: 20 });
    expect(refs(t).at(-1)).toBe('z-a59');
  });

  it('hook.stop-ignores-an-offset-saved-for-another-cursor (CON-51)', async () => {
    const t = tempHome();
    const transcript = manyPairs(t, 30);
    const deps = makeDeps(t);
    await handleStop(stopInput(t, transcript), deps);
    // Something else (an import) moved the cursor back: the offset was saved for a29.
    await deps.store.setCursor(TG, `claude-code:${SESSION}`, 'a25');
    await handleStop(stopInput(t, transcript), deps);
    const second = readLog(t.home)[1];
    expect(second?.counts['incremental']).toBeUndefined();
    expect(second?.counts).toMatchObject({ queued: 4 });
    expect(refs(t).slice(-4)).toEqual(['a26', 'a27', 'a28', 'a29']);
  });

  it('hook.stop-a-half-written-row-is-read-on-the-next-stop (CON-51)', async () => {
    const t = tempHome();
    const transcript = manyPairs(t, 5);
    const deps = makeDeps(t);
    await handleStop(stopInput(t, transcript), deps);
    const next = pairRows(t, 5, 1);
    const cut = next.length - 20;
    fs.appendFileSync(transcript, next.slice(0, cut));
    await handleStop(stopInput(t, transcript), deps);
    fs.appendFileSync(transcript, next.slice(cut));
    await handleStop(stopInput(t, transcript), deps);
    expect(readLog(t.home).map((l) => [l.counts['incremental'], l.counts['queued']])).toEqual([
      [undefined, 5],
      [1, 0],
      [1, 1],
    ]);
    expect(refs(t).at(-1)).toBe('a5');
  });

  it('hook.stop-never-observes-injected-oort-memory', async () => {
    const t = tempHome();
    const CANARY = 'recalled-canary-k3';
    const deps = await withMemories(t, {
      ...PORT_MEMORY,
      text: `The auth service listens on port 4471 (${CANARY}).`,
    });
    const asked = 'which port does the auth service use?';
    const ups = await handleUserPromptSubmit(prompt(t, asked), deps);
    const ctx = context(ups.stdout, 'UserPromptSubmit');
    expect(ctx).toContain(CANARY);

    // How the injected context can come back in a transcript: as a hook attachment
    // row, inside a system reminder in the user row, bare in a later user row, and
    // echoed by Claude in its reply.
    const base = { sessionId: SESSION, cwd: t.cwd, isSidechain: false };
    const rows = [
      {
        ...base,
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-10-03T10:00:00.000Z',
        message: {
          role: 'user',
          content: `${asked}\n\n<system-reminder>\nUserPromptSubmit hook additional context: ${ctx}\n</system-reminder>`,
        },
      },
      {
        ...base,
        type: 'attachment',
        uuid: 'att1',
        parentUuid: 'u1',
        timestamp: '2026-10-03T10:00:00.100Z',
        attachment: {
          type: 'hook_additional_context',
          content: [ctx],
          hookName: 'UserPromptSubmit',
        },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'att1',
        timestamp: '2026-10-03T10:00:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `From memory:\n${ctx}\nSo it is port 4471.` }],
        },
      },
      {
        ...base,
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        timestamp: '2026-10-03T10:01:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: `${ctx}\nand which host runs it?` }],
        },
      },
      {
        ...base,
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        timestamp: '2026-10-03T10:01:02.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The auth host is auth-1.' }],
        },
      },
    ];
    const transcript = writeTranscript(
      path.join(t.root, 'p'),
      t.cwd,
      SESSION,
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    await handleStop(stopInput(t, transcript), deps);
    const lines = queueLines(t.home);
    expect(lines.map((l) => l['obs'])).toEqual([
      expect.objectContaining({
        userText: asked,
        assistantText: 'From memory:\n\nSo it is port 4471.',
      }),
      expect.objectContaining({
        userText: 'and which host runs it?',
        assistantText: 'The auth host is auth-1.',
      }),
    ]);
    const raw = fs.readFileSync(path.join(t.home, 'queue', `${SESSION}.jsonl`), 'utf8');
    expect(raw).not.toContain(CANARY);
    expect(raw).not.toContain('oort-memory');
  });

  it('hook.stop-missing-transcript-exit-0', async () => {
    const t = tempHome();
    const out = await handleStop(stopInput(t, path.join(t.root, 'nope.jsonl')), makeDeps(t));
    expect(out).toEqual({ stdout: '', exitCode: 0 });
    expect(readLog(t.home)[0]?.outcome).toBe('no-transcript');
  });

  it('hook.stop-a-transcript-that-is-there-but-cannot-be-read-is-a-failed-save (CON-230)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = manyPairs(t, 3);
    await handleStop(stopInput(t, transcript), deps);
    fs.rmSync(transcript);
    fs.mkdirSync(transcript);
    const out = await handleStop(stopInput(t, transcript), deps);
    expect(out).toEqual({ stdout: '', exitCode: 0 });
    // Too long to read even its last turn in time.
    fs.rmdirSync(transcript);
    manyPairs(t, 9);
    const readLimits = { ...READ_LIMITS, window: 1, ms: -1 };
    await handleStop(stopInput(t, transcript), { ...deps, readLimits });
    expect(
      readLog(t.home)
        .slice(1)
        .map((l) => [l.outcome, l.error]),
    ).toEqual([
      ['transcript-unreadable', 'EISDIR'],
      ['transcript-unreadable', 'TRANSCRIPT_TOO_SLOW'],
    ]);
    // Nothing moved: a later Stop takes the turns.
    await handleStop(stopInput(t, transcript), deps);
    expect(refs(t)).toEqual(Array.from({ length: 9 }, (_, i) => `a${i}`));
  });

  it('hook.stop-reads-again-when-an-import-moved-the-cursor-before-what-it-read (CON-230)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = manyPairs(t, 60);
    let reads = 0;
    const store: typeof deps.store = {
      ...deps.store,
      getCursor: async (g, key) => {
        const v = await deps.store.getCursor(g, key);
        if (key === `claude-code:${SESSION}` && ++reads === 1)
          await deps.store.setCursor(g, key, 'a9');
        return v;
      },
    };
    // Without a cursor the newest 20 are enough; from a9 on there are 50.
    const readLimits = { ...READ_LIMITS, window: 1000, ms: 1e9 };
    await handleStop(stopInput(t, transcript), { ...deps, store, readLimits });
    expect(refs(t)).toEqual(Array.from({ length: 50 }, (_, i) => `a${10 + i}`));
    expect(await deps.store.getCursor(TG, `claude-code-gap:${SESSION}`)).toBeNull();
  });

  it(
    'hook.stop-and-import-lose-no-turn-and-save-none-twice-however-little-is-read (CON-230)',
    { timeout: 60_000 },
    async () => {
      let partial = 0;
      for (let seed = 0; seed < 5; seed++) {
        const rnd = random(seed);
        const upTo = (n: number): number => 1 + Math.floor(rnd() * n);
        const t = tempHome();
        const deps = makeDeps(t);
        const transcript = manyPairs(t, 1);
        let n = 1;
        for (let round = 0; round < 6; round++) {
          const more = rnd() < 0.2 ? 280 + upTo(80) : upTo(40);
          fs.appendFileSync(transcript, pairRows(t, n, more));
          n += more;
          const ms = rnd() < 0.5 ? -1 : 1e9;
          const window = ms < 0 ? 2000 + upTo(60_000) : upTo(60_000);
          await handleStop(stopInput(t, transcript), {
            ...deps,
            readLimits: { ...READ_LIMITS, window, ms },
          });
          const run = readLog(t.home).at(-1);
          expect(run?.outcome).toBe('queued');
          partial += run?.counts['partial'] ?? 0;
          if (rnd() < 0.2 || round === 5) {
            await importTranscripts(
              { projectsDir: t.root, estimateOnly: false, includeUnresolved: true },
              deps,
            );
          }
        }
        const saved = [...refs(t), ...deps.calls.written.map((o) => String(o.turnRef))];
        expect(saved.length, `seed ${seed}`).toBe(n);
        expect(new Set(saved), `seed ${seed}`).toEqual(
          new Set(Array.from({ length: n }, (_, i) => `a${i}`)),
        );
      }
      expect(partial).toBeGreaterThan(2);
    },
  );

  it('hook.stop-a-long-transcript-costs-its-end-only-and-the-next-stop-what-is-new (CON-230)', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = manyPairs(t, 3000);
    const size = fs.statSync(transcript).size;
    const readLimits = { ...READ_LIMITS, chunk: 1000, window: 5000 };
    await handleStop(stopInput(t, transcript), { ...deps, readLimits });
    fs.appendFileSync(transcript, pairRows(t, 3000, 1));
    await handleStop(stopInput(t, transcript), { ...deps, readLimits });
    const [first, second] = readLog(t.home).map((l) => l.counts);
    expect(first).toMatchObject({ queued: 20, partial: 1 });
    expect(first?.['bytesRead']).toBeLessThan(size / 20);
    expect(second).toMatchObject({ queued: 1, incremental: 1 });
    expect(second?.['bytesRead']).toBeLessThan(2000);
    expect(refs(t)).toEqual(Array.from({ length: 21 }, (_, i) => `a${2980 + i}`));
  });
});

describe('SessionStart', () => {
  it('hook.session-start-injects-hot', async () => {
    const t = tempHome();
    const past = new Date(Date.now() - 86_400_000).toISOString();
    const deps = await withMemories(
      t,
      makeMemory({ id: 'hot', tier: 'hot', text: 'HOT: tests run with pnpm verify' }),
      makeMemory({ id: 'pinned', tier: 'warm', pinned: true, text: 'PINNED: never push to main' }),
      makeMemory({ id: 'warm', tier: 'warm', text: 'WARM: not injected' }),
      makeMemory({
        id: 'old',
        tier: 'hot',
        text: 'EXPIRED: not injected',
        validTo: past,
        expiredAt: past,
      }),
      makeMemory({
        id: 'elsewhere',
        tier: 'hot',
        scope: localScope('p-private'),
        text: 'OTHER: not injected',
      }),
    );
    const out = await handleSessionStart(
      { cwd: t.cwd, session_id: SESSION, source: 'startup' },
      deps,
    );
    const ctx = context(out.stdout, 'SessionStart');
    expect(ctx).toContain('HOT: tests run');
    expect(ctx).toContain('PINNED: never push');
    expect(ctx).not.toMatch(/WARM|EXPIRED|OTHER/);
    expect(ctx.indexOf('PINNED')).toBeLessThan(ctx.indexOf('HOT'));
    expect(ctx.length).toBeLessThanOrEqual(t.config.recall.budgetChars / 2);
    expect(readLog(t.home)[0]).toMatchObject({
      event: 'SessionStart',
      outcome: 'injected',
      counts: { memories: 2 },
    });
  });

  it('hook.session-start-asks-the-store-for-hot-and-pinned-only (CON-51)', async () => {
    const t = tempHome();
    const warm = Array.from({ length: 40 }, (_, i) =>
      makeMemory({ id: `w${i}`, tier: 'warm', text: `WARM ${i}`, embedding: vec(1, 2, 3, 4) }),
    );
    const deps = await withMemories(
      t,
      ...warm,
      makeMemory({ id: 'hot', tier: 'hot', text: 'HOT: tests run with pnpm verify' }),
      makeMemory({ id: 'both', tier: 'hot', pinned: true, text: 'BOTH: hot and pinned' }),
      makeMemory({ id: 'pinned', tier: 'warm', pinned: true, text: 'PINNED: never push' }),
    );
    const asked: unknown[] = [];
    const store: MemoryStore = {
      ...deps.store,
      list: (grant, opts) => {
        asked.push(opts);
        return deps.store.list(grant, opts);
      },
    };
    const out = await handleSessionStart({ cwd: t.cwd, session_id: SESSION }, { ...deps, store });
    // Two queries however many memories there are, and no embedding is read.
    expect(asked).toEqual([
      { tier: 'hot', embeddings: false },
      { pinned: true, embeddings: false },
    ]);
    const ctx = context(out.stdout, 'SessionStart');
    expect(ctx.match(/BOTH/g)).toHaveLength(1);
    expect(ctx).toContain('HOT: tests run');
    expect(ctx).toContain('PINNED: never push');
    expect(ctx).not.toContain('WARM');
    expect(readLog(t.home)[0]?.counts).toMatchObject({ memories: 3 });
  });

  it('hook.session-start-respects-half-budget', async () => {
    const t = tempHome();
    const ms = Array.from({ length: 40 }, (_, i) =>
      makeMemory({ id: `h${i}`, tier: 'hot', text: `hot memory ${i} ${'x'.repeat(200)}` }),
    );
    const deps = await withMemories(t, ...ms);
    const out = await handleSessionStart({ cwd: t.cwd, session_id: SESSION }, deps);
    expect(context(out.stdout, 'SessionStart').length).toBeLessThanOrEqual(3000);
  });

  it('hook.session-start-empty-when-none', async () => {
    const t = tempHome();
    const deps = await withMemories(t, makeMemory({ id: 'warm', tier: 'warm' }));
    const out = await handleSessionStart({ cwd: t.cwd, session_id: SESSION }, deps);
    expect(out).toEqual({ stdout: '', exitCode: 0 });
  });
});

describe('runHook', () => {
  it('hook.garbage-stdin-exit-0', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    for (const [event, stdin] of [
      ['UserPromptSubmit', 'not json at all'],
      ['UserPromptSubmit', '{"prompt": 42}'],
      ['Stop', '{"session_id":"s"}'],
      ['SessionStart', '[]'],
      ['Stop', ''],
    ] as const) {
      expect(await runHook(event, stdin, deps)).toEqual({ stdout: '', exitCode: 0 });
    }
    expect(readLog(t.home).map((l) => l.outcome)).toEqual(Array(5).fill('invalid-input'));
  });

  it('hook.never-throws-on-broken-store', async () => {
    const t = tempHome();
    const broken = new Proxy({} as MemoryStore, {
      get: () => () => Promise.reject(new Error('disk on fire')),
    });
    const deps = { ...makeDeps(t), store: broken };
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    const inputs = {
      UserPromptSubmit: {
        ...prompt(t, 'which port does the auth service use?'),
        hook_event_name: 'UserPromptSubmit',
      },
      Stop: stopInput(t, transcript),
      SessionStart: { cwd: t.cwd, session_id: SESSION, source: 'resume' },
    };
    for (const [event, input] of Object.entries(inputs)) {
      const out = await runHook(event as 'Stop', JSON.stringify(input), deps);
      expect(out).toEqual({ stdout: '', exitCode: 0 });
    }
    expect(readLog(t.home).map((l) => l.outcome)).toEqual(['error', 'error', 'error']);
  });

  it('hook.run-hook-accepts-unknown-fields', async () => {
    const t = tempHome();
    const deps = await withMemories(t, PORT_MEMORY);
    const stdin = JSON.stringify({
      ...prompt(t, 'which port does the auth service use?'),
      hook_event_name: 'UserPromptSubmit',
      transcript_path: '/x.jsonl',
      permission_mode: 'default',
      some_future_field: { nested: true },
    });
    const out = await runHook('UserPromptSubmit', stdin, deps);
    expect(context(out.stdout, 'UserPromptSubmit')).toContain('4471');
  });

  it('hook.run-hook-drain', async () => {
    const t = tempHome();
    const deps = makeDeps(t);
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    await runHook('Stop', JSON.stringify(stopInput(t, transcript)), deps);
    expect(await runHook('drain', '', deps)).toEqual({ stdout: '', exitCode: 0 });
    expect(queueLines(t.home)).toEqual([]);
    expect(deps.calls.write).toBe(5);
  });
});

describe('hook log', () => {
  it('hook.log-never-contains-text', async () => {
    const t = tempHome();
    const PLANTED = 'PLANTED-canary-zq9x7 which port does the auth service use';
    const deps = await withMemories(
      t,
      PORT_MEMORY,
      makeMemory({ id: 'h', tier: 'hot', text: 'HOT-MEMORY-TEXT-canary' }),
    );
    await runHook('UserPromptSubmit', JSON.stringify(prompt(t, PLANTED)), deps);
    await runHook('UserPromptSubmit', JSON.stringify({ prompt: { PLANTED } }), deps);
    await runHook('UserPromptSubmit', `{"prompt":"${PLANTED}"`, deps);
    await runHook('SessionStart', JSON.stringify({ cwd: t.cwd, session_id: SESSION }), deps);
    const transcript = writeTranscript(path.join(t.root, 'p'), t.cwd);
    await runHook('Stop', JSON.stringify(stopInput(t, transcript)), deps);
    await runHook('drain', '', deps);
    const raw = fs.readFileSync(path.join(t.home, 'logs', 'hooks.log'), 'utf8');
    expect(raw).not.toContain('PLANTED');
    expect(raw).not.toContain('canary');
    expect(raw).not.toContain('auth');
    expect(raw).not.toContain('4471');
    expect(raw).not.toContain(AWS_KEY);
    const lines = readLog(t.home);
    // Six hook runs, and the consolidation the first drain runs (CON-48).
    expect(lines.length).toBe(7);
    const allowed = [
      'ts',
      'event',
      'session',
      'project',
      'outcome',
      'counts',
      'timings',
      'degraded',
      'ids',
    ];
    for (const l of lines) {
      for (const k of Object.keys(l)) expect(allowed).toContain(k);
      for (const v of Object.values(l.counts)) expect(typeof v).toBe('number');
      for (const v of Object.values(l.timings)) expect(typeof v).toBe('number');
    }
  });

  it('hook.log-is-owner-only', async () => {
    const t = tempHome();
    await handleUserPromptSubmit(prompt(t, 'ok'), makeDeps(t));
    if (process.platform === 'win32') return;
    expect(mode(path.join(t.home, 'logs'))).toBe(0o700);
    expect(mode(path.join(t.home, 'logs', 'hooks.log'))).toBe(0o600);
  });

  it('hook.log-rotates-at-5mb', () => {
    const t = tempHome();
    const log = createHookLogger(t.home);
    const file = path.join(t.home, 'logs', 'hooks.log');
    const entry = {
      event: 'Stop',
      session: null,
      project: null,
      outcome: 'ok',
      counts: {},
      timings: {},
    };
    log.write(entry);
    fs.appendFileSync(file, 'x'.repeat(5 * 1024 * 1024));
    log.write(entry);
    expect(fs.statSync(`${file}.1`).size).toBeGreaterThan(5 * 1024 * 1024);
    expect(readLog(t.home)).toHaveLength(1);
    fs.appendFileSync(file, 'y'.repeat(5 * 1024 * 1024));
    log.write(entry);
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toContain('yyyy');
    expect(fs.existsSync(`${file}.2`)).toBe(false);
    if (process.platform !== 'win32') expect(mode(`${file}.1`)).toBe(0o600);
  });

  it('hook.log-never-throws', () => {
    const t = tempHome();
    fs.mkdirSync(t.home, { recursive: true });
    fs.writeFileSync(path.join(t.home, 'logs'), 'a file where the log dir should be');
    const log = createHookLogger(t.home);
    expect(() =>
      log.write({
        event: 'Stop',
        session: null,
        project: null,
        outcome: 'ok',
        counts: {},
        timings: {},
      }),
    ).not.toThrow();
  });

  it('hook.log-clamps-tokens', () => {
    const t = tempHome();
    const log = createHookLogger(t.home);
    log.write({
      event: 'Stop now please',
      session: 'which port does the auth service use?',
      project: null,
      outcome: 'the user said: which port does the auth service use, and much more text after that',
      counts: {},
      timings: {},
      degraded: ['embed failed: ECONNREFUSED at 10.0.0.1', 'timeout'],
    });
    const [line] = readLog(t.home);
    const TOKEN = /^[A-Za-z0-9:_-]{1,64}$/;
    expect(line?.event).toMatch(TOKEN);
    expect(line?.outcome).toMatch(TOKEN);
    for (const d of line?.degraded ?? []) expect(d).toMatch(TOKEN);
    expect(line?.degraded).toContain('timeout');
    expect(line?.session).toBe('[invalid]');
    const raw = fs.readFileSync(path.join(t.home, 'logs', 'hooks.log'), 'utf8');
    expect(raw).not.toMatch(/auth service/);
  });

  it('log.an-error-is-its-code-or-class-never-its-message (CON-214)', () => {
    const said = 'which port does the auth service use?';
    const named = (name: string, more: object = {}): Error =>
      Object.assign(new Error(said), { name }, more);
    expect(errorCode(named('SqliteError', { code: 'SQLITE_CORRUPT_VTAB' }))).toBe(
      'SQLITE_CORRUPT_VTAB',
    );
    expect(errorCode(named('OortCloudError', { code: 'x', kind: 'auth', status: 401 }))).toBe(
      'OortCloudError:auth:401',
    );
    expect(errorCode(new TypeError(said))).toBe('TypeError');
    // Text where a name or a code should be is left out.
    expect(errorCode(named(said, { code: said, kind: said }))).toBe('unknown');
    expect(errorCode(said)).toBe('unknown');
    expect(errorCode(undefined)).toBe('unknown');
  });
});
