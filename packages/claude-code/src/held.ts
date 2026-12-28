import * as fs from 'node:fs';
import * as path from 'node:path';
import { queuedTurns } from './queue.js';

/** Enough of the log's end to hold the last drain, among many prompts. */
const TAIL_BYTES = 256 * 1024;

export interface HeldQueue {
  turns: number;
  /** The error's kind (`no-credit`), when it had one. */
  reason?: string;
}

function tail(file: string): string[] {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8').split('\n');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The turns that wait because the last drain put them off (an account out of credit, a service
 * that is down), read from the hook log; undefined when none wait or the last drain ran.
 */
export function heldQueue(home: string): HeldQueue | undefined {
  const turns = queuedTurns(home);
  if (turns === 0) return undefined;
  for (const line of tail(path.join(home, 'logs', 'hooks.log')).reverse()) {
    let entry: { event?: unknown; outcome?: unknown };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue; // blank, or cut by the tail
    }
    // `locked` is a drain that left the work to another one.
    if (entry.event !== 'drain' || entry.outcome === 'locked') continue;
    const held = /^held(?::([a-z-]{1,40}))?$/.exec(String(entry.outcome));
    if (held === null) return undefined;
    return { turns, ...(held[1] !== undefined && { reason: held[1] }) };
  }
  return undefined;
}
