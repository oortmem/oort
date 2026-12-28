import * as fs from 'node:fs';
import * as path from 'node:path';
import { ACCOUNT_URL } from './relay.js';
import { sessionSource, withSystemMessage } from './update-check.js';

/**
 * Tells the person, in the session, that Oort's memory is not working (CON-214). A hook never
 * fails loudly: it exits 0 and prints nothing, so an outage would otherwise go unnoticed. One
 * `systemMessage` line, which Claude Code shows to the person and keeps out of the model's context.
 *
 * The hook log is the only state: which session was told, and whether a failure repeats. Neither
 * needs the store. Imports next to nothing until there is something to tell, since the hook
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
const FIND_MORE = 'To find out more, run: oort doctor';
const SIGN_IN = 'To sign in, run: oort login';
const CHECK_PLAN = `To check your plan, go to: ${ACCOUNT_URL}`;

/** Why a run failed, for the person: words that follow "because", and the next step that fits. */
interface Reason {
  because: string;
  next: string;
}

/** By the code a hook log line carries (`errorCode`), or by its outcome when it has none. */
const REASONS: readonly (readonly [code: RegExp, because: string, next: string])[] = [
  [/^CLOUD_NOT_SET_UP$/, 'this machine is not signed in to Oort Cloud', SIGN_IN],
  [/^OortCloudError:unauthorized\b/, 'you are signed out of Oort Cloud', SIGN_IN],
  [
    /^OortCloudError:(payment-required|not-enabled)\b/,
    'your Oort Cloud plan is not active',
    CHECK_PLAN,
  ],
  [/^OortCloudError:rate-limit\b/, 'your Oort Cloud plan has reached a limit', CHECK_PLAN],
  [/^(OortCloudError:(network|busy)\b|cloud$)/, 'Oort Cloud did not answer', FIND_MORE],
  [/^degraded:busy$/, 'the store was locked', FIND_MORE],
  [/^deadline$/, 'they took too long', FIND_MORE],
];

/**
 * For a held queue only: Drex's failures hold it, Jev's never do, and both log the same codes. A
 * literal address, since `DECIDE_VENDORS` would load the core.
 */
const HELD_BY_NACE: typeof REASONS = [
  [
    /^DecideError:auth\b/,
    'Nace.AI refused your key',
    'Check NACE_API_KEY where it is set, or run: oort keys set nace',
  ],
  [
    /^DecideError:no-credit\b/,
    'your Nace.AI account has no credit or an unpaid invoice',
    'To check your account, go to: https://console.nace.ai',
  ],
  [/^DecideError:rate-limit\b/, 'Nace.AI is limiting your requests', FIND_MORE],
  [/^DecideError:(server|network|timeout)\b/, 'Nace.AI is busy or cannot be reached', FIND_MORE],
];

function reasonFor(code: string, reasons = REASONS): Reason {
  const known = reasons.find(([pattern]) => pattern.test(code));
  if (known === undefined) return { because: `of an error (${code})`, next: FIND_OUT };
  return { because: known[1], next: known[2] };
}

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

interface RepeatedFailure {
  /** What failed and why, for the person: one sentence without its full stop. */
  text: string;
  /** The whole line for the person, with the next step. */
  message: string;
}

const LOST: Record<string, string> = {
  UserPromptSubmit: `the last ${REPEATED} prompts got no memories`,
  Stop: `the last ${REPEATED} saves failed`,
  drain: `the last ${REPEATED} saves failed`,
  SessionStart: `the last ${REPEATED} sessions started without memories`,
};

/** The events that save turns; each opens the store itself, whatever `oort serve` has open. */
const SAVES = ['Stop', 'drain'];

/** A save that could not start. An older Oort's line has no code: it says nothing about this one. */
const isFailedStart = (l: LogLine): boolean => l.outcome === 'cli-error' && l.error !== undefined;

/**
 * The hook event whose newest runs all failed within the last day, if any, or a queue that has
 * waited for longer (`heldQueue`). A run that could not open memory ends the count, since that is told on
 * its own (`WireFailure`, `saveFailure`), except a save that could not start.
 */
