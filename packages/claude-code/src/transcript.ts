import { scrub, type Observation } from '@oortmem/core';

/**
 * Claude Code session transcripts (`~/.claude/projects/<project>/<session>.jsonl`).
 * `user` and `assistant` rows carry conversation, and so does one kind of `attachment` row: a
 * message typed while Claude works (`queuedMessage`). Every other row (`system`, `api-request`,
 * `file-history-snapshot`, `queue-operation`, titles, cost state, ...) is skipped.
 */

export interface Turn {
  /** The last row of the turn (for an assistant turn: its last assistant row). */
  uuid: string;
  /** The first row's parent. */
  parentUuid: string | null;
  role: 'user' | 'assistant';
  text: string;
  toolSummaries: string[];
  /**
   * What the user said while this assistant turn ran, in order: answers to its questions
   * (`answerOf`) and messages that reached Claude between two calls (`queuedMessage`).
   */
  said?: string[];
  /** The last row's timestamp. */
  timestamp: string;
  sessionId: string;
  cwd: string;
}

/** A turn plus the uuids of every message row merged into it, in order. */
export interface DetailedTurn {
  turn: Turn;
  rowUuids: string[];
  /** Byte offset in the file of the turn's first row (the parsed text's `base` plus its position). */
  offset: number;
}

/**
 * XML-style blocks Claude Code writes into user rows on the harness's behalf:
 * background-task reports, `!` shell mode, slash commands and their local
 * output, and system reminders (which carry hook context). They are not the
 * user's words and are stripped, tag and content, before a row becomes text.
 */
export const HARNESS_TAGS = [
  'task-notification',
  'bash-input',
  'bash-stdout',
  'bash-stderr',
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-caveat',
  'system-reminder',
] as const;

/**
 * Oort's own injected block (see `formatForInjection`). Stripped from user and
 * assistant text alike, so recalled memories are never observed back into memory.
 */
export const OORT_MEMORY_TAG = 'oort-memory';

/** Attributes on an opening tag are scanned at most this far, so a `<tag` with no `>` costs O(1). */
const MAX_OPEN_TAG_ATTRS = 256;

interface TagSet {
  names: ReadonlySet<string>;
  /** Sticky: an opening tag of one of `names`, at `lastIndex`. */
  open: RegExp;
}

function tagSet(tags: readonly string[]): TagSet {
  return {
    names: new Set(tags),
    open: new RegExp(`<(${tags.join('|')})(?:\\s[^>]{0,${MAX_OPEN_TAG_ATTRS}})?>`, 'y'),
  };
}
const USER_BLOCKS = tagSet([...HARNESS_TAGS, OORT_MEMORY_TAG]);
const ASSISTANT_BLOCKS = tagSet([OORT_MEMORY_TAG]);
/** What can stand beside a slash command in its row. Not its output: then it only changed a setting. */
const REMINDER_BLOCKS = tagSet(['system-reminder', OORT_MEMORY_TAG]);

/**
 * Removes whole `<tag …>…</tag>` blocks for the tags in `set`: each block ends
 * at the first matching close after it (non-greedy, across lines); an opening
 * tag with no close is left as text. A linear scan: every tag's closing-tag
 * search only moves forward, and a tag found to have no later close is never
 * searched again, so unclosed tags cannot make it quadratic. Whitespace is
 * tidied only when something was removed.
 */
function stripBlocks(text: string, set: TagSet): string {
  if (!text.includes('<')) return text;
  /** Per tag: the next close found (start, end), or null once none remains. */
  const closes = new Map<string, { start: number; end: number } | null>();
  const findClose = (tag: string, from: number): { start: number; end: number } | null => {
    const cached = closes.get(tag);
    if (cached === null) return null;
    if (cached !== undefined && cached.start >= from) return cached;
    const needle = `</${tag}`;
    let p = from;
    for (;;) {
      const k = text.indexOf(needle, p);
      if (k < 0) {
        closes.set(tag, null);
        return null;
      }
      let e = k + needle.length;
      while (e < text.length && /\s/.test(text[e] ?? '')) e++;
      if (text[e] === '>') {
        const found = { start: k, end: e + 1 };
        closes.set(tag, found);
        return found;
      }
      p = k + 1;
    }
  };

  let out = '';
  let i = 0;
  let removed = false;
  for (;;) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    set.open.lastIndex = lt;
    const m = set.open.exec(text);
    const tag = m?.[1];
    if (m === null || tag === undefined || !set.names.has(tag)) {
      out += text.slice(i, lt + 1);
      i = lt + 1;
      continue;
    }
    const afterOpen = lt + m[0].length;
    const close = findClose(tag, afterOpen);
    if (close === null) {
      out += text.slice(i, afterOpen);
      i = afterOpen;
      continue;
    }
    out += text.slice(i, lt);
    i = close.end;
    removed = true;
  }
  if (!removed) return text;
  out += text.slice(i);
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const TOOL_INPUT_CHARS = 120;
const TOOL_RESULT_CHARS = 200;
/**
 * Scrubbing looks this far past the cut, so a secret that straddles the cut is
 * seen whole (the longest secrets the scrubber knows, PEM keys, fit easily).
 */
