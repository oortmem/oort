import * as fs from 'node:fs';
import * as path from 'node:path';
import { DECIDE_VENDORS, writePrivateFile } from '@oortmem/core';

/**
 * Whether Drex's answers come from the model Oort asks for (CON-216). Nace.AI answers for a retired
 * model with a newer one and names it in the reply, and Oort's cut-off for saving a turn holds for
 * one model only. So only the reply that the cut-off is applied to counts, whether a turn is worth
 * keeping. Saving asks that anyway, so this costs no request.
 *
 * `decide-model.json` in the Oort home is written when another model gives that reply, and removed
 * when the model asked for does. It is shared by all that saves there: the hooks, the commands,
 * `oort serve`, MCP and the SDK.
 */
const DREX = DECIDE_VENDORS.drex;
/** As `drexDecider` reports a model: `MODEL_NAME` in decide-jev, which is loaded only to decide. */
const MODEL_NAME = /^drex-[A-Za-z0-9.-]{1,64}$/;

export interface OtherModel {
  /** The model this Oort asks for. */
  asked: string;
  /** The one that answered. */
  answered: string;
  /** Its first reply since the model asked for last answered. */
  since: Date;
}

const noteFile = (home: string): string => path.join(home, 'decide-model.json');

/**
 * What was noted for the model this version asks for. Anything `noteModel` would not have written
 * counts as no note, as does one from a version that asks for another model.
 */
export function otherModel(home: string): OtherModel | undefined {
  try {
    const { asked, answered, since } = JSON.parse(fs.readFileSync(noteFile(home), 'utf8')) as {
      [k in keyof OtherModel]?: unknown;
    };
    if (asked !== DREX.transport.model || answered === asked) return undefined;
    if (typeof answered !== 'string' || !MODEL_NAME.test(answered)) return undefined;
    const at = new Date(String(since));
    // What is no date at all throws here, and is caught below.
    if (at.toISOString() !== since || at.getTime() > Date.now()) return undefined;
    return { asked, answered, since: at };
  } catch {
    return undefined;
  }
}

/** Notes which model said whether a turn is worth keeping. Never throws: the turn is saved whether or not this is kept. */
export function noteModel(home: string, answered: string): OtherModel | undefined {
  const asked = DREX.transport.model;
  const known = answered === asked ? undefined : otherModel(home);
  if (known?.answered === answered) return known;
  const other = answered === asked ? undefined : { asked, answered, since: new Date() };
  try {
    if (other === undefined) fs.rmSync(noteFile(home), { force: true });
    else writePrivateFile(noteFile(home), `${JSON.stringify(other)}\n`);
  } catch {
    // The home cannot be written. The program that got the reply can still say so.
  }
  return other;
}

/**
 * For the person: what differs, since when, and what it can mean. Without its last full stop.
 * `saving` is false where nothing is saved, for want of a key.
 */
export function otherModelText({ asked, answered, since }: OtherModel, saving = true): string {
  const at = since.toISOString().slice(0, 16).replace('T', ' ');
  const what = `${DREX.company} has answered with ${answered} instead of ${asked} since ${at} UTC. Oort measured its cut-off for saving a turn on ${asked} only`;
  return saving
    ? `${what}. Turns are still saved, but Oort may leave out some worth keeping, or keep some that are not`
    : what;
}
