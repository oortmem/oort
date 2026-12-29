/**
 * Saving with Drex and neither a TypeSafe key nor an Oort login (CON-216), through the real
 * wiring, the real Drex client and a real store. Embedding and writing are fakes; Nace.AI is a fake
 * `fetch`, and any request to another host fails the test.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it, vi } from 'vitest';
import { enqueueObservations } from '@oortmem/claude-code';
import { localScope, recordJudgment } from '@oortmem/core';
import {
  CHOSE_DREX,
  KEY,
  VENDOR_BODY,
  answering,
  embedder,
  machine,
  refusing,
} from '../test/fake-nace.js';
import { data, failed, fakeIo, memoryKeychain, tmpdir } from '../test/helpers.js';
import { createOortServer } from './mcp.js';
import { runCli } from './program.js';
import { createOort, type OortOptions } from './sdk/index.js';
import { writeGrant } from './util.js';
import { wire, type WireFn } from './wire.js';

/** One command on a machine with `keys` in the environment and nothing faked: no request is sent. */
async function say(home: unknown, keys: Record<string, string>, args: string[]) {
  const root = tmpdir('oort-nace-say-');
  const oortHome = path.join(root, 'oort-home');
  fs.mkdirSync(oortHome, { mode: 0o700 });
  if (home !== undefined)
    fs.writeFileSync(path.join(oortHome, 'config.json'), JSON.stringify(home));
  const io = fakeIo({ cwd: root, env: { HOME: root, OORT_HOME: oortHome, ...keys } });
  const { kc } = memoryKeychain();
  const code = await runCli(
    args,
    io,
    (dir, opts) =>
      wire(dir, {
        ...opts,
        keychain: kc.read,
        fetch: (async () => {
          throw new Error('a message sent a request');
        }) as typeof fetch,
      }),
    kc,
  );
  return { code, stdout: io.stdout, text: io.stdout + io.stderr };
}

const memories = (stdout: string): string[] =>
  (data(stdout)['memories'] as { text: string }[]).map((m) => m.text);

describe('Drex chosen, with a Nace key and no other', () => {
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
    ['remember', 0.07, true],
    ['remember', 0.069, false],
    ['hook drain', 0.07, true],
    ['hook drain', 0.069, false],
  ])('nace-only.%s-saves-from-the-cut-off-of-drex: %d', async (how, p, saved) => {
    const m = machine();
    const fact = 'The auth service listens on port 5582.';
    m.answer(answering((_id, labels) => labels[0]!, p));
    if (how === 'remember') await m.run(['remember', fact]);
    else {
      const turn = { userText: fact, assistantText: `Noted: ${fact}`, toolSummaries: [] };
      enqueueObservations(m.oortHome, 'session-1', localScope(), [
        { ...turn, at: '2026-11-03T10:00:00.000Z' },
      ]);
      await m.run(['hook', 'drain']);
    }
    m.answer(answering((_id, labels) => labels[0]!));
    const [found] = data((await m.run(['recall', 'port', '--json'])).stdout)['memories'] as {
      id: string;
    }[];
    expect(found !== undefined).toBe(saved);
    if (found === undefined) return;
    // What is shown is what was done.
    expect((await m.run(['inspect', found.id])).stdout).toMatch(/should_store +yes +0\.070/);
  });

  it.each([
    [401, 1, /Nace\.AI did not accept the key/, 'needs-key', 'oort keys set nace', undefined],
    [402, 1, /credit.*https:\/\/console\.nace\.ai/, 'refused', null, undefined],
    [422, 1, /HTTP 422/, 'internal', null, undefined],
    [429, 2, /Nace\.AI is limiting your requests/, 'refused', null, true],
    [529, 2, /Nace\.AI is busy or has a problem/, 'network', null, true],
  ])(
    'nace-only.a-%i-saves-nothing-and-says-why',
    async (status, requests, said, code, fix, retry) => {
      const m = machine();
      m.answer(refusing(status));
      for (const json of [false, true]) {
        const before = m.requests.length;
        const r = await m.run([
          'remember',
          'The auth service listens on port 5582.',
          ...(json ? ['--json'] : []),
        ]);
        expect(r.code).toBe(1);
        const error = json ? failed(r, code) : undefined;
        if (error !== undefined) {
          expect(error.fix).toBe(fix);
          expect(error.retryable).toBe(retry);
        }
        const message = error?.message ?? r.stderr;
        expect(message).toMatch(/Drex/);
        expect(message).toMatch(said);
        expect(m.requests.length - before).toBe(requests);
        expect(r.stdout + r.stderr).not.toContain(KEY);
        expect(r.stdout + r.stderr).not.toContain(VENDOR_BODY);
        expect(r.stdout + r.stderr).not.toMatch(/typesafe|\bjev\b/i);
      }
      m.answer(answering((_id, labels) => labels[0]!));
      expect(memories((await m.run(['recall', 'port', '--json'])).stdout)).toEqual([]);
    },
  );
});