const SCRUB_LOOKAHEAD = 8192;
const MARKER = /\[REDACTED:[a-z0-9-]*\]/g;

/**
 * Scrubs `s` before cutting it to `n` chars: cutting first would leave a
 * secret's prefix that the scrubber no longer recognises. A cut that would
 * fall inside a `[REDACTED:…]` marker moves to just before it.
 */
export function scrubThenCut(s: string, n: number): string {
  const clean = scrub(s.length > n + SCRUB_LOOKAHEAD ? s.slice(0, n + SCRUB_LOOKAHEAD) : s).text;
  if (clean.length <= n) return clean;
  let cut = n;
  MARKER.lastIndex = 0;
  for (let m = MARKER.exec(clean); m !== null && m.index < n; m = MARKER.exec(clean)) {
    if (m.index + m[0].length > n) cut = m.index;
  }
  return clean.slice(0, cut);
}

/**
 * Cheap pre-filter: a message row always carries a top-level `"type":"user"` or
 * `"type":"assistant"`, or an attachment with `"type":"queued_command"`. Lines
 * without any (the bulky `api-request` rows, for one) are never handed to
 * `JSON.parse`. Nested occurrences inside strings are escaped (`\"type\"`), so
 * they never match.
 */
const MESSAGE_ROW = /"type":\s*"(?:user|assistant|queued_command)"/;

type Row = Record<string, unknown>;
type Block = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const objectOf = (v: unknown): Row | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Row) : undefined;

function blocksOf(content: unknown): Block[] | string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content.filter((b): b is Block => typeof b === 'object' && b !== null);
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content as unknown[]) {
    if (typeof b === 'object' && b !== null && (b as Block)['type'] === 'text') {
      const t = str((b as Block)['text']);
      if (t !== undefined) parts.push(t);
    }
  }
  return parts.join('\n');
}

/**
 * Scrubs every string leaf of a tool input before it is serialised:
 * `JSON.stringify` turns a newline into a literal `\n`, and a secret right
 * after it would then follow a letter. Only what can reach the summary is
 * scrubbed, so a huge input stays cheap: a leaf is cut to the remaining budget
 * and leaves past it are emptied (serialising only lengthens text, so the
 * budget still covers the summary and the scrub lookahead after it).
 */
