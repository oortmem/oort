import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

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

function start(cwd: string, tmp: string, env: Record<string, string> = {}, args: string[] = []) {
  const child = spawn(process.execPath, [VITEST, 'run', ...args], {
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
  return { child, done };
}

const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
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
    // No later run takes it: without the mark it is not one of the folders a run may remove.
    expect(fs.readdirSync(run)).not.toContain(MARK);
  });

  it('temp.the-next-run-removes-only-a-dead-run-older-than-a-day', async () => {
    const tmp = folder('tmp');
    const outside = folder('outside');
    fs.writeFileSync(path.join(outside, 'precious'), 'x');
    const dead = await new Promise<number>((resolve) => {
      const c = spawn(process.execPath, ['-e', '']);
      c.once('exit', () => resolve(c.pid ?? 0));
    });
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
      const orphan = (file: string, where: string): string => `
  await new Promise((r) => spawn(process.execPath, ['-e', \`
    const c = require('node:child_process').spawn(process.execPath,
      ['-e', 'setTimeout(() => {}, 60000)', ${JSON.stringify(SERVE)}, 'serve'],
      { detached: true, stdio: 'ignore', env: { OORT_HOME: \${JSON.stringify(${where})} } });
    require('node:fs').writeFileSync(${JSON.stringify(file)}, String(c.pid)); c.unref();
  \`]).once('exit', r));`;
      const pids = folder('pids');
      const [mine, other] = [path.join(pids, 'mine'), path.join(pids, 'other')];
      // Written when both starters have ended: until then the daemons are still in the run's tree.
      const ready = path.join(pids, 'ready');
      const w = workspace({
        body: `${orphan(mine, "path.join(dir, 'home')")}${orphan(other, "'/elsewhere/ot000/home'")}
  fs.writeFileSync(${JSON.stringify(ready)}, '');
  await new Promise((r) => setTimeout(r, ${code === 0 ? 1000 : 30000}));`,
      });
      const run = start(w.dir, tmp);
      await until(() => fs.existsSync(ready));
      const [m, o] = [mine, other].map((f) => Number(fs.readFileSync(f, 'utf8'))) as [
        number,
        number,
      ];
      try {
        expect([gone(m), gone(o)]).toEqual([false, false]);
        if (code !== 0) run.child.kill('SIGTERM');
        const r = await run.done;
        expect(r.code, r.out).toBe(code);
        // A test that leaves a daemon behind has a fault, so the run names it.
        const named = r.out.split('\n').filter((l) => l.startsWith('test-temp: left running'));
        expect(named).toEqual(code === 0 ? [expect.stringContaining(`${SERVE} serve`)] : []);
        await until(() => gone(m), 5_000);
        expect(gone(o)).toBe(false);
        expect(fs.readdirSync(tmp)).toEqual([]);
      } finally {
        for (const pid of [m, o]) if (!gone(pid)) process.kill(pid, 'SIGKILL');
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

  it('temp.this-repository-uses-it', async () => {
    // The real root config, on a test file whose tests leave folders behind. Outside the checkout:
    // those tests look for the git repository around them.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oort-real-'));
    const r = await start(ROOT, tmp, {}, ['packages/core/src/scope.test.ts']).done;
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Tests\s+\d+ passed/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});
