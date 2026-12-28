import { constants } from 'node:buffer';
import * as fs from 'node:fs';
import type { Observation } from '@oortmem/core';
import {
  isTime,
  mergeRows,
  readMessageRow,
  selectAfterCursor,
  turnsToObservations,
  type CursorSelection,
  type DetailedTurn,
  type MessageRow,
} from './transcript.js';

/**
 * Transcript files of any size. A long session's file passes the longest string Node can hold
 * (512 MB) and most of it is tool output, so rows are decoded one at a time and reduced at once
 * (`readMessageRow`). Parsing still takes seconds per few hundred MB: an import reads a file whole
 * (`readTranscript`), a Stop hook only what it needs of the end (`readNewest`).
 */

export interface ReadLimits {
  /** Bytes read at a time. */
  chunk: number;
  /** Bytes a Stop parses at a time, from the end back. Not more than this is always read whole. */
  window: number;
  /** After this many milliseconds a Stop makes do with the turns it has. */
  ms: number;
  /** A row of more bytes than this cannot be decoded, and is left out like a damaged one. */
  row: number;
}

export const READ_LIMITS: ReadLimits = {
  chunk: 4 * 1024 * 1024,
  window: 16 * 1024 * 1024,
  // Of the 5 s Claude Code gives a Stop hook; it also starts, saves and may finish a window.
  ms: 2000,
  row: constants.MAX_STRING_LENGTH,
};

const NEWLINE = 0x0a;

/** A Stop's time was up before it had one whole turn, or knew where the last saved one is. */
export class TranscriptTooSlowError extends Error {
  override name = 'TranscriptTooSlowError';
  readonly code = 'TRANSCRIPT_TOO_SLOW';
}

class Reader {
  /** Bytes read so far. */
  bytes = 0;
  constructor(
    private readonly fd: number,
    private readonly limits: ReadLimits,
  ) {}

  size(): number {
    return fs.fstatSync(this.fd).size;
  }

  /** Fills `buf` from byte `at`; shorter when the file ends first. */
  private fill(buf: Buffer, at: number): Buffer {
    let n = 0;
    while (n < buf.length) {
      const r = fs.readSync(this.fd, buf, n, buf.length - n, at + n);
      if (r === 0) break;
      n += r;
    }
    this.bytes += n;
    return buf.subarray(0, n);
  }

  /**
   * The message rows from byte `start`, where a row starts, up to `end`. A row that `end` cuts, or
   * that is still being written, fails to parse and is left out.
   */
  rows(start: number, end: number): MessageRow[] {
    const out: MessageRow[] = [];
    const buf = Buffer.allocUnsafe(Math.min(this.limits.chunk, end - start));
    /** The part of the row that earlier chunks held. */
    let parts: Buffer[] = [];
    let held = 0;
    let offset = start;
    const row = (rest: Buffer): void => {
      if (held + rest.length <= this.limits.row) {
        const bytes = held === 0 ? rest : Buffer.concat([...parts, rest]);
        // Spares decoding the bulky rows of other types.
        if (bytes.includes('"user"') || bytes.includes('"assistant"')) {
          const r = readMessageRow(bytes.toString('utf8'), offset);
          if (r !== undefined) out.push(r);
        }
      }
      parts = [];
      held = 0;
    };
    for (let pos = start; pos < end;) {
      const chunk = this.fill(buf.subarray(0, Math.min(buf.length, end - pos)), pos);
      if (chunk.length === 0) break;
      let from = 0;
      for (let e = chunk.indexOf(NEWLINE); e >= 0; e = chunk.indexOf(NEWLINE, from)) {
        row(chunk.subarray(from, e));
        from = e + 1;
        offset = pos + from;
      }
      if (from < chunk.length) {
        held += chunk.length - from;
        if (held <= this.limits.row) parts.push(Buffer.from(chunk.subarray(from)));
        else parts = [];
      }
      pos += chunk.length;
    }
    if (held > 0) row(Buffer.alloc(0));
    return out;
  }

