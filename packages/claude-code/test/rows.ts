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
  const row = (type: string, uuid: string, content: unknown, fields: object = {}): string =>
    JSON.stringify({
      parentUuid: null,
      isSidechain: false,
      type,
      ...fields,
      uuid,
      timestamp: new Date(Date.UTC(2026, 11, 1, 9, 0, n++)).toISOString(),
      sessionId: session,
      cwd,
      message: { role: type, content },
    });
  const meta = (uuid: string, text: string, fields: object = {}): string =>
    user(uuid, text, { isMeta: true, ...fields });
  return {
    meta,
    /** What the person typed. */
    typed: (uuid: string, text: string) =>
      user(uuid, text, { promptSource: 'typed', origin: { kind: 'human' } }),
    reply: (uuid: string, text: string) => row('assistant', uuid, [{ type: 'text', text }]),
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
