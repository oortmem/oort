// One folder per Vitest run for everything its tests write to the system's temp folder (CON-227).
// The root vitest.config.ts names this as its global setup: Vitest calls it once per run, for all
// projects, in its main process and before it starts a worker, so the workers and the processes
// tests start inherit TMPDIR, TEMP and TMP from here. The folder goes when the main process exits:
// after a pass, a failure, SIGINT or SIGTERM. What the run started and left running is stopped
// first, with SIGKILL. A run that ends by `kill -9` or with its terminal leaves the folder, and a
// run a day or more later removes it. OORT_KEEP_TEST_TEMP=1 keeps the folder and prints where it is.
//
// Processes are found with `ps`, so on Windows and with BusyBox none are stopped.
//
// Not covered: Vitest started inside a package folder (it does not read the root config), a child
// whose environment a test builds without TMPDIR, and a path a test spells out, such as /tmp.
//
// examples/test/test-temp.test.ts tests it.
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Five characters and no more. A daemon listens on `<home>/oort.sock`, a Unix socket path holds 103
 * bytes, and macOS's own temp folder takes 57 of them: the longest path a test makes there is 97,
 * so `/ot123` just fits. Longer, and `socketPathFor` moves the socket to `/tmp/oort-<uid>`.
 */
const NAME = /^ot[0-9a-z]{3}$/;
/** In every run folder, with the pid of the run: the name alone is too short to delete by. */
const MARK = '.oort-test-run';
const DAY_MS = 24 * 60 * 60 * 1000;
/** The program a hook starts as `oort serve`. */
const SERVE = path.join(import.meta.dirname, '..', 'packages', 'cli', 'dist', 'main.js');

export function makeRunFolder(base, next = () => randomInt(36 ** 3)) {
  for (let i = 0; i < 100; i++) {
    const name = `ot${next().toString(36).padStart(3, '0')}`;
    try {
      fs.mkdirSync(path.join(base, name), { mode: 0o700 });
      return path.join(base, name);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`test-temp: no free name for a run folder in ${base}`);
}

const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
};

/** Whether `dir` is a run folder of this user whose run began over a day ago and is gone. */
export function abandoned(dir) {
  try {
    const file = path.join(dir, MARK);
    // lstat: a link in either place is not a folder, or a mark, that a run made.
    const [d, m] = [fs.lstatSync(dir), fs.lstatSync(file)];
    if (!d.isDirectory() || !m.isFile()) return false;
    const uid = process.getuid?.();
    if (d.uid !== uid || m.uid !== uid || Date.now() - m.mtimeMs < DAY_MS) return false;
    const { pid } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Number.isInteger(pid) && pid > 0 && !running(pid);
  } catch {
    return false;
  }
}

export function mark(dir) {
  const file = path.join(dir, MARK);
  // Removed first, and `wx`: a link that a test left under this name is not written through.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
}

/**
 * Removes a run folder and what is in it. A link inside is removed, never followed. What is left,
 * or written again by a process that outlived the run, keeps the mark, so a later run removes it.
 */
function remove(dir) {
  let why = 'something still writes there';
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    why = err.message;
  }
  if (!fs.existsSync(dir)) return;
  console.error(`test-temp: could not remove all of ${dir}: ${why}`);
  try {
    mark(dir);
  } catch {
    // It went after all, or it cannot be written to.
  }
}

/** `ps`, or undefined when there is none, it refuses the options, or it does not answer. */
function ps(...args) {
  const { LC_ALL, LC_CTYPE, LANG } = process.env;
  const r = spawnSync('ps', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    // It runs while the process exits: one that hangs must not keep the run from ending.
    timeout: 5000,
    killSignal: 'SIGKILL',
    // The start time as `rows` reads it, and paths as they are: LC_ALL=C would escape an "ö".
    env: { ...process.env, LC_ALL: '', LC_TIME: 'C', LC_CTYPE: LC_ALL || LC_CTYPE || LANG || '' },
  });
  if (r.error?.code === 'ETIMEDOUT') {
    console.error('test-temp: ps did not answer, so nothing more is stopped');
  }
  return r.status === 0 ? r : undefined;
}

const ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/;
/** @typedef {{ pid: number, ppid: number, start: string, command: string }} Row */

