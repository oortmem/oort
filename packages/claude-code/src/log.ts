import * as fs from 'node:fs';
import * as path from 'node:path';
import { appendPrivateFile } from '@oortmem/core';

/**
 * One JSON line per hook run in `$OORT_HOME/logs/hooks.log`. Entries hold ids,
 * outcomes, counts and timings only, never prompt, memory or transcript text:
 * the logger takes no free-form string beyond the fields below, and callers
 * pass outcome names they choose, never input.
 */
export interface HookLogEntry {
  ts: string;
  event: string;
  /** Claude Code's session id (sanitised). */
  session: string | null;
  project: string | null;
  outcome: string;
  counts: Record<string, number>;
  timings: Record<string, number>;
  degraded?: string[];
  /** Queue line ids (random uuids), e.g. for dead-lettered lines. */
  ids?: string[];
  /** What failed, as `errorCode` names it. Never the error's message. */
  error?: string;
}

export interface HookLogger {
  /** Appends one line. Never throws: a broken log must not break a session. */
  write(entry: Omit<HookLogEntry, 'ts'> & { ts?: string }): void;
}

/** The log rotates to `hooks.log.1` (one rotation kept) once it exceeds this. */
export const HOOK_LOG_MAX_BYTES = 5 * 1024 * 1024;

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TOKEN_MAX = 64;

/**
 * Event, outcome and degradation names: short tokens of `[A-Za-z0-9:_-]`,
 * whatever a caller passes, so free text cannot reach the log by construction.
 */
function token(v: string): string {
  const t = v.replace(/[^A-Za-z0-9:_-]+/g, '_').slice(0, TOKEN_MAX);
  return t.length > 0 ? t : '_';
}

/** Ids and outcome names are ours, but are clamped to a safe charset anyway. */
function safeId(v: string | null): string | null {
  if (v === null) return null;
  return ID.test(v) ? v : '[invalid]';
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;

/**
 * A failure's short name for the hook log: the code SQLite or Node gave it (`SQLITE_CORRUPT`,
 * `ENOSPC`), else its class with the typed `kind` and `status` our adapters set
 * (`OortCloudError:auth:401`). Never the message, which may echo what the user wrote.
 */
export function errorCode(e: unknown): string {
  if (typeof e !== 'object' || e === null) return 'unknown';
  const { code, name, kind, status } = e as Record<string, unknown>;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(code)) return code;
  const parts = [name, kind].filter((v): v is string => typeof v === 'string' && NAME.test(v));
  if (typeof status === 'number' && Number.isInteger(status)) parts.push(String(status));
  return parts.length > 0 ? parts.join(':') : 'unknown';
}

function numbers(r: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(r))
    if (typeof v === 'number') out[k] = Math.round(v * 10) / 10;
  return out;
}

export function createHookLogger(home: string, opts: { maxBytes?: number } = {}): HookLogger {
  const file = path.join(home, 'logs', 'hooks.log');
  const maxBytes = opts.maxBytes ?? HOOK_LOG_MAX_BYTES;
  return {
    write(entry) {
      try {
        const line: HookLogEntry = {
          ts: entry.ts ?? new Date().toISOString(),
          event: token(entry.event),
          session: safeId(entry.session),
          project: safeId(entry.project),
          outcome: token(entry.outcome),
          counts: numbers(entry.counts),
          timings: numbers(entry.timings),
          ...(entry.degraded !== undefined && entry.degraded.length > 0
            ? { degraded: entry.degraded.map(token) }
            : {}),
          ...(entry.ids !== undefined && entry.ids.length > 0
            ? { ids: entry.ids.map((id) => safeId(id) ?? '[invalid]') }
            : {}),
          ...(entry.error !== undefined && { error: token(entry.error) }),
        };
        try {
          if (fs.statSync(file).size > maxBytes) fs.renameSync(file, `${file}.1`);
        } catch {
          // No log yet, or a concurrent hook rotated it first.
        }
        appendPrivateFile(file, `${JSON.stringify(line)}\n`);
      } catch {
        // Logging is best effort.
      }
    },
  };
}
