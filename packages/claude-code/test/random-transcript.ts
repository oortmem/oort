import { SESSION } from './helpers.js';
import { answered, queuedByAPerson } from './rows.js';

/** A seeded generator (mulberry32): the same seed gives the same numbers. */
export function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What marks a subagent's report: a row that nobody typed and that the next reply answers. */
const REPORT = { isMeta: true, promptSource: 'system', origin: { kind: 'peer', from: 'worker-1' } };

/** What makes a queued message one that no person typed, or one that does not say so. */
const NOT_A_PERSON = [
  { isMeta: true, humanTurn: undefined, origin: { kind: 'peer', from: 'worker-1' } },
  { commandMode: 'task-notification', humanTurn: undefined, origin: { kind: 'task-notification' } },
  { origin: undefined },
  { humanTurn: undefined },
];

/** `n` rows of a made-up transcript with everything a real one can hold, broken rows included. */
export function randomTranscript(rnd: () => number, n: number, cwd = '/tmp/project'): string {
  const chance = (p: number): boolean => rnd() < p;
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const words = ['port', 'ørret', '🐟', '½', 'ルート', 'x', '\\', '"', '\n', '\ud83d', 'é'];
  const text = (max: number): string =>
    Array.from({ length: Math.floor(rnd() * max) }, () => pick(words)).join(' ');
  const uuids: string[] = [];
  let ms = Date.UTC(2026, 9, 1);
  const time = (): Record<string, unknown> => {
    ms += Math.floor(rnd() * 5000);
    if (chance(0.06)) return {};
    return { timestamp: chance(0.05) ? 'no time' : new Date(ms).toISOString() };
  };
  const result = (): object => ({
    type: 'tool_result',
    tool_use_id: 't',
    content: chance(0.1) ? 'r'.repeat(20_000) : [{ type: 'text', text: text(60) }],
  });
  const rows: string[] = [];
  const asked: string[] = [];
  /** The last message that was typed while Claude worked. */
  let queued: { text: string; id: string } | undefined;
  for (let i = 0; i < n; i++) {
    const role = chance(0.45) ? 'user' : 'assistant';
    // Now and then a uuid comes twice, as in a session that was resumed.
    const uuid =
      chance(0.02) && uuids.length > 0 ? pick(uuids) : `${role[0]}-${i}-${'0'.repeat(20)}`;
    let content: unknown;
    if (role === 'user') {
      const reminder = `<system-reminder>${text(9)}</system-reminder>`;
      content = pick<unknown>([
        text(12),
        text(12),
        [{ type: 'text', text: text(12) }],
        [result()],
        [result()],
        [result(), { type: 'text', text: chance(0.5) ? reminder : text(8) }],
        reminder,
        `<task-notification>${text(9)}</task-notification>`,
        `${reminder}${text(8)}`,
        `<command-name>/ship</command-name>\n<command-args>COMMAND-${i} ${text(5)}</command-args>`,
        '<local-command-stdout>done</local-command-stdout>',
      ]);
    } else {
      content = pick<unknown>([
        [{ type: 'text', text: text(20) }],
        [{ type: 'text', text: text(20) }],
        [{ type: 'tool_use', name: 'Bash', input: { command: text(40) } }],
        [{ type: 'tool_use', id: `ask-${i}`, name: 'AskUserQuestion', input: { questions: [] } }],
        [{ type: 'thinking', thinking: text(20) }],
      ]);
    }
    const report = role === 'user' && chance(0.15);
    if (report) content = text(12);
    // An answer to the last question, or now and then to an older one.
    const ask = chance(0.8) ? asked.at(-1) : asked.at(-2);
    const answer = role === 'user' && !report && ask !== undefined && chance(0.4);
    if (answer) content = [{ type: 'tool_result', tool_use_id: ask, content: text(9) }];
    if (JSON.stringify(content).includes('AskUserQuestion')) asked.push(`ask-${i}`);
    // Now and then the queued message comes back as a message of its own.
    const again = role === 'user' && !report && !answer && chance(0.15) ? queued : undefined;
    if (again !== undefined) content = again.text;
    const person = again !== undefined || (role === 'user' && !report && chance(0.5));
    const row = JSON.stringify({
      parentUuid: uuids.at(-1) ?? null,
      ...(chance(0.05) && { isSidechain: true }),
      ...(chance(0.05) && { isMeta: true }),
      ...(report && REPORT),
      ...(person && { promptSource: 'typed', origin: { kind: 'human' } }),
      ...(answer && answered({ [`Q${i}?`]: `ANSWER-${i}` })),
      type: role,
      uuid: again !== undefined && chance(0.5) ? again.id : uuid,
      ...time(),
      sessionId: SESSION,
      cwd,
      message: { role, content },
    });
    uuids.push(uuid);
    rows.push(chance(0.04) ? row.slice(0, Math.floor(rnd() * row.length)) : row);
    if (chance(0.15)) {
      const own = chance(0.6) ? undefined : pick(NOT_A_PERSON);
      const id = `m-${i}`;
      const said = `${own === undefined ? 'QUEUED' : 'NOBODY'}-${i} ${text(6)}`.trim();
      if (own === undefined) queued = { text: said, id };
      const line = JSON.stringify({
        parentUuid: uuids.at(-1) ?? null,
        ...(chance(0.05) && { isSidechain: true }),
        type: 'attachment',
        attachment: { ...queuedByAPerson(said, id), ...own },
        uuid: `q-${i}`,
        ...time(),
        sessionId: SESSION,
        cwd,
      });
      rows.push(chance(0.04) ? line.slice(0, Math.floor(rnd() * line.length)) : line);
      if (chance(0.1)) rows.push(line);
    }
    // Rows of other types, some of which quote a turn's uuid.
    if (chance(0.15)) {
      rows.push(JSON.stringify({ type: 'progress', of: pick(uuids), blob: text(200) }));
    }
    if (chance(0.03)) rows.push('');
  }
  const eol = chance(0.2) ? '\r\n' : '\n';
  const all = rows.join(eol) + eol;
  // The last row may still be being written.
  return chance(0.4) ? all.slice(0, all.length - Math.floor(rnd() * 200)) : all;
}
