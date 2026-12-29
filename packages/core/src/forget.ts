import type { Embedder, MemoryStore, MemoryWriter, WrittenMemory } from './adapters.js';
import { checkOccurrences, occurrencesOf, type Occurrence } from './event-time.js';
import { grantWrites, type Grant } from './grant.js';
import {
  carriedEnd,
  carriedInterval,
  endBy,
  factInterval,
  intervalDecision,
  startAfter,
  startBefore,
  type FactInterval,
} from './temporal.js';
import { purgeFeedbackFor } from './feedback.js';
import { fullMemory } from './full-memory.js';
import { changeMemory, writeUnchanged } from './guarded.js';
import { withdrawJudgment } from './judgment.js';
import {
  isLateText,
  recordedSaidAt,
  textSaidAt,
  touched,
  trimLateTexts,
  withSaidAt,
} from './late.js';
import { isCurrent, isJudgment, type Decision, type Memory } from './model.js';
import { tokenizeLexical } from './tokenize.js';

export interface ForgetDeps {
  store: MemoryStore;
  /** Rewrites the later memories that restate the forgotten one; without it they are reported. */
  write?: MemoryWriter;
  /** Embeds a rewritten memory; without it the rewrite is kept without a vector. */
  embed?: Embedder;
  now?: Date;
}

/**
 * Why a later memory that restates the forgotten one was left as it was:
 * - `no-writer`: no writer with `rewriteCurrent` is wired;
 * - `failed`: the writer or the embedder failed;
 * - `rejected`: the rewrite added words, grew, or still held a value of the forgotten memory;
 * - `unchanged`: the writer returned it as it was, still holding such a value;
 * - `changed`: another write changed it while this one ran;
 * - `not-writable`: it is outside the grant's `write`;
 * - `chain-too-long`: it lies past the first `MAX_CHAIN` later memories of the chain.
 */
export type NotRewrittenReason =
  'no-writer' | 'failed' | 'rejected' | 'unchanged' | 'changed' | 'not-writable' | 'chain-too-long';

export interface ForgetOutcome {
  /** The id forgotten; null for an unknown id or one outside the grant (nothing was changed). */
  forgotten: string | null;
  /** Later memories that restated it, rewritten to their current fact, with their new text. */
  rewritten: { id: string; text: string }[];
  /**
   * Later memories that may still restate it, left as they were, and memories that keep a date
   * only its text stated.
   */
  notRewritten: { id: string; reason: NotRewrittenReason }[];
}

/** How many later memories of the chain are rewritten at most; supersede chains are short. */
export const MAX_CHAIN = 64;
/** How many writer calls run at once. */
const PARALLEL_REWRITES = 4;

const REWRITTEN: Decision = {
  stage: 'forget',
  question: 'rewritten',
  answer: 'to its current fact, after a forget',
  probability: 1,
};

/**
 * Decisions that quote or describe another wording than the memory's own: a refine's previous
 * text, what a late turn said (CON-229), and the dates the write path read from the text. A
 * rewrite drops them; what they describe is gone.
 */
const describesOldWording = (d: Decision): boolean =>
  (d.stage === 'refine' && d.question === 'previous-text') ||
  isLateText(d) ||
  (d.stage === 'temporal' && (d.question === 'writer-date' || d.question === 'interval'));

/** Words a value never is: articles, connectors, auxiliaries (English; other languages compare whole). */
const STOPWORDS = new Set(
  (
    'a an the and or but if then so of to in on at by for from with as into onto over under ' +
    'is are was were be been being am has have had do does did will would can could should may ' +
    'might must now currently still no not this that these those it its they them their there ' +
    'he she we you i our your his her which who what when where how than also only just set ' +
    'use uses used run runs running changed change changes moved switched updated replaced ' +
    'instead anymore longer earlier previously before after since until'
  ).split(' '),
);

/**
 * Words a rewrite may add that the old text did not hold: the connectors that turn "changed from
 * 3000 to 8080" into "is 8080". Anything else a rewrite adds is rejected.
 */
const CONNECTORS = new Set(
  'a an the is are was were be now currently uses use runs run on at in of to for and its it set'.split(
    ' ',
  ),
);

type Text = Pick<Memory, 'text' | 'stub' | 'entities'>;

