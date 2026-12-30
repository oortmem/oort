import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  abandoned,
  makeRunFolder,
  mark,
  processes,
  rows,
  stopProcesses,
} from '../../scripts/test-temp.mjs';

/**
 * scripts/test-temp.mjs (CON-227), the root Vitest config's global setup: a run's tests write to
 * one folder inside the system's temp folder, and nothing of it is left when the run ends. Each
 * test starts Vitest as a real process with a temp folder of its own and looks at what is left.
 */

const ROOT = path.resolve(import.meta.dirname, '../..');
const VITEST = path.join(ROOT, 'node_modules/vitest/vitest.mjs');
const SETUP = path.join(ROOT, 'scripts/test-temp.mjs');
/** What `oort hook` starts from this checkout. */
const SERVE = path.join(ROOT, 'packages/cli/dist/main.js');
const RUN_FOLDER = /^ot[0-9a-z]{3}$/;
const MARK = '.oort-test-run';

vi.setConfig({ testTimeout: 120_000 });

// In the checkout, not in the temp folder: the workspaces below import `vitest` from it.
const HOMES = path.join(ROOT, '.test-homes');
fs.mkdirSync(HOMES, { recursive: true, mode: 0o700 });
const top = fs.mkdtempSync(path.join(HOMES, 'test-temp-'));
const running = new Set<ChildProcess>();
afterAll(() => {
  for (const c of running) c.kill('SIGKILL');
  fs.rmSync(top, { recursive: true, force: true });
});

const home = path.join(top, 'home');
fs.mkdirSync(home);

let n = 0;
const folder = (name: string): string => {
  const dir = path.join(top, `${++n}-${name}`);
  fs.mkdirSync(dir);
  return dir;
};

/** A test file that leaves a folder in the temp folder and writes down where it and a child of it look. */
const leaves = (say: string, body = ''): string => `
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
it('leaves a folder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-left-'));
  const child = execFileSync(process.execPath, ['-p', 'os.tmpdir()'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(${JSON.stringify(say)}, JSON.stringify({ dir, tmp: os.tmpdir(), child, pid: process.pid }));
  ${body}
}, 60_000);
`;

interface Workspace {
  dir: string;
  /** What the tests of a package without a Vitest config, and of one with its own, wrote down. */
  said: (pkg: 'plain' | 'own') => { dir: string; tmp: string; child: string; pid: number };
}

/** The repository's shape: a root config with projects, one without a config and one with its own. */
function workspace(opts: { setup?: boolean; body?: string } = {}): Workspace {
  const dir = folder('workspace');
  const say = (pkg: string): string => path.join(dir, `${pkg}.json`);
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const setup = opts.setup === false ? [] : [SETUP];
  write(
    'vitest.config.mjs',
    `export default { test: { globalSetup: ${JSON.stringify(setup)}, projects: ['packages/*'] } };`,
  );
  write('packages/plain/a.test.mjs', leaves(say('plain'), opts.body));
  write('packages/own/a.test.mjs', leaves(say('own')));
  write('packages/own/setup.mjs', 'export default () => {};');
  write(
    'packages/own/vitest.config.mjs',
    "export default { test: { name: 'own', globalSetup: ['./setup.mjs'] } };",
  );
  return { dir, said: (pkg) => JSON.parse(fs.readFileSync(say(pkg), 'utf8')) };
}

