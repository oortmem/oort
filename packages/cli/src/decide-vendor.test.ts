import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { OortConfig, type Observation } from '@oortmem/core';
import { fakeIo, tmpdir } from '../test/helpers.js';
import { credentialsPath } from './credentials-file.js';
import { PROVIDER_ENV, createKeychain, type KeychainReader, type Provider } from './keychain.js';
import { runCli } from './program.js';
import { wire } from './wire.js';

const obs: Observation = {
  userText: 'we use pnpm, never npm',
  assistantText: 'Noted, using pnpm.',
  toolSummaries: [],
  at: '2026-11-03T10:00:00.000Z',
};

/** A home, a repository, and wiring with no key anywhere but `env` (CON-216). */
function place(config: { home?: unknown; project?: unknown } = {}) {
  const root = tmpdir('oort-decide-');
  const home = path.join(root, 'oort-home');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(cwd);
  if (config.home !== undefined)
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config.home));
  if (config.project !== undefined)
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), JSON.stringify(config.project));
  const sent: { host: string; authorization: string | null }[] = [];
  const wired = (
    env: Record<string, string> = {},
    keychain: KeychainReader = async () => undefined,
  ) =>
    wire(cwd, {
      env: { HOME: root, OORT_HOME: home, OORT_NO_KEYCHAIN: '1', ...env },
      keychain,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        sent.push({
          host: new URL(String(url)).host,
          authorization: new Headers(init?.headers).get('authorization'),
        });
        return new Response('{}', { status: 400 });
      }) as typeof fetch,
    });
  return { root, home, cwd, wired, sent };
}

const keysFor = (providers: readonly Provider[]): Record<string, string> =>
  Object.fromEntries(providers.map((p) => [PROVIDER_ENV[p], `fake-${p}-key`]));

const JEV = { host: 'api.typesafe.ai', authorization: 'Bearer fake-typesafe-key' };
const PRO = { host: 'relay.oortcloud.dev', authorization: 'Bearer fake-oort-key' };
const DREX = { host: 'console.nace.ai', authorization: 'Bearer fake-nace-key' };

describe('the decision vendor', () => {
  it('wire.a-repository-that-names-a-decision-vendor-is-ignored-and-told-so', async () => {
    for (const [theirs, codes] of [
      ['drex', ['decide-ignored']],
      ['jev', []],
    ] as const) {
      const p = place({ project: { decide: { provider: theirs } } });
      const w = await p.wired();
      try {
        expect(w.warnings.map((x) => x.code)).toEqual(codes);
        expect(w.config.sources['decide']).toBe('default');
      } finally {
        await w.close();
      }
    }
  });

  it('wire.a-repository-cannot-send-decisions-to-another-company', async () => {
    const p = place({ project: { decide: { provider: 'drex' } } });
    const w = await p.wired(keysFor(['typesafe', 'nace']));
    try {
      await expect(w.decide!.gate(obs)).rejects.toThrow();
      expect(p.sent).toEqual([JEV]);
    } finally {
      await w.close();
    }
  });

  it.each<[string, Provider[], typeof JEV | undefined]>([
    ['jev', ['typesafe'], JEV],
    ['jev', ['typesafe', 'nace'], JEV],
    ['jev', ['oort', 'nace'], PRO],
    ['jev', ['nace'], undefined],
    ['drex', ['nace'], DREX],
    ['drex', ['typesafe', 'nace', 'oort'], DREX],
    ['drex', ['typesafe', 'oort'], undefined],
    ['drx', ['typesafe', 'nace', 'oort'], undefined],
  ])('wire.each-key-goes-to-its-own-company: %s with %j', async (provider, keys, expected) => {
    const p = place({ home: { decide: { provider } } });
    const w = await p.wired(keysFor(keys));
    try {
      if (expected === undefined) {
        expect(w.decide).toBeUndefined();
        expect(p.sent).toEqual([]);
        return;
      }
      await expect(w.decide!.gate(obs)).rejects.toThrow();
      expect(new Set(p.sent.map((s) => JSON.stringify(s)))).toEqual(
        new Set([JSON.stringify(expected)]),
      );
    } finally {
      await w.close();
    }
  });

  describe('wire.a-nace-key-in-the-environment-never-decides-by-itself', () => {
    const nace = { NACE_API_KEY: 'fake-nace-key' };
    const locked = createKeychain({
      platform: 'darwin',
      user: 'someone',
      execFile: async () => {
        throw Object.assign(new Error('User interaction is not allowed.'), { code: 36 });
      },
    }).read;

    it.each<[string, (home: string) => KeychainReader]>([
      ['no other key', () => async () => undefined],
      ['a locked Keychain', () => locked],
      [
        'a TypeSafe key in a credentials file that others can read',
        (home) => {
          const env = { OORT_HOME: home };
          const file = credentialsPath(env);
          fs.writeFileSync(
            file,
            JSON.stringify({ version: 1, keys: { typesafe: 'fake-typesafe-key' } }),
          );
          fs.chmodSync(file, 0o644);
          return createKeychain({ platform: 'linux', env }).read;
        },
      ],
    ])('%s', async (_name, reader) => {
      for (const home of [undefined, { decide: { provider: 'jev' } }]) {
        const p = place({ home });
        const w = await p.wired(nace, reader(p.home));
        try {
          expect(w.routes?.decide).toEqual({ role: 'decide', via: 'none', provider: 'typesafe' });
          expect(w.decide).toBeUndefined();
          expect(w.unavailable.decide?.message).toContain('set decide.provider to "drex"');
          expect(p.sent).toEqual([]);
        } finally {
          await w.close();
        }
      }
    });
  });

  it('init.writes-every-default', async () => {
    const root = tmpdir('oort-init-');
    const home = path.join(root, 'oort-home');
    const io = fakeIo({ cwd: root, env: { HOME: root, OORT_HOME: home } });
    expect(await runCli(['init'], io, wire, createKeychain({ platform: 'none' }))).toBe(0);
    const written = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')) as object;
    expect(written).toEqual(OortConfig.parse({}));
    expect(written).toMatchObject({ decide: { provider: 'jev' } });
  });

  it('wire.an-unknown-decision-vendor-turns-off-decide-alone-and-lists-the-ones-there-are', async () => {
    const p = place({ home: { decide: { provider: 'drx' } } });
    for (const deciders of [['typesafe', 'nace'], ['nace']] as const) {
      const w = await p.wired(keysFor(['voyage', 'anthropic', ...deciders]));
      try {
        expect(w.unavailable.decide?.message).toBe(
          'decide.provider "drx" is not available; this version supports "jev", "drex" (@oortmem/decide-jev).',
        );
        expect([w.embed, w.rerank, w.write].every((x) => x !== undefined)).toBe(true);
      } finally {
        await w.close();
      }
    }
  });
});
