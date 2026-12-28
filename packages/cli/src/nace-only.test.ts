/**
 * Saving with a Nace key and neither a TypeSafe key nor an Oort login (CON-216), through the real
 * wiring, the real Drex client and a real store. Embedding and writing are fakes; Nace.AI is a fake
 * `fetch`, and any request to another host fails the test.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { describe, expect, it } from 'vitest';
import { recordJudgment, type Embedder, type MemoryWriter } from '@oortmem/core';
import { data, failed, fakeIo, memoryKeychain, tmpdir } from '../test/helpers.js';
import { createOortServer } from './mcp.js';
import { runCli } from './program.js';
import { createOort, type OortOptions } from './sdk/index.js';
import { writeGrant } from './util.js';
import { wire, type WireFn } from './wire.js';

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
    ['only a Nace key', undefined, { NACE_API_KEY: KEY }],
    ['drex chosen and no key', { decide: { provider: 'drex' } }, {}],
  ];
  for (const [machineName, home, keys] of MACHINES) {
    it.each(COMMANDS.map((c) => [c.join(' '), c] as const))(
      `${machineName}: %s`,
      async (_name, args) => {
        for (const json of [[], ['--json']]) {
          const { text } = await say(home, keys, [...args, ...json]);
          // `keys list` says where every key comes from, the Oort key's `oort login` included.
          const said = args[0] === 'keys' ? text.replace(/^oort .*oort login.*$/m, '') : text;
          expect(said).not.toMatch(/typesafe|\bjev\b|oort login/i);
          expect(said).not.toContain(KEY);
        }
      },
    );
  }

  it('importing memories with no embedder does not send a Drex user to oort login', async () => {
    const m = machine();
    await m.run(['remember', 'The auth service listens on port 5582.']);
    const file = path.join(m.oortHome, 'memories.json');
    fs.writeFileSync(file, (await m.run(['export'])).stdout);
    const { text } = await say(undefined, { NACE_API_KEY: KEY }, ['import', file, '--yes']);
    expect(text).toContain('`oort keys set voyage`');
    expect(text).not.toMatch(/typesafe|\bjev\b|oort login/i);
  });

  it('says which key decides, or which one is missing', async () => {
    const drex = { decide: { provider: 'drex' } };
    expect((await say(undefined, { NACE_API_KEY: KEY }, ['doctor'])).text).toMatch(
      /decide +own nace key \(NACE_API_KEY\)/,
    );
    expect((await say(drex, {}, ['doctor'])).text).toMatch(
      /decide +no nace key, so nothing new is saved\n +fix: oort keys set nace;/,
    );
    expect((await say(drex, {}, ['init'])).text).toContain(
      'NACE_API_KEY       for decide (saving)',
    );
    expect((await say(drex, {}, ['remember', 'x is y'])).text).toContain(
      'Run `oort keys set nace`; no local model does decide',
    );
  });

  it('names both ways out when an old config says jev and only a Nace key is set', async () => {
    const jev = { decide: { provider: 'jev' } };
    const all = {
      NACE_API_KEY: KEY,
      VOYAGE_API_KEY: 'fake-voyage-key',
      ANTHROPIC_API_KEY: 'fake-anthropic-key',
    };
    const both = /`oort setup`.*decide\.provider to "drex" in ~\/\.oort\/config\.json/;
    for (const args of [['remember', 'x is y'], ['doctor'], ['init']]) {
      expect((await say(jev, all, args)).text, args[0]).toMatch(both);
    }
    const r = await say(jev, all, ['remember', 'x is y', '--json']);
    expect(failed(r, 'needs-key').fix).toBe('oort setup');
  });

  it('doctor says when a Nace key is set and another vendor decides', async () => {
    const nace = { NACE_API_KEY: KEY };
    for (const [other, why] of [
      ['TYPESAFE_API_KEY', /your TypeSafe key comes first/],
      ['OORT_API_KEY', /Oort Pro comes first and decides with Jev/],
    ] as const) {
      const { text } = await say(undefined, { ...nace, [other]: 'fake-other-key' }, ['doctor']);
      expect(text).toMatch(/^ {2}• nace +Your Nace\.AI key is not used/m);
      expect(text).toMatch(why);
    }
  });

  it('doctor reports a decide.provider it does not know', async () => {
    const { text } = await say({ decide: { provider: 'drx' } }, { NACE_API_KEY: KEY }, ['doctor']);
    expect(text).toMatch(/✗ decide +decide\.provider "drx" is not one this version knows/);
    expect(text).toContain('fix: set decide.provider to "auto", "jev" or "drex"');
  });

  it('says that Oort Pro does not serve Drex', async () => {
    const drex = { decide: { provider: 'drex' } };
    const pro = { OORT_API_KEY: 'fake-oort-key' };
    for (const args of [
      ['remember', 'x is y'],
      ['setup', '--yes', '--agents', 'none', '--import', 'skip', '--no-demo'],
    ]) {
      const { text } = await say(drex, pro, args);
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
    const drex = await judge({ decide: { provider: 'drex' } });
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

  async function sdk(over: Partial<OortOptions>) {
    const root = tmpdir('oort-nace-sdk-');
    return createOort({
      mode: 'local',
      home: path.join(root, 'oort-home'),
      cwd: root,
      env: { HOME: root },
      keySources: ['explicit'],
      ...over,
    });
  }

  it('sdk.a-nace-key-given-in-code-decides', async () => {
    const oort = await sdk({ keys: { ...VENDORS, nace: KEY } });
    try {
      expect((await oort.whoami()).routes.decide).toBe('own-key');
    } finally {
      await oort.close();
    }
  });

  it('sdk.a-missing-decision-key-names-the-vendor-in-effect', async () => {
    for (const [config, keys, want] of [
      [{ decide: { provider: 'drex' } }, {}, { envVar: 'NACE_API_KEY', fix: 'oort keys set nace' }],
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