  /** Where the row that holds byte `at` starts; not before `lower`, where a row starts. */
  rowStart(at: number, lower: number): number {
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, this.limits.chunk));
    for (let end = at; end > lower; end -= buf.length) {
      const from = Math.max(lower, end - buf.length);
      const e = this.fill(buf.subarray(0, end - from), from).lastIndexOf(NEWLINE);
      if (e >= 0) return from + e + 1;
    }
    return lower;
  }

  /**
   * The last assistant row with this `uuid`, from byte `lower` on. The bytes are searched
   * without parsing, which is many times faster; a hit counts once its row says so, since the next
   * row's `parentUuid` has the same bytes. Not found and no time to look on are not the same: the
   * second throws.
   */
  findAssistant(
    uuid: string,
    lower: number,
    size: number,
    deadline: number,
  ): MessageRow | undefined {
    const needle = Buffer.from(uuid);
    if (needle.length === 0) return undefined;
    const buf = Buffer.allocUnsafe(this.limits.chunk + needle.length);
    for (let end = size; end > lower; end -= this.limits.chunk) {
      if (end < size && performance.now() > deadline) throw new TranscriptTooSlowError();
      const from = Math.max(lower, end - this.limits.chunk);
      // A little of the chunk after it, for a uuid that spans the two.
      const to = Math.min(size, end + needle.length - 1);
      const chunk = this.fill(buf.subarray(0, to - from), from);
      for (let at = chunk.lastIndexOf(needle); at >= 0;) {
        const start = this.rowStart(from + at, lower);
        const [row] = this.rows(start, this.rowEnd(from + at, size));
        if (row?.role === 'assistant' && row.uuid === uuid) return row;
        // Nothing else of this row can match: go on before it.
        const before = start - from - needle.length;
        at = before < 0 ? -1 : chunk.lastIndexOf(needle, before);
      }
    }
    return undefined;
  }

  private rowEnd(at: number, size: number): number {
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, this.limits.chunk));
    for (let from = at; from < size; from += buf.length) {
      const e = this.fill(buf.subarray(0, Math.min(buf.length, size - from)), from).indexOf(
        NEWLINE,
      );
      if (e >= 0) return from + e;
    }
    return size;
  }
}

function withReader<T>(file: string, limits: ReadLimits, body: (r: Reader) => T): T {
  const fd = fs.openSync(file, 'r');
  try {
    return body(new Reader(fd, limits));
  } finally {
    fs.closeSync(fd);
  }
}

/** Every turn of a transcript. Memory grows with what the turns keep, not with the file. */
export function readTranscript(file: string, limits = READ_LIMITS): DetailedTurn[] {
  return withReader(file, limits, (r) => mergeRows(r.rows(0, r.size())).turns);
}

export interface NewestTurns extends CursorSelection {
  /** The turns read, as a whole read gives them from the first of these on. */
  detailed: DetailedTurn[];
  /** Where reading could start: the offset asked for, or 0 when the cursor was not after it. */
  base: number;
  /** Bytes read. */
  bytes: number;
  /** Whether `fresh` is all there is, not only the newest. */
  complete: boolean;
  /** The turns between the cursor and `fresh`, when there are any: the last, and between when. */
  unread?: { last: string; from?: string; to: string };
}

export interface NewestQuery {
  /** The last turn handled before (`selectAfterCursor`); null: none, so every turn is new. */
  cursor: string | null;
  /** Where the turns after `cursor` were expected to start (`resumeOffset`); 0: anywhere. */
  offset: number;
  /** How many of the newest turns the caller takes, given whether the cursor is in the file. */
  most: (cursorFound: boolean) => number;
  /** `performance.now()` when the caller started: `ReadLimits.ms` counts from there. */
  startedAt?: number;
}

/**
 * The turns after `cursor`, as `selectAfterCursor` gives them for the whole file, without reading
 * all of it: windows are read from the end back until they hold the cursor or one turn more than
 * the caller takes. Past the time limit it makes do with fewer turns, and `unread` covers more.
 *
 * A file shorter than `offset`, or without the cursor after it, was rewritten: it is searched from
 * its start.
 */
