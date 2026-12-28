import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DecisionController, Embedder, MemoryWriter, Observation } from './adapters.js';
import { resolveConfig } from './config.js';
import { GrantError, localGrant, nodeGrant, planetNode } from './grant.js';
import { createMemoryStore } from './memory-store.js';
import type { Memory, Scope } from './model.js';
import { observe, type ObserveDeps } from './observe.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-observe-grant-'));
const config = resolveConfig(dir, { OORT_HOME: path.join(dir, 'home') });
const NOW = new Date('2026-01-01T00:00:00Z');

const embed: Embedder = {
  dimension: 4,
  async embed(texts) {
    return texts.map(() => Int8Array.from([10, 20, 30, 40]));
  },
};
const write: MemoryWriter = {
  async write(obs) {
    return { text: obs.userText, stub: obs.userText.slice(0, 20), entities: [], type: 'semantic' };
  },
};

function deps(seen: Memory[][]): ObserveDeps {
  const decide: DecisionController = {
    async gate() {
      return { shouldStore: 0.9, salience: 0.5, types: { semantic: 1 }, decisions: [] };
    },
    async reconcile(_o, candidates) {
      seen.push(candidates);
      return [{ candidateId: null, action: 'ADD', probability: 0.9, decisions: [] }];
    },
  };
  return {
    store: createMemoryStore({ d: config.activation.d }),
    embed,
    decide,
    write,
    config,
    now: NOW,
  };
}

const turn = (userText: string): Observation => ({
  userText,
  assistantText: 'noted',
  toolSummaries: [],
  at: NOW.toISOString(),
});

const u1: Scope = { orgId: 'acme', customerId: 'u1', agentId: 'bot' };
const u2: Scope = { orgId: 'acme', customerId: 'u2', agentId: 'bot' };
const planetOnly = (s: Scope) => {
  const principal = { orgId: s.orgId, customerId: s.customerId, agentId: s.agentId };
  return nodeGrant({ principal, read: [{ node: planetNode(principal), projectIds: [null] }] });
};

