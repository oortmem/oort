/**
 * When memory stops working in Claude Code, the person is told in that session (CON-214): one
 * `systemMessage` line with the command that fixes it, never the model's context, at most once a
 * session, whichever process answers the hook. The real bin runs against a throwaway home.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { execa } from 'execa';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { VERSION } from '@oortmem/core';
import { TG } from '@oortmem/core/store-conformance';
import { SCHEMA_VERSION, openSqliteStore } from '@oortmem/store-sqlite';
import { memory, npmTrap, tmpdir, writeTranscript } from '../test/helpers.js';

/** The built bin; these tests run it as a real process, so build first. */
const BIN = path.join(import.meta.dirname, '..', 'dist', 'main.js');

vi.setConfig({ testTimeout: 120_000 });

beforeAll(() => {
  if (!fs.existsSync(BIN)) throw new Error(`${BIN} is missing: run \`pnpm build\` first`);
});

interface Sandbox {
  home: string;
  oortHome: string;
  cwd: string;
  transcript: string;
  env: Record<string, string>;
}

/** A throwaway home whose store holds one memory. */
async function sandbox(): Promise<Sandbox> {
  const root = tmpdir('oort-hook-failure-');
  const home = path.join(root, 'home');
  const oortHome = path.join(home, '.oort');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  const store = await openSqliteStore({
    path: path.join(oortHome, 'oort.sqlite'),
    coldDir: path.join(oortHome, 'cold'),
    dimension: 512,
    log: () => {},
  });
  await store.upsert(TG, memory({ pinned: true, embedding: new Int8Array(512).fill(3) }));
  await store.close();
  return {
    home,
    oortHome,
    cwd,
    transcript: writeTranscript(path.join(home, '.claude', 'projects'), cwd),
    env: {
      PATH: `${npmTrap(root).dir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      HOME: home,
      OORT_HOME: oortHome,
      OORT_NO_KEYCHAIN: '1',
      OORT_NO_UPDATE_CHECK: '1',
      OORT_NO_AUTOSTART: '1',
    },
  };
}

function setSchema(s: Sandbox, version: number): void {
  const db = new Database(path.join(s.oortHome, 'oort.sqlite'));
  db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(version));
  db.close();
}

const oort = (s: Sandbox, args: string[], input?: string, env: Record<string, string> = {}) =>
  execa(BIN, args, {
    cwd: s.cwd,
    env: { ...s.env, ...env },
    extendEnv: false,
    reject: false,
    timeout: 60_000,
    ...(input === undefined ? { stdin: 'ignore' as const } : { input }),
  });

const hook = (
  s: Sandbox,
  event: string,
  over: Record<string, unknown> = {},
  env: Record<string, string> = {},
) =>
  oort(
    s,
    ['hook', event],
    JSON.stringify({
      session_id: 's-1',
      cwd: s.cwd,
      hook_event_name: event,
      transcript_path: s.transcript,
      stop_hook_active: false,
      ...(event === 'SessionStart' && { source: 'startup' }),
      ...(event === 'UserPromptSubmit' && { prompt: 'which port does the auth service use?' }),
      ...over,
    }),
    env,
  );

const hookLog = (s: Sandbox): Record<string, unknown>[] =>
  fs
    .readFileSync(path.join(s.oortHome, 'logs', 'hooks.log'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const STORE_NEWER = `Oort memory is off: a newer Oort upgraded your memory store, and the Oort these hooks run (${VERSION}) cannot read it. Your memories are safe. To turn memory back on, run: oort update`;

describe('a store a newer Oort upgraded', () => {
  it('hook-failure.store-newer-tells-the-person-once-and-logs-both-versions', async () => {
    const s = await sandbox();
    setSchema(s, SCHEMA_VERSION + 1);
    const start = await hook(s, 'SessionStart');
    expect(start.exitCode).toBe(0);
    // The whole output: nothing for the model.
    expect(JSON.parse(start.stdout || '{}')).toEqual({ systemMessage: STORE_NEWER });
    // Told once: the session's prompts say nothing more, and Stop never prints anything.
    for (const event of ['UserPromptSubmit', 'Stop', 'drain']) {
      const r = await hook(s, event);
      expect([event, r.exitCode, r.stdout, r.stderr]).toEqual([event, 0, '', '']);
    }
    const log = hookLog(s);
    expect(log.map((l) => [l['event'], l['outcome']])).toEqual(
      ['SessionStart', 'UserPromptSubmit', 'Stop', 'drain'].map((e) => [e, 'degraded:store-newer']),
    );
    for (const l of log) {
      expect(l['counts']).toMatchObject({
        storeSchema: SCHEMA_VERSION + 1,
        supportedSchema: SCHEMA_VERSION,
      });
    }
  });

  it('hook-failure.store-newer-mid-session-the-next-prompt-tells-the-person', async () => {
    const s = await sandbox();
    expect((await hook(s, 'SessionStart')).stdout).not.toContain('systemMessage');
    setSchema(s, SCHEMA_VERSION + 1);
    // Stop cannot speak; the prompt after it does, once, and each session has its own line.
    expect((await hook(s, 'Stop')).stdout).toBe('');
    const first = await hook(s, 'UserPromptSubmit');
    expect(JSON.parse(first.stdout || '{}')).toEqual({ systemMessage: STORE_NEWER });
    expect((await hook(s, 'UserPromptSubmit')).stdout).toBe('');
    const other = await hook(s, 'UserPromptSubmit', { session_id: 's-2' });
    expect(JSON.parse(other.stdout || '{}')).toEqual({ systemMessage: STORE_NEWER });
    expect((await hook(s, 'UserPromptSubmit')).stdout).toBe('');
    // A compaction goes on with the same session.
    expect((await hook(s, 'SessionStart', { source: 'compact' })).stdout).toBe('');
  });

  it('hook-failure.store-newer-in-cloud-mode-and-with-the-update-check-off', async () => {
    const s = await sandbox();
    setSchema(s, SCHEMA_VERSION + 1);
    // Cloud mode opens the local store too (the cursors and the queue live there).
    fs.writeFileSync(path.join(s.oortHome, 'cloud.json'), JSON.stringify({ store: 'cloud' }));
    // CI turns the release notice off; this line is not about a release, so it stays.
    const r = await hook(s, 'SessionStart', {}, { CI: '1' });
    expect(JSON.parse(r.stdout || '{}')).toEqual({ systemMessage: STORE_NEWER });
  });
});
