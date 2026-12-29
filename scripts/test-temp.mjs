// One folder per Vitest run for everything its tests write to the system's temp folder (CON-227).
// The root vitest.config.ts names this as its global setup: Vitest calls it once per run, for all
// projects, in its main process and before it starts a worker, so the workers and the processes
// tests start inherit TMPDIR, TEMP and TMP from here. The folder goes when the main process exits:
// after a pass, a failure, SIGINT or SIGTERM. A run that is killed outright leaves it, and a run a
// day or more later removes it. OORT_KEEP_TEST_TEMP=1 keeps the folder and prints where it is.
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

function makeRunFolder(base) {
  for (let i = 0; i < 100; i++) {
    const name = `ot${randomInt(36 ** 3)
      .toString(36)
      .padStart(3, '0')}`;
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
function abandoned(dir) {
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

function mark(dir) {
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

const PS = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
/** Every process on the machine, without those that have already ended. */
const processes = () =>
  (spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,stat=,command='], PS).stdout ?? '')
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    // Z: ended, and only waits for its parent to read the status.
    .filter((m) => m !== null && !m[3].startsWith('Z'))
    .map(([, pid, ppid, , command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));

/** Whether the environment of `pid` names `dir`: `/proc` on Linux, `ps` on macOS. */
function startedIn(pid, dir) {
  let env;
  try {
    env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    env = spawnSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], PS).stdout ?? '';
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
function stopProcesses(dir) {
  const stopped = new Map();
  for (let i = 0; i < 20; i++) {
    const all = processes();
    const tree = new Set([process.pid]);
    for (let size = 0; size !== tree.size;) {
      size = tree.size;
      for (const p of all) if (tree.has(p.ppid)) tree.add(p.pid);
    }
    tree.delete(process.pid);
    const left = all
      .filter(
        (p) =>
          tree.has(p.pid) ||
          stopped.has(p.pid) ||
          (p.command.endsWith(`${SERVE} serve`) && startedIn(p.pid, dir)),
      )
      // Drops the `ps` above, which has ended by now.
      .filter((p) => running(p.pid));
    if (left.length === 0) break;
    for (const { pid, command } of left) {
      stopped.set(pid, command);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It ended by itself.
      }
    }
  }
  return [...stopped.values()];
}

export default function setup() {
  const base = os.tmpdir();
  for (const name of fs.readdirSync(base)) {
    if (NAME.test(name) && abandoned(path.join(base, name))) remove(path.join(base, name));
  }
  const dir = makeRunFolder(base);
  const keep = process.env.OORT_KEEP_TEST_TEMP === '1';
  // Without the mark no later run removes a kept folder.
  if (!keep) mark(dir);
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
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
