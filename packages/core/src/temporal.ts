import type * as chrono from 'chrono-node';
import { chronoParse, namesDay, queryRange, type TimeRange } from './event-time.js';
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

/** Words right before a date that make it the fact's end ("until Friday") or start ("since"). */
const UNTIL = /\b(until|till|through|thru|expires?|expiring|ends?(\s+on)?)\s*$/;
const FROM = /\b(since|from|starting|starts|as\s+of|effective|beginning|begins)\s*$/;
const SINCE = /\bsince\s*$/;
/** Start cues that announce something ahead: of two weekdays they take the coming one. */
const AHEAD = /\b(starting|starts|beginning|begins)\s*$/;
/** Words between the two dates of a range that make the second its end, also without "from". */
const JOINED_BY_UNTIL = /\s(until|till|through)\s/i;
/** "The 1st of October 2026, to": all that stands between a start and an end chrono left apart. */
const TO = /^[\s,]*to(\s+the)?\s*$/i;

/**
 * The words before a chrono result: with the "from" it takes in itself ("from 9am on Friday"), and
 * without the article of "until the end of the month" and "since the 1st of May". "Until the next
 * day" keeps it: that is the day after something else.
 */
function leadIn(text: string, r: chrono.ParsedResult): string {
  const before = text.slice(Math.max(0, r.index - 32), r.index).toLowerCase();
  if (/^from\b/i.test(r.text)) return `${before} from`;
  return /^(end\b|\d)/i.test(r.text) ? before.replace(/\s+(at\s+)?the\s*$/, '') : before;
}

type Components = chrono.ParsedComponents;
type Range = chrono.ParsedResult & { end: Components };
const isRange = (r: chrono.ParsedResult): r is Range => r.end !== null && r.end !== undefined;
const weekdayOnly = (c: Components): boolean => c.isCertain('weekday') && !c.isCertain('day');
const monthOnly = (c: Components): boolean => c.isCertain('month') && !c.isCertain('day');
/** A date without its year ("March 1", "March"): chrono takes the closest one. */
const noYear = (c: Components): boolean => c.isCertain('month') && !c.isCertain('year');
/** "Monday to Friday", with no "next" or "last" that would make them the days of one week. */
const isSchedule = (r: chrono.ParsedResult): boolean =>
  isRange(r) &&
  weekdayOnly(r.start) &&
  weekdayOnly(r.end) &&
  !/\b(last|past|this|next)\s/i.test(r.text);
/** Whether `c`, a bound of `r`, is a day: a time of day alone is not, but "this evening" is. */
const isDay = (c: Components, r: chrono.ParsedResult): boolean =>
  namesDay(c) || /\bthis\s+(morning|afternoon|evening)\b/i.test(r.text);
/** Whether `r` ends on "1.12.2026": the day first or the month first, so not a safe end. */
const isAmbiguous = (r: chrono.ParsedResult): boolean => {
  const m = /(\d{1,2})\.(\d{1,2})\.\d{2,4}$/.exec(r.text);
  return m !== null && m[1] !== m[2] && Number(m[1]) <= 12 && Number(m[2]) <= 12;
};

const ENDS_ON_TIME =
  /(?:\b(?:to|until|till|through)|(?<!-\d{2})[-–])\s*(?:\d{1,2}(?::\d{2}){0,2}\s*(?:[ap]\.?m\.?)?|noon|midnight)(?:\s+[a-z]{3,4})?$/i;
const STARTS_ON_TIME = /^(?:from\s+)?(?:\d{1,2}(?::\d{2}|\s*[ap]\.?m)|noon|midnight)/i;
/**
 * "1 December 9am to 5pm": a day, then hours that can be those of every day from then on. "9am on
 * 1 December until 5pm" is one stretch.
 */
const isDayThenHours = (r: Range): boolean =>
  r.end.isCertain('hour') && ENDS_ON_TIME.test(r.text) && !STARTS_ON_TIME.test(r.text);

/** The start of the day after `c`, or of the day itself; for a month, of the month. */
function edge(c: Components, offset: number, after: 0 | 1): number {
  const d = new Date(c.date().getTime() + offset * MIN_MS);
  const [y, m] = [d.getUTCFullYear(), d.getUTCMonth()];
  const day = monthOnly(c) ? Date.UTC(y, m + after, 1) : Date.UTC(y, m, d.getUTCDate() + after);
  return day - offset * MIN_MS;
}

/** `t` moved by whole years of its calendar day in `offset`. */
function addYears(t: number, n: number, offset: number): number {
  const d = new Date(t + offset * MIN_MS);
  d.setUTCFullYear(d.getUTCFullYear() + n);
  return d.getTime() - offset * MIN_MS;
}

