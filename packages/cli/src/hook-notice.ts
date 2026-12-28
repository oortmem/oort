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

/** `saves`: only saving fails, while an `oort serve` that has the store open still recalls. */
function wireFailureText(f: WireFailure, current: string, saves: boolean): string {
  const [off, back] = saves
    ? ['Oort is not saving new turns', 'saving']
    : ['Oort memory is off', 'memory'];
  switch (f.reason) {
    case 'store-newer':
      return `${off}: a newer Oort upgraded your memory store, and the Oort these hooks run (${current}) cannot read it. Your memories are safe. To turn ${back} back on, run: oort update`;
    case 'migration-pending':
      return `${off} until your memory store is upgraded for this Oort (${current}). Your memories are safe. To turn ${back} back on, run: oort doctor`;
    case 'error':
      return saves
        ? `${off}: its last save failed (${f.code}). ${FIND_OUT}`
        : `Oort memory is not working in this session: its hook failed (${f.code}). ${FIND_OUT}`;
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

/** What our logger writes as an outcome or a code: anything else in the file is not ours to repeat. */
const TOKEN = /^[A-Za-z0-9:_-]{1,64}$/;

const logFile = (home: string): string => path.join(home, 'logs', 'hooks.log');

function parseLine(raw: string): LogLine | undefined {
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    const ts = Date.parse(String(v['ts']));
    if (typeof v['event'] !== 'string' || typeof v['outcome'] !== 'string' || Number.isNaN(ts)) {
      return undefined;
    }
    if (!TOKEN.test(v['outcome'])) return undefined;
    const { counts, degraded, error } = v;
    return {
      ts,
      event: v['event'],
      outcome: v['outcome'],
      counts: typeof counts === 'object' && counts !== null ? { ...counts } : {},
      degraded: Array.isArray(degraded) ? degraded : [],
      ...(typeof error === 'string' && TOKEN.test(error) && { error }),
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

/** Outcomes of a run that could not open memory at all (`WireFailure`; older versions too). */
const NOT_OPENED = /^(cli-error|degraded:(store-newer|migration-pending))$/;

/** `failed`, `ok`, or `neutral` for a line that says nothing about whether the event works. */
function verdict(l: LogLine): 'failed' | 'ok' | 'neutral' {
  if (
    /^(skipped|config|drain-skipped):|^(locked|held|invalid-input|dead-lettered)$/.test(l.outcome)
  )
    return 'neutral';
  // The run's own `degraded:busy` line follows this one and is the one that counts.
  if (l.outcome === 'error' && /^SQLITE_(BUSY|LOCKED)/.test(l.error ?? '')) return 'neutral';
  if (
    ['error', 'deadline', 'degraded:busy'].includes(l.outcome) ||
    NOT_OPENED.test(l.outcome) ||
    isCloudFailure(l)
  ) {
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

/** The events that save turns; each opens the store itself, whatever `oort serve` has open. */
const SAVES = ['Stop', 'drain'];

/** A save that could not start. An older Oort's line has no code: it says nothing about this one. */
const isFailedStart = (l: LogLine): boolean => l.outcome === 'cli-error' && l.error !== undefined;

/**
 * The hook event whose newest runs all failed within the last day, if any, or a queue Oort Cloud
 * has refused for longer. A run that could not open memory ends the count, since that is told on
 * its own (`WireFailure`, `saveFailure`), except a save that could not start.
 */
function repeatedFailure(home: string, all: LogLine[], now: number): RepeatedFailure | undefined {
  const lines = all.filter((l) => now - l.ts <= RECENT_MS);
  for (const [event, text] of Object.entries(LOST)) {
    let failed = 0;
    let newest: LogLine | undefined;
    for (const l of lines) {
      if (l.event !== event) continue;
      const v = verdict(l);
      if (v === 'neutral') continue;
      if (v === 'ok') break;
      if (NOT_OPENED.test(l.outcome) && !(SAVES.includes(event) && isFailedStart(l))) break;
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
  const why = heldTooLong(home, lines, now);
  if (why === undefined) return undefined;
  return {
    event: 'drain',
    text: `Oort Cloud has not taken new turns for over a day (${why}); they wait on this machine until it does`,
  };
}

/** Why Oort Cloud holds the queue (`OortCloudError` kinds), once its oldest turn has waited a day. */
function heldTooLong(home: string, lines: LogLine[], now: number): string | undefined {
  const l = lines.find(
    (l) => l.event === 'drain' && (l.outcome === 'held' || verdict(l) !== 'neutral'),
  );
  if (l?.outcome !== 'held') return undefined;
  try {
    const dir = path.join(home, 'queue');
    const old = fs.readdirSync(dir).some((name) => {
      if (!name.endsWith('.jsonl')) return false;
      const [first = ''] = fs.readFileSync(path.join(dir, name), 'utf8').split('\n', 1);
      const { queuedAt } = JSON.parse(first) as { queuedAt?: string };
      return now - Date.parse(queuedAt ?? '') > RECENT_MS;
    });
    if (!old) return undefined;
  } catch {
    return undefined; // The queue was drained or replaced meanwhile.
  }
  const why: [RegExp, string][] = [
    [/^CLOUD_NOT_SET_UP$/, 'it is not set up on this machine'],
    [/:unauthorized/, 'you are signed out'],
    [/:(payment-required|not-enabled|rate-limit)/, 'your plan or its limit'],
    [/:(network|busy)/, 'it did not answer'],
  ];
  return why.find(([kind]) => kind.test(l.error ?? ''))?.[1] ?? 'its last save failed';
}

/** The newest Stop or drain, when it could not open memory. */
function unopenedSave(lines: LogLine[], now: number): LogLine | undefined {
  return SAVES.map((event) =>
    lines.find((l) => l.event === event && verdict(l) !== 'neutral'),
  ).find(
    (l) =>
      l !== undefined &&
      now - l.ts <= RECENT_MS &&
      NOT_OPENED.test(l.outcome) &&
      (l.outcome !== 'cli-error' || isFailedStart(l)),
  );
}

/**
 * Why saves cannot open memory, when that still holds. One failed Stop is enough: its cause is
 * certain once the store itself confirms it, which also keeps this quiet after a fix, before the
 * next Stop has run. The store is only looked at after such a failure.
 */
async function saveFailure(
  home: string,
  lines: LogLine[],
  now: number,
): Promise<WireFailure | undefined> {
  const l = unopenedSave(lines, now);
  if (l === undefined) return undefined;
  const { SCHEMA_VERSION, sqliteSchemaVersion } = await import('@oortmem/store-sqlite');
  let found: number;
  try {
    found = sqliteSchemaVersion(path.join(home, 'oort.sqlite')) ?? SCHEMA_VERSION;
  } catch {
    return { reason: 'error', code: l.error ?? l.outcome };
  }
  if (found === SCHEMA_VERSION) return undefined;
  return { reason: found > SCHEMA_VERSION ? 'store-newer' : 'migration-pending' };
}

/**
 * What the hook log says is wrong now, for `oort doctor`: the newest prompt or session start, or
 * the newest save, could not open memory, or one event keeps failing. A pending migration is left
 * out: doctor runs it.
 */
export function hookTrouble(
  home: string,
  now: number,
): { text: string; storeNewer?: true } | undefined {
  const lines = newestLines(home);
  const last = lines.find(
    (l) =>
      (l.event === 'UserPromptSubmit' || l.event === 'SessionStart') && verdict(l) !== 'neutral',
  );
  const hook =
    last !== undefined && now - last.ts <= RECENT_MS && NOT_OPENED.test(last.outcome)
      ? last
      : undefined;
  const l = hook ?? unopenedSave(lines, now);
  if (l !== undefined && l.outcome !== 'degraded:migration-pending') {
    const at = new Date(l.ts).toISOString().slice(0, 16).replace('T', ' ');
    const run = `the last ${hook === undefined ? 'save' : 'hook'} (${at} UTC)`;
    return l.outcome === 'degraded:store-newer'
      ? {
          text: `${run} could not read your memory store, which a newer Oort upgraded`,
          storeNewer: true,
        }
      : { text: `${run} could not start (${l.error ?? 'no reason logged'})` };
  }
  const repeated = repeatedFailure(home, lines, now);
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
 * SessionStart always says that memory is off, or that saving is (never on `compact`, which goes on
 * with the same session). A failure that repeats, and any failure at a prompt, is told once per
 * session, which the log alone shows. Call it for every SessionStart, and for a prompt only when
 * its run failed: a prompt that worked reads nothing. Never throws.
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
    const now = run.now ?? Date.now();
    const lines = run.failure === undefined ? newestLines(run.home) : [];
    const saves = run.failure === undefined ? await saveFailure(run.home, lines, now) : undefined;
    const failure = run.failure ?? saves;
    const repeated = failure === undefined ? repeatedFailure(run.home, lines, now) : undefined;
    let message: string;
    if (failure !== undefined) {
      message = wireFailureText(failure, run.current, saves !== undefined);
    } else if (repeated !== undefined) {
      message = `Oort memory has not been working: ${repeated.text}. ${FIND_OUT}`;
    } else return stdout;
    const session = inputSession(run.stdin);
    if (session === undefined ? !start : !(start && failure) && wasTold(run.home, session)) {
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
        outcome: `told:${failure?.reason ?? 'repeated'}`,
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