/** The words of `s`, lower-cased, a URL, path or identifier kept whole (no trailing punctuation). */
function wordsIn(s: string): string[] {
  const out: string[] = [];
  for (const m of s
    .normalize('NFKC')
    .matchAll(/(?:[a-z][a-z0-9+.-]*:\/\/|[/~])?[\p{L}\p{N}][^\s,;!?()[\]{}"'<>`]*/giu)) {
    const w = m[0].replace(/[.:]+$/u, '').toLowerCase();
    if (w !== '') out.push(w);
  }
  return out;
}

/** Every word of a memory's text, stub and entities, and each entity whole. */
function wordsOf(m: Text): Set<string> {
  const words = [
    ...wordsIn(`${m.text} ${m.stub} ${m.entities.join(' ')}`),
    ...m.entities.map((e) => e.toLowerCase()),
  ];
  return new Set([...words, ...words.map(canonical)]);
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * A URL or path as compared: NFKC (full-width letters are the plain ones), lower-cased, without
 * its scheme, a leading `www.`, a default port (`:80`, `:443`) or a trailing slash.
 */
function canonical(w: string): string {
  const n = w.normalize('NFKC').toLowerCase();
  const c = n
    .replace(SCHEME, '')
    .replace(/^www\./, '')
    .replace(/^([^/?#]*?):(?:80|443)(?=[/?#]|$)/, '$1')
    .replace(/\/+$/, '');
  return c === '' ? n : c;
}

/**
 * The forms a value can be restated in (final check of #108): a URL without its scheme or
 * trailing slash, or as its host alone (`old.example.com` for `https://old.example.com/v1`).
 */
function formsOf(v: string): string[] {
  const c = canonical(v);
  if (!SCHEME.test(v.normalize('NFKC'))) return [c];
  const host = c.split(/[/?#]/)[0] ?? '';
  return host !== '' && host !== c ? [c, host] : [c];
}

/** Whether `words` (from `wordsOf`) holds value `v` in any of its forms. */
const holds = (words: Set<string>, v: string): boolean =>
  words.has(v) || formsOf(v).some((f) => words.has(f));

/** A number or version, an identifier (`db-primary`, `foo_bar`), a path or a URL. */
const STRONG = (w: string): boolean =>
  /\p{N}/u.test(w) || /[\p{L}\p{N}][._\-@#:/\\][\p{L}\p{N}]/u.test(w) || /^[/~]/.test(w);

/** Never a value: the scheme or host prefix of a URL written apart. */
const URL_PARTS = new Set(['http', 'https', 'www']);

/**
 * Words that mark the next one as the old value: "from X", "was X", "instead of X", … (not when
 * a number or identifier follows X: "from port 3000" names 3000).
 */
const OLD_MARKERS = [
  ['from'],
  ['was'],
  ['previously'],
  ['replaced'],
  ['instead', 'of'],
  ['no', 'longer'],
];

/**
 * The values of `forgotten` that `later`, written from it, could restate (CON-144), lower-cased
 * and whole: a URL, path or identifier is one value, never its pieces.
 * - A number or version, an identifier, a path or a URL (`STRONG`). A URL also matches without
 *   its scheme or trailing slash, and as its host alone (`formsOf`).
 * - A word with a capital (`MySQL`, `API`) only when `forgotten` lists it as an entity and
 *   `later` does not: a name both list is what they are about.
 * - Any other word of `forgotten` (not a stopword) that `later` writes right after "from",
 *   "was", "instead of", "previously", "replaced" or "no longer": "switched from postgres".
 */
export function forgottenValues(forgotten: Text, later: Text): Set<string> {
  const out = new Set<string>();
  const aEntities = new Set(forgotten.entities.map((e) => e.toLowerCase()));
  const bEntities = new Set(later.entities.map((e) => e.toLowerCase()));
  const raw = [...`${forgotten.text} ${forgotten.stub}`.split(/\s+/), ...forgotten.entities];
  for (const r of raw) {
    for (const w of wordsIn(r)) {
      if (URL_PARTS.has(w) || STOPWORDS.has(w)) continue;
      if (STRONG(w)) out.add(w);
      else if (/\p{Lu}/u.test(r) && aEntities.has(w) && !bEntities.has(w)) out.add(w);
    }
  }
  for (const e of forgotten.entities) {
    const w = e.toLowerCase();
    if (STRONG(w) && !URL_PARTS.has(w)) out.add(w);
    else if (/\p{Lu}/u.test(e) && !bEntities.has(w)) out.add(w);
  }
  const aWords = new Set(wordsIn(`${forgotten.text} ${forgotten.stub}`));
  const b = wordsIn(later.text);
  for (let i = 0; i < b.length; i++) {
    for (const marker of OLD_MARKERS) {
      if (!marker.every((m, k) => b[i + k] === m)) continue;
      let k = i + marker.length;
      while (b[k] === 'the' || b[k] === 'a' || b[k] === 'an') k++;
      const w = b[k];
      // "from port 3000": the number is the value, the word before it a label.
      const label = b[k + 1] !== undefined && STRONG(b[k + 1] as string);
      if (w !== undefined && !label && aWords.has(w) && !STOPWORDS.has(w) && !URL_PARTS.has(w)) {
        out.add(w);
      }
    }
  }
  return out;
}

/** Every token of `m`'s text, stub and entities, as the lexical index splits them. */
function tokensOf(m: Text): Set<string> {
  return new Set(tokenizeLexical([m.text, m.stub, ...m.entities].join(' ')));
}

/** `m` with the wordings it keeps of its old text (a refine's previous text, dates read). */
function withKept(m: Pick<Memory, 'text' | 'stub' | 'entities' | 'source'>): Text {
  const kept = m.source.decisions.filter(describesOldWording).map((d) => d.answer);
  return { text: [m.text, ...kept].join(' '), stub: m.stub, entities: m.entities };
}

/**
 * What a forgotten memory and a later one are about, as opposed to a value: the names without
 * a digit or a slash that both list as entities, and that `rewrite` (when given) still lists.
 * None when the later memory lists a name of its own without a digit: then the shared one is
 * the value it replaced ("db-primary" beside a new "db-replica").
 */
function subjectOf(forgotten: Text, later: Text, rewrite?: Text): Set<string> {
  const a = new Set(forgotten.entities.map((e) => e.toLowerCase()));
  const b = later.entities.map((e) => e.toLowerCase());
  if (b.some((e) => !a.has(e) && !/\p{N}/u.test(e))) return new Set();
  const w =
    rewrite === undefined ? undefined : new Set(rewrite.entities.map((e) => e.toLowerCase()));
  return new Set(
    b.filter((e) => a.has(e) && !/[\p{N}/\\]/u.test(e) && (w === undefined || w.has(e))),
  );
}

/** The values of `forgotten` that `m` (with the wordings it keeps) holds, but its subject. */
function restated(
  forgotten: Text,
  m: Pick<Memory, 'text' | 'stub' | 'entities' | 'source'>,
): string[] {
  const values = forgottenValues(forgotten, m);
  const subject = subjectOf(forgotten, m);
  const words = wordsOf(withKept(m));
  return [...values].filter((v) => holds(words, v) && !subject.has(v));
}

/**
 * The values of `forgotten` that `m` restates, in its text, stub, entities or a wording it keeps;
 * empty when it restates none. For callers that cannot rewrite (Oort Cloud) and still must name
 * what may repeat a forgotten memory.
 */
export function restatedValues(
  m: Pick<Memory, 'text' | 'stub' | 'entities' | 'source'>,
  forgotten: Text,
): string[] {
  return restated(forgotten, m);
}

/**
 * Accepts a rewrite only when it can hold nothing new (CON-144): every word of its text and stub
 * is in the old memory or is a connector, its entities are old ones, it is no longer than before,
 * and it holds none of the forgotten memory's values but the shared subject (`subjectOf`). The
 * writer never sees the forgotten memory, and this check keeps a model from adding anything to
 * the store on the way. A rewrite reuses the old words but can still change what they say ("do
 * not" dropped): the caller prints it for the person to read.
 */
function acceptable(forgotten: Text, old: Memory, w: WrittenMemory): boolean {
  const before = tokensOf(old);
  const added = tokenizeLexical(`${w.text} ${w.stub}`).filter(
    (t) => !before.has(t) && !CONNECTORS.has(t) && !URL_PARTS.has(t),
  );
  const oldEntities = new Set(old.entities.map((e) => e.toLowerCase()));
  const values = forgottenValues(forgotten, old);
  const subject = subjectOf(forgotten, old, w);
  const words = wordsOf(w);
  return (
    added.length === 0 &&
    w.entities.every((e) => oldEntities.has(e.toLowerCase())) &&
    w.text.length <= old.text.length &&
    w.stub.length <= Math.max(old.stub.length, 1) &&
    [...values].every((v) => !holds(words, v) || subject.has(v))
  );
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** The turn a memory's text was read against: its time and UTC offset (minutes east). */
export interface RewriteTurn {
  at: Date;
  offset: number;
}

/** Where one write's decisions end: the write path's action, or a forget's rewrite. */
const endsWrite = (d: Decision): boolean =>
  (d.stage === 'write' && d.question === 'action') ||
  (d.stage === 'forget' && d.question === 'rewritten');

/**
 * A memory's decisions, one list per write: each ends at a write's end (`endsWrite`), and any
 * decisions after the last end belong to that last write. A refine keeps the decisions of the
 * writes before it, so the first lists describe earlier texts.
 */
function writesOf(m: Memory): Decision[][] {
  const out: Decision[][] = [];
  let cur: Decision[] = [];
  for (const d of m.source.decisions) {
    cur.push(d);
    if (endsWrite(d)) {
      out.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) {
    if (out.length === 0) out.push(cur);
    else out[out.length - 1]!.push(...cur);
  }
  return out;
}

/** The bounds one write recorded reading from its text (`intervalDecision`). */
function intervalIn(ds: Decision[]): FactInterval | undefined {
  const d = ds.findLast((x) => x.stage === 'temporal' && x.question === 'interval');
  return d === undefined ? undefined : carriedInterval([d]);
}

/** The bounds the latest write read from its own text (the text the memory has now). */
function recordedInterval(m: Memory): FactInterval | undefined {
  return intervalIn(writesOf(m).at(-1) ?? []);
}

const sameOccurrences = (a: Occurrence[], b: Occurrence[] | undefined): boolean =>
  b !== undefined &&
  a.length === b.length &&
  a.every(
    (o, i) =>
      o.from === b[i]?.from &&
      o.to === b[i]?.to &&
      o.precision === b[i]?.precision &&
      o.source === b[i]?.source,
  );

/** What `factInterval` reads, or nothing when it fails. */
function intervalOf(text: string, turn: RewriteTurn): FactInterval {
  try {
    return factInterval(text, turn.at, turn.offset);
  } catch {
    return {};
  }
}

/**
 * The turn a memory's text was read against, recovered from the day it was said (its `mention`
 * occurrence, which the write path reads from the turn's time and UTC offset).
 *
 * The time is the one the write recorded (`said-at`) when it lies in that day, else `validFrom`
 * or `createdAt` when that does, else the day's noon. The offset is one that makes the day start
 * at midnight. Two offsets 24 hours apart do (UTC-11:00 and UTC+13:00, for example): each one in
 * UTC-12:00 to UTC+14:00 is tried by reading the old text again, and the one that gives back the
 * stored `occurred` (and the bounds the write path recorded, when it recorded any) is taken. When both or neither do, the offset is taken in
 * UTC-10:59 to UTC+13:00, so a turn in UTC-11:00, UTC-12:00, UTC+13:45 or UTC+14:00 whose text
 * states no date that tells them apart reads a day off in name (a date on its own, a month or a
 * weekday then lands 24 hours away, a month and day near the new year a year away).
 *
 * Without a mention, the recorded time, else `createdAt` (else `validFrom`) in UTC, as the store
 * migration reads stored text against `created_at`.
 */
export function rewriteTurnOf(m: Memory): RewriteTurn {
  const said = recordedSaidAt(m);
  const mention = m.occurred?.find((o) => o.source === 'mention');
  const from = mention === undefined ? NaN : Date.parse(mention.from);
  const to = mention === undefined ? NaN : Date.parse(mention.to);
  if (!Number.isFinite(from) || to - from !== DAY_MS) {
    const made = Date.parse(said ?? m.createdAt);
    return { at: new Date(Number.isFinite(made) ? made : Date.parse(m.validFrom)), offset: 0 };
  }
  const inDay = (iso = ''): number | undefined => {
    const t = Date.parse(iso);
    return t >= from && t < to ? t : undefined;
  };
  const at = new Date(inDay(said) ?? inDay(m.validFrom) ?? inDay(m.createdAt) ?? from + DAY_MS / 2);
  const east = ((-Math.round(from / MINUTE_MS) % 1440) + 1440) % 1440;
  const usual = east <= 13 * 60 ? east : east - 1440;
  const recorded = recordedInterval(m);
  const fits = (offset: number): boolean => {
    try {
      if (!sameOccurrences(occurrencesOf(m.text, at, offset), m.occurred)) return false;
    } catch {
      return false;
    }
    if (recorded === undefined) return true;
    const read = intervalOf(m.text, { at, offset });
    return read.validFrom === recorded.validFrom && read.validTo === recorded.validTo;
  };
  const matching = [east, east - 1440]
    .filter((o) => o >= -12 * 60 && o <= 14 * 60)
    .filter((o) => fits(o));
  return { at, offset: matching.length === 1 ? (matching[0] as number) : usual };
}

/**
 * A rewritten memory's event time: the dates its new text states, read as the write path reads
 * them (`occurrencesOf`, against the turn it was written in, `rewriteTurnOf`), then the day it
 * was said, kept as it was. A date only the old text stated is gone. Undefined when it had no
 * event time, or when, without a day it was said, the new text states no date. When the reading
 * fails or returns what a store would refuse, only the day it was said is kept, as `observe` keeps
 * it, and nothing when that day is not one a store accepts either.
 */
export function rewrittenOccurred(
  m: Memory,
  text: string,
  turn: RewriteTurn = rewriteTurnOf(m),
): Occurrence[] | undefined {
  if (m.occurred === undefined) return undefined;
  const mention = m.occurred.find((o) => o.source === 'mention');
  const kept = mention === undefined ? [] : [{ ...mention }];
  let out: Occurrence[];
  try {
    const stated = occurrencesOf(text, turn.at, turn.offset).filter((o) => o.source !== 'mention');
    out = checkOccurrences([...stated, ...kept]);
  } catch {
    try {
      out = checkOccurrences(kept);
    } catch {
      out = [];
    }
  }
  return out.length === 0 ? undefined : out;
}

/**
 * Whether a supersede ended `m`, so its end may be where the newer fact starts. A correction
 * leaves its prior's validity as the prior's own: only a supersede sets an end.
 */
const isSuperseded = (m: Memory): boolean =>
  m.endReason === 'superseded' || (m.supersededBy !== null && m.endReason !== 'corrected');

/** When a memory holds: its `validFrom` and `validTo`. */
type Validity = Pick<Memory, 'validFrom' | 'validTo'>;
/** A new validity, and why the memory ends when that changes too. */
type Dates = Validity & Partial<Pick<Memory, 'endReason'>>;

const holdsAt = (v: Validity, t: number): boolean =>
  Date.parse(v.validFrom) <= t && (v.validTo === null || t < Date.parse(v.validTo));

/** The time a memory that held at no time is given, in ms: `oort import` reads none that has 0. */
const NO_TIME = 1;

/** Whether a memory held at no time: `staysEnded` gave it none, or it ended where it starts. */
const neverHeld = (v: Validity): boolean =>
  v.validTo !== null && Date.parse(v.validTo) - Date.parse(v.validFrom) <= NO_TIME;

/**
 * `next` in place of `was`, for a forget at `now` that took a date away: it never makes a memory
 * hold that did not. One that would hold again stays ended, but not on the day that is forgotten:
 * from when it was said (`said`) if it had ended by then, or was still to begin, else from the
 * forget. Those two are given no time they held (`neverHeld`): the first did on days that are not
 * known any more, the second never did.
 */
function staysEnded(was: Validity, next: Validity, said: number, now: number): Validity {
  if (holdsAt(was, now) || !holdsAt(next, now)) return next;
  const old = Date.parse(was.validTo ?? '');
  const start = Date.parse(next.validFrom);
  const end = Math.max(old > said && old <= now ? now : Math.min(said, now), start);
  const waited = Date.parse(was.validFrom) > now;
  return {
    validFrom: start < end && !waited ? next.validFrom : new Date(end - NO_TIME).toISOString(),
    validTo: new Date(end).toISOString(),
  };
}

/**
 * `m` from `start` to `end`, as the write path puts the two together: before its own end a start
 * that would pass it is moved back. Where another memory closed it (`closedAt`, null when none
 * did), it ends there at the latest, or at its own start when that is later.
 */
function between(m: Memory, start: string, end: string | null, closedAt: string | null): Validity {
  const validFrom = startBefore(start, end);
  if (closedAt === null) return { validFrom, validTo: end };
  const met = closedAt === m.validFrom || Date.parse(closedAt) < Date.parse(validFrom);
  return { validFrom, validTo: endBy({ validTo: end }, met ? validFrom : closedAt) };
}

/** An end that only comes to light now (a new text sets it): none when it is before the start. */
const endAfter = (start: string, end: string | null): string | null =>
  end !== null && Date.parse(end) > Date.parse(start) ? end : null;

/**
 * Where another memory closed `m`, null when none did. That is its end, but when `isStated` (a text
 * gave it that end, before the other one starts) it is where the other one starts (`next`).
 */
const closedAt = (m: Memory, isStated: boolean, next: string | null): string | null =>
  !isSuperseded(m) ? null : isStated ? next : m.validTo;

/** Whether `m` starts where `startBefore` moves a start that would pass one of these ends. */
const dayBefore = (m: Memory, ends: (string | null)[]): boolean =>
  ends.some((end) => end !== null && m.validFrom === startBefore(end, end));

/**
 * The values `m`'s own text sets for a bound: what `factInterval` reads from the text again, and
 * what the last write that recorded one recorded (`carriedInterval`: a refine or a correction that
 * set none carries an earlier text's over).
 */
const ownBounds = (m: Memory, bound: 'validFrom' | 'validTo', turn: RewriteTurn) =>
  [carriedInterval(m.source.decisions)[bound], intervalOf(m.text, turn)[bound]].filter(
    (x) => x !== undefined,
  );

/**
 * A rewritten memory's validity, as the write path sets it from the new text read against the
 * same turn: a bound the text sets is taken, but one that is current from an earlier day stays so
 * (`startAfter`: a plan is current from when it was said). One only its old texts set falls back to
 * the turn's time for `validFrom` and to none for `validTo`; a start that was moved back a day
 * before the end it passed (`startBefore`) counts as set by the text. Any other bound is kept. A
 * superseded memory ends where the next fact starts (`next`) when the end that goes was its own,
 * and else keeps its end. A memory that did not hold at the forget (`now`) still does not
 * (`staysEnded`). `bounds` is what the new text sets.
 */
export function rewrittenValidity(
  m: Memory,
  text: string,
  now: Date,
  turn: RewriteTurn = rewriteTurnOf(m),
  next: string | null = null,
): Validity & { bounds: FactInterval } {
  const bounds = intervalOf(text, turn);
  const said = turn.at.getTime();
  const ends = ownBounds(m, 'validTo', turn);
  const isOwnEnd = ends.includes(m.validTo ?? '');
  // A refine keeps the start of an earlier text, so any of them can have set it.
  const startFromText =
    [...statedBounds(m, 'validFrom'), ...ownBounds(m, 'validFrom', turn)].includes(m.validFrom) ||
    dayBefore(m, isSuperseded(m) ? ends : [...ends, m.validTo]);
  const was = startFromText ? turn.at.toISOString() : m.validFrom;
  const waited = Date.parse(m.validFrom) > said;
  const start = waited ? (bounds.validFrom ?? was) : startAfter(bounds.validFrom, was, said);
  const isClosed = isSuperseded(m) && !isOwnEnd;
  const end = isClosed ? null : carriedEnd(bounds, isOwnEnd ? null : m.validTo);
  const to = between(m, start, end, closedAt(m, isOwnEnd, next));
  return { ...staysEnded(m, to, said, now.getTime()), bounds };
}

/**
 * Where a memory that starts at `start` ends when one that starts at `next` follows it, as
 * `observe` closes it: never before its own start, or after the end a text gave it (`end`).
 */
const closedBy = (start: string, end: string | null, next: string): string =>
  endBy({ validTo: endAfter(start, end) }, Date.parse(next) > Date.parse(start) ? next : start);

/**
 * `next` for a memory whose own text did not change, only a date it took from another: what held
 * at the forget still does, until the end a text gave it (`end`, null for none), and what did not
 * still does not (`staysEnded`). It ends at the latest where the next one after it starts
 * (`after`, null when there is none): both would else be current from then on.
 */
function asItHeld(
  m: Memory,
  next: Validity,
  end: string | null,
  after: string | null,
  now: Date,
): Dates {
  const said = rewriteTurnOf(m).at;
  const t = now.getTime();
  if (!holdsAt(m, t) || holdsAt(next, t)) return staysEnded(m, next, said.getTime(), t);
  const validFrom = Date.parse(next.validFrom) <= t ? next.validFrom : said.toISOString();
  if (after !== null) return { validFrom, validTo: closedBy(validFrom, end, after) };
  if (!isCurrent(m, now)) return { validFrom, validTo: now.toISOString() };
  // No other fact ends it any more, and neither does a text whose end has passed.
  const isAhead = end !== null && Date.parse(end) > t;
  return { validFrom, validTo: isAhead ? end : null, endReason: null };
}

/** The values `m`'s writes read from its texts for a bound, first to last. */
const statedBounds = (m: Memory, bound: 'validFrom' | 'validTo'): string[] =>
  writesOf(m).flatMap((w) => intervalIn(w)?.[bound] ?? []);

/** Each end a correction can have taken from its prior, with the one that replaces it. */
type Ends = Map<string | null, string | null>;

/**
 * The ends taken from a prior that went from `was` to `to`: the one it has, and the one it had
 * before a change that slotted in after it gave it another. That one its text set, or it took it
 * from a prior of its own (`taken`).
 */
function endsOf(was: Memory, to: Memory, taken: Ends): Ends {
  const stated = statedBounds(was, 'validTo');
  const now = carriedInterval(to.source.decisions).validTo ?? null;
  const earlier: Ends = stated.length > 0 ? new Map(stated.map((end) => [end, now])) : taken;
  return new Map([...earlier, [was.validTo, to.validTo]]);
}

/** A memory whose dates changed, and the ends taken from it (`endsOf`). */
interface Change {
  was: Memory;
  to: Memory;
  ends: Ends;
}

/**
 * The validity of a correction whose prior went from `was` to `to`. It took each bound its own
 * text does not set from the prior (`observe`'s CORRECT), and the start too when the prior was
 * current and its own still ahead. What it still has as it took it becomes the prior's new one,
 * but one that took no end gets none: an end that only the prior's new text shows did not end it.
 * `end` is the end a text gives it now, `next` where the fact that superseded it starts, and
 * `after` where the next one that keeps a start does (`redateAround`).
 */
function correctedValidity(
  m: Memory,
  { was, to, ends }: Change,
  end: string | null,
  next: string | null,
  after: string | null,
  now: Date,
): Dates {
  const own = carriedInterval(m.source.decisions);
  let start = m.validFrom;
  let isOwnStart = statedBounds(m, 'validFrom').includes(start);
  // The prior's, as it is or moved back before an end this one states.
  const taken = [was.validFrom, startBefore(was.validFrom, m.validTo)];
  if (!isOwnStart && taken.includes(start)) start = to.validFrom;
  else if (!isOwnStart && own.validFrom !== undefined && dayBefore(m, [...ends.keys()])) {
    // Moved back before the end it took.
    start = own.validFrom;
    isOwnStart = true;
  }
  const took = own.validTo === undefined && m.validTo !== null && ends.has(m.validTo);
  const isStated = took || (m.validTo !== null && m.validTo === own.validTo);
  let until = isSuperseded(m) && !isStated ? null : m.validTo;
  if (took && !isOwnStart) until = carriedEnd(own, ends.get(m.validTo) ?? null);
  // One with a start of its own does not end with the prior, which a forget can end (`staysEnded`).
  else if (took) until = end;
  return asItHeld(m, between(m, start, until, closedAt(m, isStated, next)), end, after, now);
}

/**
 * The validity of a memory whose successor `was` now starts at `to`, when it was closed where that
 * started, or did before a refine. As `observe` closes it (`closedBy`), it ends where the next one
 * after it starts (`after`). With none (null), or when it had ended, it ends where the successor
 * now starts. But when that change was still ahead, it went with its date, and only `end` ends the
 * one before: one that held still does (`asItHeld`), and one still to begin still is.
 */
function closedValidity(
  m: Memory,
  was: Memory,
  to: string,
  end: string | null,
  after: string | null,
  now: Date,
): Dates {
  if (m.validTo === null) return m;
  if (![was.validFrom, ...statedBounds(was, 'validFrom')].includes(m.validTo)) return m;
  if (ownBounds(m, 'validTo', rewriteTurnOf(m)).includes(m.validTo)) return m;
  if (after === null && m.expiredAt === null && Date.parse(m.validFrom) > now.getTime()) {
    return { validFrom: m.validFrom, validTo: endAfter(m.validFrom, end), endReason: null };
  }
  const next = { validFrom: m.validFrom, validTo: closedBy(m.validFrom, end, after ?? to) };
  return asItHeld(m, next, end, after, now);
}

/** Runs `fn` over `items`, at most `limit` at once, results in order. */
async function pooled<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Where the memory that superseded `m` starts; null when none did, or it is gone. */
async function startOfNext(store: MemoryStore, grant: Grant, m: Memory): Promise<string | null> {
  if (!isSuperseded(m) || m.supersededBy === null) return null;
  return (await store.get(grant, m.supersededBy))?.validFrom ?? null;
}

/** Whether `m` was saved after the memory that follows it, and slotted in before that one. */
const slottedIn = (m: Memory): boolean =>
  m.source.decisions.some(
    (d) => d.stage === 'temporal' && d.question === 'order' && d.answer.startsWith('out-of-order'),
  );

/**
 * `was` is now `to`, with other dates: gives the memories that took a date from it the new one.
 * Those are the ones before it that were closed where it started (`closedValidity`), and the one
 * that corrected it (`correctedValidity`), whose own neighbours follow. One that slotted in
 * between is passed over. Only their validity changes, no text and no vector, each as it is now
 * (`changeMemory`). `gone` is the forgotten one, still stored: no end comes from its text. `begun`
 * are the ones that had begun before the forget changed any. Returns the ones that keep an old
 * date, with the reason.
 */
async function redateAround(
  store: MemoryStore,
  grant: Grant,
  was: Memory,
  to: Memory,
  gone: Memory,
  begun: ReadonlySet<string>,
  now: Date,
): Promise<ForgetOutcome['notRewritten']> {
  const kept: ForgetOutcome['notRewritten'] = [];
  /**
   * The end a text gave `m`: its own, or that of what it corrects, unless it starts then or later
   * (`carriedEnd`). Null for the forgotten one's.
   */
  const statedEnd = async (m: Memory): Promise<string | null> => {
    const stated: FactInterval[] = [];
    let x: Memory | null = m;
    for (let n = 0; x !== null && x.id !== gone.id && n <= MAX_CHAIN; n++) {
      stated.push(carriedInterval(x.source.decisions));
      // Linked past the forgotten one by now: it corrects what that did only if it corrected that.
      if (x.id === gone.supersededBy && gone.endReason !== 'corrected') break;
      x = x.supersedes === null ? null : await store.get(grant, x.supersedes);
      if (x?.endReason !== 'corrected') break;
    }
    return stated.reduceRight<string | null>((end, s) => carriedEnd(s, end), null);
  };
  const goneStarts = [gone.validFrom, ...statedBounds(gone, 'validFrom')];
  /**
   * Where the next one after `m` starts, once linked past the forgotten one; null when none does,
   * or when `m` had ended. Passed over are a corrected one, one that never held (with this forget
   * or an earlier one it lost its start), and one that could not be changed and still has the start
   * it took from the forgotten one. That start counts when its own text states it, or that of a
   * corrected one it can have taken it from.
   */
  const nextStart = async (m: Memory): Promise<string | null> => {
    const t = now.getTime();
    if (m.validTo === null || m.expiredAt !== null || Date.parse(m.validTo) <= t) return null;
    const stated: string[] = [];
    let x: Memory | null = m;
    for (let n = 0; x !== null && x.supersededBy !== null && n <= MAX_CHAIN; n++) {
      x = await store.get(grant, x.supersededBy);
      if (x === null || x.id === gone.id) continue;
      stated.push(...statedBounds(x, 'validFrom'));
      if (x.endReason === 'corrected' || neverHeld(x)) continue;
      const hasStart = begun.has(x.id) || Date.parse(x.validFrom) > t;
      const isOwn = !goneStarts.includes(x.validFrom) || stated.includes(x.validFrom);
      if (hasStart && isOwn) return x.validFrom;
    }
    return null;
  };
  /** Gives memory `id` the dates `dates` returns: how it was and is now, the same if they are. */
  const redate = async (id: string, dates: (m: Memory) => Dates | Promise<Dates>) => {
    let x: { was: Memory; to: Memory } | undefined;
    let writable = true;
    const ok = await changeMemory(store, grant, id, now.toISOString(), async (m, at) => {
      x = { was: m, to: m };
      if (isJudgment(m)) return m;
      // A cold copy holds the dates too: the memory is written back warm, which removes the copy.
      const full = await fullMemory(store, grant, m);
      const next = await dates(full);
      if (next.validFrom === m.validFrom && next.validTo === m.validTo) return m;
      writable = grantWrites(grant, m);
      const changed: Memory = {
        ...full,
        ...next,
        updatedAt: at,
        // When it was said is recorded: what told it (its start, its last change) moves.
        source: { ...m.source, decisions: withSaidAt(m.source.decisions, textSaidAt(m)) },
      };
      x = { was: m, to: changed };
      return changed;
    });
    if (ok) return x;
    kept.push({ id, reason: writable ? 'changed' : 'not-writable' });
    return undefined;
  };
  // First the ones after it: the ones before it end where those start now.
  const changes: Change[] = [{ was, to, ends: endsOf(was, to, new Map()) }];
  const on = new Set([was.id]);
  for (const change of changes) {
    const { was, ends } = change;
    if (was.endReason !== 'corrected') continue;
    for (let id = was.supersededBy; id !== null && !on.has(id);) {
      on.add(id);
      const x = await redate(id, async (m) =>
        slottedIn(m)
          ? m
          : correctedValidity(
              m,
              change,
              await statedEnd(m),
              await startOfNext(store, grant, m),
              await nextStart(m),
              now,
            ),
      );
      id = x !== undefined && slottedIn(x.was) ? x.was.supersededBy : null;
      if (x !== undefined && !slottedIn(x.was)) {
        changes.push({ ...x, ends: endsOf(x.was, x.to, ends) });
      }
    }
  }
  const back = new Set([was.id]);
  for (const { was, to } of changes) {
    for (let id = was.supersedes; id !== null && !back.has(id);) {
      back.add(id);
      const x = await redate(id, async (m) =>
        closedValidity(m, was, to.validFrom, await statedEnd(m), await nextStart(m), now),
      );
      if (x === undefined || (x.to === x.was && !slottedIn(x.was))) break;
      id = x.was.supersedes;
    }
  }
  return kept;
}

/** `m` without what late turns said about it (CON-229), changed at `iso`. */
async function withoutLateTexts(
  store: MemoryStore,
  grant: Grant,
  m: Memory,
  iso: string,
): Promise<Memory> {
  // A cold copy can hold them too: the memory is written back warm, which removes the copy.
  const full = await fullMemory(store, grant, m);
  const decisions = trimLateTexts(full.source.decisions, 0);
  return touched({ ...full, source: { ...full.source, decisions } }, iso);
}

/**
 * Forgets a memory and takes its values out of the later memories of its supersede chain
 * (CON-144). A memory that superseded or corrected it was written with it as the prior, so its
 * text can restate it ("changed from 3000 to 8080").
 *
 * 1. The forgotten memory's values (`forgottenValues`) are found locally, for each later memory
 *    (created after it, or with a creation time that cannot be compared). Only one that holds a
 *    value, in its text, stub, entities or a wording it keeps, and not as the subject both are
 *    about (`subjectOf`), is rewritten; the rest are left alone. Past the first `MAX_CHAIN`, each
 *    one that holds a value is named instead.
 * 2. The writer (`MemoryWriter.rewriteCurrent`) gets that memory alone, never the forgotten one,
 *    and states its current fact without history. A rewrite is kept only when `acceptable`: no
 *    new words, no longer, none of the values left. Re-embedded, it loses the wordings that
 *    described its old text, and its event time is read again from the new text
 *    (`rewrittenOccurred`): a date only the old text stated is gone, the day it was said stays.
 *    So are the validity bounds its old text set (`rewrittenValidity`). One the writer leaves as
 *    it was is reported as `unchanged`.
 * 3. The chain is re-linked over the gap, and the rewrites and links land in one guarded write
 *    (`upsertManyIfUnchanged` where the store has it): a memory changed meanwhile is reported
 *    as `changed`.
 * 4. The memories next to a rewritten one, and next to the forgotten one, get a new date in place
 *    of one they took from it (`redateAround`): a correction that copied its start or end, and a
 *    memory that ended where it started. Then the memory is forgotten.
 *
 * No memory that did not hold at the forget holds after it (`staysEnded`).
 *
 * What late turns said about those later memories (`late-text`) is dropped first, with no writer:
 * each is a note from before the memory's own text, about the same fact as the forgotten one, and
 * can say it in words that name no value. When such a memory changes meanwhile they are dropped
 * again from what it is then; one that keeps changing is reported as `changed`.
 *
 * A later memory can also be in front of the forgotten one: a turn saved late, kept as history. An
 * earlier version of Oort gave the writer the forgotten one as its prior. It is checked, rewritten
 * or named in the same way.
 *
 * Before anything changes, feedback about the memory is removed at every address
 * (`purgeFeedbackFor`; `FeedbackPurgeError` when a row could not be), and predictions that
 * cite a forgotten judgment are purged.
 *
 * Every later memory holding a value that is not rewritten is listed in `notRewritten` with the
 * reason, so the caller can tell the person which ones may still restate it.
 *
 * A judgment is never rewritten, re-embedded or ended here: it is the expert's own words, never
 * written from another memory, and only the judgment commands change it. A supersede link between
 * a judgment and another memory (such as a crafted import could plant) is not a chain: the walk
 * stops at it, the judgment is left exactly as it was, and the re-link over the gap points at
 * nothing past it. Forgetting a judgment re-links the judgments that corrected it, links only.
 */
export async function forgetMemory(
  deps: ForgetDeps,
  grant: Grant,
  id: string,
): Promise<ForgetOutcome> {
  const { store } = deps;
  const target = await store.get(grant, id);
  if (target === null || !grantWrites(grant, target)) {
    return { forgotten: null, rewritten: [], notRewritten: [] };
  }
  const forgotten = await fullMemory(store, grant, target);
  const now = deps.now ?? new Date();
  const iso = now.toISOString();
  const outcome: ForgetOutcome = { forgotten: id, rewritten: [], notRewritten: [] };
  // Forget wins: a prediction that cited a forgotten judgment keeps none of its text. Withdrawn
  // first, so the store takes no new one, and a purge that fails leaves the row for a retry.
  if (target.type === 'judgment') {
    await withdrawJudgment(store, grant, target, 'forget', now);
  }
  // Feedback about it goes too, at every address (other principals' included), first for the
  // same reason: a purge that fails leaves the memory for a retry.
  await purgeFeedbackFor(store, grant, id);

  // A judgment and another memory never share a chain: a link between them is not followed.
  const apart = (m: Memory) => isJudgment(m) !== isJudgment(target);
  // The memory it superseded, to re-link.
  const chain = new Map<string, Memory>();
  const prior = target.supersedes === null ? null : await store.get(grant, target.supersedes);
  if (prior !== null && !apart(prior)) chain.set(prior.id, prior);
  // What the neighbours link to over the gap: never across into a judgment, or out of one.
  const over = {
    supersedes: prior !== null && apart(prior) ? null : target.supersedes,
    supersededBy: target.supersededBy,
  };

  // The later memories, newest last: the first MAX_CHAIN are handled, and every one past them
  // that restates a value is named, never dropped.
  // Only a memory written before it cannot have been written from it. A creation time that is
  // equal, or that does not parse, counts as later.
  const born = Date.parse(target.createdAt);
  const isLater = (m: Memory) => !(Date.parse(m.createdAt) < born);
  const candidates: Memory[] = [];
  const changed = new Map<string, { next: Memory; was: Memory }>();
  /** `next` replaces the row as it was first read, whatever was changed on the way. */
  const change = (next: Memory, m: Memory) =>
    changed.set(m.id, { next, was: changed.get(m.id)?.was ?? m });
  const seen = new Set<string>([id]);
  let walked = 0;
  /** The memories around it that had begun, by their dates as they are before any changes. */
  const begun = new Set<string>();
  const hasBegun = (m: Memory) => Date.parse(m.validFrom) <= now.getTime();
  /** The later memories whose late texts go. */
  const later = new Set<string>();
  for (let next = target.supersededBy; next !== null && !seen.has(next);) {
    seen.add(next);
    let m = await store.get(grant, next);
    if (m === null) break;
    if (apart(m)) {
      if (next === target.supersededBy) over.supersededBy = null;
      break;
    }
    if (hasBegun(m)) begun.add(m.id);
    if (walked < MAX_CHAIN && grantWrites(grant, m)) {
      later.add(m.id);
      if (m.source.decisions.some(isLateText)) {
        const next = await withoutLateTexts(store, grant, m, iso);
        change(next, m);
        m = next;
      }
    }
    // A judgment in a chain of judgments is the expert's own words, never written from this one.
    const restates = !isJudgment(m) && isLater(m) && restated(forgotten, m).length > 0;
    if (walked < MAX_CHAIN) {
      chain.set(m.id, m);
      if (restates) candidates.push(m);
    } else if (restates) {
      outcome.notRewritten.push({ id: m.id, reason: 'chain-too-long' });
    }
    walked++;
    next = m.supersededBy;
  }
  // One in front of it can be written after it: a turn saved late, which an earlier version of
  // Oort worded from the memory it met. The ones written before it restate nothing.
  let back = 0;
  for (let m = prior; m !== null && !apart(m) && !seen.has(m.id); back++) {
    seen.add(m.id);
    if (hasBegun(m)) begun.add(m.id);
    const after = !(Date.parse(m.createdAt) <= born);
    if (!isJudgment(m) && after && restated(forgotten, m).length > 0) {
      if (back < MAX_CHAIN) candidates.push(m);
      else outcome.notRewritten.push({ id: m.id, reason: 'chain-too-long' });
    }
    m = m.supersedes === null ? null : await store.get(grant, m.supersedes);
  }

  const rewrite = deps.write?.rewriteCurrent?.bind(deps.write);
  const results = await pooled(candidates, PARALLEL_REWRITES, async (m) => {
    if (!grantWrites(grant, m)) return { m, reason: 'not-writable' as const };
    if (rewrite === undefined) return { m, reason: 'no-writer' as const };
    try {
      const full = await fullMemory(store, grant, m);
      const w = await rewrite(full);
      const same =
        w.text === full.text &&
        w.stub === full.stub &&
        JSON.stringify(w.entities) === JSON.stringify(full.entities);
      // Left as it was, it still holds a value (it was selected for that): reported.
      if (same) return { m, reason: 'unchanged' as const };
      if (!acceptable(forgotten, full, w)) return { m, reason: 'rejected' as const };
      const embedding =
        deps.embed === undefined ? undefined : (await deps.embed.embed([w.text], 'document'))[0];
      // Its event time and the validity bounds its text set came from the old text too: read again
      // from the new one against the turn it was written in, written in the same guarded write.
      // The live row holds its validity, links, event time and decisions; a cold copy keeps
      // them as they were when it went cold (a supersede since writes only the live row). Only
      // the words come from the cold copy, as the writer read them.
      const turn = rewriteTurnOf(full);
      const occurred = rewrittenOccurred(full, w.text, turn);
      const after = await startOfNext(store, grant, full);
      const { bounds, ...validity } = rewrittenValidity(full, w.text, now, turn, after);
      const next: Memory = {
        ...m,
        ...validity,
        text: w.text,
        stub: w.stub,
        entities: w.entities,
        tier: m.tier === 'cold' ? 'warm' : m.tier,
        updatedAt: iso,
        source: {
          ...m.source,
          // When it was said is recorded: what told it (the start, with no date in the text) goes.
          decisions: withSaidAt(
            [
              ...m.source.decisions.filter((d) => !describesOldWording(d)),
              // Before REWRITTEN, which ends this write's decisions (`endsWrite`).
              ...intervalDecision(bounds),
              REWRITTEN,
            ],
            textSaidAt(m),
          ),
        },
      };
      // The old vector was computed from the old text: never kept beside the new one.
      delete next.embedding;
      if (embedding !== undefined) next.embedding = embedding;
      delete next.occurred;
      if (occurred !== undefined) next.occurred = occurred;
      return { m, next };
    } catch {
      return { m, reason: 'failed' as const };
    }
  });

  for (const r of results) {
    if ('next' in r && r.next !== undefined) change(r.next, r.m);
    else if ('reason' in r) outcome.notRewritten.push({ id: r.m.id, reason: r.reason });
  }

  // Re-link the neighbours over the gap. One the grant cannot change keeps its link to the
  // missing row, which readers of the chain stop at.
  const relinked = (m: Memory): Memory => ({
    ...m,
    ...(m.supersedes === id && { supersedes: over.supersedes }),
    ...(m.supersededBy === id && { supersededBy: over.supersededBy }),
  });
  for (const m of chain.values()) {
    if (m.supersedes !== id && m.supersededBy !== id) continue;
    if (!grantWrites(grant, m)) continue;
    change(relinked(changed.get(m.id)?.next ?? touched(m, iso)), m);
  }

  /** The memories whose dates may have moved, as they were and as they are now. */
  const moved: { was: Memory; to: Memory }[] = [];
  if (!isJudgment(target)) {
    // The forgotten one's own go as if its text had stated none.
    const { validFrom, validTo } = rewrittenValidity(forgotten, '', now);
    const decisions = target.source.decisions.filter((d) => !describesOldWording(d));
    const to = { ...target, validFrom, validTo, source: { ...target.source, decisions } };
    moved.push({ was: target, to });
  }
  if (changed.size > 0) {
    const skipped = await writeUnchanged(store, grant, [...changed.values()]);
    /** Drops the late texts of a memory as it is now; false when it keeps changing. */
    const dropped = (sid: string): Promise<boolean> =>
      changeMemory(store, grant, sid, iso, async (m, at) =>
        m.source.decisions.some(isLateText)
          ? relinked(await withoutLateTexts(store, grant, m, at))
          : m,
      );
    for (const sid of skipped) {
      const i = outcome.notRewritten.findIndex((x) => x.id === sid);
      if (i >= 0) outcome.notRewritten.splice(i, 1);
      const clean = !later.has(sid) || (await dropped(sid));
      // A link-only write that lost the race is not a restatement: the next forget finds no row.
      if (!clean || candidates.some((c) => c.id === sid)) {
        outcome.notRewritten.push({ id: sid, reason: 'changed' });
      }
    }
    for (const r of results) {
      if ('next' in r && r.next !== undefined && !skipped.includes(r.m.id)) {
        outcome.rewritten.push({ id: r.m.id, text: r.next.text });
        moved.push({ was: r.m, to: r.next });
      }
    }
  }

  // Only once the rewrites have landed: the dates the memories next to each took from it. One
  // pass can change a memory another starts from, so each is taken as it is then.
  for (const { was, to } of moved) {
    const at = was.id === id ? to : ((await store.get(grant, was.id)) ?? to);
    // Linked past the forgotten one: it is about to go, so nothing is written to it.
    for (const x of await redateAround(store, grant, relinked(was), at, target, begun, now)) {
      if (!outcome.notRewritten.some((n) => n.id === x.id)) outcome.notRewritten.push(x);
    }
  }
  await store.forget(grant, id);
  return outcome;
}