function scrubLeaves(v: unknown, budget: { left: number }): unknown {
  if (typeof v === 'string') {
    if (budget.left <= 0) return '';
    const s = v.length > budget.left ? v.slice(0, budget.left) : v;
    budget.left -= s.length;
    return scrub(s).text;
  }
  if (Array.isArray(v)) return v.map((x) => scrubLeaves(x, budget));
  if (typeof v === 'object' && v !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      budget.left -= k.length;
      Object.defineProperty(out, k, {
        value: scrubLeaves(x, budget),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return v;
}

function toolUseSummary(b: Block): string {
  const name = str(b['name']) ?? 'tool';
  let input: string;
  try {
    const budget = { left: TOOL_INPUT_CHARS + SCRUB_LOOKAHEAD };
    input = JSON.stringify(scrubLeaves(b['input'] ?? {}, budget)) ?? '';
  } catch {
    input = '';
  }
  return `${name}(${scrubThenCut(input, TOOL_INPUT_CHARS)})`;
}

function toolResultSummary(b: Block): string {
  return `result: ${scrubThenCut(resultText(b['content']), TOOL_RESULT_CHARS)}`;
}

/**
 * Whether a user row is a message from somebody else. Claude Code names the sender in `origin`,
 * which it does not for a caveat, a skill body or a summary. Its kinds (`SDKMessageOrigin` in the
 * Agent SDK's types) are `human`, `peer` (a subagent or another session), `channel`,
 * `task-notification` (also a scheduled prompt or an outside event), `coordinator`, `observer`,
 * `observer-activity`, `auto-continuation` and `unclassified`. The user did not say these, and what
 * Claude says next answers them. A kind that is new counts as somebody else.
 *
 * A plain row that is `unclassified` or has no `origin` counts as the user's. If it did not, a
 * client that is older or unusual would save no words of the user at all. An injected row without
 * `origin`, such as a report in older versions, is skipped like the other injected rows.
 */
function isFromOthers(row: Row): boolean {
  const kind = objectOf(row['origin'])?.['kind'];
  if (row['type'] !== 'user' || typeof kind !== 'string' || kind === 'human') return false;
  return row['isMeta'] === true || kind !== 'unclassified';
}

/** Claude Code's own question tool. An MCP tool cannot take the name: it is `mcp__<server>__<tool>`. */
const QUESTION_TOOL = 'AskUserQuestion';
const QUESTION_CHARS = 500;

/**
 * The id of a call that asks the user something. A call that brings `answers` or notes along does
 * not count: those are the model's.
 */
function askId(b: Block): string | undefined {
  const input = objectOf(b['input']);
  if (b['name'] !== QUESTION_TOOL || input === undefined) return undefined;
  return 'answers' in input || 'annotations' in input ? undefined : str(b['id']);
}

/** A letter or digit. Not `ʼ` and `ꞌ`, which are quote marks here: of two in a row, one would stay. */
const LETTER = String.raw`(?![Ꞌꞌ])[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{N}]`;
const EMOJI = String.raw`[\p{Extended_Pictographic}\p{Emoji_Modifier}]`;
/** An apostrophe inside a word, and a joiner inside a word (Persian, Indic scripts) or an emoji. */
const IN_A_WORD =
  String.raw`['’ʻʼ׳״](?<=${LETTER}\p{M}*.)(?=${LETTER})|` +
  String.raw`[\u200c\u200d](?<=(?:${LETTER}|${EMOJI})\p{M}*.)(?=${LETTER}|\p{M}|${EMOJI})`;
/** Quote marks and brackets of every script but `()[]{}`, and characters that cannot be seen. */
const MARKS = new RegExp(
  String.raw`(?!${IN_A_WORD})(?:[\p{Quotation_Mark}\p{Pi}\p{Pf}´′-‷ʹ-ʽˮ˝Ꞌꞌ׳״〃❛-❠🙶🙷\p{Cc}\p{Cf}]|` +
    String.raw`(?![()[\]{}（）［］｛｝])[\p{Ps}\p{Pe}])`,
  'gu',
);

const oneLine = (s: string): string => s.replace(/[\s\u0085]+/g, ' ').trim();
/** The assistant's words, without what could look like the end of a quote. */
const unquoted = (s: string): string => oneLine(oneLine(s).replace(MARKS, ''));

/**
 * One answer as it stands in the user's side of a turn. The answer comes first, as a JSON string.
 * The question is the assistant's text: it comes last, and loses its quote marks, backslashes and
 * backticks. It can still say in plain words that the user agreed: rule 4a of the writer is for that.
 */
function answerLine(question: string, answer: string, notes = ''): string {
  const own = (s: string): string => JSON.stringify(oneLine(s));
  return (
    `The user answered ${own(answer)}${notes === '' ? '' : ` and noted ${own(notes)}`} ` +
    `to the assistant's question "${unquoted(question.replace(/[\\`]/g, ''))}".`
  );
}

/**
 * What the user answered, from the data Claude Code keeps beside a result of its question tool
 * (`AskUserQuestionOutput` in the Agent SDK's types). The result's text is not read: any tool can
 * return the same words. Undefined when nobody answered (skipped, dismissed, timed out), and when
 * the row does not say that a person decided: a rule or a hook may have, and older versions of
 * Claude Code do not record it. A lost answer is better than an invented one.
 */
