import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect } from 'vitest';
import { createHookLogger } from '@oortmem/claude-code';
import {
  MissingCredentialError,
  createMemoryStore,
  localScope,
  resolveConfig,
  type DecisionController,
  type Embedder,
  type Memory,
  type MemoryStore,
  type MemoryWriter,
} from '@oortmem/core';
import type { Io } from '../src/io.js';
import { createKeychain, type Keychain } from '../src/keychain.js';
import { runCli } from '../src/program.js';
import { resolveAgent, type WireFn, type Wired } from '../src/wire.js';
import type { UpdateDeps } from '../src/commands/update.js';

export function tmpdir(prefix = 'oort-cli-'): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * Where `trustedTmpdir` makes its roots: at the top of the checkout (not inside this package, whose
 * whole tree is walked when it runs as `--this-copy`), ignored by git, removed after each file.
 */
const TRUSTED_ROOT = path.join(import.meta.dirname, '..', '..', '..', '.test-homes');
/** Shared with test/no-real-npm.ts, which removes them after each test file. */
const ROOTS = Symbol.for('oort.test.trustedRoots');
const trustedRoots: string[] = ((globalThis as Record<symbol, string[]>)[ROOTS] ??= []);
process.once('exit', () => {
  for (const r of trustedRoots) fs.rmSync(r, { recursive: true, force: true });
});

/**
 * A throwaway root outside every temporary directory, owner-only: for tests whose HOME must be
 * one oort trusts with the managed copy (`trustedPath`, `tempDirs`: a HOME under `/tmp` or
 * macOS's `/var/folders` never is). Removed when the test process exits.
 */
export function trustedTmpdir(prefix = 'oort-trusted-'): string {
  fs.mkdirSync(TRUSTED_ROOT, { recursive: true, mode: 0o700 });
  fs.chmodSync(TRUSTED_ROOT, 0o700);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(TRUSTED_ROOT, prefix)));
  trustedRoots.push(root);
  return root;
}

/**
 * A directory holding a stand-in `npm` that installs nothing: it records that it ran in
 * `<root>/NPM_RAN` and exits 1. Put it first on the PATH of any test that runs the real bin, so
 * `oort setup`, `oort install` and `oort update` can never reach the real npm (or the network).
 */
export function npmTrap(root: string): { dir: string; ran: string } {
  const dir = path.join(root, 'npm-trap');
  const ran = path.join(root, 'NPM_RAN');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'npm'),
    `#!/bin/sh\necho "$@" >> '${ran}'\necho 'npm-trap: tests never run the real npm' >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  return { dir, ran };
}

/**
 * An npm prefix holding oortmem `version`, as `npm i -g --prefix <prefix> oortmem` leaves it:
 * `<prefix>/bin/oort` → `<prefix>/lib/node_modules/oortmem/dist/main.js`, whose stand-in answers
 * `--version`. Replaces what is there. Returns the bin link and the script's realpath.
 */
export function npmPrefixCopy(prefix: string, version: string): { bin: string; main: string } {
  const pkg = path.join(prefix, 'lib', 'node_modules', 'oortmem');
  fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'oortmem', version }));
  const main = path.join(pkg, 'dist', 'main.js');
  fs.writeFileSync(main, `#!/bin/sh\necho "oort ${version}"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
  const bin = path.join(prefix, 'bin', 'oort');
  fs.rmSync(bin, { force: true });
  fs.symlinkSync(path.join('..', 'lib', 'node_modules', 'oortmem', 'dist', 'main.js'), bin);
  // As npm leaves them with a 022 umask, whatever this test process's umask is: the managed
  // copy's whole tree is checked (`trustedTree`).
  for (const d of ['', 'bin', 'lib', 'lib/node_modules', 'lib/node_modules/oortmem']) {
    fs.chmodSync(path.join(prefix, d), 0o755);
  }
  fs.chmodSync(path.join(pkg, 'dist'), 0o755);
  fs.chmodSync(path.join(pkg, 'package.json'), 0o644);
  fs.chmodSync(main, 0o755);
  return { bin, main: fs.realpathSync(main) };
}

/**
 * A fake npm for `ctx.updateDeps`: every call is recorded, and `npm i -g --prefix <p> oortmem@X`
 * writes oortmem X into `<p>` (`npmPrefixCopy`), unless `fail` gives the output of a failure.
 * Nothing is installed and nothing reaches the network.
 */
