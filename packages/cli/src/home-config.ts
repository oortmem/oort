import * as fs from 'node:fs';
import * as path from 'node:path';
import { OortConfig, writePrivateFile } from '@oortmem/core';
import { Refusal } from './util.js';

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
  OortConfig.parse(config);
  writePrivateFile(path.join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}
