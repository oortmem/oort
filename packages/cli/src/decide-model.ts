import * as fs from 'node:fs';
import * as path from 'node:path';
import { DECIDE_VENDORS, writePrivateFile } from '@oortmem/core';

/**
 * Whether Drex's answers come from the model Oort asks for (CON-216). Nace.AI answers for a retired
 * model with a newer one and names it in the reply, and Oort's cut-off for saving a turn holds for
 * one model only. Read from the replies that saving gets anyway, so it costs no request.
 *
 * `decide-model.json` in the Oort home exists only while the newest reply named another model. It
 * is shared by all that saves there: the hooks, the commands, `oort serve`, MCP and the SDK.
 */
const DREX = DECIDE_VENDORS.drex;

export interface OtherModel {
  /** The model this Oort asks for. */
  asked: string;
  /** The one that answered. */
  answered: string;
  /** Its first reply since the model asked for last answered. */
  since: Date;
}

const noteFile = (home: string): string => path.join(home, 'decide-model.json');

/** What was noted for the model this version asks for; nothing for another version's or a damaged file. */
export function otherModel(home: string): OtherModel | undefined {
  try {
    const { asked, answered, since } = JSON.parse(fs.readFileSync(noteFile(home), 'utf8')) as {
      [k in keyof OtherModel]?: unknown;
    };
    const at = new Date(String(since));
    if (asked !== DREX.transport.model || Number.isNaN(at.getTime())) return undefined;
    if (typeof answered !== 'string' || !/^[A-Za-z0-9.-]{1,80}$/.test(answered)) return undefined;
    return { asked, answered, since: at };
  } catch {
    return undefined;
  }
}

/** Notes which model a reply named. Never throws: the turn is saved whether or not this is kept. */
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

/** For the person: what differs, since when, and what it can mean. Without its last full stop. */
export function otherModelText({ asked, answered, since }: OtherModel): string {
  const at = since.toISOString().slice(0, 16).replace('T', ' ');
  return `${DREX.company} has answered with ${answered} instead of ${asked} since ${at} UTC. Oort measured its cut-off for saving a turn on ${asked} only. Turns are still saved, but Oort may leave out some worth keeping, or keep some that are not`;
}