describe('nace-only.no-message-names-another-company', () => {
  const COMMANDS = [
    ['keys', 'list'],
    ['init'],
    ['doctor'],
    ['setup', '--yes', '--agents', 'none', '--keys', 'byo', '--import', 'skip', '--no-demo'],
    ['setup', '--yes', '--agents', 'none', '--keys', 'skip', '--import', 'skip', '--no-demo'],
    ['recall', 'which port'],
    ['remember', 'The auth service listens on port 5582.'],
    ['judge', 'apply', 'a new item'],
    ['judge', 'eval'],
    ['reembed', '--yes'],
  ];
  const MACHINES: [string, unknown, Record<string, string>][] = [
    ['drex and its key', CHOSE_DREX, { NACE_API_KEY: KEY }],
    ['drex and no key', CHOSE_DREX, {}],
  ];
  for (const [machineName, home, keys] of MACHINES) {
    it.each(COMMANDS.map((c) => [c.join(' '), c] as const))(
      `${machineName}: %s`,
      async (_name, args) => {
        for (const json of [[], ['--json']]) {
          const { text } = await say(home, keys, [...args, ...json]);
          expect(text).not.toMatch(/typesafe|\bjev\b/i);
          expect(text).not.toContain(KEY);
        }
      },
    );
  }

  it('says which key decides, or which one is missing', async () => {
    expect((await say(CHOSE_DREX, { NACE_API_KEY: KEY }, ['doctor'])).text).toMatch(
      /decide +own nace key \(NACE_API_KEY\)/,
    );
    expect((await say(CHOSE_DREX, {}, ['doctor'])).text).toMatch(
      /decide +no nace key, so nothing new is saved\n +fix: oort keys set nace;/,
    );
    expect((await say(CHOSE_DREX, {}, ['init'])).text).toContain(
      'NACE_API_KEY       for decide (saving)',
    );
    expect((await say(CHOSE_DREX, {}, ['remember', 'x is y'])).text).toContain(
      'Run `oort keys set nace`; no local model does decide',
    );
  });

  it('a Nace key alone does not decide, and every command names the setting that makes it', async () => {
    const all = {
      NACE_API_KEY: KEY,
      VOYAGE_API_KEY: 'fake-voyage-key',
      ANTHROPIC_API_KEY: 'fake-anthropic-key',
    };
    const setting =
      'a key alone does not choose who decides. To decide with Drex, set decide.provider to "drex" in ~/oort-home/config.json.';
    const setup = ['setup', '--yes', '--agents', 'none', '--import', 'skip', '--keys'];
    for (const home of [undefined, { decide: { provider: 'jev' } }]) {
      for (const args of [
        ['remember', 'x is y'],
        ['keys', 'list'],
        ['doctor'],
        ['init'],
        [...setup, 'byo'],
        [...setup, 'skip', '--no-demo'],
      ]) {
        const { text } = await say(home, all, args);
        expect(text, args.join(' ')).toContain(setting);
        expect(text, args.join(' ')).not.toMatch(/run `oort setup` and|~\/\.oort\/config/);
      }
    }
    const refused = await say(undefined, all, ['remember', 'x is y', '--json']);
    expect(failed(refused, 'needs-key').fix).toBe('oort setup');
    const listed = await say(undefined, all, ['keys', 'list', '--json']);
    expect(JSON.parse(listed.stdout)).toMatchObject({
      warnings: [{ code: 'nace-key-unused', message: expect.stringContaining(setting) as string }],
    });
  });

  it('doctor and keys list say when a Nace key is set and another vendor decides', async () => {
    const nace = { NACE_API_KEY: KEY };
    for (const [other, why] of [
      ['TYPESAFE_API_KEY', 'your TypeSafe key decides, with Jev'],
      ['OORT_API_KEY', 'Oort Pro decides, with Jev'],
    ] as const) {
      for (const args of [['doctor'], ['keys', 'list']]) {
        const { text } = await say(undefined, { ...nace, [other]: 'fake-other-key' }, args);
        expect(text).toContain(`Your Nace.AI key is not used: ${why}.`);
      }
    }
  });

  it('doctor reports a decide.provider it does not know', async () => {
    const { text } = await say({ decide: { provider: 'drx' } }, { NACE_API_KEY: KEY }, ['doctor']);
    expect(text).toMatch(/✗ decide +decide\.provider "drx" is not one this version knows/);
    expect(text).toContain(
      'fix: set decide.provider to "jev" or "drex" in ~/oort-home/config.json',
    );
  });

  it('offers Oort Pro for what it serves beside Drex: embedding and writing', async () => {
    const pro = '`oort login` (Oort Pro)';
    const recall = await say(CHOSE_DREX, { NACE_API_KEY: KEY }, ['recall', 'which port']);
    expect(recall.text).toContain(pro);
    const save = await say(CHOSE_DREX, { NACE_API_KEY: KEY }, ['remember', 'x is y']);
    expect(save.text).toMatch(/^No embed model or key\..*`oort login` \(Oort Pro\)/m);
    expect(save.text).toMatch(/^No write model or key\..*`oort login` \(Oort Pro\)/m);
    expect(save.text).toContain('Oort Pro serves embed and write, not Drex.');
    expect((await say(CHOSE_DREX, {}, ['init'])).text).toContain(
      '`oort login` (Oort Pro, for embed, rerank and write only)',
    );
  });

  it('says that Oort Pro does not serve Drex', async () => {
    const pro = { OORT_API_KEY: 'fake-oort-key' };
    for (const args of [
      ['remember', 'x is y'],
      ['setup', '--yes', '--agents', 'none', '--import', 'skip', '--no-demo'],
    ]) {
      const { text } = await say(CHOSE_DREX, pro, args);
      expect(text).toContain('oort keys set nace');
      expect(text).toMatch(/Oort Pro does not serve Drex/);
      expect(text).not.toMatch(/nace.*through the Oort Pro relay/);
    }
  });
});