function answerOf(row: Row): string | undefined {
  const out = objectOf(row['toolUseResult']);
  if (out === undefined || out['afkTimeoutMs'] !== undefined) return undefined;
  const by = objectOf(row['permissionDecision']);
  const person = by?.['source'] === 'user_temporary' || by?.['source'] === 'user_permanent';
  if (by?.['decision'] !== 'accept' || !person) return undefined;

  const asked = Array.isArray(out['questions']) ? out['questions'].map(objectOf) : [];
  const line = (question: string, answer: string, notes = ''): string =>
    answerLine(scrubThenCut(question, QUESTION_CHARS), scrub(answer).text, scrub(notes).text);

  const reply = str(out['response'])?.trim() ?? '';
  if (reply !== '') return line(asked.map((q) => str(q?.['question']) ?? '').join(' '), reply);

  /**
   * An answer to a question. The labels of the choices are the assistant's text. When one of them is
   * in it and has marks, all of the answer loses its marks: one label can hold a part of another, or
   * of two others and the comma between them. Without the choices, all of it may be a label.
   */
  const chosen = (question: string, answer: string): string => {
    const options = asked.find((q) => q?.['question'] === question)?.['options'];
    const labels = Array.isArray(options)
      ? options.map((o) => str(objectOf(o)?.['label'])?.trim() ?? '')
      : [answer];
    const marked = labels.some((l) => answer.includes(l) && unquoted(l) !== l);
    return marked ? unquoted(answer) : answer;
  };
  const lines: string[] = [];
  for (const [question, value] of Object.entries(objectOf(out['answers']) ?? {})) {
    const about = objectOf(objectOf(out['annotations'])?.[question]);
    const given = (
      Array.isArray(value) ? value.filter((v) => str(v)).join(', ') : str(value)
    )?.trim();
    if (!given || given === '[No preference]' || about?.['unanswered'] !== undefined) continue;
    const answer = chosen(question, given);
    if (answer !== '') lines.push(line(question, answer, str(about?.['notes'])?.trim()));
  }
  return lines.length === 0 ? undefined : lines.join('\n');
}

/** The type `queuedMessage` gives a row: no row of a transcript has it. */
const QUEUED = 'queued';

/**
 * The row of a message that a person typed while Claude worked, with the message where a `user` row
 * has it. Claude Code hands such a message to Claude between two calls, in the same turn. It uses the
 * same rows for what background tasks and other agents send, so every flag has to say that a person
 * typed this one. The row's `rendered` text is not read: it has Claude Code's own words around it.
 */
function queuedMessage(row: Row): Row | undefined {
  const own = objectOf(row['attachment']);
  if (
    own?.['type'] !== 'queued_command' ||
    own['commandMode'] !== 'prompt' ||
    own['humanTurn'] !== true ||
    !!own['isMeta'] ||
    objectOf(own['origin'])?.['kind'] !== 'human'
  ) {
    return undefined;
  }
  const id = str(own['source_uuid']) ?? row['uuid'];
  return { ...row, type: QUEUED, id, message: { content: own['prompt'] } };
}

/** The row of a slash command: its name and a message, in either order, then what follows the name. */
const COMMAND =
  /^\s*(?:<command-(?:name|message)>[^<]*<\/command-(?:name|message)>\s*){1,2}<command-args>([\s\S]*)<\/command-args>\s*$/;
const COMMAND_NAME = /<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/;
/** How the row starts that holds what a command printed that only changes Claude Code itself. */
const COMMAND_OUTPUT = /^\s*<local-command-stdout>/;

/**
 * A slash command as the person typed it (`/ship merge PR 12`), when there is text after its name.
 * The row must name a person as its sender: the model can call a command too, and then the text is
 * the model's.
 */
function commandText(row: Row, raw: string): string | undefined {
  if (row['type'] !== 'user' || objectOf(row['origin'])?.['kind'] !== 'human') return undefined;
  const own = stripBlocks(raw, REMINDER_BLOCKS);
  const args = stripBlocks(COMMAND.exec(own)?.[1] ?? '', USER_BLOCKS).trim();
  const name = COMMAND_NAME.exec(own)?.[1];
  return args === '' || name === undefined ? undefined : `/${name} ${args}`;
}

