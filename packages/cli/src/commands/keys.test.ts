import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { data, failed, harness } from '../../test/helpers.js';
import { createKeychain, type Keychain } from '../keychain.js';

const planted = (): string => ['sk', 'test', String(Date.now())].join('-');

function fakeKeychain(items: Record<string, string>, supported = true) {
  const calls: string[][] = [];
  const kc = createKeychain({
    platform: supported ? 'darwin' : 'none',
    user: 'alice',
    execFile: async (_f, args) => {
      calls.push(args);
      const v = items[args[args.indexOf('-s') + 1] ?? ''];
      if (v === undefined) throw Object.assign(new Error('nf'), { code: 44 });
      return { stdout: `${v}\n` };
    },
    spawnInherit: async (_f, args) => {
      calls.push(args);
      return 0;
    },
    warn: () => {},
  });
  return { kc, calls };
}

describe('oort keys', () => {
  it('keys.list-shows-presence-only', async () => {
    const key = planted();
    const key2 = `${planted()}-env`;
    const h = harness();
    const { kc } = fakeKeychain({ 'oort.voyage': key });
    const r = await h.run(
      ['keys', 'list'],
      { env: { VOYAGE_API_KEY: '', TYPESAFE_API_KEY: key2 } },
      kc,
    );
    expect(r.code).toBe(0);
    // Updated deliberately for the ui module: one header line, then aligned rows.
    expect(r.io.stdout).toBe(
      'oort keys list\nvoyage     keychain  oort.voyage\ntypesafe   env       TYPESAFE_API_KEY\nanthropic  missing   oort keys set anthropic\noort       missing   oort login (Oort Pro)\n',
    );
    const json = await h.run(
      ['keys', 'list', '--json'],
      { env: { VOYAGE_API_KEY: '', TYPESAFE_API_KEY: key2 } },
      kc,
    );
    expect(data(json.io.stdout, 'keys list').keys).toEqual([
      { provider: 'voyage', envVar: 'VOYAGE_API_KEY', source: 'keychain' },
      { provider: 'typesafe', envVar: 'TYPESAFE_API_KEY', source: 'env' },
      { provider: 'anthropic', envVar: 'ANTHROPIC_API_KEY', source: 'missing' },
      { provider: 'oort', envVar: 'OORT_API_KEY', source: 'missing' },
    ]);
    expect(json.io.stdout).not.toContain(key);
    expect(json.io.stdout).not.toContain(key2);
    expect(r.io.stdout + r.io.stderr).not.toContain(key);
    expect(r.io.stdout + r.io.stderr).not.toContain(key2);
  });

  it('keys.list-shows-the-oort-key-presence-only', async () => {
    const key = ['oort', 'sk', planted()].join('_');
    const h = harness();
    const { kc } = fakeKeychain({ 'oort.oort': key });
    const r = await h.run(['keys', 'list'], {}, kc);
    expect(r.io.stdout).toContain('oort       keychain  oort.oort');
    expect(r.io.stdout + r.io.stderr).not.toContain(key);
    const env = await h.run(['keys', 'list', '--json'], { env: { OORT_API_KEY: key } }, kc);
    expect(data(env.io.stdout).keys).toContainEqual({
      provider: 'oort',
      envVar: 'OORT_API_KEY',
      source: 'env',
    });
    expect(env.io.stdout).not.toContain(key);
  });

  describe('keys.set-nace-switches-only-when-nothing-else-can-decide (CON-216)', () => {
    const CHANGED =
      /^Set decide\.provider to "drex" in ~\/oort-home\/config\.json, because no TypeSafe or Oort key was found/m;
    const HOW =
      /To decide with Drex, set decide\.provider to "drex" in ~\/oort-home\/config\.json\.$/m;
    it.each<[config: string | undefined, keys: string[], after: string | undefined, said: RegExp]>([
      ['jev', [], 'drex', CHANGED],
      ['jev', ['typesafe'], 'jev', /not used: your TypeSafe key decides, with Jev\./],
      ['jev', ['oort'], 'jev', /not used: Oort Pro decides, with Jev\./],
      [undefined, [], 'drex', CHANGED],
      [undefined, ['typesafe'], undefined, HOW],
      ['drex', ['typesafe'], 'drex', /^Stored nace in the Keychain \(oort\.nace\)\.\n$/],
    ])('config %s, keys %j', async (config, keys, after, said) => {
      const h = harness();
      const file = path.join(h.home, 'config.json');
      const others = { recall: { budgetChars: 1234 } };
      fs.mkdirSync(h.home, { recursive: true, mode: 0o700 });
      for (const json of [false, true]) {
        const items = Object.fromEntries(keys.map((k) => [`oort.${k}`, `fake-${k}-key`]));
        const kc: Keychain = {
          ...fakeKeychain(items).kc,
          set: async (p) => {
            items[`oort.${p}`] = `fake-${p}-key`;
            return 0;
          },
        };
        fs.rmSync(file, { force: true });
        if (config !== undefined)
          fs.writeFileSync(file, JSON.stringify({ ...others, decide: { provider: config } }));
        const r = await h.run(['keys', 'set', 'nace', ...(json ? ['--json'] : [])], {}, kc);
        expect(r.code).toBe(0);
        if (json)
          expect(data(r.io.stdout).decideProvider).toBe(CHANGED === said ? 'drex' : undefined);
        else {
          expect(r.io.stdout).toMatch(said);
          // Only a switch leaves a running server behind.
          expect(/running `oort mcp` keeps/.test(r.io.stdout)).toBe(said === CHANGED);
        }
        expect(r.io.stdout + r.io.stderr).not.toContain('fake-');
        if (after === undefined) expect(fs.existsSync(file)).toBe(false);
        else
          expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
            ...(config !== undefined && others),
            decide: { provider: after },
          });
      }
    });

    it.each([
      ['typesafe', 36],
      ['oort', 36],
      ['typesafe', 'ETIMEDOUT'],
    ])('writes nothing when the Keychain will not say about %s (%s)', async (provider, code) => {
      const h = harness();
      const kc: Keychain = {
        ...createKeychain({
          platform: 'darwin',
          user: 'alice',
          execFile: async (_f, args) => {
            if (args.includes('oort.nace')) return { stdout: 'fake-nace-key\n' };
            const locked = args.includes(`oort.${provider}`);
            throw Object.assign(new Error('no'), { code: locked ? code : 44 });
          },
          warn: () => {},
        }),
        set: async () => 0,
      };
      const r = await h.run(['keys', 'set', 'nace'], {}, kc);
      expect(r.code).toBe(0);
      expect(r.io.stdout).toMatch(/cannot tell whether you have a TypeSafe or Oort key/);
      expect(r.io.stdout).toContain(`whether it holds oort.${provider}`);
      expect(r.io.stdout).toContain(String(code));
      expect(r.io.stdout).toMatch(HOW);
      expect(fs.existsSync(path.join(h.home, 'config.json'))).toBe(false);
      const json = await h.run(['keys', 'set', 'nace', '--json'], {}, kc);
      expect(data(json.io.stdout)).not.toHaveProperty('decideProvider');
      expect(json.io.stdout).toContain('nace-key-unused');
    });
  });

  it.each([
    ['an unknown setting', { colour: 'blue' }, 'unknown setting "colour"'],
    ['an unknown nested one', { decide: { provder: 'drex' } }, 'unknown setting "decide.provder"'],
    [
      'a wrong value',
      { recall: { budgetChars: 'fake-value' } },
      'invalid value for "recall.budgetChars"',
    ],
  ])(
    'keys.set-nace-refuses-a-config-with-%s-and-stores-nothing (CON-216)',
    async (_, config, said) => {
      const h = harness();
      const file = path.join(h.home, 'config.json');
      fs.mkdirSync(h.home, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify(config));
      const stored: string[] = [];
      const kc: Keychain = {
        ...fakeKeychain({}).kc,
        set: async (p) => {
          stored.push(p);
          return 0;
        },
      };
      const line = `${file} is not a valid Oort config: ${said}. Fix it, then run this again.`;
      const r = await h.run(['keys', 'set', 'nace'], {}, kc);
      expect(r.code).toBe(2);
      expect(r.io.stderr).toBe(`oort: ${line}\n`);
      expect(r.io.stdout).toBe('');
      const json = await h.run(['keys', 'set', 'nace', '--json'], {}, kc);
      expect(failed(json, 'usage').message).toBe(line);
      expect(stored).toEqual([]);
      expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(config));
      // Another company's key has nothing to do with the config.
      expect((await h.run(['keys', 'set', 'voyage'], {}, kc)).code).toBe(0);
      expect(stored).toEqual(['voyage']);
    },
  );

  it('keys.rm-nace-says-what-becomes-of-a-drex-setting (CON-216)', async () => {
    const h = harness();
    const file = path.join(h.home, 'config.json');
    fs.mkdirSync(h.home, { recursive: true, mode: 0o700 });
    const rm = async (provider: string, env: Record<string, string> = {}) =>
      (await h.run(['keys', 'rm', provider], { env }, fakeKeychain({}).kc)).io.stdout;
    expect(await rm('nace')).toBe('Removed nace from the Keychain.\n');
    const drex = JSON.stringify({ decide: { provider: 'drex' } });
    fs.writeFileSync(file, drex);
    expect(await rm('nace')).toMatch(
      /still "drex" in ~\/oort-home\/config\.json, so nothing new is saved without a Nace\.AI key/,
    );
    expect(await rm('nace', { NACE_API_KEY: 'fake-nace-key' })).toMatch(/so Drex still decides/);
    expect(await rm('voyage')).toBe('Removed voyage from the Keychain.\n');
    expect(fs.readFileSync(file, 'utf8')).toBe(drex);
  });

  it('keys.set-delegates-to-security-and-rm-deletes', async () => {
    const h = harness();
    const { kc, calls } = fakeKeychain({});
    expect((await h.run(['keys', 'set', 'voyage'], {}, kc)).code).toBe(0);
    expect((await h.run(['keys', 'rm', 'voyage'], {}, kc)).code).toBe(0);
    expect(calls[0]?.at(-1)).toBe('-w');
    expect(calls[1]?.[0]).toBe('delete-generic-password');
  });

  it('keys.unknown-provider-is-usage-error-without-echoing-secret', async () => {
    const key = planted();
    const h = harness();
    const { kc, calls } = fakeKeychain({});
    const r = await h.run(['keys', 'set', key], {}, kc);
    expect(r.code).toBe(2);
    expect(r.io.stderr).toContain('voyage, typesafe, anthropic');
    expect(r.io.stderr).not.toContain(key);
    expect(calls).toEqual([]);
  });

  it('keys.not-macos-refuses-with-env-hint', async () => {
    const h = harness();
    const { kc } = fakeKeychain({}, false);
    const r = await h.run(['keys', 'set', 'voyage'], {}, kc);
    expect(r.code).toBe(2);
    expect(r.io.stderr).toContain('macOS');
  });
});