/** The first day of a date or range, and the day after its last when it is a range with an end. */
function spanOf(r: chrono.ParsedResult, now: number, offset: number): [number, number?] {
  const first = edge(r.start, offset, 0);
  // "From now until 5pm": the time of day is on the day the range starts.
  if (!isRange(r) || !(isDay(r.end, r) || r.start.isCertain('day'))) return [first];
  if (isAmbiguous(r)) return [first];
  const last = edge(r.end, offset, 1);
  if (!noYear(r.start) || !noYear(r.end)) return [first, last];
  const years = [0, -1, 1].find(
    (n) => addYears(first, n, offset) <= now && now < addYears(last, n, offset),
  );
  if (years !== undefined) return [addYears(first, years, offset), addYears(last, years, offset)];
  return last <= now ? [first] : [first, last];
}

export interface FactInterval {
  /** ISO start of the fact's validity, when the text bounds it ("since", "starting"). */
  validFrom?: string;
  /** ISO end (exclusive) of the fact's validity, when the text bounds it ("until Friday"). */
  validTo?: string;
}

/**
 * The validity bounds a written memory states about itself, resolved against `at` (the turn's
 * time) in `offset` minutes east of UTC. "Until Friday" ends the fact after that Friday, "until
 * December" after that month, and an end in the past is kept (the fact is stored already ended).
 * "Starting Monday" looks ahead, "since last Monday" looks back, and "as of", "effective" or
 * "from" take the closer reading within a week, else the closest. A plain date ("on 2026-11-03 we
 * chose pnpm") dates an event and sets no bound.
 *
 * "From October 1 until December 1" sets both, read as one range: the one that holds at `at` when
 * no year is stated. A time of day alone ("from 9am until 5pm") sets nothing, and after a start
 * ("since October 1, 9am to 5pm") it is no end. A range of weekdays is a schedule and sets nothing. In doubt there is no end, since a memory that stays can be
 * corrected and one that ended is no longer seen: a range without a year that is already over, and
 * an end at or before the stated start, end nothing.
 */
export function factInterval(text: string, at: Date, offset = 0): FactInterval {
  const now = at.getTime();
  const read = (forwardDate: boolean) =>
    parse(text, ref(at, offset), { forwardDate, datesFirst: true });
  const backward = read(false);
  let from: number | undefined;
  let to: number | undefined;
  /** Where the date that set `from` ends in the text, while its end may still follow. */
  let open: number | undefined;
  for (const r of read(true)) {
    const lead = leadIn(text, r);
    const follows = open !== undefined && TO.test(text.slice(open, r.index));
    open = undefined;
    if (isSchedule(r)) continue;
    if (UNTIL.test(lead) || follows) {
      const end = r.end ?? r.start;
      if (to === undefined && isDay(end, r) && !isAmbiguous(r)) to = edge(end, offset, 1);
      continue;
    }
    const starts = FROM.test(lead);
    if (!starts && !(isRange(r) && JOINED_BY_UNTIL.test(r.text))) continue;
    const back = backward.find((x) => x.index === r.index) ?? r;
    // "As of Monday" on a Wednesday is two days ago: the closer reading within a week.
    const away = (x: chrono.ParsedResult) => Math.abs(x.start.date().getTime() - now);
    const ahead = AHEAD.test(lead)
      ? weekdayOnly(r.start)
      : !SINCE.test(lead) && away(r) <= Math.min(away(back), 7 * DAY_MS);
    const pick = ahead ? r : back;
    let [first, last] = spanOf(pick, now, offset);
    if (starts && isRange(pick) && isDayThenHours(pick)) {
      // "From now until 5pm" ends today.
      const today = first <= now && now < first + DAY_MS;
      if (!today || SINCE.test(lead) || AHEAD.test(lead)) last = undefined;
    }
    // "Since March", said in November, is not next March.
    if (SINCE.test(lead) && first > now) {
      if (noYear(pick.start)) first = addYears(first, -1, offset);
      else if (weekdayOnly(pick.start)) first -= 7 * DAY_MS;
    }
    if (starts && from === undefined && isDay(pick.start, pick)) {
      from = first;
      open = r.index + r.text.length;
    }
    to ??= last;
  }
  if (from !== undefined && to !== undefined && to <= from) to = undefined;
  return {
    ...(from !== undefined && { validFrom: new Date(from).toISOString() }),
    ...(to !== undefined && { validTo: new Date(to).toISOString() }),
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
  const parsed = parse(turnText, ref(at, offset), { forwardDate: false }).filter((r) =>
    isRelative.test(r.text),
  );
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