/** A row that is conversation: a user or assistant message on the main chain, or a message to it. */
function messageRow(line: string): Row | undefined {
  if (!MESSAGE_ROW.test(line)) return undefined;
  let r: unknown;
  try {
    r = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return undefined;
  const parsed = r as Row;
  const row = parsed['type'] === 'attachment' ? queuedMessage(parsed) : parsed;
  if (row === undefined) return undefined;
  if (row === parsed && row['type'] !== 'user' && row['type'] !== 'assistant') return undefined;
  if (row['isSidechain'] === true) return undefined;
  // Injected rows: caveats, skill bodies, compaction summaries, synthetic API errors.
  if (
    (row['isMeta'] === true && !isFromOthers(row)) ||
    row['isCompactSummary'] === true ||
    row['isVisibleInTranscriptOnly'] === true ||
    row['isApiErrorMessage'] === true
  ) {
    return undefined;
  }
  if (typeof row['uuid'] !== 'string') return undefined;
  const message = row['message'];
  if (typeof message !== 'object' || message === null) return undefined;
  return row;
}

/**
 * For a string cut from a longer one: V8 keeps all of that alive for the part, and a tool result
 * can be megabytes. JSON keeps a lone surrogate, which UTF-8 would not.
 */
const copy = (s: string): string => JSON.parse(JSON.stringify(s)) as string;

/** What one message row adds to the conversation, reduced to what a turn keeps. */
export interface MessageRow {
  role: 'user' | 'assistant';
  uuid: string;
  parentUuid: string | null;
  timestamp: string | undefined;
  sessionId: string;
  cwd: string;
  text: string;
  /** Whether the row had any text before harness blocks were stripped, or is not the user's. */
  hadText: boolean;
  /** `tool_use` summaries. */
  summaries: string[];
  /** `tool_result` summaries: they belong to the turn before. */
  results: string[];
  /** The ids of its calls that ask the user something. */
  asks: string[];
  /** What the user answered to the call `to`: of the turn before, like the results. */
  answer?: { to: string; text: string };
  /** Set for a message typed while Claude worked: the uuid it has, or would have, as a `user` row. */
  queued?: string;
  /** Whether `text` is a slash command, or the row is what such a command printed. */
  command?: 'typed' | 'output';
  offset: number;
}

/** The row at byte `offset`, or undefined when it is not conversation. */
export function readMessageRow(line: string, offset: number): MessageRow | undefined {
  const row = messageRow(line);
  if (row === undefined) return undefined;
  const role = row['type'] === 'assistant' ? 'assistant' : 'user';
  const queued = row['type'] === QUEUED ? (row['id'] as string) : undefined;
  const content = blocksOf((row['message'] as Row)['content']);
  if (content === undefined) return undefined;
  const texts: string[] = [];
  const summaries: string[] = [];
  const results: string[] = [];
  const asks: string[] = [];
  let answer: MessageRow['answer'];
  if (typeof content === 'string') {
    texts.push(content);
  } else {
    for (const b of content) {
      const type = b['type'];
      if (type === 'text') {
        const t = str(b['text']);
        if (t !== undefined) texts.push(t);
      } else if (type === 'tool_use') {
        summaries.push(copy(toolUseSummary(b)));
        const id = askId(b);
        if (role === 'assistant' && id !== undefined) asks.push(copy(id));
      } else if (type === 'tool_result') {
        results.push(copy(toolResultSummary(b)));
        const to = str(b['tool_use_id']);
        const said = to === undefined || b['is_error'] === true ? undefined : answerOf(row);
        if (to !== undefined && said !== undefined) answer = { to: copy(to), text: copy(said) };
      }
    }
  }
  // The row's data is of one result. With several, whose it is cannot be told.
  if (results.length > 1) answer = undefined;
  const raw = texts.filter((t) => t.length > 0).join('\n');
  const others = isFromOthers(row);
  const typed = commandText(row, raw);
  const text = others
    ? ''
    : (typed ?? stripBlocks(raw, role === 'user' ? USER_BLOCKS : ASSISTANT_BLOCKS));
  if (queued !== undefined && text === '') return undefined;
  const command = typed !== undefined ? 'typed' : COMMAND_OUTPUT.test(raw) ? 'output' : undefined;
  return {
    role,
    uuid: row['uuid'] as string,
    parentUuid: str(row['parentUuid']) ?? null,
    timestamp: str(row['timestamp']),
    sessionId: str(row['sessionId']) ?? '',
    cwd: str(row['cwd']) ?? '',
    text: text.length < raw.length ? copy(text) : text,
    hadText: raw.length > 0 || others,
    summaries,
    results,
    asks,
    ...(answer !== undefined && { answer }),
    ...(queued !== undefined && { queued }),
    ...(role === 'user' && command !== undefined && { command }),
    offset,
  };
}

export const isTime = (at: string): boolean => at !== '' && !Number.isNaN(Date.parse(at));

/** Turns, and the first of them that does not depend on the rows before it. */
export interface MergedTurns {
  turns: DetailedTurn[];
  /**
   * Index of the first turn from which on these turns are the same whatever rows came before, or
   * -1: a user turn after an assistant turn (so no pair spans it), that gives the turn before it
   * no tool results and has a time of its own (`nearestKnownTimestamps` looks no further back).
   */
  cut: number;
}

/**
 * Merges message rows into alternating user and assistant turns, keeping the
 * uuids of the rows behind each turn. Rules:
 * - only `user`/`assistant` rows and messages typed while Claude works; sidechain, meta and
 *   malformed rows are skipped;
 * - consecutive assistant rows (Claude Code writes one row per content block)
 *   merge into one assistant turn; `thinking` blocks are ignored;
 * - `tool_use` blocks become `"<name>(<first 120 chars of input>)"` summaries;
 * - a user row holding only `tool_result` blocks merges into the previous
 *   turn's summaries as `"result: <first 200 chars>"`; mixed rows contribute
 *   their results to the previous turn and their text to a new user turn;
 * - the user's answer to a question the turn asked (`answerOf`) is kept in its `said`, matched to
 *   the call by id. The call must be in that same turn, so a read that starts later cannot differ;
 * - a message typed while Claude works (`queuedMessage`) is kept in the `said` of the turn it reaches,
 *   which is the one that goes on after it. The turn is not split: its first half would be a turn
 *   with a new id, and an import would save again what it holds. When Claude does not go on (the user
 *   interrupts it), the message is a user turn of its own before the next one. With no row after it,
 *   which of the two it is cannot be told yet, and it is left out until the next read;
 * - of a queued message that is also the next user turn, that turn keeps the text. Only the id tells:
 *   a person can say "yes" twice, to two questions;
 * - a slash command that only prints something is no message: its text is taken back;
 * - `HARNESS_TAGS` blocks and `<oort-memory>` are stripped from user text, and
 *   `<oort-memory>` from assistant text; a user row holding only harness output,
 *   or a message from somebody else (`isFromOthers`), becomes a user turn with
 *   empty text, so the reply to it is a turn of its own.
 */
export function mergeRows(rows: readonly MessageRow[]): MergedTurns {
  const turns: DetailedTurn[] = [];
  let cut = -1;
  /** The questions of the last turn, by the id of the call: whether they still have no answer. */
  let open = new Map<string, boolean>();
  /**
   * Queued messages: those that no row has shown the turn of yet, with their place `at` among what
   * was said in the last turn, and those the last turn has. Only what comes after a message decides
   * where it goes, never an answer: a read that starts after the question cannot match that.
   */
  let waiting: { row: MessageRow; at: number }[] = [];
  let taken: MessageRow[] = [];
  /** The last turn, when a slash command started it. */
  let command: Turn | undefined;

  const start = (r: MessageRow): void => {
    if (
      cut < 0 &&
      r.role === 'user' &&
      turns.at(-1)?.turn.role === 'assistant' &&
      r.results.length === 0 &&
      isTime(r.timestamp ?? '')
    ) {
      cut = turns.length;
    }
    open = new Map(r.asks.map((id) => [id, true]));
    taken = [];
    const turn: Turn = {
      uuid: r.uuid,
      parentUuid: r.parentUuid,
      role: r.role,
      text: r.text,
      toolSummaries: r.role === 'user' ? [] : [...r.summaries],
      timestamp: r.timestamp ?? '',
      sessionId: r.sessionId,
      cwd: r.cwd,
    };
    command = r.command === 'typed' ? turn : undefined;
    turns.push({ turn, rowUuids: [r.uuid], offset: r.offset });
  };
  const startWaiting = (): void => {
    for (const q of waiting) start(q.row);
    waiting = [];
  };
  /** The turn went on after what waits, so that reached Claude in it. */
  const take = (t: Turn): void => {
    for (const q of [...waiting].reverse()) (t.said ??= []).splice(q.at, 0, q.row.text);
    taken.push(...waiting.map((q) => q.row));
    waiting = [];
  };

  for (const r of rows) {
    const prev = turns.at(-1);
    if (r.queued !== undefined) {
      // A resumed session can write a row again.
      if ([...taken, ...waiting.map((q) => q.row)].some((q) => q.queued === r.queued)) continue;
      waiting.push({ row: r, at: prev?.turn.said?.length ?? 0 });
    } else if (r.role === 'user') {
      if (r.results.length > 0 && prev !== undefined) prev.turn.toolSummaries.push(...r.results);
      if (r.answer !== undefined && prev !== undefined && open.get(r.answer.to) === true) {
        open.set(r.answer.to, false);
        (prev.turn.said ??= []).push(r.answer.text);
      }
      if (r.command === 'output' && command !== undefined) command.text = '';
      // A tool-result row (even one carrying a system reminder) stays part of the turn.
      if (r.text.length === 0 && (!r.hadText || r.results.length > 0)) continue;
      // A row of only harness output, or not from the user, becomes an empty user turn: what Claude
      // says next answers that, not the previous prompt.
      const same = (q: MessageRow): boolean => q.queued === r.uuid;
      for (const q of taken.filter(same))
        prev?.turn.said?.splice(prev.turn.said.indexOf(q.text), 1);
      waiting = waiting.filter((q) => !same(q.row));
      startWaiting();
      start(r);
    } else if (prev?.turn.role === 'assistant') {
      const t = prev.turn;
      take(t);
      if (r.text.length > 0) t.text = t.text.length > 0 ? `${t.text}\n${r.text}` : r.text;
      t.toolSummaries.push(...r.summaries);
      // A resumed session can write a call and its result again: the first answer stands.
      for (const id of r.asks) if (!open.has(id)) open.set(id, true);
      t.uuid = r.uuid;
      t.timestamp = r.timestamp ?? t.timestamp;
      prev.rowUuids.push(r.uuid);
    } else {
      startWaiting();
      start(r);
    }
  }
  return { turns, cut };
}

/** The turns of a transcript, or of its text from byte `base` on (`mergeRows`). */
export function parseTranscriptDetailed(jsonl: string, base = 0): DetailedTurn[] {
  const rows: MessageRow[] = [];
  let pos = base;
  for (const line of jsonl.split('\n')) {
    const row = readMessageRow(line, pos);
    if (row !== undefined) rows.push(row);
    pos += Buffer.byteLength(line, 'utf8') + 1;
  }
  return mergeRows(rows).turns;
}

export function parseTranscript(jsonl: string): Turn[] {
  return parseTranscriptDetailed(jsonl).map((d) => d.turn);
}

/** An observation and the index (into the turn list) of the assistant turn it came from. */
export interface PairedObservation {
  obs: Observation;
  assistantIndex: number;
}

/**
 * Per turn, its own timestamp when it parses, else the nearest turn's that
 * does (earlier first on a tie), else `""` (observe then uses its own time).
 * Linear: one pass each way.
 */
function nearestKnownTimestamps(turns: Turn[]): string[] {
  const known = (t: Turn | undefined): boolean => t !== undefined && isTime(t.timestamp);
  const prev: number[] = [];
  let last = -1;
  turns.forEach((t, i) => {
    if (known(t)) last = i;
    prev.push(last);
  });
  const out: string[] = Array.from({ length: turns.length }, () => '');
  let next = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (known(turns[i])) next = i;
    const p = prev[i] as number;
    const pick = p < 0 ? next : next < 0 ? p : i - p <= next - i ? p : next;
    out[i] = pick < 0 ? '' : (turns[pick] as Turn).timestamp;
  }
  return out;
}

