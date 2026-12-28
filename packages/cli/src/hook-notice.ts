import * as fs from 'node:fs';
import * as path from 'node:path';
import { sessionSource, withSystemMessage } from './update-check.js';

/**
 * Tells the person, in the session, that Oort's memory is not working (CON-214). A hook never
 * fails loudly: it exits 0 and prints nothing, so an outage would otherwise go unnoticed. One
 * `systemMessage` line, which Claude Code shows to the person and keeps out of the model's context.
 *
 * The hook log is the only state: which session was told, and whether a failure repeats. Neither
 * needs the store. Imports Node built-ins only until there is something to tell, since the hook
 * client (`main.ts`) loads it after an answer from `oort serve`.
 */

/** Why this run could not open memory at all. */
export type WireFailure =
  { reason: 'store-newer' } | { reason: 'migration-pending' } | { reason: 'error'; code: string };

/** A failure inside a handler is told once it happened this many times in a row. */
const REPEATED = 3;
/** Older failures say nothing about today. */
const RECENT_MS = 24 * 60 * 60_000;
/** Holds a few hundred lines: well past the last three runs of each event. */
const TAIL_BYTES = 64 * 1024;

const FIND_OUT = 'To find out why, run: oort doctor';

function wireFailureText(f: WireFailure, current: string): string {
  switch (f.reason) {
    case 'store-newer':
      return `Oort memory is off: a newer Oort upgraded your memory store, and the Oort these hooks run (${current}) cannot read it. Your memories are safe. To turn memory back on, run: oort update`;
    case 'migration-pending':
      return `Oort memory is off until your memory store is upgraded for this Oort (${current}). Your memories are safe. To turn memory back on, run: oort doctor`;
    case 'error':
      return `Oort memory is not working in this session: its hook failed (${f.code}). ${FIND_OUT}`;
  }
}

interface LogLine {
  ts: number;
  event: string;
  outcome: string;
  counts: Record<string, unknown>;
  degraded: unknown[];
  error?: string;
}

const logFile = (home: string): string => path.join(home, 'logs', 'hooks.log');

function parseLine(raw: string): LogLine | undefined {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const ts = Date.parse(String(v['ts']));
    if (typeof v['event'] !== 'string' || typeof v['outcome'] !== 'string' || Number.isNaN(ts)) {
      return undefined;
    }
    const { counts, degraded, error } = v;
    return {
      ts,
      event: v['event'],
      outcome: v['outcome'],
      counts: typeof counts === 'object' && counts !== null ? { ...counts } : {},
      degraded: Array.isArray(degraded) ? degraded : [],
      ...(typeof error === 'string' && { error }),
    };
  } catch {
    return undefined; // Cut off at the start of the tail, or still being written.
  }
}

/** The newest lines of the hook log, newest first; none when there is no log. */
function newestLines(home: string): LogLine[] {
  let fd: number;
  try {
    fd = fs.openSync(logFile(home), 'r');
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf
      .toString('utf8')
      .split('\n')
      .reverse()
      .map(parseLine)
      .filter((l) => l !== undefined);
  } finally {
    fs.closeSync(fd);
  }
}

const isCloudFailure = (l: LogLine): boolean =>
  l.degraded.includes('cloud-error') || l.degraded.includes('cloud-timeout');

/** `failed`, `ok`, or `neutral` for a line that says nothing about whether the event works. */
function verdict(l: LogLine): 'failed' | 'ok' | 'neutral' {
  if (
    /^(skipped|config|drain-skipped):|^(locked|held|invalid-input|dead-lettered)$/.test(l.outcome)
  )
    return 'neutral';
  // The run's own `degraded:busy` line follows this one and is the one that counts.
  if (l.outcome === 'error' && /^SQLITE_(BUSY|LOCKED)/.test(l.error ?? '')) return 'neutral';
  if (['error', 'deadline', 'degraded:busy'].includes(l.outcome) || isCloudFailure(l)) {
    return 'failed';
  }
  // Turns whose save failed: none got through.
  if (l.event === 'drain' && Number(l.counts['failed']) > 0 && l.counts['processed'] === 0) {
    return 'failed';
  }
  return 'ok';
}

export interface RepeatedFailure {
  event: string;
  /** What failed, for the person: one sentence without its full stop. */
  text: string;
}

const LOST: Record<string, (why: string) => string> = {
  UserPromptSubmit: (why) => `the last ${REPEATED} prompts got no memories (${why})`,
  Stop: (why) => `the last ${REPEATED} saves failed (${why}), so new turns are not saved yet`,
  drain: (why) => `the last ${REPEATED} saves failed (${why}), so new turns are not saved yet`,
  SessionStart: (why) => `the last ${REPEATED} sessions started without memories (${why})`,
};

/**
 * The hook event whose newest runs all failed within the last day, if any. A run that could not
 * open memory at all ends the count: if that still holds, the hook says so itself (`WireFailure`).
 */
