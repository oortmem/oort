import type * as chrono from 'chrono-node';
import { chronoParse, MAX_TIME_TEXT, namesDay, queryRange, type TimeRange } from './event-time.js';
import type { Decision } from './model.js';
import { informativeTokens } from './relevance.js';

/**
 * Time handling in code, never in a model (CON-34): relative expressions are resolved with
 * chrono-node against the observation's own timestamp, at day precision, in the turn's UTC
 * offset when its timestamp carries one, else in UTC.
 */

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;

/** chrono's reference: the instant, and the offset in minutes east of UTC. */
const ref = (at: Date, offset = 0) => ({ instant: at, timezone: offset });

/**
 * chrono's parse, loading chrono only for a text with a date cue (CON-82): a text without one
 * is a text chrono reads nothing the functions below act on.
 */
const parse = chronoParse;

/** `d`'s calendar day in the given offset. */
const ymd = (d: Date, offset = 0): string =>
  new Date(d.getTime() + offset * MIN_MS).toISOString().slice(0, 10);

/**
 * The UTC offset, in minutes, an ISO timestamp states (`+02:00` is 120, `Z` is 0), or
 * undefined when it states none.
 */
export function utcOffset(iso: string): number | undefined {
  const m = /(?:([+-])(\d{2}):?(\d{2})|Z)$/i.exec(iso.trim());
  if (m === null) return undefined;
  if (m[1] === undefined) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

/**
 * Words right before a date that make it the fact's end ("until Friday") or start ("since"). "The
 * current key expires on" a day tells of the key: what else the memory says holds after it.
 */
const UNTIL = /\b(until|till|through|thru|expires?|expiring|ends?(\s+on)?)\s*$/;
const FROM = /\b(since|from|starting|starts|as\s+of|effective|beginning|begins)\s*$/;
const SINCE = /\bsince\s*$/;
/** Start cues that announce something ahead: of two weekdays they take the coming one. */
const AHEAD = /\b(starting|starts|beginning|begins)\s*$/;
/** "Does not end on", "except from": the date after it is no bound of what is said. */
const NO_BOUND =
  /(?:\b(?:not|never|no longer)|n['’]t)\s+(?:end|expire|start|begin)s?(?:\s+on)?\s*$|\b(?:except|excluding)\b[^.;,]*$/;
/** "Moved from" one day to another. */
const MOVED =
  /\b(?:moved?|moving|changed?|shifted|postponed|rescheduled|pushed|delayed)\b[^.;,]*\bfrom\s*$/;
/** "2 weeks from tomorrow": chrono leaves the length out and reads tomorrow. */
const LENGTH_FROM = /\b(?:an?|one|two|three|\d+)\s+(?:day|week|month|year)s?\s+from\s*$/;
const FROM_TODAY = /\b((?:day|week|month|year)s?\s+from)\s+today\b/gi;
/** Words between the two dates of a range that make the second its end, also without "from". */
const JOINED_BY_UNTIL = /\s(until|till|through)\s/i;
/** "The 1st of October 2026, to": all that stands between a start and an end chrono left apart. */
const TO = /^[\s,]*to(\s+the)?\s*$/i;

/**
 * The words before a chrono result: with the "from" it takes in itself ("from 9am on Friday"),
 * without the time of "until 01:00 on 2026-11-08", and without the article of "until the end of
 * the month" and "since the 1st of May". "Until the next day" keeps it: that is the day after
 * something else.
 */
function leadIn(text: string, r: chrono.ParsedResult): string {
  const before = text
    .slice(Math.max(0, r.index - 32), r.index)
    .toLowerCase()
    .replace(/\s\d{1,2}(:\d{2})?\s?([ap]\.?m\.?)?\son\s*$/, ' ');
  if (/^from\b/i.test(r.text)) return `${before} from`;
  return /^(end\b|\d)/i.test(r.text) ? before.replace(/\s+(at\s+)?the\s*$/, '') : before;
}

/** One date, as chrono read it and in its own words. */
interface DateRead {
  c: chrono.ParsedComponents;
  text: string;
}
const WORD_BETWEEN = /\s(?:to|until|till|through|[-–])\s/i;
/** The dash of "Monday-Friday" and "9:00-17:00", not the ones inside "2026-12-01". */
const DASH_BETWEEN = /(?<=[a-z]|(?:^|\s)\d{1,2}|:\d\d)[-–](?=[a-z]|\d{1,2}(?![\d-]))/i;
/** The dates of a result: one, or the first and the last of a range. */
function datesOf(r: chrono.ParsedResult): [DateRead, DateRead?] {
  if (r.end === null || r.end === undefined) return [{ c: r.start, text: r.text }];
  const join = WORD_BETWEEN.exec(r.text) ?? DASH_BETWEEN.exec(r.text);
  const at = join?.index ?? r.text.length;
  const last = join === null ? r.text : r.text.slice(at + join[0].length);
  return [
    { c: r.start, text: r.text.slice(0, at) },
    { c: r.end, text: last },
  ];
}

const weekdayOnly = ({ c }: DateRead): boolean => c.isCertain('weekday') && !c.isCertain('day');
/** A weekday that does not say which one it is: "Friday", not "next Friday". */
const anyWeek = (d: DateRead): boolean =>
  weekdayOnly(d) && !/\b(last|past|this|next)\s/i.test(d.text);
/** A date without its year ("March 1", "March"): chrono takes the closest one. */
const noYear = ({ c }: DateRead): boolean => c.isCertain('month') && !c.isCertain('year');
/** Whether `d` is a day: a time of day alone is not, but "this evening" is. */
const isDay = ({ c, text }: DateRead): boolean =>
  namesDay(c) || /\bthis\s+(morning|afternoon|evening)\b/i.test(text);

/**
 * Whether `d` is like "1/12/2026" or "1.12.2026": the day first or the month first. chrono reads
 * the month first; "12/31/2026" beside it, in `text`, shows that it is.
 */
function isAmbiguous(d: DateRead, text: string): boolean {
  const numbers = (t: string) =>
    [...t.matchAll(/(?<![\d/.])(\d{1,2})(?:\/(\d{1,2})|\.(\d{1,2})(?=\.\d))/g)].map(
      (m) => [Number(m[1]), Number(m[2] ?? m[3])] as const,
    );
  return (
    numbers(d.text).some(([a, b]) => a <= 12 && b <= 12 && a !== b) &&
    !numbers(text).some(([, b]) => b > 12)
  );
}

const TIME_ONLY =
  /^(?:\d{1,2}(?::\d{2}){0,2}\s*(?:[ap]\.?m\.?)?|noon|midnight)(?:\s+[a-z]{3,4})?$/i;
const STARTS_ON_TIME = /^(?:from\s+)?(?:\d{1,2}(?::\d{2}|\s*[ap]\.?m)|noon|midnight)/i;
/**
 * "1 December 9am to 5pm": a day, then hours that can be those of every day from then on. "9am on
 * 1 December until 5pm" is one stretch.
 */
const isDayThenHours = (first: DateRead, last: DateRead): boolean =>
  TIME_ONLY.test(last.text) && !STARTS_ON_TIME.test(first.text);
const DAILY = /\b(daily|nightly|every|each|weekdays|weekends)\b/i;

/**
 * A calendar day, as the UTC midnight of its date. It has no time zone: chrono's own `date()`
 * goes through the machine's.
 */
type Day = number;
/** The first day of a date, and the day after its last. */
type Days = [Day, Day];
/** The day a text was said, and the minutes east of UTC it was said in. */
interface Turn {
  today: Day;
  offset: number;
}
const dayAt = (t: number, offset: number): Day =>
  Math.floor((t + offset * MIN_MS) / DAY_MS) * DAY_MS;

const FROM_NOW_TAG = /relativeDateAndTime|casualReference\/now/;
/**
 * The clock on the wall where `at` was said, as a local time of this machine. chrono reckons from
 * a date it has read ("two weeks after 2026-11-10") on the machine's clock, whatever offset it is
 * given; with this for its reference every date it reads is on that one clock.
 */
function wallClock(at: Date, offset: number): chrono.ParsingReference {
  const t = new Date(at.getTime() + offset * MIN_MS);
  const [y, m, d] = [t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()];
  return { instant: new Date(y, m, d, t.getUTCHours(), t.getUTCMinutes()) };
}

function daysOf({ c, text }: DateRead, offset: number): Days {
  const get = (k: chrono.Component): number => c.get(k) ?? 0;
  const [y, m] = [get('year'), get('month') - 1];
  if (c.isCertain('month') && !c.isCertain('day'))
    return [Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1)];
  let day = Date.UTC(y, m, get('day'));
  // "Now" and "in 2 hours" are certain of a zone too: the machine's, which `wallClock` stands in.
  if (c.isCertain('timezoneOffset') && ![...c.tags()].some((t) => FROM_NOW_TAG.test(t))) {
    // "23:00 PST" can be the next day where the turn was said.
    const local = Date.UTC(y, m, get('day'), get('hour'), get('minute'));
    day = dayAt(local - get('timezoneOffset') * MIN_MS, offset);
  }
  // "Next week" lasts through its Sunday.
  const left = /\bnext\s+week$/i.test(text) ? 7 - ((new Date(day).getUTCDay() + 6) % 7) : 1;
  return [day, day + left * DAY_MS];
}

/** `days` of `d`, a date without its year or a weekday, `n` years or weeks on. */
function moved([first, after]: Days, d: DateRead, n: number): Days {
  const by = (t: Day): Day =>
    noYear(d) ? new Date(t).setUTCFullYear(new Date(t).getUTCFullYear() + n) : t + 7 * n * DAY_MS;
  return [by(first), by(after)];
}

/** The day after the last one of `d`, a date after a word for an end. */
function endOf(d: DateRead, { today, offset }: Turn): Day {
  const days = daysOf(d, offset);
  // The coming one. "Until Friday", said on a Friday, is the next.
  const over = anyWeek(d) ? days[0] <= today : noYear(d) && days[1] <= today;
  return (over ? moved(days, d, 1) : days)[1];
}

/** The first day of `a`, after the words `lead`, and the day after the last of `b`. */
function spanOf(
  a: DateRead,
  b: DateRead | undefined,
  lead: string,
  { today, offset }: Turn,
): [Day, Day?] {
  const start = daysOf(a, offset);
  let first = start[0];
  // Of a date without its year or its week chrono takes the closest one. "Since March", said in
  // November, is not the coming one, and "starting Monday" not the last.
  if (SINCE.test(lead) && first > today && (noYear(a) || anyWeek(a))) {
    first = moved(start, a, -1)[0];
  }
  if (AHEAD.test(lead) && first < today && anyWeek(a)) first = moved(start, a, 1)[0];
  if (b === undefined || !(isDay(b) || a.c.isCertain('day'))) return [first];
  if (anyWeek(b)) return [first, endOf(b, { today, offset })];
  const end = daysOf(b, offset);
  if (!noYear(a) || !noYear(b)) return [first, end[1]];
  for (const n of [0, -1]) {
    const [from, to] = [moved(start, a, n)[0], moved(end, b, n)[1]];
    if (from <= today && today < to) return [from, to];
  }
  return end[1] <= today ? [first] : [first, end[1]];
}

/** What one date or range of a text bounds, and where it stands in it. */
interface Phrase {
  from?: Day;
  to?: Day | undefined;
  range: boolean;
  index: number;
  end: number;
}
/** The end of a clause: what follows can be about something else. */
const CLAUSE =
  /[.;:!?](\s|$)|[,()\n]|\s[-–—]\s|\b(and|but|or|while|whereas|though|although|because)\b/i;
/** "And ends", ", starting", "and it lasts until": the same fact goes on. */
const GOES_ON =
  /^[\s,]*(?:(?:and|but|then)\s+)?(?:(?:it|they|which)\s+)?(?:(?:is|are|still|valid|lasts?|runs?|holds?|ends?|expires?|on|starts?|starting|from|since|until|till|through|to|the|as|of|effective)\b\s*)*$/i;
/** More is said than the clause of the bound: "it ran until yesterday; deploys are open again". */
const SAYS_MORE = /[.;!?]\s+\S|,\s+(and|but|so|now)\s/i;

/** Whether `b` bounds the same fact as `a` before it: nothing between them begins another. */
function sameFact(text: string, a: Phrase, b: Phrase): boolean {
  const between = text.slice(a.end, b.index);
  // "Since October 1, the freeze ...": the comma of a date that opens its sentence.
  const lead = text.slice(0, a.index).toLowerCase().replace(UNTIL, '').replace(FROM, '');
  const opens = /(^|[.;:!?])\s*$/.test(lead);
  return GOES_ON.test(between) || !CLAUSE.test(opens ? between.replace(/^\s*,/, '') : between);
}

/**
 * A fact's start, moved back a day before an end it would pass, as the write path stores it: an
 * end already in the past ("the freeze ran until yesterday") is kept, and the fact is stored
 * already ended.
 */
export function startBefore(from: string, to: string | null): string {
  return to !== null && Date.parse(to) <= Date.parse(from)
    ? new Date(Date.parse(to) - DAY_MS).toISOString()
    : from;
}

/** Where a fact that another ends at `at` stops: there, or at its own end when that comes first. */
export function endBy(m: { validTo: string | null }, at: string): string {
  return m.validTo !== null && Date.parse(m.validTo) < Date.parse(at) ? m.validTo : at;
}

/**
 * The start of a memory that starts at `was`, once its text, said at `at` (epoch ms), states
 * `stated`. One that is current then stays so: its start never moves to a later day.
 */
export function startAfter(stated: string | undefined, was: string, at: number): string {
  if (stated === undefined) return was;
  const isCurrent = Date.parse(was) <= at;
  return isCurrent && Date.parse(stated) > Date.parse(was) ? was : stated;
}

/**
 * The start of a memory that corrects one from `was`, as `startAfter`: also a later day, once that
 * has passed ("since June, not since April").
 */
export function correctedStart(stated: string | undefined, was: string, at: number): string {
  return stated !== undefined && Date.parse(stated) <= at ? stated : startAfter(stated, was, at);
}

export interface FactInterval {
  /** ISO start of the fact's validity, when the text bounds it ("since", "starting"). */
  validFrom?: string;
  /** ISO end (exclusive) of the fact's validity, when the text bounds it ("until Friday"). */
  validTo?: string;
}

/**
 * Where a memory that ended at `was` ends once a refine or a correction states `stated`: at the end
 * that text sets, else still at `was`. Not when the text starts it then or later ("until November
 * 20", then "from December 1"): it would be over before it begins.
 */
export function carriedEnd(stated: FactInterval, was: string | null): string | null {
  const { validFrom, validTo } = stated;
  if (validTo !== undefined) return validTo;
  const isOver =
    was !== null && validFrom !== undefined && Date.parse(was) <= Date.parse(validFrom);
  return isOver ? null : was;
}

/** The decision that records the bounds a write read from its text; none when it read none. */
export function intervalDecision(b: FactInterval): Decision[] {
  if (b.validFrom === undefined && b.validTo === undefined) return [];
  const answer = `${b.validFrom ?? 'turn'} .. ${b.validTo ?? 'open'}`;
  return [{ stage: 'temporal', question: 'interval', answer, probability: 1 }];
}

/**
 * Each bound as the last write that read one from its text recorded it (`intervalDecision`). A
 * write whose text sets none keeps the one an earlier text set, as `carriedEnd` does for an end:
 * the first of them found the end `was`.
 */
export function carriedInterval(
  decisions: readonly Decision[],
  was: string | null = null,
): FactInterval {
  const out: FactInterval = was === null ? {} : { validTo: was };
  for (const d of decisions) {
    if (d.stage !== 'temporal' || d.question !== 'interval') continue;
    const [from, to] = d.answer.split(' .. ');
    const stated: FactInterval = {
      ...(from !== undefined && from !== 'turn' && { validFrom: from }),
      ...(to !== undefined && to !== 'open' && { validTo: to }),
    };
    const end = carriedEnd(stated, out.validTo ?? null);
    if (stated.validFrom !== undefined) out.validFrom = stated.validFrom;
    if (end === null) delete out.validTo;
    else out.validTo = end;
  }
  return out;
}

/**
 * The validity bounds a written memory states about itself, resolved against `at` (the turn's
 * time) in `offset` minutes east of UTC. "Until Friday" ends the fact after that Friday, "until
 * December" after that month, and an end in the past is kept (the fact is stored already ended).
 * "Starting Monday" looks ahead, "since Monday" and "since March" look back, and "as of",
 * "effective" or "from" take the closest reading. A plain date ("on 2026-11-03 we chose pnpm")
 * dates an event and sets no bound.
 *
 * "From October 1 until December 1" sets both, read as one range: the one that holds at `at` when
 * no year is stated. A time of day alone ("from 9am until 5pm") sets nothing, and after a start
 * ("since October 1, 9am to 5pm") it is no end. A range of weekdays is a schedule and sets
 * nothing.
 *
 * A wrong end or a wrong start hides what is true, and nobody notices; a memory that stays can be
 * corrected. So a doubtful one is not set: a range without a year that is already over, a day and
 * month that can be swapped (1/12/2026), an end at or before the start. Two clauses can be two
 * facts ("$20 until December 1 and $25 from December 2"), so bounds are joined only within one.
 */
export function factInterval(text: string, at: Date, offset = 0): FactInterval {
  const said = text.slice(0, MAX_TIME_TEXT).replace(FROM_TODAY, '$1 now');
  const turn: Turn = { today: dayAt(at.getTime(), offset), offset };
  const phrases: Phrase[] = [];
  for (const r of parse(said, wallClock(at, offset), true)) {
    const [lead, end] = [leadIn(said, r), r.index + r.text.length];
    const [first, last] = datesOf(r);
    // "Monday to Friday" is every week's.
    if (NO_BOUND.test(lead) || (last !== undefined && anyWeek(first) && anyWeek(last))) continue;
    // chrono leaves the day of "Friday the 13th".
    if (weekdayOnly(first) && /^,?\s+the\s+\d/i.test(said.slice(end))) continue;
    const hours = last !== undefined && isDayThenHours(first, last);
    const before = phrases.at(-1);
    const follows = before?.from !== undefined && TO.test(said.slice(before.end, r.index));
    const phrase: Phrase = { range: last !== undefined, index: r.index, end };
    if (UNTIL.test(lead) || follows) {
      const d = hours ? first : (last ?? first);
      if (isDay(d) && !isAmbiguous(d, r.text)) phrase.to = endOf(d, turn);
    } else {
      const starts = FROM.test(lead);
      const until = last !== undefined && JOINED_BY_UNTIL.test(r.text);
      if (!starts && !until) continue;
      if (!until && (MOVED.test(lead) || (!/\d/.test(r.text) && LENGTH_FROM.test(lead)))) continue;
      const [from, to] = spanOf(first, last, lead, turn);
      if (starts && isDay(first) && !isAmbiguous(first, r.text)) phrase.from = from;
      // Hours after a start are no end, except in "from now until 5pm".
      const once = !starts || (/\bfrom\s*$/.test(lead) && from === turn.today);
      const ends = !hours || (once && !DAILY.test(said));
      if (last !== undefined && ends && !isAmbiguous(last, r.text)) phrase.to = to;
    }
    if (phrase.from !== undefined || phrase.to !== undefined) phrases.push(phrase);
  }

  const froms = phrases.filter((p) => p.from !== undefined);
  const tos = phrases.filter((p) => p.to !== undefined);
  let from = froms[0]?.from;
  let to = tos[0]?.to;
  if (
    froms.length > 1 ||
    tos.length > 1 ||
    phrases.some((p, i) => i > 0 && !sameFact(said, phrases[i - 1]!, p))
  ) {
    // Of two facts, one that began and goes on ("we have used pnpm since April") dates the memory.
    const open = froms.filter((p) => !p.range);
    from = open.length === 1 && open[0]!.from! <= turn.today ? open[0]!.from : undefined;
    to = undefined;
  }
  if (
    to !== undefined &&
    (to <= (from ?? -Infinity) || (to <= turn.today && SAYS_MORE.test(said)))
  ) {
    return {};
  }
  const iso = (day: Day): string => new Date(day - offset * MIN_MS).toISOString();
  return {
    ...(from !== undefined && { validFrom: iso(from) }),
    ...(to !== undefined && { validTo: iso(to) }),
  };
}

const RELATIVE =
  /\b(yesterday|today|tonight|tomorrow|ago|last\s+\w+|next\s+\w+|this\s+(morning|afternoon|evening|week|month))\b/gi;
const ISO_DAY = /\b(\d{4}-\d{2}-\d{2})\b/g;

/** Furthest a written day may sit from the turn's relative day and still count as a slip. */
const SLIP_DAYS = 2;

export interface WriterDateCheck {
  text: string;
  /** The written day was replaced by the resolved one. */
  fixed?: { from: string; to: string };
  /** The written day differs from the resolved one but was kept (a stated or distant date). */
  mismatch?: { written: string; resolved: string };
}

/**
 * Checks the writer's absolute date against the turn. When the turn names exactly one relative
 * day ("yesterday") and the written fact carries exactly one ISO day, that day should be
 * chrono's reading of the relative one. It is replaced only when it looks like an arithmetic
 * slip: within two days of the reading, and not a date the turn itself states. Otherwise the
 * difference is reported in `mismatch` and the text is kept ("Today we agreed the cutover is
 * 2026-12-01" is about the cutover, not today).
 */
export function checkWriterDate(
  turnText: string,
  factText: string,
  at: Date,
  offset = 0,
): WriterDateCheck {
  const relatives = turnText.match(RELATIVE) ?? [];
  const days = [...new Set(factText.match(ISO_DAY) ?? [])];
  if (relatives.length !== 1 || days.length !== 1) return { text: factText };
  const isRelative = new RegExp(RELATIVE.source, 'i');
  const parsed = parse(turnText, ref(at, offset)).filter((r) => isRelative.test(r.text));
  if (parsed.length !== 1) return { text: factText };
  const resolved = ymd(parsed[0]!.start.date(), offset);
  const written = days[0]!;
  if (resolved === written) return { text: factText };
  const apart = Math.abs(Date.parse(resolved) - Date.parse(written)) / DAY_MS;
  if (apart > SLIP_DAYS || turnText.includes(written)) {
    return { text: factText, mismatch: { written, resolved } };
  }
  return { text: factText.split(written).join(resolved), fixed: { from: written, to: resolved } };
}

export type RecallMode = 'current' | 'as-of' | 'history' | 'known-at';

/**
 * What a query with a time in it asks, read in code: `state` asks what held then ("which
 * port did we use in March", "as of 2 April"), `order` which of two things came first, `duration`
 * how long or how many days, `count` how many, `range` what happened in that time.
 */
export type TimeShape = 'range' | 'order' | 'duration' | 'count' | 'state';

export interface TemporalIntent {
  mode: RecallMode;
  /** For `as-of`: the end of the time the query names. */
  asOf?: string;
  /** For `known-at`: the end of the time the query names. */
  knownAt?: string;
  /** The query without its temporal words, to search with; absent when nothing was removed. */
  text?: string;
  /**
   * With a `range` the query keeps every word, for a reranker to read. Without one, recall
   * searches with `fastText` and judges coverage by `fastGate`, both set when they differ from
   * the query: `fastGate` is the query without the words that name the range ("last Saturday",
   * "a week ago"), which no memory says; `fastText` is `fastGate` with the calendar names among
   * those words added back ("Saturday", "March", "2022"), which a memory may say.
   */
  fastText?: string;
  fastGate?: string;
  /**
   * The past time the query names, widened to what it says ("in March" is the month), when it
   * names one. Recall ranks by it (a time channel) and never filters by it, unless `shape` is
   * `state`, which reads as-of its end.
   */
  range?: TimeRange;
  /** What the query asks about that time; set with `range`. */
  shape?: TimeShape;
}

const KNOWN =
  /\b(what\s+did\s+(we|i|you)\s+(think|believe|know|assume)|believed|we\s+thought|we\s+knew|known\s+at)\b/i;
/**
 * History questions, anchored and question-shaped: "how has X changed", "history of X", "what
 * did X used to be", "what was X before", "which … previously". A prompt that only contains
 * such words ("fix the test, the config changed") is an instruction about now.
 */
const HISTORY_QUESTIONS = [
  /^\s*how\s+(has|have|did)\b[^.;!,]*\bchange[sd]?\b[^.;!,]*\??\s*$/i,
  /^\s*((what|what's)\s+(is|was)?\s*the\s+)?history\s+of\b[^.;!,]*\??\s*$/i,
  /^\s*(what|which)\b[^.;!,]*\b(used?\s+to\s+be|before|previously|in\s+the\s+past|over\s+time)\s*\??\s*$/i,
];
const isHistoryQuestion = (q: string): boolean => HISTORY_QUESTIONS.some((re) => re.test(q));
/** A preposition left dangling once the date it introduced is removed. */
const DANGLING = /\b(on|in|at|as\s+of|by|during|since)\s*$/i;

/** Calendar names in a range's words: a memory may say "Saturday", "in March" or "in 2022". */
const CALENDAR_NAME =
  /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4})\b/gi;

/** `query` with `part` removed (and a preposition it leaves dangling), whitespace tidied. */
function without(query: string, part: string, dangling = false): string {
  const i = query.indexOf(part);
  if (i < 0) return query;
  let head = query.slice(0, i);
  if (dangling) head = head.replace(DANGLING, '');
  return `${head} ${query.slice(i + part.length)}`.replace(/\s+/g, ' ').trim();
}

/**
 * Verbs that name a state, not an event, right after their subject: "which port did we use",
 * "where did I live", "what car does she own". Kept to verbs that rarely name a one-off event:
 * reading a state as-of hides what was said after the range, so an unsure question stays an
 * event question, which only ranks.
 */
const STATIVE_DID =
  /\b(did|does|do)\s+(?:i|we|you|he|she|they|it|(?:(?:my|our|your|his|her|their|the)\s+)?(?!(?:i|we|you|he|she|they|it)\b)[\w-]+(?:\s+[\w-]+){0,2}?)\s+(use|own|live|work|weigh|prefer|belong|run\s+on|listen\s+on|mean)\b/i;
/**
 * A question about a state with "was" or "were": "what was my salary in 2023". Not a passive
 * ("how many babies were born"), which names events.
 */
const COPULA =
  /^\s*(?:what|which|who|where|how\s+much|how\s+many\s+\w+)\s+(?:[\w'-]+\s+){0,2}?(?:was|were)\b(?!\s+(?:\w+ed|born|held|made|given|sold|built|taken|won|lost|bought|sent|seen|done|eaten|written|told|thrown|hit|put|set|paid|met|spent)\b)/i;
/** A clause with a subject and its own verb ("the restaurant I went to"): an event, not a state. */
const EVENT_CLAUSE = /\b(i|we|you|he|she|they)\s+(?!was\b|were\b|am\b|is\b|are\b|be\b)[a-z]+/i;
const ORDER =
  /\b(which|what|who)\b[^?]*\b(first|earlier|earliest|sooner)\b|\bin\s+what\s+order\b|\b(order|sequence)\s+(of|in\s+which)\b|\bbefore\s+or\s+after\b/i;
const DURATION =
  /\bhow\s+(long|many\s+(days|weeks|months|years|hours|minutes|nights)|much\s+time)\b|\b(days|weeks|months|years)\s+(between|since|passed|elapsed|apart|before|after)\b/i;
const COUNT = /\bhow\s+(many|often)\b|\bnumber\s+of\b/i;

/** What a query with a range asks: a state, an order, a duration, a count, or what happened. */
export function timeShape(query: string, rangeText = ''): TimeShape {
  const rest = rangeText === '' ? query : without(query, rangeText, true);
  if (/\bas\s+of\b/i.test(query) || STATIVE_DID.test(rest)) return 'state';
  if (COPULA.test(rest) && !EVENT_CLAUSE.test(rest.replace(COPULA, ''))) return 'state';
  if (ORDER.test(rest)) return 'order';
  if (DURATION.test(rest)) return 'duration';
  if (COUNT.test(rest)) return 'count';
  return 'range';
}

/**
 * A cheap read of a query's temporal intent, in code (CON-34): "what did we believe …
 * on <day>" is known-at that day; an anchored history question ("how has X changed") asks for the
 * chain. A past time with a cue ("on 2 April 2026", "in March", "last weekend", "the past two
 * months") becomes `range`, widened to what it names: a question about a state then ("which build
 * tool did we use in March", "as of 2 April") is as-of the end of it, with the date words left out
 * of the search; any other question keeps every word and the current view, and recall ranks by
 * the range instead of filtering by it. Anything else, including "now", "this week", coming
 * weekdays and other future days, is the current state. A month and day with no year that reads
 * more than 30 days ahead means the last one ("in March" asked in November is this year's March).
 */
export function temporalIntent(query: string, now: Date): TemporalIntent {
  let q: ReturnType<typeof queryRange>;
  try {
    q = queryRange(query, now);
  } catch {
    // A reader that fails names no range: the question reads as one without a time.
    q = undefined;
  }
  const range: TimeRange | undefined =
    q === undefined ? undefined : { from: q.from, to: q.to, precision: q.precision };
  const end = range === undefined ? undefined : new Date(Date.parse(range.to) - 1).toISOString();
  let rest = query;
  if (q !== undefined) rest = without(rest, q.text, true);
  const known = KNOWN.exec(rest);
  if (known !== null && end !== undefined) {
    return withText({ mode: 'known-at', knownAt: end }, without(rest, known[0]), query);
  }
  // History keeps every word: "changed" or "before" may be what the memory itself says.
  if (isHistoryQuestion(query)) return { mode: 'history' };
  if (range === undefined || end === undefined || q === undefined) return { mode: 'current' };
  const shape = timeShape(query, q.text);
  if (shape === 'state') {
    return withText({ mode: 'as-of', asOf: end, range, shape }, rest, query);
  }
  const forms = formsWithout(query, q.text);
  return {
    mode: 'current',
    range,
    shape,
    ...(forms.text !== undefined && { fastText: forms.text }),
    ...(forms.gate !== undefined && { fastGate: forms.gate }),
  };
}

/**
 * `query` without the words of the past time it names, as recall without a reranker reads it:
 * `gate` drops them, `text` keeps the calendar names among them (see `fastText`, `fastGate`).
 * Each is set only when it differs from `query`; neither when nothing was dropped. Recall reads
 * each part of a split question this way, with `wholeRange` the words of the question's time: a
 * part loses the time it names itself and any word left of the question's ("week" of "last
 * week" once the split dropped "last"), the last such word first, since a word of the part's own
 * may come before it. `timeOnly`: no word but the time is left, so there is nothing to gate on.
 */
export function rangeWordsOut(
  query: string,
  now: Date,
  wholeRange?: string,
): { text?: string; gate?: string; timeOnly?: true } {
  let own: string | undefined;
  try {
    own = queryRange(query, now)?.text;
  } catch {
    return {};
  }
  let gate = own === undefined ? query : without(query, own, true);
  const names: string[] = [...(own?.match(CALENDAR_NAME) ?? [])];
  for (const w of wholeRange?.split(/[^\p{L}\p{N}]+/u) ?? []) {
    if (informativeTokens(w).size === 0) continue;
    const found = [
      ...gate.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, 'giu')),
    ];
    const at = found[found.length - 1];
    if (at === undefined) continue;
    const start = at.index;
    if (new RegExp(`^${CALENDAR_NAME.source}$`, 'i').test(w)) {
      names.push(gate.slice(start, start + w.length));
    }
    gate = `${gate.slice(0, start)} ${gate.slice(start + w.length)}`.replace(/\s+/g, ' ').trim();
  }
  if (gate === query) return {};
  const forms = textAndGate(query, gate, names);
  // No word of its own left ("in March 2024", or "the" of "the week"): nothing to gate on.
  if (informativeTokens(gate).size === 0) {
    const { gate: _g, ...rest } = forms;
    return { ...rest, timeOnly: true };
  }
  return forms;
}

function formsWithout(query: string, part: string): { text?: string; gate?: string } {
  return textAndGate(query, without(query, part, true), part.match(CALENDAR_NAME) ?? []);
}

function textAndGate(
  query: string,
  rest: string,
  names: readonly string[],
): { text?: string; gate?: string } {
  // Tidied: no space left before a question mark where the range words were.
  const gate = rest.replace(/\s+([?.!,;:])/g, '$1');
  const text = [gate, ...names].join(' ').trim();
  return {
    ...(text !== '' && text !== query && { text }),
    ...(gate !== '' && gate !== query && { gate }),
  };
}

function withText(i: TemporalIntent, rest: string, query: string): TemporalIntent {
  return rest !== '' && rest !== query ? { ...i, text: rest } : i;
}