describe('oort init with the Keychain', () => {
  it('init.counts-keychain-keys-as-set', async () => {
    const key = planted();
    const { kc } = fakeKeychain({
      'oort.voyage': key,
      'oort.typesafe': key,
      'oort.anthropic': key,
    });
    const h = harness();
    const { code, io } = await h.run(['init'], {}, kc);
    expect(code).toBe(0);
    expect(io.stdout).toContain('All keys are set.');
    expect(io.stdout).not.toContain(key);
  });

  it('init.reports-only-keys-missing-from-env-and-keychain', async () => {
    const { kc } = fakeKeychain({ 'oort.voyage': planted() });
    const h = harness();
    const { io } = await h.run(['init'], {}, kc);
    expect(io.stdout).not.toContain('VOYAGE_API_KEY');
    expect(io.stdout).toContain('oort keys set typesafe');
    expect(io.stdout).toContain('oort keys set anthropic');
  });

  it('init.an-oort-key-covers-the-missing-vendor-keys', async () => {
    const { kc } = fakeKeychain({ 'oort.oort': ['oort', 'sk', planted()].join('_') });
    const h = harness();
    const { io } = await h.run(['init'], {}, kc);
    expect(io.stdout).toContain('Oort Pro');
    expect(io.stdout).not.toContain('Missing keys');
    const none = await harness().run(['init'], {}, fakeKeychain({}).kc);
    expect(none.io.stdout).toContain('oort login');
  });
});
