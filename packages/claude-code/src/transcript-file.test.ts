import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempHome } from '../test/helpers.js';
import { random, randomTranscript } from '../test/random-transcript.js';
import {
  parseTranscriptDetailed,
  resumeOffset,
  selectAfterCursor,
  selectGap,
  type DetailedTurn,
} from './transcript.js';
import {
  READ_LIMITS,
  TranscriptTooSlowError,
  readNewest,
  readTranscript,
  type ReadLimits,
} from './transcript-file.js';

const FOREVER = 1e9;

function tempFile(text: string | Buffer): string {
  const file = path.join(tempHome().root, 't.jsonl');
  fs.writeFileSync(file, text);
  return file;
}

/** Limits from one byte up to more than the file, so every row meets every kind of border. */
function smallLimits(rnd: () => number, size: number): ReadLimits {
  const upTo = (max: number): number => 1 + Math.floor(rnd() ** 3 * max);
  return { ...READ_LIMITS, chunk: 16 + upTo(size), window: upTo(size * 1.2), ms: FOREVER };
}

const SEEDS = Array.from({ length: 150 }, (_, i) => i);

/** The cursors worth asking for: none, a lost one, and rows of turns from all over the file. */
function cursors(rnd: () => number, all: DetailedTurn[]): (string | null)[] {
  const uuids = all.filter((d) => d.turn.role === 'assistant').flatMap((d) => d.rowUuids);
  const some = Array.from({ length: 4 }, () => uuids[Math.floor(rnd() * uuids.length)]);
  return [null, 'lost', '', ...some.filter((u) => u !== undefined)];
}

describe('readTranscript', () => {
  it('transcript-file.reads-the-same-turns-in-chunks-as-from-the-whole-text (CON-230)', () => {
    for (const seed of SEEDS) {
      const rnd = random(seed);
      const text = randomTranscript(rnd, 60);
      const file = tempFile(text);
      const whole = parseTranscriptDetailed(fs.readFileSync(file, 'utf8'));
      for (const chunk of [1, 7, smallLimits(rnd, text.length).chunk, READ_LIMITS.chunk]) {
        if (chunk === 1 && seed % 10 !== 0) continue; // One system call for each byte.
        expect(readTranscript(file, { ...READ_LIMITS, chunk }), `seed ${seed}`).toEqual(whole);
      }
    }
  });

  it('transcript-file.leaves-out-only-a-row-too-long-to-decode (CON-230)', () => {
    const row = (type: string, uuid: string, text: string): string =>
      JSON.stringify({ type, uuid, message: { content: text } });
    const short = [row('user', 'u1', 'Which port?'), row('assistant', 'a1', '4471.')];
    const long = row('assistant', 'a2', 'x'.repeat(5000));
    const last = [row('user', 'u2', 'Thanks.'), row('assistant', 'a3', 'You are welcome.')];
    const file = tempFile([...short, long, ...last].join('\n'));
    for (const chunk of [10, 1000, READ_LIMITS.chunk]) {
      const turns = readTranscript(file, { ...READ_LIMITS, chunk, row: 1000 });
      expect(turns.map((d) => d.rowUuids)).toEqual([['u1'], ['a1'], ['u2'], ['a3']]);
    }
  });

  it('transcript-file.offsets-count-the-bytes-of-the-file-also-after-invalid-ones (CON-230)', () => {
    const row = JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'Which port?' } });
    const file = tempFile(Buffer.concat([Buffer.from([0xff, 0xfe, 0x0a]), Buffer.from(row)]));
    expect(readTranscript(file)[0]?.offset).toBe(3);
  });
});