/**
 * One observation per user→assistant pair, at the assistant turn's timestamp
 * (or the nearest known one when it has none, see `nearestKnownTimestamps`).
 * Consecutive user turns (an interrupted prompt and its retry) are joined; an
 * assistant turn without a user turn before it, in which the user said nothing
 * either, and a trailing unanswered user turn, yield nothing. A reply to
 * harness-only rows (a background task report, say) or to a subagent's report is
 * observed with `userText: ""`: no text is invented for the user. What the user
 * said while the turn ran comes after what they typed before it, and all of the
 * turn's text is the reply. When both sides are empty after stripping, the pair
 * yields nothing.
 */
export function pairTurns(turns: Turn[]): PairedObservation[] {
  const at = nearestKnownTimestamps(turns);
  const out: PairedObservation[] = [];
  let pending: Turn[] = [];
  turns.forEach((t, i) => {
    if (t.role === 'user') {
      pending.push(t);
      return;
    }
    const said = t.said ?? [];
    if (pending.length === 0 && said.length === 0) return;
    const userText = [...pending.map((u) => u.text), ...said]
      .filter((x) => x.length > 0)
      .join('\n');
    if (userText.length === 0 && t.text.length === 0) {
      pending = [];
      return;
    }
    out.push({
      obs: {
        userText,
        assistantText: t.text,
        toolSummaries: [...pending.flatMap((u) => u.toolSummaries), ...t.toolSummaries],
        sessionId: t.sessionId,
        turnRef: t.uuid,
        at: at[i] as string,
      },
      assistantIndex: i,
    });
    pending = [];
  });
  return out;
}

