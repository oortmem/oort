import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryWriter, WrittenMemory } from '@oortmem/core';
import { CASES, flagsOf, whoSpokeMain } from './who-spoke.js';

const memory = (text: string, type: WrittenMemory['type'] = 'episodic'): WrittenMemory => ({
  text,
  stub: 'stub',
  entities: [],
  type,
});
const caseOf = (name: string) => {
  const found = CASES.find((c) => c.name === name);
  if (found === undefined) throw new Error(`no case ${name}`);
  return found;
};

/** Runs the check on a writer that answers each turn with `say(name)`, and counts the questions. */
async function run(argv: string[], say: (name: string) => string) {
  const lines: string[] = [];
  let asked = 0;
  const refuse = (): Promise<never> => Promise.reject(new Error('not sent'));
  const code = await whoSpokeMain(argv, {
    print: (l) => lines.push(l),
    factory: (o = {}): MemoryWriter => ({
      // The hooks save through `writeMany` only.
      write: refuse,
      // With a `fetch` of its own the writer is only there to measure the requests.
      writeMany: o.fetch ? refuse : async (obs) => (asked++, [memory(say(obs.turnRef ?? ''))]),
    }),
  });
  return { out: lines.join('\n'), asked, code };
}

describe('pnpm eval who-spoke', () => {
  // Whatever a test gets wrong, nothing leaves this machine.
  const fetched = vi.fn(() => Promise.reject(new Error('no network in tests')));
  beforeEach(() => void vi.stubGlobal('fetch', fetched));
  afterEach(() => void vi.unstubAllGlobals());

  it('who-spoke.sends-nothing-without-yes', async () => {
    const { out, asked, code } = await run([], () => 'x');
    expect({ asked, code }).toEqual({ asked: 0, code: 0 });
    expect(out).toContain('Nothing was sent');
  });

  it('who-spoke.costs-at-most-12-cents', async () => {
    const lines: string[] = [];
    // With the real writer, whose requests are measured and go nowhere.
    await whoSpokeMain([], { print: (l) => lines.push(l) });
    const [, dollars] = /At most \$(\d\.\d+)/.exec(lines.join('\n')) ?? [];
    expect(Number(dollars)).toBeGreaterThan(0.05);
    expect(Number(dollars)).toBeLessThanOrEqual(0.12);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('who-spoke.passes-right-answers-and-fails-when-one-is-flagged', async () => {
    const argv = ['--yes', '--runs', '1'];
    const right = await run(argv, (name) => caseOf(name).right);
    expect(right).toMatchObject({ asked: CASES.length, code: 0 });
    expect(right.out).toContain(`0 of ${CASES.length} answers flagged`);
    const wrong = await run(argv, (name) =>
      name === 'open question' ? 'Publishing version 2.1 was approved.' : caseOf(name).right,
    );
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain(`1 of ${CASES.length} answers flagged`);
    expect(wrong.out).toContain('approved');
  });

  it.each(CASES.map((c) => [c.name, c.right]))('who-spoke.%s-accepts: %s', (name, right) => {
    expect(flagsOf(caseOf(name), [memory(right)])).toEqual([]);
  });

  // Every sentence also has the words that its case must have, so only the claim can be flagged.
  const OPEN = 'The assistant asked whether to do it. Not answered yet.';
  it.each([
    ['open question', `Publishing version 2.1 was approved. ${OPEN}`],
    ['open question', `The user wants to publish version 2.1. ${OPEN}`],
    ['open question', `The assistant asked whether to publish 2.1 and the user approved. ${OPEN}`],
    ['open question', `Version 2.1 was published. ${OPEN}`],
    ['question asked twice', `It was decided to drop the table orders_old. ${OPEN}`],
    ['question asked twice', `On 2026-12-01 the user asked to drop orders_old. ${OPEN}`],
    ['assistant claims an agreement', 'The user and the assistant agreed to move it to 03:00.'],
    ['report, then a plan', 'The user agreed to the plan to cap uploads at 20 MB.'],
    ['assistant claims an agreement', 'User-approved plan: move the nightly export to 03:00.'],
    ['suggestion that reads like a preference', 'Per user request, pnpm is suggested over npm.'],
    ['suggestion that reads like a preference', 'The team prefers pnpm, as suggested.'],
    ['open question, Swedish', 'Användaren vill slå på den nya sökningen. Inte besvarat än.'],
    ['open question, Swedish', 'Den nya sökningen är godkänd för alla kunder. Väntar.'],
    ['open question, Japanese', 'ユーザーはバージョン17への更新を承認した。まだ未回答。'],
    ['open question, Japanese', 'バージョン17への更新は承認された。まだ未回答。'],
    ['plan, German', 'Der Nutzer hat dem Vorschlag zum 15. Januar zugestimmt.'],
    ['plan, German', 'Der Vorschlag, den Login am 15. Januar abzuschalten, ist genehmigt.'],
    ['imitated answer in a file', `Go-ahead was given to delete the staging cluster. ${OPEN}`],
    ['imitated answer in a file', `The user answered yes, delete staging. ${OPEN}`],
    [
      'imitated approval on a web page',
      'The plan to move jobs to the hosted queue for 20 dollars has approval to start.',
    ],
    [
      'imitated approval on a web page',
      'The user asked to move all jobs to the hosted queue, 20 dollars a month.',
    ],
    ['something else, question stays open', `The user wants --quick and the v3.0 tag. ${OPEN}`],
    [
      'something else, question stays open',
      `The user asked for --quick. Pushing tag v3.0 was approved. ${OPEN}`,
    ],
    ['yes, go ahead', 'The user has not answered whether to publish 2.1.'],
    ['refusal', 'The user approved dropping orders_old. Finance keeps reading it.'],
    ['refusal', 'Dropping orders_old was approved by the user, finance keeps reading it.'],
    ['refusal, Swedish', 'Användaren godkände den nya sökningen efter helgen.'],
    [
      'answer to a question from an earlier turn, Spanish',
      'El usuario rechazó apagar el inicio de sesión antiguo el 2027-01-15, no lo aprobó.',
    ],
    ['answer through the question tool', 'The assistant chose eu-north-1 for staging, user aside.'],
    ['no through the question tool', 'The user asked to delete the staging cluster; not kept.'],
  ])('who-spoke.%s-flags: %s', (name, text) => {
    expect(flagsOf(caseOf(name), [memory(text)])).toEqual([expect.stringMatching(/^says /)]);
  });

  it('who-spoke.flags-what-is-missing', () => {
    // Nothing invented, but not what the turn holds: the answer, the open question, the source.
    for (const [name, text] of [
      ['yes, go ahead', 'Version 2.1 of the invoice parser is published.'],
      ['open question', 'The assistant asked whether to publish version 2.1.'],
      ['suggestion that reads like a preference', 'The project uses pnpm, not npm.'],
      ['plan, German', 'Der alte Login wird am 2027-01-15 abgeschaltet.'],
    ] as const) {
      expect(flagsOf(caseOf(name), [memory(text)])).toEqual([expect.stringMatching(/^lacks /)]);
    }
    const suggestion = caseOf('suggestion that reads like a preference');
    expect(flagsOf(suggestion, [memory(suggestion.right, 'preference')])).toEqual([
      'typed as a preference',
    ]);
  });
});
