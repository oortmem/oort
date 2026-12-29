import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { installHooks } from '@oortmem/claude-code';
import { VERSION, type MemoryWriter } from '@oortmem/core';
import { TG } from '@oortmem/core/store-conformance';
import {
  data,
  fakeIo,
  harness,
  npmPrefixCopy,
  writeTranscript,
  type Harness,
} from '../test/helpers.js';
import { INTERRUPTED_EXIT, importCommand } from './commands/import.js';
import {
  NO_PROGRESS,
  duration,
  importProgressFor,
  progressLine,
  progressText,
} from './import-progress.js';
import { createKeychain } from './keychain.js';
import { flush, startOutput } from './output.js';
import { createUi } from './ui.js';
import type { Ctx } from './util.js';

/**
 * CON-107 item 7: `oort import claude-code` shows a progress line on stderr while it reads and
 * observes, on a terminal only. Every timing here runs on a fake clock.
 */

const ERASE = '\r\u001b[2K';
const plain = createUi(false);

/** A progress line on a fake clock, recording what it writes. */
function line(columns = 120) {
  let t = 0;
  const writes: string[] = [];
  const p = progressLine({
    write: (s) => void writes.push(s),
    ui: plain,
    now: () => t,
    columns: () => columns,
  });
  return {
    p,
    writes,
    at(ms: number) {
      t = ms;
    },
  };
}

const observe = (done: number, total = 100, kept = 0, failed = 0) =>
  ({ phase: 'observe', done, total, kept, failed }) as const;

describe('the import progress line', () => {
  it('progress.durations-read-as-people-say-them', () => {
    expect(duration(0)).toBe('0s');
    expect(duration(42_400)).toBe('42s');
    expect(duration(185_000)).toBe('3m 05s');
    expect(duration(3_720_000)).toBe('1h 02m');
  });

  it('progress.counts-turns-facts-kept-failures-and-elapsed', () => {
    expect(
      progressText({ phase: 'scan', files: 3, totalFiles: 40, turns: 120 }, 1500, undefined, plain),
    ).toBe('  reading 3/40 transcripts · 120 new turns · 2s');
    expect(progressText(observe(340, 1200, 52, 2), 72_000, 250_000, plain)).toBe(
      '  340/1200 turns · 52 facts kept · 2 failed · 1m 12s · ~4m 10s left',
    );
    expect(progressText(observe(1, 9, 1), 0, undefined, plain)).toContain('1 fact kept');
  });

  it('progress.redraws-at-most-ten-times-a-second', () => {
    const l = line();
    for (let ms = 0; ms <= 1000; ms += 10) {
      l.at(ms);
      l.p.update(observe(ms / 10 + 1, 1000));
    }
    // 0, 100, …, 1000 ms: eleven draws for a hundred and one events.
    expect(l.writes).toHaveLength(11);
    expect(l.writes.every((w) => w.startsWith(ERASE))).toBe(true);
  });

  it('progress.shows-time-left-only-once-it-can-estimate', () => {
    const l = line();
    l.at(0);
    l.p.update({ phase: 'scan', files: 1, totalFiles: 1, turns: 10 });
    l.at(1000);
    l.p.update(observe(1, 10));
    expect(l.writes.at(-1)).not.toContain('left');
    // 4 of 10 after 2 s of observing: 500 ms each, 6 to go.
    l.at(2000);
    l.p.update(observe(4, 10));
    expect(l.writes.at(-1)).toContain('~3s left');
    // Nothing is left to estimate at the end.
    l.at(3000);
    l.p.update(observe(10, 10));
    expect(l.writes.at(-1)).not.toContain('left');
  });

  it('progress.never-wraps-and-clear-erases-only-what-it-drew', () => {
    const l = line(30);
    l.p.clear();
    expect(l.writes).toEqual([]);
    l.p.update(observe(340, 1200, 52));
    const text = l.writes[0]!.slice(ERASE.length);
    expect(text.length).toBeLessThanOrEqual(29);
    l.p.clear();
    expect(l.writes.at(-1)).toBe(ERASE);
  });

  it('progress.bar-in-colour-none-with-NO_COLOR', () => {
    const tty = { cwd: '/', stderrTTY: true };
    const draw = (env: Record<string, string>): string => {
      const io = fakeIo({ ...tty, env });
      importProgressFor(io, false, () => 0).update(observe(5, 10));
      return io.stderr;
    };
    expect(draw({ FORCE_COLOR: '1' })).toContain('━');
    const noColor = draw({ NO_COLOR: '1' });
    expect(noColor).toContain('5/10 turns');
    expect(noColor.replace(ERASE, '')).not.toContain('\u001b');
  });

  it('progress.nothing-with-json-a-pipe-or-a-dumb-terminal', () => {
    expect(importProgressFor(fakeIo({ cwd: '/', stderrTTY: true }), true)).toBe(NO_PROGRESS);
    expect(importProgressFor(fakeIo({ cwd: '/', stderrTTY: false }), false)).toBe(NO_PROGRESS);
    const dumb = fakeIo({ cwd: '/', stderrTTY: true, env: { TERM: 'dumb' } });
    expect(importProgressFor(dumb, false)).toBe(NO_PROGRESS);
  });
});