describe('readNewest', () => {
  it('transcript-file.the-newest-turns-are-those-of-a-whole-read (CON-230)', () => {
    let unread = 0;
    for (const seed of SEEDS) {
      const rnd = random(1000 + seed);
      const text = randomTranscript(rnd, 80);
      const file = tempFile(text);
      const all = readTranscript(file);
      for (const cursor of cursors(rnd, all)) {
        const whole = selectAfterCursor(all, cursor);
        const most = 1 + Math.floor(rnd() * 8);
        const limits = smallLimits(rnd, text.length);
        const got = readNewest(file, { cursor, offset: 0, most: () => most }, limits);
        const at = `seed ${seed}, cursor ${cursor}, most ${most}, ${JSON.stringify(limits)}`;
        expect(got.cursorFound, at).toBe(whole.cursorFound);
        expect(got.fresh, at).toEqual(whole.fresh.slice(-got.fresh.length || Infinity));
        expect(got.fresh.length > most || got.fresh.length === whole.fresh.length, at).toBe(true);
        if (got.complete) expect(got.fresh, at).toEqual(whole.fresh);
        // The next Stop starts where a whole read says.
        const last = got.fresh.at(-1)?.turnRef;
        if (last !== undefined) {
          expect(resumeOffset(got.detailed, last), at).toBe(resumeOffset(all, last));
        }
        if (!whole.cursorFound) continue;
        // What was not read is described so that an import finds exactly that.
        const rest = whole.fresh.slice(0, whole.fresh.length - got.fresh.length);
        expect(got.unread === undefined, at).toBe(rest.length === 0);
        if (got.unread === undefined) continue;
        unread++;
        expect(got.unread.from, at).toBe(rest[0]?.at);
        expect(selectGap(all, { after: cursor, ...got.unread }), at).toEqual(rest);
      }
    }
    expect(unread).toBeGreaterThan(100);
  });

  it('transcript-file.out-of-time-it-takes-fewer-turns-and-describes-the-rest (CON-230)', () => {
    let few = 0;
    for (const seed of SEEDS) {
      const rnd = random(2000 + seed);
      const text = randomTranscript(rnd, 80);
      const file = tempFile(text);
      const all = readTranscript(file);
      for (const cursor of cursors(rnd, all)) {
        const whole = selectAfterCursor(all, cursor);
        // The search for the cursor sees the whole file at once here; its limit is tested below.
        const limits = { ...smallLimits(rnd, text.length), chunk: READ_LIMITS.chunk, ms: -1 };
        let got: ReturnType<typeof readNewest>;
        try {
          got = readNewest(file, { cursor, offset: 0, most: () => 300 }, limits);
        } catch (e) {
          expect(e).toBeInstanceOf(TranscriptTooSlowError);
          continue;
        }
        const at = `seed ${seed}, cursor ${cursor}, ${JSON.stringify(limits)}`;
        expect(got.cursorFound, at).toBe(whole.cursorFound);
        expect(got.fresh, at).toEqual(whole.fresh.slice(-got.fresh.length || Infinity));
        if (!whole.cursorFound) continue;
        const rest = whole.fresh.slice(0, whole.fresh.length - got.fresh.length);
        const gap = got.unread && selectGap(all, { after: cursor, ...got.unread });
        // With no time to look, turns may be said to be there when none is.
        expect(gap ?? [], at).toEqual(rest);
        if (rest.length > 0) few++;
      }
    }
    expect(few).toBeGreaterThan(100);
  });

  it('transcript-file.no-time-to-find-the-cursor-is-not-a-lost-cursor (CON-230)', () => {
    const file = tempFile(randomTranscript(random(1), 80));
    const limits = { ...READ_LIMITS, chunk: 64, window: 64, ms: -1 };
    const ask = (cursor: string) => () =>
      readNewest(file, { cursor, offset: 0, most: () => 20 }, limits);
    expect(ask('lost')).toThrow(TranscriptTooSlowError);
  });

  it('transcript-file.reads-from-the-offset-or-from-the-start-when-it-no-longer-fits (CON-230)', () => {
    const text = randomTranscript(random(3), 200);
    const file = tempFile(text);
    const all = readTranscript(file);
    const size = fs.statSync(file).size;
    const middle = all[Math.floor(all.length / 2)] as DetailedTurn;
    const next = all.slice(all.indexOf(middle)).find((d) => d.turn.role === 'assistant');
    const cursor = next?.rowUuids.at(-1) as string;
    const offset = resumeOffset(all, cursor) as number;
    const whole = selectAfterCursor(all, cursor);
    for (const window of [100, 5000, READ_LIMITS.window]) {
      const limits = { ...READ_LIMITS, window, ms: FOREVER };
      const ask = (offset: number) =>
        readNewest(file, { cursor, offset, most: () => FOREVER }, limits);
      const tail = ask(offset);
      expect(tail).toMatchObject({ ...whole, base: offset, complete: true });
      if (window === READ_LIMITS.window) expect(tail.bytes).toBe(size - offset);
      // Past the end, and past the cursor: the file was rewritten.
      for (const wrong of [size + 1, all.at(-1)?.offset as number]) {
        expect(ask(wrong)).toMatchObject({ ...whole, base: 0, complete: true });
      }
    }
  });
});
