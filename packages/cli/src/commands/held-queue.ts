import { heldQueue } from '@oortmem/claude-code';
import { DECIDE_VENDORS } from '@oortmem/core';
import type { Check } from './doctor.js';

const { company, envVar, key, keyUrl } = DECIDE_VENDORS.drex;

interface Reason {
  why: string;
  fix?: string;
  fixCommand?: string;
}

/**
 * Only Drex gives the first two. The others pass by themselves, whoever gave them. A reason not
 * listed is Oort Cloud's own, and the `cloud` rows say what to do about it.
 */
const REASONS: Readonly<Record<string, Reason>> = {
  'no-credit': { why: `the ${company} account has no credit`, fix: `add credit at ${keyUrl}` },
  auth: {
    why: `${company} refused the key`,
    fix: `store a valid key with \`oort keys set ${key}\`, or correct ${envVar} where it is set`,
    fixCommand: `oort keys set ${key}`,
  },
  'rate-limit': { why: 'too many requests' },
  server: { why: 'the service was not available' },
  network: { why: 'the service could not be reached' },
};

/** Turns the last drain put off: nothing is lost, and nothing is saved until the cause is gone. */
export function heldQueueChecks(home: string): Check[] {
  const held = heldQueue(home);
  if (held === undefined) return [];
  const reason = REASONS[held.reason ?? ''];
  return [
    {
      group: 'hooks',
      name: 'queue',
      status: 'warn',
      detail: `${held.turns} turn${held.turns === 1 ? '' : 's'} waiting to be saved${reason === undefined ? '' : ` (${reason.why})`}; Oort tries again after the next Claude Code turn`,
      ...(reason?.fix !== undefined && { fix: reason.fix }),
      ...(reason?.fixCommand !== undefined && { fixCommand: reason.fixCommand }),
    },
  ];
}
