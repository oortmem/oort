import * as fs from 'node:fs';
import * as path from 'node:path';
import { OortConfig, writePrivateFile } from '@oortmem/core';
import { Refusal, scrubArg, shown } from './util.js';

/** Said after a change of `decide.provider`: only `oort mcp` reads it once, when it starts. */
export const MCP_KEEPS_ITS_CHOICE =
  'A running `oort mcp` keeps the old choice until you restart its agent.';

export function readHomeConfig(home: string): Record<string, unknown> {
  const file = path.join(home, 'config.json');
  if (!fs.existsSync(file)) return {};
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      return raw as Record<string, unknown>;
    }
  } catch {
    // Reported below.
  }
  throw new Refusal(`${file} is not a JSON object; fix it, then run this again.`);
}

/** Refuses a config Oort would not accept, in one line that names its settings, never their values. */
function assertValid(home: string, config: Record<string, unknown>): void {
  const checked = OortConfig.safeParse(config);
  if (checked.success) return;
  const quoted = (at: readonly PropertyKey[]): string =>
    `"${shown(scrubArg(at.map(String).join('.')))}"`;
  const problems = checked.error.issues.flatMap((i) =>
    i.code === 'unrecognized_keys'
      ? i.keys.map((k) => `unknown setting ${quoted([...i.path, k])}`)
      : [`invalid value for ${quoted(i.path)}`],
  );
  throw new Refusal(
    `${path.join(home, 'config.json')} is not a valid Oort config: ${[...new Set(problems)].join(', ')}. Fix it, then run this again.`,
  );
}

/** Refuses a home config that could not be edited, before anything else is changed. */
export const assertHomeConfig = (home: string): void => assertValid(home, readHomeConfig(home));

/**
 * Sets keys of one section of the home config; `undefined` removes a key, and an emptied section
 * goes too. Everything else in the file is kept, and the result must still be a valid config.
 */
export function editHomeSection(
  home: string,
  name: 'embed' | 'rerank' | 'decide',
  values: Readonly<Record<string, string | undefined>>,
): void {
  const config = readHomeConfig(home);
  const section: Record<string, unknown> = {
    ...(config[name] as Record<string, unknown> | undefined),
  };
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete section[k];
    else section[k] = v;
  }
  if (Object.keys(section).length === 0) delete config[name];
  else config[name] = section;
  assertValid(home, config);
  writePrivateFile(path.join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}
