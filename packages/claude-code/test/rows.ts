import { SESSION } from './helpers.js';

/**
 * The rows Claude Code 2.1.358 writes to a transcript, one a second, with the fields that tell who
 * a `user` row is from. Older versions write neither `promptSource` nor `origin`. The texts are
 * made up.
 */
export function rowsOf(cwd: string, session = SESSION) {
  let n = 0;
  const user = (uuid: string, content: unknown, fields: object = {}): string =>
    row('user', uuid, content, fields);
  const line = (type: string, uuid: string, fields: object): string =>
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type,
      ...fields,
      uuid,
      timestamp: new Date(Date.UTC(2026, 11, 1, 9, 0, n++)).toISOString(),
      sessionId: session,
      cwd,
    });
  const row = (type: string, uuid: string, content: unknown, fields: object = {}): string =>
    line(type, uuid, { ...fields, message: { role: type, content } });
  const meta = (uuid: string, text: string, fields: object = {}): string =>
    user(uuid, text, { isMeta: true, ...fields });
  return {
    meta,
    /** What the person typed. */
    typed: (uuid: string, text: string) =>
      user(uuid, text, { promptSource: 'typed', origin: { kind: 'human' } }),
    reply: (uuid: string, text: string) => row('assistant', uuid, [{ type: 'text', text }]),
    /** A message that reached Claude between two calls; `own` and `fields` change what it says. */
    queued: (uuid: string, prompt: string, own: object = {}, fields: object = {}) =>
      line('attachment', uuid, {
        attachment: { ...queuedByAPerson(prompt, `m-${uuid}`), ...own },
        rendered: [{ content: `A message came in while you worked:\n${prompt}\nGo on.` }],
        renderedRole: 'system',
        ...fields,
      }),
    /** A slash command: a person's when it starts a turn, without a sender when it is a setting. */
    command: (uuid: string, name: string, args: string, fields: object = COMMAND_BY_A_PERSON) =>
      user(
        uuid,
        `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n` +
          `<command-args>${args}</command-args>`,
        fields,
      ),
    /** What a command that only changes Claude Code itself prints. */
    output: (uuid: string, text: string) =>
      user(uuid, `<local-command-stdout>${text}</local-command-stdout>`),
    /** What a subagent reports to the session that started it. */
    report: (uuid: string, text: string) =>
      meta(uuid, text, {
        promptSource: 'system',
        origin: { kind: 'peer', from: 'worker-1', senderTaskId: 't1', name: 'worker', body: text },
      }),
    /** A background task that ended. */
    notification: (uuid: string, text: string) =>
      user(uuid, `<task-notification>\n${text}\n</task-notification>`, {
        promptSource: 'system',
        origin: { kind: 'task-notification', producer: 'agent' },
      }),
    /** The note that a conversation was summed up to make room. */
    summary: (uuid: string, text: string) => user(uuid, text, { isCompactSummary: true }),
    call: (uuid: string, name: string, input: object) =>
      row('assistant', uuid, [{ type: 'tool_use', id: `call-${uuid}`, name, input }]),
    /** A tool's result, for the call in row `of`; `fields` is what the row says beside the text. */
    result: (uuid: string, text: string, of = '', fields: object = {}) =>
      user(uuid, [{ type: 'tool_result', tool_use_id: `call-${of}`, content: text }], fields),
  };
}

const COMMAND_BY_A_PERSON = { promptSource: 'typed', origin: { kind: 'human' } };

/** What Claude Code 2.1.358 keeps of a message that a person typed while Claude worked. */
export const queuedByAPerson = (prompt: unknown, id: string): object => ({
  type: 'queued_command',
  prompt,
  source_uuid: id,
  delivery_id: `d-${id}`,
  commandMode: 'prompt',
  origin: { kind: 'human' },
  humanTurn: true,
  timestamp: '2026-12-01T09:00:00.000Z',
});

/** Who decided on a call, as the row of its result records it: here a person, at the prompt. */
export const BY_A_PERSON = { decision: 'accept', source: 'user_temporary' };

/** The row fields of an answered `AskUserQuestion` (its output in the Agent SDK's types). */
export const answered = (answers: Record<string, unknown>, more: object = {}): object => ({
  permissionDecision: BY_A_PERSON,
  toolUseResult: {
    questions: Object.keys(answers).map((question) => ({ question, header: 'Pick', options: [] })),
    answers,
    ...more,
  },
});

/** The transcript that holds `rows`. */
export const fileOf = (...rows: string[]): string => rows.map((r) => `${r}\n`).join('');