export function repeatedFailure(home: string, now: number): RepeatedFailure | undefined {
  const lines = newestLines(home).filter((l) => now - l.ts <= RECENT_MS);
  for (const [event, text] of Object.entries(LOST)) {
    let failed = 0;
    let newest: LogLine | undefined;
    for (const l of lines) {
      if (l.event !== event) continue;
      const v = verdict(l);
      if (v === 'neutral') continue;
      if (v === 'ok') break;
      newest ??= l;
      if (++failed < REPEATED) continue;
      const why =
        newest.error ??
        (isCloudFailure(newest)
          ? 'Oort Cloud did not answer in time'
          : newest.outcome === 'degraded:busy'
            ? 'the store was locked'
            : newest.outcome);
      return { event, text: text(why) };
    }
  }
  return undefined;
}

/** Outcomes of a run that could not open memory at all (`WireFailure`; older versions too). */
const NOT_OPENED = /^(cli-error|degraded:(store-newer|migration-pending))$/;

/**
 * What the hook log says is wrong now, for `oort doctor`: the newest prompt or session start could
 * not open memory, or one event keeps failing. A pending migration is left out: doctor runs it.
 */
export function hookTrouble(
  home: string,
  now: number,
): { text: string; storeNewer?: true } | undefined {
  const last = newestLines(home).find(
    (l) =>
      (l.event === 'UserPromptSubmit' || l.event === 'SessionStart') && verdict(l) !== 'neutral',
  );
  if (last !== undefined && now - last.ts <= RECENT_MS && NOT_OPENED.test(last.outcome)) {
    const at = new Date(last.ts).toISOString().slice(0, 16).replace('T', ' ');
    if (last.outcome === 'degraded:store-newer') {
      return {
        text: `the last hook (${at} UTC) could not read your memory store, which a newer Oort upgraded`,
        storeNewer: true,
      };
    }
    if (last.outcome === 'cli-error') {
      return {
        text: `the last hook (${at} UTC) could not start (${last.error ?? 'no reason logged'})`,
      };
    }
  }
  const repeated = repeatedFailure(home, now);
  return repeated === undefined ? undefined : { text: repeated.text };
}

/** Turns the Stop hook could not save since the last one it could, because memory did not open. */
export interface MissedTurns {
  since: Date;
  turns: number;
}

/** Read from the hook log and its one rotation, so a longer outage counts from its oldest line. */
export function missedTurns(home: string): MissedTurns | undefined {
  let missed: MissedTurns | undefined;
  for (const file of [`${logFile(home)}.1`, logFile(home)]) {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const raw of text.split('\n')) {
      if (!raw.includes('"event":"Stop"')) continue;
      const l = parseLine(raw);
      if (l === undefined) continue;
      if (NOT_OPENED.test(l.outcome)) {
        missed = { since: missed?.since ?? new Date(l.ts), turns: (missed?.turns ?? 0) + 1 };
      } else if (verdict(l) === 'ok') missed = undefined;
    }
  }
  return missed;
}

/** The session id in the hook input, when it is one the log keeps as it is. */
export function inputSession(stdin: string | undefined): string | undefined {
  try {
    const id = (JSON.parse(stdin ?? '') as { session_id?: unknown } | null)?.session_id;
    return typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The log event that records that a session was told. */
const NOTICE = 'notice';

function wasTold(home: string, session: string): boolean {
  return [logFile(home), `${logFile(home)}.1`].some((file) => {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .some((l) => l.includes(`"event":"${NOTICE}"`) && l.includes(`"session":"${session}"`));
    } catch {
      return false;
    }
  });
}

/**
 * `stdout` with the line for the person added when memory is not working, else `stdout` as is.
 * SessionStart always says that memory is off (never on `compact`, which goes on with the same
 * session). A failure that repeats, and any failure at a prompt, is told once per session, which
 * the log alone shows. Call it for every
 * SessionStart, and for a prompt only when its run failed: a prompt that worked reads nothing.
 * Never throws.
 */
export async function failureNotice(
  stdout: string,
  run: {
    event: string;
    stdin: string | undefined;
    home: string;
    current: string;
    failure?: WireFailure | undefined;
    now?: number;
  },
): Promise<string> {
  try {
    const start = run.event === 'SessionStart';
    if (!start && run.event !== 'UserPromptSubmit') return stdout;
    if (start && sessionSource(run.stdin) === 'compact') return stdout;
    const repeated =
      run.failure === undefined ? repeatedFailure(run.home, run.now ?? Date.now()) : undefined;
    let message: string;
    if (run.failure !== undefined) message = wireFailureText(run.failure, run.current);
    else if (repeated !== undefined) {
      message = `Oort memory has not been working: ${repeated.text}. ${FIND_OUT}`;
    } else return stdout;
    const session = inputSession(run.stdin);
    if (session === undefined ? !start : !(start && run.failure) && wasTold(run.home, session)) {
      return stdout;
    }
    const told = withSystemMessage(stdout, message);
    if (told === undefined) return stdout;
    if (session !== undefined) {
      const { createHookLogger } = await import('@oortmem/claude-code');
      createHookLogger(run.home).write({
        event: NOTICE,
        session,
        project: null,
        outcome: `told:${run.failure?.reason ?? 'repeated'}`,
        counts: {},
        timings: {},
      });
      // With no log to write to, every prompt would say it again: say nothing instead.
      if (!start && !wasTold(run.home, session)) return stdout;
    }
    return told;
  } catch {
    return stdout;
  }
}