describe('judging', () => {
  const ITEM = { item: 'rename the endpoint', domain: 'api' };
  const PRECEDENT = {
    domain: 'api',
    verdict: 'rejected',
    reason: 'It breaks callers.',
    by: 'ada',
  };

  /** What the `judge` tool says about itself, and what it and `oort judge apply` answer. */
  async function judge(home: unknown) {
    const root = tmpdir('oort-nace-mcp-');
    const oortHome = path.join(root, 'oort-home');
    fs.mkdirSync(oortHome, { mode: 0o700 });
    fs.writeFileSync(path.join(oortHome, 'config.json'), JSON.stringify(home));
    const env = { HOME: root, OORT_HOME: oortHome, OORT_NO_KEYCHAIN: '1' };
    const wired: WireFn = async (dir, opts) =>
      Object.assign(await wire(dir, { ...opts, env, keychain: async () => undefined }), {
        embed: embedder,
      });
    const w = await wired(root);
    for (const subject of ['rename the endpoint', 'rename the endpoint again']) {
      await recordJudgment(
        { ...PRECEDENT, subject },
        { store: w.store, grant: writeGrant(w), scope: w.scope, embed: embedder, via: 'cli' },
      );
    }
    const [near, far] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(() => createOortServer({ wired: w }), { transport: far });
    const client = new Client({ name: 'oort-test', version: '0.0.0' });
    try {
      await client.connect(near);
      const tool = (await client.listTools()).tools.find((x) => x.name === 'judge');
      const answer = await client.callTool({ name: 'judge', arguments: ITEM });
      const io = fakeIo({ cwd: root, env });
      await runCli(['judge', 'apply', ITEM.item, '--domain', 'api'], io, wired);
      return {
        description: tool?.description ?? '',
        answer: JSON.stringify(answer.content),
        cli: io.stdout,
      };
    } finally {
      await client.close();
      await handle.close();
      await w.close();
    }
  }

  it('judge.names-the-company-that-receives-its-text', async () => {
    const drex = await judge(CHOSE_DREX);
    expect(drex.description).toMatch(/Sends the item and reasons to Nace\.AI\.$/);
    expect(drex.answer).toContain('No prediction is available (no Nace.AI key)');
    expect(drex.cli).toContain(
      'no Nace.AI key, so no prediction (set NACE_API_KEY or run `oort keys set nace`)',
    );
    expect(drex.answer + drex.cli).not.toMatch(/typesafe|\bjev\b/i);
    const jev = await judge({});
    expect(jev.description).toMatch(/Sends the item and reasons to TypeSafe\.$/);
    expect(jev.answer).toContain('No prediction is available (no TypeSafe key)');
    expect(jev.cli).toContain(
      'no TypeSafe key, so no prediction (set TYPESAFE_API_KEY or run `oort keys set typesafe`)',
    );
  });
});

