/**
 * What people who use Jev see and send, recorded before Oort had a second decision vendor
 * (CON-216). A setup with a TypeSafe key, with Oort Pro, or with no key at all must read the same,
 * so the fixture is read here and never written.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { VERSION, type Observation } from '@oortmem/core';
import { fakeIo, memoryKeychain, tmpdir } from '../test/helpers.js';
import { runCli } from './program.js';
import { wire } from './wire.js';

interface Printed {
  code: number;
  stdout: string;
  stderr: string;
}
const recorded = JSON.parse(
  fs.readFileSync(
    path.join(import.meta.dirname, '..', 'test', 'fixtures', 'typesafe-setup.json'),
    'utf8',
  ),
) as {
  printed: Record<string, Record<string, Printed>>;
  keyReads: Record<string, string[]>;
};

/** The keys each kind of setup has, all in the Keychain. */
const SETUPS: Record<string, string[]> = {
  'a TypeSafe key only': ['typesafe'],
  'every vendor key': ['voyage', 'typesafe', 'anthropic'],
  'Oort Pro only': ['oort'],
  'no key': [],
};

const COMMANDS: Record<string, string[]> = {
  'keys list': ['keys', 'list'],
  'keys list --json': ['keys', 'list', '--json'],
  init: ['init'],
  'init --json': ['init', '--json'],
  doctor: ['doctor'],
  'doctor --json': ['doctor', '--json'],
  setup: ['setup', '--yes', '--agents', 'none', '--keys', 'byo', '--import', 'skip', '--no-demo'],
  'setup --keys skip': ['setup', '--yes', '--agents', 'none', '--keys', 'skip', '--no-demo'],
  recall: ['recall', 'which port'],
};
/** Saving stops for want of a key before any request; with every key it would send one. */
const SAVING: Record<string, string[]> = {
  remember: ['remember', 'The auth service listens on port 5582.'],
  'remember --json': ['remember', 'The auth service listens on port 5582.', '--json'],
};
const SAVES = new Set(['every vendor key', 'Oort Pro only']);

/** Doctor and setup print more than keys; only the part about keys is recorded. */
function keysPartOf(command: string, stdout: string): string {
  if (command === 'doctor --json') {
    const { data } = JSON.parse(stdout) as { data: { checks: { group: string }[] } };
    return JSON.stringify(
      data.checks.filter((c) => c.group === 'keys'),
      null,
      2,
    );
  }
  if (command === 'doctor') return /^keys\n(?: {2}.*\n)+/m.exec(stdout)?.[0] ?? stdout;
  if (command.startsWith('setup')) return /^2\/6 .*?(?=^3\/6 )/ms.exec(stdout)?.[0] ?? stdout;
  return stdout;
}

function machine(keys: readonly string[]) {
  const root = tmpdir('oort-typesafe-');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const env = { HOME: root, OORT_HOME: path.join(root, 'oort-home') };
  const { kc, calls } = memoryKeychain(
    Object.fromEntries(keys.map((k) => [`oort.${k}`, `fake-${k}-key`])),
  );
  return { root, cwd, env, kc, calls };
}

async function print(keys: readonly string[], command: string, args: string[]): Promise<Printed> {
  const m = machine(keys);
  const io = fakeIo({ cwd: m.cwd, env: m.env });
  const noNetwork = (async () => {
    throw new Error('this setup sent a request');
  }) as typeof fetch;
  const code = await runCli(
    args,
    io,
    (cwd, opts) => wire(cwd, { ...opts, keychain: m.kc.read, fetch: noNetwork }),
    m.kc,
    { fetch: noNetwork },
  );
  const steady = (s: string): string => s.replaceAll(m.root, '<root>').replaceAll(VERSION, '<v>');
  return {
    code,
    stdout: steady(keysPartOf(command, io.stdout)),
    stderr: steady(io.stderr),
  };
}

describe('cli.a-jev-setup-reads-as-it-did', () => {
  for (const [setup, keys] of Object.entries(SETUPS)) {
    const commands = { ...COMMANDS, ...(SAVES.has(setup) ? {} : SAVING) };
    it.each(Object.keys(commands))(`${setup}: %s`, async (command) => {
      const printed = await print(keys, command, commands[command]!);
      expect(printed).toEqual(recorded.printed[setup]![command]);
      expect(printed.stdout + printed.stderr).not.toMatch(/nace|drex/i);
    });
  }
});

describe('wire.a-jev-setup-reads-the-same-keys-and-sends-the-same-request', () => {
  it.each(['a TypeSafe key only', 'every vendor key', 'Oort Pro only'])('%s', async (setup) => {
    const m = machine(SETUPS[setup]!);
    const w = await wire(m.cwd, { env: m.env, keychain: m.kc.read });
    await w.close();
    expect(m.calls.map((args) => args[args.indexOf('-s') + 1])).toEqual(recorded.keyReads[setup]);
  });

  const golden = JSON.parse(
    fs.readFileSync(
      path.join(import.meta.dirname, '../../decide-jev/test/fixtures/jev-requests.json'),
      'utf8',
    ),
  ) as {
    inputs: { gate: { args: [Observation] } };
    requests: Record<
      'direct' | 'relay',
      { gate: { url: string; headers: Record<string, string>; body: string }[] }
    >;
  };

  it.each([
    ['direct', 'typesafe'],
    ['relay', 'oort'],
  ] as const)('%s', async (mode, key) => {
    const m = machine([key]);
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const w = await wire(m.cwd, {
      env: m.env,
      keychain: m.kc.read,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = Object.fromEntries(new Headers(init?.headers));
        const raw = init?.body as string | Uint8Array;
        sent.push({
          url: String(url),
          headers: { ...headers, 'x-typesafe-runtime': '<runtime>' },
          body:
            headers['content-encoding'] === 'zstd'
              ? zstdDecompressSync(raw as Uint8Array).toString('utf8')
              : String(raw),
        });
        return new Response('{}', { status: 400 });
      }) as typeof fetch,
    });
    try {
      await expect(w.decide!.gate(golden.inputs.gate.args[0])).rejects.toThrow(/HTTP 400/);
    } finally {
      await w.close();
    }
    const [{ url, headers, body }] = golden.requests[mode].gate as [(typeof sent)[number]];
    expect(sent).toEqual([{ url, headers, body }]);
  });
});