export function fakeNpm(opts: { fail?: string; leaves?: string } = {}): {
  deps: Partial<UpdateDeps>;
  calls: { file: string; args: readonly string[]; cwd: string }[];
} {
  const calls: { file: string; args: readonly string[]; cwd: string }[] = [];
  let clock = 0;
  return {
    calls,
    deps: {
      run: async (file, args, _env, cwd) => {
        calls.push({ file, args, cwd });
        if (opts.fail !== undefined) return { code: 1, output: opts.fail };
        const prefix = args[args.indexOf('--prefix') + 1] ?? '';
        const version = opts.leaves ?? /oortmem@(\S+)/.exec(args.join(' '))?.[1] ?? '';
        npmPrefixCopy(prefix, version);
        return { code: 0, output: 'added 1 package\n' };
      },
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      platform: 'darwin',
    },
  };
}

export interface FakeIo extends Io {
  stdout: string;
  stderr: string;
  /** What `hookExit` was given, or undefined if it was never called. */
  hookStdout: string | undefined;
  hookExits: number;
  spawned: number;
  /** The cwd of each `spawnDrain`. */
  spawnCwds: string[];
  asked: string[];
  /** How many background update checks were asked for (`spawnUpdateCheck`); none really start. */
  updateChecks: number;
}

export function fakeIo(opts: {
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  tty?: boolean;
  /** stdout is a terminal (colour on unless NO_COLOR). */
  stdoutTTY?: boolean;
  /** stderr is a terminal (where the update notice goes). */
  stderrTTY?: boolean;
  /** The script the CLI was started as (`process.argv[1]`). */
  entry?: string;
  answer?: string;
  /** What `askTerminal` returns (the controlling terminal); absent means there is none. */
  terminal?: string;
  /** What `askSecret` returns. */
  secret?: string;
}): FakeIo {
  const io: FakeIo = {
    cwd: opts.cwd,
    env: opts.env ?? {},
    entry: opts.entry,
    stdinIsTTY: opts.tty ?? false,
    stdoutIsTTY: opts.stdoutTTY ?? false,
    stderrIsTTY: opts.stderrTTY ?? false,
    updateChecks: 0,
    stdout: '',
    stderr: '',
    hookStdout: undefined,
    hookExits: 0,
    spawned: 0,
    spawnCwds: [],
    asked: [],
    out(t) {
      io.stdout += t;
    },
    err(t) {
      io.stderr += t;
    },
    async readStdin() {
      return opts.stdin ?? '';
    },
    async ask(q) {
      io.asked.push(q);
      return opts.answer ?? '';
    },
    async askTerminal(q) {
      if (opts.terminal === undefined) return undefined;
      io.asked.push(q);
      return opts.terminal;
    },
    async askSecret(q) {
      io.asked.push(q);
      return opts.secret ?? '';
    },
    spawnDrain(cwd) {
      io.spawned++;
      io.spawnCwds.push(cwd);
    },
    spawnUpdateCheck() {
      io.updateChecks++;
    },
    hookExit(stdout) {
      io.hookExits++;
      io.hookStdout = stdout;
    },
  };
  return io;
}

export interface Harness {
  root: string;
  home: string;
  cwd: string;
  store: MemoryStore;
  wire: WireFn;
  /** How many times `wire` was called. */
  wired: number;
  run(
    args: string[],
    io?: Partial<Parameters<typeof fakeIo>[0]>,
    keychain?: Keychain,
    deps?: Parameters<typeof runCli>[4],
  ): Promise<{ code: number; io: FakeIo }>;
}

export const fakeEmbedder: Embedder = {
  dimension: 4,
  async embed(texts) {
    return texts.map(() => Int8Array.from([10, 20, 30, 40]));
  },
};

export const fakeDecide: DecisionController = {
  async gate() {
    return { shouldStore: 0.9, salience: 0.5, types: { semantic: 1 }, decisions: [] };
  },
  async reconcile() {
    return [{ candidateId: null, action: 'ADD', probability: 0.9, decisions: [] }];
  },
};

export const fakeWriter: MemoryWriter = {
  async write(obs) {
    return {
      text: obs.assistantText,
      stub: obs.assistantText.slice(0, 20),
      entities: [],
      type: 'semantic',
    };
  },
};

/**
 * A temp `OORT_HOME` and an in-memory store behind an injected `wire`. With
 * `adapters: false` the wire reports every adapter missing, as without keys; `keyStore: false`
 * wires as on a system where no key can be stored (`OORT_NO_KEYCHAIN=1`).
 */