export function turnsToObservations(turns: Turn[]): Observation[] {
  return pairTurns(turns).map((p) => p.obs);
}

export interface CursorSelection {
  /** Observations after the cursor, oldest first. */
  fresh: Observation[];
  /** False when a cursor was set but no row of this transcript carries it. */
  cursorFound: boolean;
}

/**
 * Observations not yet processed, given `cursor` (the uuid of the last
 * processed assistant row). When the cursor sits inside a turn rather than at
 * its end, the turn grew after it was processed (the transcript lagged, or a
 * stop hook made Claude continue), so it is taken again.
 */
export function selectAfterCursor(
  detailed: DetailedTurn[],
  cursor: string | null,
): CursorSelection {
  const paired = pairTurns(detailed.map((d) => d.turn));
  if (cursor === null) return { fresh: paired.map((p) => p.obs), cursorFound: true };
  for (let i = detailed.length - 1; i >= 0; i--) {
    const d = detailed[i];
    if (d === undefined || d.turn.role !== 'assistant') continue;
    const at = d.rowUuids.lastIndexOf(cursor);
    if (at < 0) continue;
    const from = at === d.rowUuids.length - 1 ? i + 1 : i;
    return {
      fresh: paired.filter((p) => p.assistantIndex >= from).map((p) => p.obs),
      cursorFound: true,
    };
  }
  return { fresh: paired.map((p) => p.obs), cursorFound: false };
}