function repeatedFailure(home: string, all: LogLine[], now: number): RepeatedFailure | undefined {
  const lines = all.filter((l) => now - l.ts <= RECENT_MS);
  for (const [event, lost] of Object.entries(LOST)) {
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
      const code = newest.error ?? (isCloudFailure(newest) ? 'cloud' : newest.outcome);
      const { because, next } = reasonFor(code);
      const text = `${lost} because ${because}`;
      return { text, message: `Oort memory has not been working: ${text}. ${next}` };
    }
  }
  const held = heldQueue(home, lines);
  if (held === undefined || now - held.since.getTime() <= RECENT_MS) return undefined;
  const text = `Oort has not saved new turns for over a day because ${held.because}`;
  return { text, message: `${text}. They wait on this machine. ${held.next}` };
}

/** Turns that wait because nothing can be saved right now (`holdQueue`), as the last drain found. */
export interface HeldQueue extends Reason {
  /** When the oldest of them was queued. */
  since: Date;
  /** The code the drain logged, such as `OortCloudError:unauthorized:401`. */
  error?: string;
}

export function heldQueue(home: string, lines = newestLines(home)): HeldQueue | undefined {
  const l = lines.find(
    (l) => l.event === 'drain' && (l.outcome === 'held' || verdict(l) !== 'neutral'),
  );
  if (l?.outcome !== 'held') return undefined;
  let oldest = '';
  try {
    const dir = path.join(home, 'queue');
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      // A quote inside a turn's text is escaped, so this only matches the line's own key.
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      for (const [, at = ''] of text.matchAll(/"queuedAt":"([^"\\]{1,40})"/g)) {
        if (oldest === '' || at < oldest) oldest = at;
      }
    }
  } catch {
    // The queue was drained or replaced meanwhile.
  }
  const since = new Date(oldest);
  if (Number.isNaN(since.getTime())) return undefined;
  const { error } = l;
  const reason = reasonFor(error ?? 'held', [...HELD_BY_NACE, ...REASONS]);
  return { since, ...(error !== undefined && { error }), ...reason };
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

/** What `session` was told so far: the outcomes of its notice lines, `told:<what>`. */
function toldSoFar(home: string, session: string): string[] {
  return [logFile(home), `${logFile(home)}.1`].flatMap((file) => {
    try {
      return fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l.includes(`"event":"${NOTICE}"`) && l.includes(`"session":"${session}"`))
        .map((l) => parseLine(l)?.outcome ?? 'told');
    } catch {
      return [];
    }
  });
}

/**
 * `stdout` with the line for the person added when memory is not working, else `stdout` as is.
 * Call it for every SessionStart and Stop, and for a prompt only when its run failed: a prompt that
 * worked reads nothing. A session is told once, which the log alone shows. The one exception is
 * memory being off: every SessionStart says so (never on `compact`, which goes on with the same
 * session), unless a save already named that cause. Never throws.
 *
 * A Stop speaks for a session that stays open: `oort serve` can answer its prompts from the store
 * it has open while nothing is saved. `systemMessage` alone does not make Claude go on.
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
    if (!start && !['UserPromptSubmit', 'Stop'].includes(run.event)) return stdout;
    if (start && sessionSource(run.stdin) === 'compact') return stdout;
    const now = run.now ?? Date.now();
    // A Stop only saves: its own failure is the newest line of the log, which it reads.
    const off = run.event === 'Stop' ? undefined : run.failure;
    const lines = off === undefined ? newestLines(run.home) : [];
    const saves = off === undefined ? await saveFailure(run.home, lines, now) : undefined;
    const failure = off ?? saves;
    const repeated = failure === undefined ? repeatedFailure(run.home, lines, now) : undefined;
    const message =
      failure === undefined
        ? repeated?.message
        : wireFailureText(failure, run.current, saves !== undefined);
    if (message === undefined) return stdout;
    const session = inputSession(run.stdin);
    if (session === undefined) {
      if (!start) return stdout;
    } else {
      const before = toldSoFar(run.home, session);
      const again = start && off !== undefined && !before.includes(`told:saves:${off.reason}`);
      if (before.length > 0 && !again) return stdout;
    }
    const told = withSystemMessage(stdout, message);
    if (told === undefined) return stdout;
    if (session !== undefined) {
      const { createHookLogger } = await import('@oortmem/claude-code');
      createHookLogger(run.home).write({
        event: NOTICE,
        session,
        project: null,
        outcome: `told:${saves === undefined ? '' : 'saves:'}${failure?.reason ?? 'repeated'}`,
        counts: {},
        timings: {},
      });
      // With no log to write to, every prompt and Stop would say it again: say nothing instead.
      if (!start && toldSoFar(run.home, session).length === 0) return stdout;
    }
    return told;
  } catch {
    return stdout;
  }
}