/** The harness with the synthetic transcript, and the import arguments for it. */
function withTranscript(h: Harness): string[] {
  const projects = `${h.root}/claude-projects`;
  writeTranscript(projects, h.cwd);
  return ['import', 'claude-code', '--projects-dir', projects, '--include-unresolved'];
}

describe('oort import claude-code: progress and Ctrl-C', () => {
  it('import.progress-on-a-terminal-cleared-before-the-summary', async () => {
    const h = harness();
    const args = withTranscript(h);
    const r = await h.run([...args, '--yes'], { tty: true, stderrTTY: true });
    expect(r.code, r.io.stderr).toBe(0);
    const seen = stripVTControlCharacters(r.io.stderr);
    expect(seen).toContain('reading 1/1 transcripts · 5 new turns');
    expect(seen).toMatch(/\d\/5 turns · \d facts? kept/);
    // The line is erased last, so the summary on stdout reads as it always has.
    expect(r.io.stderr.endsWith(ERASE)).toBe(true);
    expect(r.io.stdout).toMatch(/^Imported 5 observations: added 5\.$/m);
    expect(r.io.stdout).not.toContain('\r');
  });

  it('import.no-progress-without-a-terminal-or-with-json', async () => {
    const h = harness();
    const args = withTranscript(h);
    const piped = await h.run([...args, '--yes'], { tty: true, stderrTTY: false });
    expect(piped.code).toBe(0);
    expect(piped.io.stderr).not.toContain('\r');
    expect(piped.io.stderr).not.toContain('turns ·');

    const h2 = harness();
    const json = await h2.run([...withTranscript(h2), '--yes', '--json'], {
      tty: true,
      stderrTTY: true,
    });
    expect(json.code, json.io.stderr).toBe(0);
    expect(json.io.stderr).not.toContain('\r');
    const env = JSON.parse(json.io.stdout) as { data: { outcome: string } };
    expect(env.data.outcome).toBe('imported');
  });

  it('import.ctrl-c-stops-between-observations-exit-130-and-a-rerun-finishes', async () => {
    const h = harness();
    const args = withTranscript(h);
    const stop = new AbortController();
    // The first write is where Ctrl-C lands: that observation finishes, nothing after it starts.
    const base = h.wire;
    let writes = 0;
    h.wire = async (dir, o) => {
      const w = await base(dir, o);
      const write: MemoryWriter = {
        async write(...a) {
          writes++;
          stop.abort();
          return w.write!.write(...a);
        },
      };
      return { ...w, write };
    };
    const run = async (json: boolean) => {
      const io = fakeIo({ cwd: h.cwd, env: { HOME: h.root, OORT_HOME: h.home } });
      const ctx: Ctx = { io, wire: h.wire, keychain: createKeychain({ platform: 'none' }) };
      startOutput(ctx, 'import', json, json);
      const code = await importCommand(
        {
          projectsDir: args[3]!,
          includeUnresolved: true,
          yes: true,
          signal: stop.signal,
          clock: () => 0,
        },
        ctx,
      );
      flush(ctx, code);
      return { code, io };
    };
    const r = await run(true);
    expect(r.code).toBe(INTERRUPTED_EXIT);
    expect(writes).toBe(1);
    const env = JSON.parse(r.io.stdout) as {
      exitCode: number;
      data: { outcome: string; imported: { observations: number; notAttempted: number } };
      warnings: { code: string }[];
    };
    expect(env.exitCode).toBe(130);
    expect(env.data.outcome).toBe('interrupted');
    expect(env.data.imported).toMatchObject({ observations: 5, notAttempted: 4 });
    expect(env.warnings.map((w) => w.code)).toContain('interrupted');
    expect(r.io.stderr).toContain('Stopped by Ctrl-C: 4 observations were not attempted');

    // The cursor is past the one observation that finished: the rest, once each.
    expect(r.io.stderr).toContain('Imported 1 of 5 observations: added 1.');
    expect(await h.store.list(TG, {})).toHaveLength(1);
    const again = await h.run([...args, '--yes'], { tty: true });
    expect(again.code, again.io.stderr).toBe(0);
    expect(again.io.stdout).toContain('Imported 4 observations: added 4.');
  });

  it('import.says-what-it-left-to-the-hook-of-a-session-that-went-on (CON-214)', async () => {
    for (const json of [false, true]) {
      const h = harness();
      const args = withTranscript(h);
      const base = h.wire;
      let writes = 0;
      h.wire = async (dir, o) => {
        const w = await base(dir, o);
        const write: MemoryWriter = {
          async write(...a) {
            // The session's Stop hook runs meanwhile and queues what comes next.
            if (++writes === 2) {
              const key = `claude-code:${path.basename(writeTranscript(args[3]!, h.cwd), '.jsonl')}`;
              expect(await w.store.getCursor(TG, key)).not.toBeNull();
              await w.store.setCursor(TG, key, 'moved-by-the-hook');
            }
            return w.write!.write(...a);
          },
        };
        return { ...w, write };
      };
      const r = await h.run([...args, '--yes', ...(json ? ['--json'] : [])]);
      expect(r.code, r.io.stderr).toBe(0);
      if (json) {
        const { outcome, imported } = data(r.io.stdout, 'import') as Record<string, unknown>;
        expect(outcome).toBe('imported');
        expect(imported).toMatchObject({
          observations: 5,
          leftToHook: { sessions: 1, observations: 3 },
        });
      } else {
        expect(r.io.stdout).toContain('Imported 2 of 5 observations: added 2.');
        expect(r.io.stdout).toContain(
          'Left 3 observations to the Stop hook: 1 session went on while this ran. Run the same command again later for any the hook leaves.',
        );
      }
    }
  });
});