/** Turns behind a session's cursor that nothing saved: after `after` (null: the start) up to `last`. */
export interface TurnGap {
  after: string | null;
  last: string;
  /** When its first and last turns were (ISO): what tells them apart once `after` or `last` is gone. */
  from?: string;
  to?: string;
}

/** A session's gaps as `gapKey` keeps them, oldest first; a damaged value says nothing is missing. */
export function parseGaps(raw: string | null): TurnGap[] {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return (Array.isArray(v) ? (v as Partial<TurnGap>[]) : []).filter(
      (g): g is TurnGap =>
        (g?.after === null || typeof g?.after === 'string') && typeof g.last === 'string',
    );
  } catch {
    return [];
  }
}

/**
 * The observations in `gap` that the transcript still has, oldest first. A rewrite (compaction) can
 * remove `after` or `last`: the turns are then placed by time, and one that cannot be is left out,
 * since it may be saved already.
 */
export function selectGap(detailed: DetailedTurn[], gap: TurnGap): Observation[] {
  const { fresh, cursorFound } = selectAfterCursor(detailed, gap.after);
  const time = (at: string | undefined): number => Date.parse(at ?? '');
  const start =
    cursorFound || gap.from === undefined
      ? 0
      : fresh.findIndex((o) => time(o.at) >= time(gap.from));
  if (start < 0) return [];
  const rest = fresh.slice(start);
  const last = rest.findIndex((o) => o.turnRef === gap.last);
  if (last >= 0) return rest.slice(0, last + 1);
  const beyond = rest.findIndex((o) => !(time(o.at) < time(gap.to)));
  return beyond < 0 ? rest : rest.slice(0, beyond);
}

/**
 * Where the next incremental read should start so that it sees `cursor` again with everything
 * `selectAfterCursor` needs around it: the first of the user turns before the assistant turn
 * holding `cursor` (so a pair, or a turn that grows later, is re-read whole). Undefined when no
 * turn holds `cursor`.
 */
export function resumeOffset(detailed: DetailedTurn[], cursor: string): number | undefined {
  for (let i = detailed.length - 1; i >= 0; i--) {
    if (!detailed[i]?.rowUuids.includes(cursor)) continue;
    let j = i;
    while (j > 0 && detailed[j - 1]?.turn.role === 'user') j--;
    return detailed[j]?.offset;
  }
  return undefined;
}