describe('observe with a grant (CON-108: end users get their Planet only)', () => {
  it('reads and writes only the grant: no Star shared between two users of one agent', async () => {
    const seen: Memory[][] = [];
    const d = deps(seen);
    // u2's agent keeps a Star: keyed by (org, agent) alone, so a local grant for u1 would read it.
    await observe(turn('u2 has a secret project called Bluebird'), u2, { ...d, home: 'star' });
    seen.length = 0;
    await observe(turn('u1 asks about the Bluebird project'), u1, { ...d, grant: planetOnly(u1) });
    expect(seen.flat().map((m) => m.text)).toEqual([]);
    // Without the grant, the same agent's Star would be a candidate: the leak the grant prevents.
    seen.length = 0;
    await observe(turn('u1 asks about the Bluebird project again'), u1, d);
    expect(seen.flat().some((m) => m.text.startsWith('u2 has'))).toBe(true);
  });

  it("lands on the user's Planet with the agent as author", async () => {
    const d = deps([]);
    const r = await observe(turn('u1 prefers dark mode'), u1, { ...d, grant: planetOnly(u1) });
    expect(r.outcome).toBe('added');
    const stored = await d.store.get(planetOnly(u1), r.memoryId!);
    expect(stored?.scope).toMatchObject({ orgId: 'acme', customerId: 'u1', agentId: 'bot' });
    expect(stored?.address).toBeUndefined();
    expect(await d.store.get(planetOnly(u2), r.memoryId!)).toBeNull();
  });

  it("refuses a grant for another principal than the scope's", async () => {
    const d = deps([]);
    await expect(observe(turn('x'), u1, { ...d, grant: planetOnly(u2) })).rejects.toThrow(
      /principal/,
    );
    await expect(
      observe(turn('x'), u1, {
        ...d,
        grant: localGrant({ ...u1, projectIds: [null] }),
      }),
    ).resolves.toBeDefined();
  });

  it('refuses a late turn about a memory it may read but not change, as one in order (CON-229)', async () => {
    const d = deps([]);
    const other = await observe(turn('auth on port 4000'), { ...u1, agentId: 'other' }, d);
    const principal = { orgId: 'acme', customerId: 'u1', agentId: 'bot' };
    const node = planetNode(principal);
    // It reads every memory on the Planet and changes its own.
    const grant = nodeGrant({
      principal,
      read: [{ node, projectIds: [null] }],
      write: [{ node, projectIds: [null], authorAgentId: 'bot' }],
    });
    const refine: DecisionController = {
      ...d.decide,
      reconcile: async (_o, [c]) => [
        { candidateId: c!.id, action: 'REFINE', probability: 0.9, decisions: [] },
      ],
    };
    const day = 86_400_000;
    for (const at of [NOW.getTime() - day, NOW.getTime() + day]) {
      const saved = observe({ ...turn('auth on port 3000'), at: new Date(at).toISOString() }, u1, {
        ...d,
        decide: refine,
        grant,
        now: new Date(NOW.getTime() + 2 * day),
      });
      await expect(saved).rejects.toThrow(GrantError);
    }
    expect((await d.store.get(grant, other.memoryId!))?.text).toBe('auth on port 4000');
  });

  it('saves a late change past a row in the history that it may not change (CON-229)', async () => {
    const d = deps([]);
    const principal = { orgId: 'acme', customerId: 'u1', agentId: 'bot' };
    const node = planetNode(principal);
    const own = nodeGrant({
      principal,
      read: [{ node, projectIds: [null] }],
      write: [{ node, projectIds: [null], authorAgentId: 'bot' }],
    });
    const day = 86_400_000;
    const said = (n: number) => new Date(NOW.getTime() + n * day).toISOString();
    const say = (
      userText: string,
      n: number,
      action: 'ADD' | 'REFINE' | 'SUPERSEDE',
      agentId = 'bot',
      grant?: typeof own,
    ) =>
      observe(
        { ...turn(userText), at: said(n) },
        { ...u1, agentId },
        {
          ...d,
          decide: {
            ...d.decide,
            reconcile: async (_o, [c]) => [
              {
                candidateId: action === 'ADD' ? null : c!.id,
                action,
                probability: 0.9,
                decisions: [],
              },
            ],
          },
          ...(grant !== undefined && { grant }),
          now: new Date(NOW.getTime() + 20 * day),
        },
      );
    const head = await say('auth on port 3000', 1, 'ADD');
    await say('auth on port 3000 over TLS', 9, 'REFINE');
    const other = await say('auth on port 4000', 3, 'SUPERSEDE', 'other');
    const mine = await say('auth on port 5000', 3, 'SUPERSEDE');
    const before = await d.store.get(own, other.memoryId!);

    const late = await say('auth on port 6000', 5, 'SUPERSEDE', 'bot', own);

    expect(late.outcome).toBe('superseded');
    expect((await d.store.get(own, mine.memoryId!))?.validTo).toBe(said(5));
    expect(await d.store.get(own, other.memoryId!)).toEqual(before);
    expect((await d.store.get(own, head.memoryId!))?.text).toBe('auth on port 3000 over TLS');
  });

  it('refuses to change a memory of another agent however often its fact changed (CON-233)', async () => {
    const d = deps([]);
    const principal = { orgId: 'acme', customerId: 'u1', agentId: 'bot' };
    const node = planetNode(principal);
    // It reads every memory on the Planet and changes its own.
    const own = nodeGrant({
      principal,
      read: [{ node, projectIds: [null] }],
      write: [{ node, projectIds: [null], authorAgentId: 'bot' }],
    });
    const day = 86_400_000;
    const say = (n: number, agentId: string, grant?: typeof own) =>
      observe(
        {
          ...turn(`auth on port ${3000 + n}`),
          at: new Date(NOW.getTime() + n * day).toISOString(),
        },
        { ...u1, agentId },
        {
          ...d,
          // Older versions are nearer to the turn than the current one, which shares no word with it.
          embed: { dimension: 4, embed: async () => [Int8Array.from([100, 100 - n, 0, 0])] },
          write: {
            write: async (o) => ({
              text: n === 12 ? 'sign-in moved' : o.userText,
              stub: '',
              entities: [],
              type: 'semantic',
            }),
          },
          decide: {
            ...d.decide,
            reconcile: async (_o, [c]) => [
              {
                candidateId: c?.id ?? null,
                action: c === undefined ? 'ADD' : 'SUPERSEDE',
                probability: 0.9,
                decisions: [],
              },
            ],
          },
          ...(grant !== undefined && { grant }),
          now: new Date(NOW.getTime() + 20 * day),
        },
      );
    for (let n = 0; n <= 12; n++) await say(n, 'other');
    const all = async () => (await d.store.list(own, { validOnly: false })).map((m) => m.id).sort();
    const before = await all();
    await expect(say(0, 'bot', own)).rejects.toThrow(GrantError);
    expect(await all()).toEqual(before);
  });
});