function start(cwd: string, tmp: string, env: Record<string, string> = {}, args = ['run']) {
  const child = spawn(process.execPath, [VITEST, ...args], {
    cwd,
    env: { PATH: process.env['PATH'] ?? '', HOME: home, NO_COLOR: '1', TMPDIR: tmp, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(child);
  let out = '';
  child.stdout.on('data', (d) => (out += String(d)));
  child.stderr.on('data', (d) => (out += String(d)));
  const done = new Promise<{ code: number | null; out: string }>((resolve) =>
    // `exit`, not `close`: a worker that outlives the run holds the pipes open.
    child.once('exit', (code) => {
      running.delete(child);
      resolve({ code, out });
    }),
  );
  return { child, done, out: () => out };
}

const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
/** The number of a process that has ended. */
const deadPid = (): Promise<number> =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', '']);
    c.once('exit', () => resolve(c.pid ?? 0));
  });
const until = (what: () => boolean, timeout = 60_000): Promise<unknown> =>
  vi.waitFor(() => expect(what()).toBe(true), { timeout, interval: 50 });

describe('the folder of a test run', () => {
  it('temp.a-passing-run-leaves-nothing', async () => {
    const tmp = folder('tmp');
    const w = workspace();
    const r = await start(w.dir, tmp).done;
    expect(r.code, r.out).toBe(0);
    expect(fs.readdirSync(tmp)).toEqual([]);
    // Both projects, and a process a test started, used the run's one folder.
    const run = w.said('plain').tmp;
    expect(path.dirname(run)).toBe(tmp);
    expect(path.basename(run)).toMatch(RUN_FOLDER);
    expect([w.said('plain').child, w.said('own').tmp, w.said('own').child]).toEqual([
      run,
      run,
      run,
    ]);
  });

  it('temp.without-it-the-same-run-leaves-its-folders', async () => {
    const tmp = folder('tmp');
    const r = await start(workspace({ setup: false }).dir, tmp).done;
    expect(r.code, r.out).toBe(0);
    expect(fs.readdirSync(tmp).filter((f) => f.startsWith('oort-left-'))).toHaveLength(2);
  });

  it('temp.a-failing-run-leaves-nothing', async () => {
    const tmp = folder('tmp');
    const r = await start(workspace({ body: 'expect(1).toBe(2);' }).dir, tmp).done;
    expect(r.code, r.out).toBe(1);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('temp.a-run-interrupted-by-%s-leaves-nothing', async (signal, code) => {
    const tmp = folder('tmp');
    // The worst case: only the main process gets the signal, while a test keeps making folders.
    const w = workspace({
      // The daemon is detached, as `oort serve` starts one: only its parent shows whose it is.
      body: `
  const daemon = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true });
  fs.writeFileSync(path.join(dir, 'daemon'), String(daemon.pid));
  for (let i = 0; i < 400; i++) {
    fs.mkdirSync(path.join(dir, 'home', String(i)), { recursive: true });
    await new Promise((r) => setTimeout(r, 50));
  }`,
    });
    const run = start(w.dir, tmp);
    await until(() => fs.existsSync(path.join(w.dir, 'plain.json')));
    const { dir, pid } = w.said('plain');
    await until(() => fs.existsSync(path.join(dir, 'home', '2')));
    const daemon = Number(fs.readFileSync(path.join(dir, 'daemon'), 'utf8'));
    run.child.kill(signal);
    const r = await run.done;
    expect(r.code, r.out).toBe(code);
    // The worker and the daemon are gone too, so nothing can write the folder again.
    expect(daemon).toBeGreaterThan(0);
    await until(() => gone(pid) && gone(daemon), 5_000);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('temp.OORT_KEEP_TEST_TEMP-keeps-the-folder-and-says-where', async () => {
    const tmp = folder('tmp');
    const w = workspace({ body: 'expect(1).toBe(2);' });
    const r = await start(w.dir, tmp, { OORT_KEEP_TEST_TEMP: '1' }).done;
    expect(r.code, r.out).toBe(1);
    const run = w.said('plain').tmp;
    expect(r.out).toContain(run);
    expect(fs.existsSync(w.said('plain').dir)).toBe(true);
    // Nobody else on the machine may look inside, and `/tmp` is open to everybody.
    expect(fs.statSync(run).mode & 0o777).toBe(0o700);
    // No later run takes it: without the mark it is not one of the folders a run may remove.
    expect(fs.readdirSync(run)).not.toContain(MARK);
  });

  it('temp.the-next-run-removes-only-a-dead-run-older-than-a-day', async () => {
    const tmp = folder('tmp');
    const outside = folder('outside');
    fs.writeFileSync(path.join(outside, 'precious'), 'x');
    const dead = await deadPid();
    const old = new Date(Date.now() - 25 * 3_600_000);
    const make = (dir: string, o: { pid?: number | string; age?: Date }): void => {
      fs.mkdirSync(path.join(dir, 'oort-left-abc123'), { recursive: true });
      if (o.pid !== undefined) {
        fs.writeFileSync(path.join(dir, MARK), JSON.stringify({ pid: o.pid }));
        if (o.age !== undefined) fs.utimesSync(path.join(dir, MARK), o.age, o.age);
      }
      fs.utimesSync(dir, old, old);
    };
    const at = (name: string): string => path.join(tmp, name);
    make(at('ot001'), { pid: dead, age: old });
    fs.symlinkSync(outside, at('ot001/oort-left-abc123/link'));
    fs.symlinkSync(path.join(outside, 'precious'), at('ot001/link'));
    make(at('ot002'), { pid: dead }); // younger than a day
    make(at('ot003'), { pid: process.pid, age: old }); // still running
    make(at('ot004'), {}); // no mark
    make(at('ot005'), { pid: 'x', age: old }); // a mark that names no process
    make(at('ot006'), { pid: -dead, age: old }); // below 0 means a group, not a process
    make(at('oort-serve-abc123'), { pid: dead, age: old }); // another name
    make(path.join(outside, 'ot007'), { pid: dead, age: old }); // reached only through a link
    fs.symlinkSync(path.join(outside, 'ot007'), at('ot007'));
    make(at('ot008'), {}); // the mark is a link
    fs.symlinkSync(path.join(outside, 'ot007', MARK), at(`ot008/${MARK}`));
    fs.lutimesSync(at(`ot008/${MARK}`), old, old);
    make(at('ot009'), { pid: String(dead), age: old }); // a mark this script did not write
    make(at('ot00a'), { pid: 1, age: old }); // another user's process, so not ours to ask about

    const r = await start(workspace().dir, tmp).done;
    expect(r.code, r.out).toBe(0);
    expect(fs.readdirSync(tmp).sort()).toEqual([
      'oort-serve-abc123',
      'ot002',
      'ot003',
      'ot004',
      'ot005',
      'ot006',
      'ot007',
      'ot008',
      'ot009',
      'ot00a',
    ]);
    expect(fs.readFileSync(path.join(outside, 'precious'), 'utf8')).toBe('x');
    expect(fs.existsSync(path.join(outside, 'ot007', MARK))).toBe(true);
  });

  it.each([
    ['an-interrupted', 143],
    ['a-passing', 0],
  ] as const)(
    'temp.a-daemon-that-lost-its-parent-stops-with-%s-run-of-its-own',
    async (_, code) => {
      // `oort hook` starts `oort serve` and ends, so nothing links the daemon to the run but the
      // folder in its environment. A stand-in with the same command line, started the same way.
      const tmp = folder('tmp');
      const pids = folder('pids');
      const orphan = (name: string, args: string[], where: string): string => `
  await new Promise((r) => spawn(process.execPath, ['-e', \`
    const c = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)', ${JSON.stringify(SERVE)}, ...${JSON.stringify(args)}],
      { detached: true, stdio: 'ignore', env: { OORT_HOME: \${JSON.stringify(${where})} } });
    require('node:fs').writeFileSync(${JSON.stringify(path.join(pids, name))}, String(c.pid)); c.unref();
  \`]).once('exit', r));`;
      const here = "path.join(dir, 'home')";
      // Written when all starters have ended: until then the daemons are still in the run's tree.
      const ready = path.join(pids, 'ready');
      const w = workspace({
        body: `
  ${orphan('plain', ['serve'], here)}
  ${orphan('args', ['serve', '--idle', '5'], here)}
  ${orphan('command', ['servers'], here)}
  ${orphan('elsewhere', ['serve'], "os.tmpdir() + 'x/home'")}
  fs.writeFileSync(${JSON.stringify(ready)}, '');
  await new Promise((r) => setTimeout(r, ${code === 0 ? 1000 : 30000}));`,
      });
      const run = start(w.dir, tmp);
      await until(() => fs.existsSync(ready));
      const pid = (name: string): number => Number(fs.readFileSync(path.join(pids, name), 'utf8'));
      const mine = [pid('plain'), pid('args')];
      // Another command of the program, and a run whose folder only begins like this one's.
      const others = [pid('command'), pid('elsewhere')];
      try {
        expect([...mine, ...others].map(gone)).toEqual([false, false, false, false]);
        if (code !== 0) run.child.kill('SIGTERM');
        const r = await run.done;
        expect(r.code, r.out).toBe(code);
        // A test that leaves a daemon behind has a fault, so the run names it.
        const named = r.out.split('\n').filter((l) => l.startsWith('test-temp: left running'));
        expect(named).toHaveLength(code === 0 ? 2 : 0);
        for (const line of named) expect(line).toContain(`${SERVE} serve`);
        await until(() => mine.every(gone), 5_000);
        expect(others.map(gone)).toEqual([false, false]);
        expect(fs.readdirSync(tmp)).toEqual([]);
      } finally {
        for (const p of [...mine, ...others]) if (!gone(p)) process.kill(p, 'SIGKILL');
      }
    },
  );

  // Root may remove anything, so nothing can be left there.
  it.skipIf(process.getuid?.() === 0)(
    'temp.what-could-not-be-removed-is-named-and-goes-with-a-later-run',
    async () => {
      const tmp = folder('tmp');
      const w = workspace({
        body: `
  fs.mkdirSync(path.join(dir, 'locked'));
  fs.writeFileSync(path.join(dir, 'locked', 'file'), 'x');
  fs.chmodSync(path.join(dir, 'locked'), 0o500);`,
      });
      const r = await start(w.dir, tmp).done;
      const { dir, tmp: run } = w.said('plain');
      fs.chmodSync(path.join(dir, 'locked'), 0o700);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain(`test-temp: could not remove all of ${run}`);
      // It still has its mark, so once it is a day old the next run removes it.
      const old = new Date(Date.now() - 25 * 3_600_000);
      fs.utimesSync(path.join(run, MARK), old, old);
      await start(workspace().dir, tmp).done;
      expect(fs.readdirSync(tmp)).toEqual([]);
    },
  );

  it('temp.a-config-change-in-watch-mode-keeps-the-one-folder', async () => {
    // Vitest restarts in the same process then: it loads the setup again and calls it again, and it
    // no longer handles a signal itself.
    const tmp = folder('tmp');
    const w = workspace();
    const run = start(w.dir, tmp, {}, ['watch']);
    const said = path.join(w.dir, 'plain.json');
    await until(() => fs.existsSync(said) && fs.existsSync(path.join(w.dir, 'own.json')));
    await until(() => run.out().includes('Waiting for file changes'));
    const first = w.said('plain');
    fs.rmSync(said);
    fs.appendFileSync(path.join(w.dir, 'vitest.config.mjs'), '\n// changed\n');
    await until(() => fs.existsSync(said) && fs.readFileSync(said, 'utf8') !== '');
    expect(w.said('plain').dir).not.toBe(first.dir);
    expect(w.said('plain').tmp).toBe(first.tmp);
    run.child.kill('SIGTERM');
    const r = await run.done;
    expect(r.code, r.out).toBe(143);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('temp.a-ps-that-hangs-does-not-keep-the-run-from-ending', async () => {
    const tmp = folder('tmp');
    const bin = folder('bin');
    fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nexec sleep 100\n', { mode: 0o755 });
    const PATH = `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`;
    const began = Date.now();
    const r = await start(workspace().dir, tmp, { PATH }).done;
    expect(Date.now() - began).toBeLessThan(60_000);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('test-temp: ps did not answer');
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('temp.this-repository-uses-it', async () => {
    // The real root config, on a test file whose tests leave folders behind. Outside the checkout:
    // those tests look for the git repository around them.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-real-'));
    const r = await start(ROOT, tmp, {}, ['run', 'packages/core/src/scope.test.ts']).done;
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Tests\s+\d+ passed/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});

describe('the parts of scripts/test-temp.mjs', () => {
  const me = process.pid;
  const p = (pid: number, ppid: number, start: string, command: string) => ({
    pid,
    ppid,
    start,
    command,
  });

  it('temp.a-pid-used-again-is-never-killed', () => {
    const rounds = [
      [p(11, me, 'Mon 1', 'node a'), p(12, me, 'Mon 1', 'node b'), p(13, 1, 'Mon 1', 'node c')],
      // 11 is still ending. 12 has ended, and its number went to the same program, started later.
      [p(11, 1, 'Mon 1', 'node a'), p(12, 1, 'Mon 2', 'node b')],
      // 11 is another program with the same start time.
      [p(11, 1, 'Mon 1', 'vi letter'), p(12, 1, 'Mon 2', 'node b')],
    ];
    const killed: number[] = [];
    const stopped = stopProcesses(
      '/nowhere/ot000',
      () => rounds.shift(),
      (pid: number) => {
        killed.push(pid);
        return true;
      },
    );
    expect(killed).toEqual([11, 12, 11]);
    expect(stopped).toEqual(['node a', 'node b']);
    expect(rounds).toEqual([]);
  });

  it('temp.what-has-ended-by-itself-is-not-named', () => {
    const rounds = [[p(11, me, 'Mon 1', 'node a')], []];
    const stopped = stopProcesses(
      '/nowhere/ot000',
      () => rounds.shift(),
      () => {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      },
    );
    expect(stopped).toEqual([]);
  });

  it('temp.the-rows-of-ps-are-read-without-the-ended-processes', () => {
    expect(
      rows(
        '  11     1 Ss   Tue Dec 29 15:26:07 2026 node a  b\n' +
          '  12    11 Z    Tue Dec 29 15:26:08 2026 (node)\n' +
          '  13    11 S+   Tue Dec  1 05:06:07 2026 /bin/x\n' +
          '  14    11 ?NE  Tue Dec 29 15:26:09 2026 (node)\n\n',
      ),
    ).toEqual([
      p(11, 1, 'Tue Dec 29 15:26:07 2026', 'node a  b'),
      p(13, 11, 'Tue Dec  1 05:06:07 2026', '/bin/x'),
    ]);
  });

  it('temp.ps-answers-here-and-is-not-in-its-own-answer', () => {
    const all = processes() ?? [];
    expect(all.find((x) => x.pid === me)?.ppid).toBe(process.ppid);
    expect(all.filter((x) => x.ppid === me)).toEqual([]);
  });

  it('temp.the-mark-is-never-written-through-a-link', () => {
    const [run, outside] = [folder('run'), path.join(folder('outside'), 'precious')];
    fs.writeFileSync(outside, 'x');
    fs.symlinkSync(outside, path.join(run, MARK));
    mark(run);
    expect(fs.readFileSync(outside, 'utf8')).toBe('x');
    expect(fs.lstatSync(path.join(run, MARK)).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(run, MARK), 'utf8'))).toEqual({ pid: me });
  });

  it('temp.a-name-in-use-is-not-taken', () => {
    const tmp = folder('tmp');
    const numbers = [1, 1, 1, 2];
    const next = (): number => numbers.shift() ?? 0;
    expect(makeRunFolder(tmp, next)).toBe(path.join(tmp, 'ot001'));
    expect(makeRunFolder(tmp, next)).toBe(path.join(tmp, 'ot002'));
  });

  it("temp.another-user's-folder-is-not-abandoned", async () => {
    const run = folder('run');
    const old = new Date(Date.now() - 25 * 3_600_000);
    fs.writeFileSync(path.join(run, MARK), JSON.stringify({ pid: await deadPid() }));
    fs.utimesSync(path.join(run, MARK), old, old);
    expect(abandoned(run)).toBe(true);
    const uid = vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1);
    try {
      expect(abandoned(run)).toBe(false);
    } finally {
      uid.mockRestore();
    }
  });
});
