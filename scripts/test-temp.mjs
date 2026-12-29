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
    const mark = path.join(dir, MARK);
    // lstat: a link in either place is not a folder, or a mark, that a run made.
    const [d, m] = [fs.lstatSync(dir), fs.lstatSync(mark)];
    if (!d.isDirectory() || !m.isFile()) return false;
    const uid = process.getuid?.();
    if (d.uid !== uid || m.uid !== uid || Date.now() - m.mtimeMs < DAY_MS) return false;
    const { pid } = JSON.parse(fs.readFileSync(mark, 'utf8'));
    return Number.isInteger(pid) && pid > 0 && !running(pid);
  } catch {
    return false;
  }
}

/** Removes a folder and what is in it. A link inside is removed, never followed. */
function remove(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.error(`test-temp: could not remove ${dir}: ${err.message}`);
  }
}

/** Every process on the machine as [pid, parent's pid], without those that have already ended. */
const processes = () =>
  (spawnSync('ps', ['-A', '-o', 'pid=,ppid=,stat='], { encoding: 'utf8' }).stdout ?? '')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    // Z: ended, and only waits for its parent to read the status.
    .filter(([, , stat]) => stat !== undefined && !stat.startsWith('Z'))
    .map(([pid, ppid]) => [Number(pid), Number(ppid)]);

/**
 * Stops what this process started and still runs, down to the daemons of the tests. After SIGINT
 * or SIGTERM Vitest exits without waiting for its workers, and a worker in the middle of a test
 * writes the removed folder again.
 */
function stopChildren() {
  const stopped = new Set();
  for (let i = 0; i < 20; i++) {
    const all = processes();
    const tree = new Set([process.pid]);
    for (let size = 0; size !== tree.size;) {
      size = tree.size;
      for (const [pid, ppid] of all) if (tree.has(ppid)) tree.add(pid);
    }
    tree.delete(process.pid);
    // `running` drops the `ps` above, which has ended by now.
    const left = all
      .map(([pid]) => pid)
      .filter((p) => (tree.has(p) || stopped.has(p)) && running(p));
    if (left.length === 0) return;
    for (const pid of left) {
      stopped.add(pid);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It ended by itself.
      }
    }
  }
}

export default function setup() {
  const base = os.tmpdir();
  for (const name of fs.readdirSync(base)) {
    if (NAME.test(name) && abandoned(path.join(base, name))) remove(path.join(base, name));
  }
  const dir = makeRunFolder(base);
  const keep = process.env.OORT_KEEP_TEST_TEMP === '1';
  // Without the mark no later run removes a kept folder.
  if (!keep) fs.writeFileSync(path.join(dir, MARK), JSON.stringify({ pid: process.pid }));
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  // `exit`, not a teardown: Vitest runs no teardown after a signal, and before its workers stop.
  process.once('exit', () => {
    if (keep) {
      console.error(`test-temp: kept ${dir}`);
      return;
    }
    stopChildren();
    remove(dir);
  });
}