/**
 * The processes in the output of `ps`, without those that have already ended.
 * @returns {Row[]}
 */
export const rows = (text) =>
  text
    .split('\n')
    .map((line) => ROW.exec(line))
    // Z: ended, and only waits for its parent to read the status. E, on macOS: ending. To start a
    // program Node tries each folder in PATH there, and each try leaves such a child for a moment.
    .filter((m) => m !== null && !/^Z|E/.test(m[3]))
    .map(([, pid, ppid, , start, command]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      start,
      command,
    }));

/**
 * Every process on the machine but the `ps` that lists them, or undefined without an answer.
 * @returns {Row[] | undefined}
 */
export function processes() {
  const r = ps('-A', '-ww', '-o', 'pid=,ppid=,stat=,lstart=,command=');
  return r === undefined ? undefined : rows(r.stdout).filter((p) => p.pid !== r.pid);
}

/** Whether the environment of `pid` names `dir`: `/proc` on Linux, `ps` on macOS. */
function startedIn(pid, dir) {
  let env;
  try {
    env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    env = ps('eww', '-o', 'command=', '-p', String(pid))?.stdout ?? '';
  }
  return env.includes(dir + path.sep);
}

/**
 * Stops what this run started and still runs. After SIGINT or SIGTERM Vitest exits without
 * waiting for its workers, and a worker in the middle of a test writes the removed folder again.
 * So does an `oort serve` that a hook of a test started: the hook has ended, so only the folder in
 * the daemon's environment shows whose it is. Only this checkout's daemons are asked.
 * Returns the command lines of what it stopped.
 */
export function stopProcesses(
  dir,
  list = processes,
  kill = (pid, signal) => process.kill(pid, signal),
) {
  // By number and start time: the number alone may already belong to another program.
  const stopped = new Map();
  const id = (p) => `${p.pid} ${p.start}`;
  for (let i = 0; i < 20; i++) {
    const all = list();
    if (all === undefined) break;
    const tree = new Set([process.pid]);
    for (let size = 0; size !== tree.size;) {
      size = tree.size;
      for (const p of all) if (tree.has(p.ppid)) tree.add(p.pid);
    }
    tree.delete(process.pid);
    const left = all.filter(
      (p) =>
        tree.has(p.pid) ||
        stopped.get(id(p)) === p.command ||
        // The space: other arguments may follow, but not a longer name.
        (`${p.command} `.includes(`${SERVE} serve `) && startedIn(p.pid, dir)),
    );
    if (left.length === 0) break;
    for (const p of left) {
      try {
        kill(p.pid, 'SIGKILL');
        stopped.set(id(p), p.command);
      } catch {
        // It ended by itself.
      }
    }
  }
  return [...stopped.values()];
}

/** Where this process keeps its run folder: this file may be loaded more than once in it. */
const RUN = Symbol.for('oort.test.runFolder');

export default function setup() {
  // In watch mode Vitest restarts after a change of its config, in the same process: it loads this
  // file again and calls it again. TMPDIR then names the run folder already, and that one stays.
  if (globalThis[RUN] !== undefined) return;
  const base = os.tmpdir();
  for (const name of fs.readdirSync(base)) {
    if (NAME.test(name) && abandoned(path.join(base, name))) remove(path.join(base, name));
  }
  const dir = makeRunFolder(base);
  globalThis[RUN] = dir;
  const keep = process.env.OORT_KEEP_TEST_TEMP === '1';
  // Without the mark no later run removes a kept folder.
  if (!keep) mark(dir);
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  // Vitest exits on these itself, a moment after the signal, but not any more after such a restart.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      setTimeout(() => process.exit(128 + os.constants.signals[signal]), 1);
    });
  }
  // `exit`, not a teardown: Vitest runs no teardown after a signal, and before its workers stop.
  process.once('exit', (code) => {
    const stopped = stopProcesses(dir);
    // After a signal (128 and up) the workers are expected here. Otherwise a test forgot something.
    if (code < 128)
      for (const c of stopped) console.error(`test-temp: left running, stopped: ${c}`);
    if (keep) console.error(`test-temp: kept ${dir}`);
    else remove(dir);
  });
}
