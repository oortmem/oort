import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempHome } from '../test/helpers.js';
import { random, randomTranscript } from '../test/random-transcript.js';
import { fileOf, rowsOf } from '../test/rows.js';
import {
  parseTranscript,
  parseTranscriptDetailed,
  readMessageRow,
  resumeOffset,
  selectAfterCursor,
  selectGap,
  turnsToObservations,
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

const SEEDS = Array.from({ length: 50 }, (_, i) => i);
/** The random tests take under a second here, but the machine may run much else. */
const PATIENT = { timeout: 60_000 };

/** The cursors worth asking for: none, a lost one, and rows of turns from all over the file. */
function cursors(rnd: () => number, all: DetailedTurn[]): (string | null)[] {
  const uuids = all.filter((d) => d.turn.role === 'assistant').flatMap((d) => d.rowUuids);
  const some = Array.from({ length: 4 }, () => uuids[Math.floor(rnd() * uuids.length)]);
  return [null, 'lost', '', ...some.filter((u) => u !== undefined)];
}

/** Whether two of the turns have the id `last`: a gap that ends there can then be read too short. */
const twice = (turns: { turnRef?: string }[], last: string | undefined): boolean =>
  turns.filter((o) => o.turnRef === last).length > 1;

describe('readTranscript', () => {
  it(
    'transcript-file.reads-the-same-turns-in-chunks-as-from-the-whole-text (CON-230)',
    PATIENT,
    () => {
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
    },
  );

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

describe('what the user types while Claude works, read from a file (CON-237)', () => {
  const r = rowsOf('/tmp/project');
  const working = (i: number): string[] => [
    r.typed(`u${i}`, `Do step ${i}.`),
    r.call(`c${i}`, 'Bash', { command: `step ${i}` }),
    r.result(`t${i}`, 'x'.repeat(300), `c${i}`),
    r.queued(`q${i}`, `Step ${i} on port ${i}.`),
    r.reply(`a${i}`, `Step ${i} is done.`),
  ];
  const text = fileOf(...Array.from({ length: 30 }, (_, i) => working(i)).flat());
  const heard = (i: number): string => `Do step ${i}.\nStep ${i} on port ${i}.`;

  it('transcript-file.a-queued-message-is-read-by-an-import-and-by-a-stop', () => {
    const file = tempFile(text);
    const all = turnsToObservations(readTranscript(file).map((d) => d.turn));
    expect(all.map((o) => o.userText)).toEqual(Array.from({ length: 30 }, (_, i) => heard(i)));
    for (const [chunk, window] of [
      [READ_LIMITS.chunk, READ_LIMITS.window],
      [100, 2500],
    ] as const) {
      const got = readNewest(
        file,
        { cursor: 'a20', offset: 0, most: () => 3 },
        { ...READ_LIMITS, chunk, window, ms: FOREVER },
      );
      expect(got.fresh.slice(-3).map((o) => o.userText)).toEqual([heard(27), heard(28), heard(29)]);
    }
  });

  it('transcript-file.a-message-that-still-waits-is-read-again-with-its-reply', () => {
    const start = [r.typed('u1', 'Start the server.'), r.reply('a1', 'It runs.')];
    const waits = r.queued('q1', 'Use port 4471.');
    const read = (offset: number, ...rows: string[]) => {
      const got = readNewest(tempFile(fileOf(...rows)), { cursor: 'a1', offset, most: () => 9 });
      return got.fresh.map((o) => [o.userText, o.assistantText, o.turnRef]);
    };
    expect(read(0, ...start, waits)).toEqual([]);
    expect(read(0, ...start, waits, r.typed('u2', 'Thanks.'), r.reply('a2', 'Done.'))).toEqual([
      ['Use port 4471.\nThanks.', 'Done.', 'a2'],
    ]);
    // The next read starts at the message that waited, not at the prompt after it.
    const text = fileOf(...start, waits, r.typed('u2', 'Thanks.'), r.reply('a2', 'Done.'));
    const at = Buffer.byteLength(fileOf(...start));
    expect(resumeOffset(parseTranscriptDetailed(text), 'a2')).toBe(at);
    expect(read(at, ...start, waits, r.typed('u2', 'Thanks.'), r.reply('a2', 'Done.'))).toEqual([
      ['Use port 4471.\nThanks.', 'Done.', 'a2'],
    ]);
  });

  it('transcript-file.every-queued-message-that-claude-got-to-counts-once', PATIENT, () => {
    let seen = 0;
    for (const seed of Array.from({ length: 200 }, (_, i) => 5000 + i)) {
      const lines = randomTranscript(random(seed), 60).split(/\r?\n/);
      const all = turnsToObservations(parseTranscript(lines.join('\n'))).map((o) => o.userText);
      expect(all.join('\n'), `seed ${seed}`).not.toContain('NOBODY');
      const lastReply = lines.findLastIndex((l) => readMessageRow(l, 0)?.role === 'assistant');
      const order: number[] = [];
      for (const [i, line] of lines.entries()) {
        let row: { type?: string; uuid?: string; isSidechain?: boolean; attachment?: object };
        try {
          row = JSON.parse(line) as typeof row;
        } catch {
          continue;
        }
        const own = row.attachment as { prompt?: string } | undefined;
        if (row.type !== 'attachment' || !own?.prompt?.startsWith('QUEUED') || row.isSidechain)
          continue;
        const mark = `${own.prompt.split(/\s/)[0] ?? ''}`;
        const at = all.flatMap((t, k) => (new RegExp(`${mark}(?!\\d)`).test(t) ? [k] : []));
        const comesBack = lines.some((l) => l.includes(mark) && /"type":"user"/.test(l));
        if (comesBack) continue;
        expect(at.length, `seed ${seed}, ${mark}`).toBe(i < lastReply ? 1 : 0);
        const times = all.join('\n').match(new RegExp(`${mark}(?!\\d)`, 'g'))?.length ?? 0;
        expect(times, `seed ${seed}, ${mark}`).toBe(at.length);
        if (at[0] !== undefined) order.push(at[0]);
        seen += at.length;
      }
      expect(order, `seed ${seed}`).toEqual(order.toSorted((a, b) => a - b));
    }
    expect(seen).toBeGreaterThan(300);
  });

  it('transcript-file.a-stop-after-a-turn-reads-what-a-whole-read-gives-for-it', PATIENT, () => {
    let turns = 0;
    for (const seed of Array.from({ length: 200 }, (_, i) => 7000 + i)) {
      // Messages that come back with the same text, but none with the id of the queued one.
      const text = randomTranscript(random(seed), 60).replaceAll('"uuid":"m-', '"uuid":"n-');
      const bytes = Buffer.from(text);
      const texts = (d: DetailedTurn[]) =>
        turnsToObservations(d.map((x) => x.turn)).map((o) => [
          o.turnRef,
          o.userText,
          o.assistantText,
        ]);
      const all = parseTranscriptDetailed(text);
      const whole = texts(all);
      let before = '';
      for (const next of all) {
        // A message that Claude did not get to is in the file at the Stop, as its last row.
        if (next.turn.uuid.startsWith('q-')) continue;
        const ends = before === 'assistant' && next.turn.role === 'user';
        before = next.turn.role;
        if (!ends) continue;
        const then = texts(parseTranscriptDetailed(bytes.toString('utf8', 0, next.offset)));
        expect(then, `seed ${seed}, before ${next.turn.uuid}`).toEqual(whole.slice(0, then.length));
        turns++;
      }
    }
    expect(turns).toBeGreaterThan(1000);
  });

  it('transcript-file.no-turn-moves-because-of-a-queued-message', PATIENT, () => {
    for (const seed of SEEDS) {
      const text = randomTranscript(random(6000 + seed), 80);
      const without = text
        .split('\n')
        .filter((l) => !l.includes('"queued_command"'))
        .join('\n');
      const replies = (t: string) =>
        parseTranscriptDetailed(t)
          .filter((d) => d.turn.role === 'assistant')
          .map((d) => [d.rowUuids, d.turn.text, d.turn.toolSummaries, d.turn.timestamp]);
      expect(replies(text), `seed ${seed}`).toEqual(replies(without));
    }
  });
});

describe('readNewest', () => {
  it('transcript-file.a-window-can-start-at-a-report (CON-236)', () => {
    const r = rowsOf('/tmp/project');
    const text = fileOf(
      r.typed('u0', 'Run the whole plan.'),
      r.reply('a0', 'Started.'),
      ...Array.from({ length: 40 }, (_, i) => [
        r.report(`p${i + 1}`, 'done'),
        r.reply(`a${i + 1}`, `Report ${i + 1} is in.`),
      ]).flat(),
    );
    const got = readNewest(
      tempFile(text),
      { cursor: 'a30', offset: 0, most: () => 2 },
      { ...READ_LIMITS, chunk: 512, window: 2000, ms: FOREVER },
    );
    expect(got.fresh.slice(-2).map((o) => [o.userText, o.assistantText])).toEqual([
      ['', 'Report 39 is in.'],
      ['', 'Report 40 is in.'],
    ]);
    // It did not go back to the prompt, 40 reports ago.
    expect(got.base).toBe(0);
    expect(got.detailed[0]?.turn).toMatchObject({ role: 'user', text: '' });
    expect(got.detailed.length).toBeLessThan(20);
  });

  it('transcript-file.the-newest-turns-are-those-of-a-whole-read (CON-230)', PATIENT, () => {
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
        if (twice(rest, got.unread.last)) continue;
        expect(selectGap(all, { after: cursor, ...got.unread }), at).toEqual(rest);
      }
    }
    expect(unread).toBeGreaterThan(50);
  });

  it(
    'transcript-file.out-of-time-it-takes-fewer-turns-and-describes-the-rest (CON-230)',
    PATIENT,
    () => {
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
          if (twice(rest, got.unread?.last)) continue;
          const gap = got.unread && selectGap(all, { after: cursor, ...got.unread });
          // With no time to look, turns may be said to be there when none is.
          expect(gap ?? [], at).toEqual(rest);
          if (rest.length > 0) few++;
        }
      }
      expect(few).toBeGreaterThan(50);
    },
  );

  it('transcript-file.no-time-to-find-the-cursor-is-not-a-lost-cursor (CON-230)', () => {
    const file = tempFile(randomTranscript(random(1), 80));
    const limits = { ...READ_LIMITS, chunk: 64, window: 64, ms: -1 };
    const ask = (cursor: string) => () =>
      readNewest(file, { cursor, offset: 0, most: () => 20 }, limits);
    expect(ask('lost')).toThrow(TranscriptTooSlowError);
  });

  const timestamp = '2026-10-01T10:00:00.000Z';
  const row = (role: string, uuid: string, content: unknown): string =>
    JSON.stringify({ parentUuid: null, type: role, uuid, timestamp, message: { role, content } });
  const CURSOR = `a1-${'0'.repeat(30)}`;
  const START = [row('user', 'u1', 'Which port?'), row('assistant', CURSOR, '4471.')];
  const END = [row('user', 'u2', 'Thanks.'), row('assistant', 'a2', 'You are welcome.')];

  it('transcript-file.rows-that-only-name-the-cursor-are-not-parsed (CON-230)', () => {
    const names = Array.from({ length: 2000 }, (_, i) =>
      i % 2 === 0
        ? JSON.stringify({ type: 'progress', parentUuid: CURSOR, i })
        : row('user', `r${i}`, [{ type: 'tool_result', content: `{"uuid":"${CURSOR}"}` }]),
    );
    const file = tempFile([...START, ...names, ...END].join('\n') + '\n');
    const size = fs.statSync(file).size;
    const limits = { ...READ_LIMITS, window: size - 100, ms: FOREVER };
    const got = readNewest(file, { cursor: CURSOR, offset: 0, most: () => 20 }, limits);
    expect(got.fresh.map((o) => o.turnRef)).toEqual(['a2']);
    // Once for the search and once for the turns; parsing each hit would read 64 KB twice for it.
    expect(got.bytes).toBeLessThan(size * 2 + 10 * 65_536);
  });

  it('transcript-file.the-search-looks-at-the-time-for-every-row-it-parses (CON-230)', () => {
    // A row of another type whose own uuid this is, nested: only parsing tells.
    const nested = JSON.stringify({ type: 'progress', of: { type: 'user', uuid: CURSOR } });
    const turn = [row('user', 'u9', 'Why?'), row('assistant', 'a9', 'It is the default.')];
    const ask = (rows: string[]) => () =>
      readNewest(
        tempFile([...START, ...rows, ...turn, ...END].join('\n')),
        { cursor: CURSOR, offset: 0, most: () => 20 },
        { ...READ_LIMITS, window: 300, ms: -1 },
      );
    expect(ask([])).not.toThrow();
    expect(ask(Array.from({ length: 50 }, () => nested))).toThrow(TranscriptTooSlowError);
  });

  it('transcript-file.a-stop-leaves-out-a-row-of-over-32-mb-and-an-import-reads-it (CON-230)', () => {
    const long = row('user', 'r1', [
      { type: 'tool_result', content: `${CURSOR} ${'x'.repeat(33 * 1024 * 1024)}` },
    ]);
    const turn = [
      row('user', 'u3', 'Read the log.'),
      row('assistant', 'a3', [{ type: 'tool_use', name: 'Read', input: {} }]),
      long,
      row('assistant', 'a4', 'It is about foxes.'),
    ];
    const file = tempFile([...START, ...turn, ...END].join('\n') + '\n');
    const got = readNewest(file, { cursor: CURSOR, offset: 0, most: () => 20 });
    const all = selectAfterCursor(readTranscript(file), CURSOR);
    fs.rmSync(file);
    expect(got.fresh.map((o) => o.turnRef)).toEqual(['a4', 'a2']);
    expect(all.fresh.map((o) => o.turnRef)).toEqual(['a4', 'a2']);
    expect(got.fresh[0]?.toolSummaries).toEqual(['Read({})']);
    expect(all.fresh[0]?.toolSummaries).toEqual(['Read({})', expect.stringContaining(CURSOR)]);
  });

  it('transcript-file.a-row-far-over-the-limit-is-not-read-to-be-left-out (CON-230)', () => {
    const long = row('user', 'r1', [{ type: 'tool_result', content: 'x'.repeat(4_000_000) }]);
    const file = tempFile([...START, long, ...END].join('\n') + '\n');
    const limits = { ...READ_LIMITS, chunk: 1000, window: 1000, row: 1000, ms: FOREVER };
    const got = readNewest(file, { cursor: CURSOR, offset: 0, most: () => 20 }, limits);
    expect(got).toMatchObject({ complete: true, fresh: [{ turnRef: 'a2' }] });
    // Once to search it, once to find where it starts.
    expect(got.bytes).toBeLessThan(4_000_000 * 2.5);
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