describe('the SDK', () => {
  const VENDORS = { voyage: 'fake-voyage-key', anthropic: 'fake-anthropic-key' };

  /** `home` is the home config; `over` is what the program passes. */
  async function sdk(over: Partial<OortOptions>, home?: unknown) {
    const root = tmpdir('oort-nace-sdk-');
    const oortHome = path.join(root, 'oort-home');
    fs.mkdirSync(oortHome, { mode: 0o700 });
    if (home !== undefined)
      fs.writeFileSync(path.join(oortHome, 'config.json'), JSON.stringify(home));
    return createOort({
      mode: 'local',
      home: oortHome,
      cwd: root,
      env: { HOME: root },
      keySources: ['explicit'],
      ...over,
    });
  }

  describe('sdk.a-nace-key-given-in-code-chooses-drex', () => {
    const JEV = { decide: { provider: 'jev' } };
    const both = { typesafe: 'fake-typesafe-key', nace: KEY };
    /** The host that receives the first decision request, or `none` when nothing can decide. */
    async function asked(over: Partial<OortOptions>, home?: unknown): Promise<string> {
      let host = 'none';
      vi.stubGlobal('fetch', async (url: string | URL | Request) => {
        const at = new URL(url instanceof Request ? url.url : String(url)).host;
        if (/nace|typesafe/.test(at)) host = at;
        return at === 'api.voyageai.com'
          ? Response.json({ data: [{ index: 0, embedding: new Array(512).fill(10) }] })
          : new Response('{}', { status: 400 });
      });
      const oort = await sdk(over, home);
      try {
        await expect(oort.remember('The port is 5582.')).rejects.toThrow();
        return host;
      } finally {
        await oort.close();
        vi.unstubAllGlobals();
      }
    }

    it.each<[string, Partial<OortOptions>, unknown, string]>([
      ['alone', { keys: { nace: KEY } }, undefined, 'console.nace.ai'],
      ['over the jev that init writes', { keys: { nace: KEY } }, JEV, 'console.nace.ai'],
      [
        'over a TypeSafe key in the environment',
        {
          keys: { nace: KEY },
          keySources: ['explicit', 'env'],
          env: { TYPESAFE_API_KEY: 'fake-typesafe-key' },
        },
        undefined,
        'console.nace.ai',
      ],
      ['not beside a TypeSafe key in code', { keys: both }, undefined, 'api.typesafe.ai'],
      ['beside one when the home config says so', { keys: both }, CHOSE_DREX, 'console.nace.ai'],
      ['not when the code names jev', { keys: { nace: KEY }, config: JEV }, undefined, 'none'],
      [
        'not when it is only in the environment',
        { keys: {}, keySources: ['explicit', 'env'], env: { NACE_API_KEY: KEY } },
        undefined,
        'none',
      ],
    ])('%s', async (_name, over, home, host) => {
      const keys = { ...VENDORS, ...over.keys };
      expect(await asked({ ...over, keys }, home)).toBe(host);
    });
  });

  it('sdk.a-missing-decision-key-names-the-vendor-in-effect', async () => {
    for (const [config, keys, want] of [
      [CHOSE_DREX, {}, { envVar: 'NACE_API_KEY', fix: 'oort keys set nace' }],
      [{}, {}, { envVar: 'TYPESAFE_API_KEY', fix: 'oort keys set typesafe' }],
      [{ decide: { provider: 'jev' } }, { nace: KEY }, { fix: 'oort setup' }],
    ] as const) {
      const oort = await sdk({ config, keys: { ...VENDORS, ...keys } });
      try {
        await expect(oort.remember('The port is 5582.')).rejects.toMatchObject({
          code: 'needs-key',
          role: 'decide',
          ...want,
        });
      } finally {
        await oort.close();
      }
    }
  });

  it('sdk.cloud-mode-refuses-a-nace-key', async () => {
    await expect(createOort({ mode: 'cloud', env: {}, keys: { nace: KEY } })).rejects.toMatchObject(
      {
        code: 'usage',
        message: expect.stringContaining('keys.nace') as string,
      },
    );
  });
});
