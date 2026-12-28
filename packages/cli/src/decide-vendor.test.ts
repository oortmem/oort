import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tmpdir } from '../test/helpers.js';
import { wire } from './wire.js';

/** A home, a repository, and wiring with no key anywhere but `keys` (CON-216). */
function place(config: { home?: unknown; project?: unknown } = {}) {
  const root = tmpdir('oort-decide-');
  const home = path.join(root, 'oort-home');
  const cwd = path.join(root, 'project');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(cwd);
  if (config.home !== undefined)
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(config.home));
  if (config.project !== undefined)
    fs.writeFileSync(path.join(cwd, 'oort.config.json'), JSON.stringify(config.project));
  const wired = (env: Record<string, string> = {}) =>
    wire(cwd, {
      env: { HOME: root, OORT_HOME: home, OORT_NO_KEYCHAIN: '1', ...env },
      keychain: async () => undefined,
    });
  return { root, home, cwd, wired };
}

describe('the decision vendor', () => {
  it('wire.a-repository-that-names-a-decision-vendor-is-ignored-and-told-so', async () => {
    for (const [theirs, codes] of [
      ['drex', ['decide-ignored']],
      ['jev', []],
    ] as const) {
      const p = place({ project: { decide: { provider: theirs } } });
      const w = await p.wired();
      try {
        expect(w.warnings.map((x) => x.code)).toEqual(codes);
        expect(w.config.sources['decide']).toBe('default');
      } finally {
        await w.close();
      }
    }
  });
});