export function harness(
  opts: { adapters?: boolean; keyStore?: boolean; trusted?: boolean } = {},
): Harness {
  // `trusted`: a root oort trusts with the managed copy (`trustedTmpdir`), not a temp directory.
  const root = opts.trusted === true ? trustedTmpdir() : tmpdir();
  const home = path.join(root, 'oort-home');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const store = createMemoryStore();
  const h: Harness = {
    root,
    home,
    cwd,
    store,
    wired: 0,
    wire: async (dir, wopts = {}) => {
      h.wired++;
      const config = resolveConfig(dir, { OORT_HOME: home });
      const keyed = opts.adapters !== false;
      const agent = resolveAgent(home, wopts.env ?? {}, wopts.agent);
      const w: Wired = {
        config,
        scope: { ...localScope(undefined), agentId: agent.id },
        agent,
        store,
        unavailable: keyed
          ? {}
          : {
              embed: new MissingCredentialError('VOYAGE_API_KEY', 'embed.apiKey'),
              rerank: new MissingCredentialError('VOYAGE_API_KEY', 'rerank.apiKey'),
              decide: new MissingCredentialError('TYPESAFE_API_KEY', 'decide.apiKey'),
              write: new MissingCredentialError('ANTHROPIC_API_KEY', 'writer.apiKey'),
            },
        harnessLog: createHookLogger(home),
        warnings: [],
        ...(opts.keyStore !== undefined && { keyStore: opts.keyStore }),
        close: async () => {},
        ...(keyed && { embed: fakeEmbedder, decide: fakeDecide, write: fakeWriter }),
      };
      return w;
    },
    async run(args, ioOpts = {}, keychain = createKeychain({ platform: 'none' }), deps = {}) {
      // HOME is the temp root too, so nothing can reach the real ~/.claude or ~/.oort.
      const io = fakeIo({
        cwd,
        ...ioOpts,
        env: { HOME: root, OORT_HOME: home, ...ioOpts.env },
      });
      const code = await runCli(args, io, h.wire, keychain, deps);
      return { code, io };
    },
  };
  return h;
}

/** A current global-scope memory; override any field. */
export function memory(over: Partial<Memory> = {}): Memory {
  const iso = over.createdAt ?? '2026-10-01T00:00:00.000Z';
  return {
    id: randomUUID(),
    scope: localScope(undefined),
    type: 'semantic',
    text: 'The auth service listens on port 5582.',
    stub: 'auth service port',
    entities: ['auth-service'],
    salience: 0.5,
    pinned: false,
    tier: 'warm',
    accessLog: { count: 0, recent: [], compactedSum: 0, compactedAt: null },
    validFrom: iso,
    validTo: null,
    expiredAt: null,
    endReason: null,
    lastConfirmedAt: null,
    supersedes: null,
    supersededBy: null,
    source: { harness: 'claude-code', decisions: [] },
    embedding: Int8Array.from([1, -2, 3, -4]),
    createdAt: iso,
    updatedAt: iso,
    ...over,
  };
}

/** Assembled at runtime so no full key literal sits in a source file. */
export const AWS_KEY = 'AKIA' + 'IOSFODNN7' + 'EXAMPLE';
export const syntheticKey = (name: string): string =>
  ['test', name, 'not', 'a', 'real', 'key'].join('-');

const FIXTURE = path.join(
  import.meta.dirname,
  '..',
  '..',
  'claude-code',
  'test',
  'fixtures',
  'session.jsonl',
);

/** Writes claude-code's synthetic session transcript under `projectsDir`, recorded at `cwd`. */
export function writeTranscript(projectsDir: string, cwd: string): string {
  const esc = (s: string): string => JSON.stringify(s).slice(1, -1);
  const dir = path.join(projectsDir, 'synthetic-project');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  fs.writeFileSync(
    file,
    fs
      .readFileSync(FIXTURE, 'utf8')
      .replaceAll('__CWD__', esc(cwd))
      .replaceAll('__AWS_KEY__', AWS_KEY),
  );
  return file;
}

/**
 * A Keychain held in memory, shaped like the macOS one (`security` argv and
 * `security -i` input are parsed back), so tests never touch a real Keychain.
 */
