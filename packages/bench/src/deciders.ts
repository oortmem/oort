import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import type { DecisionController } from '@oortmem/core';

/** A decision model the eval can ask, and what its saved runs say about how it was asked. */
export interface Decider {
  vendor: string;
  /** The environment variable with the key, and the Keychain item the CLI keeps it in. */
  keyEnv: string;
  keychainItem: string;
  /** Sent on every request, so an environment variable cannot pick another model. */
  defaultModel: string;
  /** The adapter, the vendor SDK and its timeout and retries. */
  client(): { adapter: string; sdk: string; settings: string };
  open(o: { apiKey: string; model: string; fetch: typeof fetch }): Promise<DecisionController>;
}

/** `null`: named, not built yet. Its client is a DecisionController added here. */
export const DECIDERS: Record<'jev' | 'drex', Decider | null> = {
  jev: {
    vendor: 'TypeSafe',
    keyEnv: 'TYPESAFE_API_KEY',
    keychainItem: 'oort.typesafe',
    defaultModel: 'jev-latest',
    client() {
      const pkg = JSON.parse(
        readFileSync(
          new URL('../package.json', import.meta.resolve('@oortmem/decide-jev')),
          'utf8',
        ),
      ) as { version: string; dependencies: Record<string, string> };
      return {
        adapter: `@oortmem/decide-jev ${pkg.version}`,
        sdk: `@typesafe-ai/sdk ${pkg.dependencies['@typesafe-ai/sdk']}`,
        settings: 'SDK defaults: 10 s per attempt, 2 retries',
      };
    },
    open: async (o) => (await import('@oortmem/decide-jev')).jevDecider(o),
  },
  drex: null,
};

export function deciderNamed(name: string): Decider {
  if (!Object.hasOwn(DECIDERS, name))
    throw new Error(`--decider: ${name} is not one of ${Object.keys(DECIDERS).join(', ')}`);
  const d = DECIDERS[name as keyof typeof DECIDERS];
  if (d === null)
    throw new Error(
      `--decider ${name}: no client in this build; add it to packages/bench/src/deciders.ts`,
    );
  return d;
}

export type Exec = (file: string, args: string[]) => Promise<string>;

/** `security` may stop to ask the user; a run then fails instead of waiting. */
const KEYCHAIN_TIMEOUT_MS = 10_000;

const run: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: KEYCHAIN_TIMEOUT_MS }, (err, stdout) =>
      // The error is dropped: execFile puts the output it had in it.
      err === null ? resolve(stdout) : reject(new Error('security failed')),
    );
  });

/**
 * The key from the environment, else on macOS from the Keychain, as the CLI reads it
 * (packages/cli/src/keychain.ts; `OORT_NO_KEYCHAIN=1` turns that off there and here).
 */
export async function keyFor(
  d: Decider,
  env: Record<string, string | undefined> = process.env,
  exec: Exec = run,
  platform: string = process.platform,
): Promise<string> {
  const fromEnv = env[d.keyEnv]?.trim();
  if (fromEnv) return fromEnv;
  if (platform === 'darwin' && env['OORT_NO_KEYCHAIN'] !== '1') {
    const args = [
      'find-generic-password',
      '-a',
      os.userInfo().username,
      '-s',
      d.keychainItem,
      '-w',
    ];
    const key = (await exec('/usr/bin/security', args).catch(() => '')).trim();
    if (key !== '') return key;
  }
  throw new Error(
    `no ${d.vendor} key: set ${d.keyEnv}, or store it with \`oort keys set\` (Keychain item ${d.keychainItem})`,
  );
}
