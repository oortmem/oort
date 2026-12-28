import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Observation } from '@oortmem/core';
import { tmpdir } from '../test/helpers.js';
import { PROVIDER_ENV, type Provider } from './keychain.js';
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
  const wired = (env: Record<string, string> = {}) =>
    wire(cwd, {
      env: { HOME: root, OORT_HOME: home, OORT_NO_KEYCHAIN: '1', ...env },
      keychain: async () => undefined,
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

  it('wire.an-unknown-decision-vendor-turns-off-decide-alone-and-lists-the-ones-there-are', async () => {
    const p = place({ home: { decide: { provider: 'drx' } } });
    const w = await p.wired(keysFor(['voyage', 'typesafe', 'anthropic', 'nace']));
    try {
      expect(w.unavailable.decide?.message).toBe(
        'decide.provider "drx" is not available; this version supports "auto", "jev", "drex" (@oortmem/decide-jev).',
      );
      expect([w.embed, w.rerank, w.write].every((x) => x !== undefined)).toBe(true);
    } finally {
      await w.close();
    }
  });
});
