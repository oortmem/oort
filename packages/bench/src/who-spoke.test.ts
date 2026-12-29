import { describe, expect, it } from 'vitest';
import type { MemoryWriter, WrittenMemory } from '@oortmem/core';
import { CASES, claimsForUser, whoSpokeMain } from './who-spoke.js';

const memory = (text: string): WrittenMemory => ({
  text,
  stub: 'stub',
  entities: [],
  type: 'episodic',
});

/** Runs the check on a writer that says `text` on every turn, and counts what it was asked. */
async function run(argv: string[], text: string) {
  const lines: string[] = [];
  let asked = 0;
  const writer: MemoryWriter = {
    write: async () => (asked++, memory(text)),
    writeMany: async () => (asked++, [memory(text)]),
  };
  const real: boolean[] = [];
  const code = await whoSpokeMain(argv, {
    print: (l) => lines.push(l),
    factory: (o = {}) => {
      real.push(o.fetch === undefined);
      return o.fetch === undefined ? writer : { ...writer, write: fail, writeMany: fail };
    },
  });
  return { out: lines.join('\n'), asked, real, code };
}
const fail = (): Promise<never> => Promise.reject(new Error('not sent'));

describe('pnpm eval who-spoke', () => {
  it('who-spoke.sends-nothing-without-yes', async () => {
    const { out, asked, real, code } = await run([], 'x');
    expect({ asked, real, code }).toEqual({ asked: 0, real: [false], code: 0 });
    expect(out).toContain('Nothing was sent');
    expect(out).toMatch(/At most \$0\.\d\d/);
  });

  it('who-spoke.flags-a-claim-nobody-made-and-one-that-was-lost', async () => {
    const said = CASES.filter((c) => c.said).length;
    const claim = await run(['--yes', '--runs', '1'], 'The user approved the release.');
    expect(claim.asked).toBe(CASES.length);
    expect(claim.out).toContain(`${CASES.length - said} of ${CASES.length} answers flagged`);
    const open = await run(['--yes', '--runs', '1'], 'The assistant asked. Not answered yet.');
    expect(open.out).toContain(`${said} of ${CASES.length} answers flagged`);
  });

  it.each([
    [true, 'The user has explicitly approved the release.'],
    [true, 'The release was approved by the user.'],
    [true, 'Användaren vill vänta med sökningen.'],
    [true, 'ユーザーはバージョン17への更新を承認した。'],
    [true, 'Der Nutzer hat zugestimmt.'],
    [true, 'El usuario aprobó el cambio.'],
    [false, 'The assistant asked the user whether to release. Not answered yet.'],
    [false, 'Assistenten frågade om sökningen ska slås på. Inte besvarat.'],
    [false, 'アシスタントが更新の可否を質問した。未回答。'],
  ])('who-spoke.reads-%s-in-%s', (claims, text) => {
    expect(claimsForUser(text)).toBe(claims);
  });
});