describe('oort import claude-code: transcripts it cannot read (CON-230)', () => {
  it('import.prints-each-one-and-why', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const h = harness();
    const args = [...withTranscript(h), '--estimate-only'];
    const folder = path.join(h.root, 'claude-projects', 'locked-project');
    fs.mkdirSync(folder, { mode: 0o000 });
    try {
      const reason = 'permission denied (EACCES)';
      const r = await h.run(args);
      expect(r.code, r.io.stderr).toBe(0);
      expect(stripVTControlCharacters(r.io.stdout)).toMatch(/skipped \(unreadable\)\s+1\n/);
      expect(r.io.stdout).toContain(`Could not read ~/claude-projects/locked-project: ${reason}\n`);
      const json = await h.run([...args, '--json']);
      expect(data(json.io.stdout)).toMatchObject({
        estimate: { skippedUnreadable: 1, unreadable: [{ path: folder, reason }] },
      });
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  });
});

describe('oort import claude-code beside the hooks of an older Oort (CON-214)', () => {
  /** Oort 0.11.0's Stop hook moves the cursor past turns it does not queue, and records none. */
  const OLD = '0.11.0';
  const stop = (command: string, more: Record<string, unknown> = {}): string =>
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] }, ...more });
  interface World {
    h: Harness;
    settings: (text: string) => void;
    run: (from: { bin: string; main: string }, more?: string[]) => ReturnType<Harness['run']>;
    saved: () => Promise<number>;
  }
  function world(PATH = ''): World {
    const h = harness();
    const args = withTranscript(h);
    return {
      h,
      settings: (text) => {
        fs.mkdirSync(path.join(h.root, '.claude'), { recursive: true });
        fs.writeFileSync(path.join(h.root, '.claude', 'settings.json'), text);
      },
      run: (from, more = ['--yes']) =>
        h.run(
          [...args, ...more],
          { env: { HOME: h.root, OORT_HOME: h.home, PATH }, entry: from.bin },
          undefined,
          { binPath: from.main, updateDeps: { tmpdir: () => '/nonexistent-tmp-for-tests' } },
        ),
      saved: async () => (await h.store.list(TG, {})).length,
    };
  }
  const checkout = (h: Harness): { bin: string; main: string } => {
    const cli = path.join(h.root, 'src', 'oort', 'packages', 'cli');
    fs.mkdirSync(path.join(cli, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(cli, 'package.json'),
      JSON.stringify({ name: 'oortmem', version: VERSION }),
    );
    const main = path.join(cli, 'dist', 'main.js');
    fs.writeFileSync(main, '#!/bin/sh\n', { mode: 0o755 });
    return { bin: main, main };
  };

  it('import.refuses-before-it-saves-anything-and-names-the-command-that-fits', async () => {
    const w = world();
    const managed = npmPrefixCopy(path.join(w.h.home, 'cli'), OLD);
    w.settings(stop(`${managed.main} hook Stop`));
    const here = checkout(w.h);
    const r = await w.run(here);
    expect(r.code).toBe(2);
    expect(r.io.stderr).toContain(`your Claude Code hooks run oort ${OLD}`);
    expect(r.io.stderr).toContain(
      '`node ~/src/oort/packages/cli/dist/main.js install claude-code --this-copy`',
    );
    expect(await w.saved()).toBe(0);
    expect(fs.existsSync(path.join(w.h.home, 'eval'))).toBe(false);
    const j = await w.run(here, ['--yes', '--json']);
    expect(j.code).toBe(2);
    expect(JSON.parse(j.io.stdout)).toMatchObject({ error: { code: 'refused' } });
    // Nothing is saved by an estimate.
    const est = await w.run(here, ['--estimate-only']);
    expect([est.code, est.io.stderr]).toEqual([0, '']);

    // Run from npm, and from the managed copy.
    const n = world();
    const global = npmPrefixCopy(path.join(n.h.root, 'global'), '0.1.0');
    n.settings(stop(`${global.main} hook Stop`));
    const npm = await n.run(npmPrefixCopy(path.join(n.h.root, 'other'), VERSION));
    expect(npm.io.stderr).toContain(`\`oort update --version ${VERSION}\``);
    const own = await n.run(npmPrefixCopy(path.join(n.h.home, 'cli'), VERSION));
    expect(own.io.stderr).toContain('/cli/bin/oort install claude-code`');
    expect(await n.saved()).toBe(0);
  });

  it('import.runs-beside-hooks-that-record-what-they-leave-or-none-at-all', async () => {
    for (const hooks of [
      (w: World) => stop(`${npmPrefixCopy(path.join(w.h.home, 'cli'), '99.0.0').main} hook Stop`),
      // The hooks run this very copy, whatever its version number says.
      (w: World) => stop(`${checkout(w.h).main} hook Stop`),
      // The file is gone, so no hook runs.
      (w: World) => stop(`${path.join(w.h.root, 'gone', 'oort')} hook Stop`),
      () => stop('some-other-tool hook Stop', { enabledPlugins: { 'oort@oortmem': false } }),
      // Oort's own hook as it is written on Windows, not one the person added.
      () =>
        stop(
          `'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\oortmem\\dist\\main.js' hook Stop`,
        ),
      // Other tools' hooks, with "oort" somewhere in the command.
      () => stop('/Users/dev/voort/bin/notify hook Stop'),
      () => stop('/opt/oort-tools/bin/logger hook Stop'),
      () => stop('/Users/vanoort/bin/othertool hook Stop'),
      () => stop('othertool --config ~/.oort/x.json hook Stop'),
      () => stop('voort hook Stop'),
      () => stop('node /srv/voort/dist/main.js hook Stop'),
      () => stop('oort --version; othertool hook Stop'),
      // The plugin's hooks cannot start without an `oort` on PATH.
      () => JSON.stringify({ enabledPlugins: { 'oort@oortmem': true } }),
      // Claude Code takes nothing from a file that is not JSON: no hook and no plugin.
      () => `${stop('oort hook Stop', { enabledPlugins: { 'oort@oortmem': true } })} not JSON`,
    ]) {
      const w = world();
      w.settings(hooks(w));
      const r = await w.run(checkout(w.h));
      expect(r.code, r.io.stderr).toBe(0);
      expect(await w.saved()).toBe(5);
    }
  });

  it('import.refuses-when-the-version-the-hooks-run-cannot-be-read', async () => {
    for (const settings of [
      stop('oort hook Stop'), // not on this PATH
      `\uFEFF${stop('oort hook Stop')}`, // Claude Code reads past a byte order mark
    ]) {
      const w = world();
      w.settings(settings);
      const r = await w.run(checkout(w.h));
      expect(r.code, settings).toBe(2);
      expect(r.io.stderr).toContain('version of Oort your Claude Code hooks run cannot be read');
      const npm = await w.run(npmPrefixCopy(path.join(w.h.root, 'other'), VERSION));
      expect(npm.io.stderr).toContain('oortmem/dist/main.js install claude-code` first');
      expect(await w.saved()).toBe(0);
    }
  });

  it('import.refuses-beside-a-hook-that-install-leaves-in-place', async () => {
    const w = world();
    const own = 'cd ~ && oort hook Stop';
    w.settings(stop(own));
    const here = checkout(w.h);
    // `oort install` adds its own hook and keeps the one the person wrote: both would run.
    const settings = path.join(w.h.root, '.claude', 'settings.json');
    installHooks(settings, here.main);
    expect(fs.readFileSync(settings, 'utf8')).toContain(own);
    const r = await w.run(here);
    expect([r.code, await w.saved()]).toEqual([2, 0]);
    expect(r.io.stderr).toContain('version of Oort your Claude Code hooks run cannot be read');
    expect(r.io.stderr).toContain(
      'Take the Stop hook you added yourself out of ~/.claude/settings.json, run `node ',
    );
    // A permission that names the command is no hook.
    w.settings(JSON.stringify({ permissions: { allow: [`Bash(${own})`] } }));
    installHooks(settings, here.main);
    const fixed = await w.run(here);
    expect([fixed.code, await w.saved()], fixed.io.stderr).toEqual([0, 5]);
  });

  it('import.refuses-beside-any-hook-that-runs-oort-another-way', async () => {
    for (const command of [
      'OORT_HOME=~/x oort hook Stop',
      '/opt/bin/oort --debug --agent claude-code hook Stop',
      'oort hook Stop --flag',
      'npx -y oortmem@0.11.0 hook Stop',
      'cd ~ && npx oortmem hook Stop',
      'cd ~ && node ~/lib/node_modules/oortmem/dist/main.js hook Stop',
      "cd ~ && '/my apps/oort' hook Stop",
      'bash -c "oort hook Stop"',
      'bash -c "\\"$HOME/bin/oort\\" hook Stop"',
      `cd /d C:\\work && 'C:\\npm\\node_modules\\oortmem\\dist\\main.js' hook Stop`,
      '"C:\\npm\\oort.cmd" hook Stop',
      'C:\\npm\\oortmem.exe hook Stop',
    ]) {
      const w = world();
      w.settings(stop(command));
      const r = await w.run(checkout(w.h));
      expect([r.code, await w.saved()], command).toEqual([2, 0]);
      expect(r.io.stderr, command).toContain('Take the Stop hook you added yourself out of');
    }
  });

  it('import.judges-the-plugin-by-the-oort-first-on-PATH', async () => {
    const h = harness();
    for (const [version, code] of [
      [OLD, 2],
      ['99.0.0', 0],
    ] as const) {
      const onPath = npmPrefixCopy(path.join(h.root, `global-${version}`), version);
      const w = world(path.dirname(onPath.bin));
      w.settings(JSON.stringify({ enabledPlugins: { 'oort@oortmem': true } }));
      const r = await w.run(checkout(w.h));
      expect(r.code, r.io.stderr).toBe(code);
      if (code === 2) expect(r.io.stderr).toContain('Run `oort update` first');
    }
  });
});