export function readNewest(file: string, q: NewestQuery, limits = READ_LIMITS): NewestTurns {
  const deadline = (q.startedAt ?? performance.now()) + limits.ms;
  return withReader(file, limits, (r) => {
    const size = r.size();
    const base = q.offset > 0 && q.offset <= size ? q.offset : 0;
    let found = newestFrom(r, base, size, q, deadline, limits);
    if (base > 0 && !found.cursorFound) found = newestFrom(r, 0, size, q, deadline, limits);
    return { ...found, bytes: r.bytes };
  });
}

function newestFrom(
  r: Reader,
  base: number,
  size: number,
  { cursor, most }: NewestQuery,
  deadline: number,
  limits: ReadLimits,
): Omit<NewestTurns, 'bytes'> {
  const short = size - base <= limits.window;
  const seen = cursor === null || short ? undefined : r.findAssistant(cursor, base, size, deadline);
  /** Where the row to read back to starts; undefined when the cursor is not there. */
  const target = cursor === null || short ? base : seen?.offset;
  const enough = most(target !== undefined);
  let rows: MessageRow[] = [];
  for (let start = size; ;) {
    const from = r.rowStart(Math.max(base, start - limits.window), base);
    rows = [...r.rows(from, start), ...rows];
    start = from;
    const { turns, cut } = mergeRows(rows);
    const detailed = start === base ? turns : cut < 0 ? [] : turns.slice(cut);
    const [next] = detailed;
    if (start === base || (next !== undefined && target !== undefined && next.offset <= target)) {
      return { detailed, base, complete: true, ...selectAfterCursor(detailed, cursor) };
    }
    const fresh = turnsToObservations(detailed.map((d) => d.turn));
    const late = performance.now() > deadline;
    if (next === undefined || (fresh.length <= enough && !(late && fresh.length > 0))) {
      if (late) throw new TranscriptTooSlowError();
      continue;
    }
    const newest = { detailed, base, complete: false, fresh, cursorFound: target !== undefined };
    if (target === undefined) return newest;
    const first = firstAfter(r, cursor, target, base, next, limits, deadline);
    if (first === 'none') return { ...newest, complete: true };
    // No time to look: right after the cursor's own turn, which was saved.
    const saved = Date.parse(seen?.timestamp ?? '');
    const since = first ?? (Number.isNaN(saved) ? undefined : new Date(saved + 1).toISOString());
    // The last turn before the cut; the oldest one read may lack its prompt, so be no observation.
    const before = turns.slice(0, cut).map((d) => d.turn);
    const last = turnsToObservations(before).at(-1)?.turnRef ?? before.at(-1)?.uuid;
    return {
      ...newest,
      ...(last !== undefined && {
        unread: {
          last,
          ...(since !== undefined && { from: since }),
          to: (fresh[0] as Observation).at,
        },
      }),
    };
  }
}

/**
 * When the first turn after `cursor` was, whose row starts at `target`: 'none' when no turn comes
 * between it and `next`, undefined when the time was up first.
 */
function firstAfter(
  r: Reader,
  cursor: string | null,
  target: number,
  base: number,
  next: DetailedTurn,
  limits: ReadLimits,
  deadline: number,
): string | undefined {
  for (let span = Math.ceil(limits.window / 16); performance.now() <= deadline; span *= 4) {
    const start = r.rowStart(Math.max(base, target - span), base);
    const to = Math.min(next.offset, target + span);
    const { turns, cut } = mergeRows(r.rows(start, to));
    const known = start === base ? turns : cut < 0 ? [] : turns.slice(cut);
    // The last turn may go on after `to`. One without a time takes it from a turn beside it.
    const around = to === next.offset ? [...known, next] : known.slice(0, -1);
    const { fresh, cursorFound } = selectAfterCursor(around, cursor);
    if (!cursorFound || !isTime(around.at(-1)?.turn.timestamp ?? '')) continue;
    if (fresh.length > 0 || to === next.offset) return fresh[0]?.at ?? 'none';
  }
  return undefined;
}