export function memoryKeychain(items: Record<string, string> = {}): {
  kc: Keychain;
  items: Record<string, string>;
  calls: string[][];
} {
  const calls: string[][] = [];
  const service = (args: string[]): string => args[args.indexOf('-s') + 1] ?? '';
  const kc = createKeychain({
    platform: 'darwin',
    user: 'tester',
    execFile: async (_f, args) => {
      calls.push(args);
      const v = items[service(args)];
      if (v === undefined) throw Object.assign(new Error('not found'), { code: 44 });
      return { stdout: `${v}\n` };
    },
    spawnInherit: async (_f, args) => {
      calls.push(args);
      if (args[0] !== 'delete-generic-password') return 1;
      if (items[service(args)] === undefined) return 44;
      delete items[service(args)];
      return 0;
    },
    spawnWithInput: async (_f, args, input) => {
      calls.push(args);
      const m = /^add-generic-password -U -a "[^"]+" -s "([^"]+)" -w "([^"]+)"\n$/.exec(input);
      if (m === null) return 1;
      items[m[1] ?? ''] = m[2] ?? '';
      return 0;
    },
    warn: () => {},
  });
  return { kc, items, calls };
}

/**
 * A command that needs a confirmation and may not ask (stdin not a terminal, or `--json`):
 * exit 2, `why` and `--yes` named on stderr, no question asked and no prompt on stdout.
 */
export function expectRefusedWithoutPrompt(r: { code: number; io: FakeIo }, why: RegExp): void {
  expect(r.code, r.io.stderr).toBe(2);
  expect(r.io.asked).toEqual([]);
  expect(r.io.stderr).toMatch(why);
  expect(r.io.stderr).toContain('re-run with --yes');
  expect(r.io.stdout).not.toContain('[y/N]');
}

/** One question asked (on stderr: never on stdout) and answered; the command exits 0. */
export function expectAsked(r: { code: number; io: FakeIo }): void {
  expect(r.code, r.io.stderr).toBe(0);
  expect(r.io.asked).toHaveLength(1);
  expect(r.io.asked[0]).toMatch(/\[y\/N\] $/);
  expect(r.io.stdout).not.toContain('[y/N]');
  expect(r.io.stdout).not.toContain(r.io.asked[0]!.trim());
}

/** A question declined on a terminal: one question, never on stdout, and exit 0. */
export const expectDeclined = expectAsked;

/** stdin is not a terminal: why a command that needs a confirmation refuses. */
export const NO_TTY_STDIN = /stdin is not a terminal/;
/** `--json`: why a command that needs a confirmation refuses even on a terminal. */
export const JSON_NEVER_ASKS = /--json never asks/;
/** A person at a terminal whose stdout is piped (`| tee log`): asked on stderr, answers yes. */
export const PIPED_YES = { tty: true, stdoutTTY: false, answer: 'y' } as const;

/**
 * The `data` of an `oort.v1` success envelope on stdout (docs/cli.md, "JSON output"), after
 * checking the envelope: schema, ok, an object (never an array) as data, and `command` if given.
 */
export function data<T = any>(stdout: string, command?: string): T {
  const env = JSON.parse(stdout) as {
    schema: unknown;
    ok: unknown;
    command: unknown;
    data: unknown;
    warnings: unknown;
  };
  expect(env.schema).toBe('oort.v1');
  expect(env.ok).toBe(true);
  expect(Array.isArray(env.warnings)).toBe(true);
  expect(typeof env.data).toBe('object');
  expect(Array.isArray(env.data)).toBe(false);
  if (command !== undefined) expect(env.command).toBe(command);
  return env.data as T;
}

interface FailedError {
  code: string;
  message: string;
  fix: string | null;
  exitCode: number;
  retryable?: boolean;
}

/** An `oort.v1` failure envelope on stdout: its `error`, checked against `code` and `exitCode`. */
export function failed(
  r: { code: number; io: { stdout: string } } | { code: number; stdout: string },
  code: string,
  command?: string,
): FailedError {
  const stdout = 'io' in r ? r.io.stdout : r.stdout;
  const env = JSON.parse(stdout) as {
    schema: unknown;
    ok: unknown;
    command: unknown;
    error: FailedError;
  };
  expect(env.schema).toBe('oort.v1');
  expect(env.ok).toBe(false);
  expect(env.error.code).toBe(code);
  expect(env.error.exitCode).toBe(r.code);
  expect(typeof env.error.message).toBe('string');
  if (command !== undefined) expect(env.command).toBe(command);
  return env.error;
}
