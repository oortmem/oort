import * as fs from 'node:fs';
import * as path from 'node:path';
import { getSystemErrorMessage } from 'node:util';
import {
  appendPrivateFile,
  localScope,
  observe,
  resolveProjectId,
  scrubObservation,
  type Grant,
  type Observation,
  type ObserveResult,
  type Scope,
} from '@oortmem/core';
import type { HookDeps } from './deps.js';
import { cursorKey, gapKey, grantFor } from './hooks.js';
import { errorCode } from './log.js';
import {
  parseGaps,
  selectAfterCursor,
  selectGap,
  type DetailedTurn,
  type TurnGap,
} from './transcript.js';
import { readTranscript } from './transcript-file.js';

export interface ImportOptions {
  /** Claude Code's projects directory, usually `~/.claude/projects`. */
  projectsDir: string;
  /** Only transcripts modified at or after this time. */
  since?: Date;
  /** Count and estimate only; write nothing. */
  estimateOnly: boolean;
  /** Share of observations expected to reach the writer (after the gate). Default 0.25. */
  writerFraction?: number;
  /**
   * Import sessions whose project cannot be resolved into global scope.
   * Default false: they are skipped, since a deleted private project's
   * memories would otherwise surface in every project.
   */
  includeUnresolved?: boolean;
  /**
   * Called as the import goes: after each transcript is read (`scan`) and after each observation
   * (`observe`). It must not throw; the CLI draws its progress line from it.
   */
  onProgress?: (p: TranscriptImportProgress) => void;
  /**
   * Stops the import between observations (Ctrl-C): the observation running finishes, its
   * session's cursor moves past it as usual, and nothing after it is attempted. The result then
   * has `interrupted: true`; a later import (or the Stop hook) picks up the rest.
   */
  signal?: AbortSignal;
}

/** Where an import is: reading transcripts, then observing their turns. */
export type TranscriptImportProgress =
  | {
      phase: 'scan';
      /** Transcripts read so far, of `totalFiles`. */
      files: number;
      totalFiles: number;
      /** Turns found so far that are new (after each session's cursor). */
      turns: number;
    }
  | {
      phase: 'observe';
      /** Observations finished (observed, skipped or failed), of `total`. */
      done: number;
      total: number;
      /** Memories written so far: added, updated, superseded or corrected. */
      kept: number;
      /** Observations that failed so far (their sessions stop). */
      failed: number;
    };

/** The outcomes that keep a fact: a memory written or rewritten. */
const KEPT = new Set(['added', 'updated', 'superseded', 'corrected']);

export interface ImportResult {
  /** Sessions with at least one observation to import. */
  sessions: number;
  observations: number;
  /** Writer tokens: Σ(chars / 4 + 1200) × writerFraction. No price table in Phase 1. */
  estimatedTokens: number;
  /**
   * Sessions with observations that were left out because their project could
   * not be resolved (recorded `cwd` gone, or not in a git repository).
   */
  skippedUnresolved: number;
  /** How many transcripts, or folders of them, vanished or could not be read (`unreadable`). */
  skippedUnreadable: number;
  /** Each of those and why, such as `permission denied (EACCES)`. */
  unreadable?: UnreadablePath[];
  results?: ObserveResult[];
  /** Per-outcome counts, plus `failed` for observations whose observe threw. */
  outcomes?: Record<string, number>;
  /**
   * Sessions that stopped at a failed observation: a later import takes it again (it waits in
   * the session's gaps, `gapKey`). The session's later observations were not attempted; the Stop
   * hook or a later import picks them up.
   */
  failedSessions?: Record<string, { failed: number; notAttempted: number; reason: string }>;
  /**
   * Observations skipped because the failure is permanent for that input (the
   * writer's output never fits the schema, or the model refused or truncated),
   * keyed by `failureReason`. Their sessions continue and the cursor passes them.
   */
  unwritable?: Record<string, number>;
  /**
   * Sessions that went on while the import ran: their Stop hook moved the cursor, so the import
   * left their remaining observations to it. The hook queues them, or leaves the oldest as a gap
   * for a later import (`STOP_MAX_CATCH_UP`).
   */
  leftToHook?: { sessions: number; observations: number };
  /**
   * Set when `signal` stopped the import: how many observations were not attempted. Every
   * session's cursor stays before its first unattempted turn, so a re-run imports exactly those.
   */
  interrupted?: { notAttempted: number };
}

export interface UnreadablePath {
  path: string;
  reason: string;
}

/** Why a file could not be read. Never the error's message, which can hold more than the path. */
function readFailure(e: unknown): string {
  const code = errorCode(e);
  const { errno } = e as { errno?: unknown };
  return typeof errno === 'number' ? `${getSystemErrorMessage(errno)} (${code})` : code;
}

/** A failure a re-run would repeat for the same observation: skip it rather than stop the session. */
function isPermanent(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.name === 'WriterOutputError') return true;
  return e.name === 'WriterError' && (e as { kind?: unknown }).kind === 'bad-response';
}

/**
 * Why an observation failed, from the error's class and the typed fields our
 * adapters set (`kind`, `status`, `fields`). Never the message: a provider's
 * message may echo the observation it was given.
 */
export function failureReason(e: unknown): string {
  if (!(e instanceof Error)) return 'non-error thrown';
  const { kind, status, fields } = e as { kind?: unknown; status?: unknown; fields?: unknown };
  const parts: string[] = [];
  if (typeof kind === 'string') parts.push(kind);
  if (typeof status === 'number') parts.push(`HTTP ${status}`);
  if (Array.isArray(fields) && fields.every((f) => typeof f === 'string'))
    parts.push(`fields: ${fields.join(', ')}`);
  return parts.length === 0 ? e.name : `${e.name} (${parts.join(', ')})`;
}

/** Fixed per-call writer overhead (system prompt, schema), in tokens: about 4,900 bytes / 4. */
const WRITER_OVERHEAD_TOKENS = 1200;
const DEFAULT_WRITER_FRACTION = 0.25;

interface Item {
  session: string;
  obs: Observation;
  scope: Scope;
  /** Set for a turn behind the session's cursor: `last` of the gap it is in. */
  gap?: string;
  /** The last turn the transcript still has of that gap: the gap is closed with it. */
  closes?: true;
}

/** Where an import is in one session. */
interface Place {
  grant: Grant;
  /** The cursor as this import read or left it: another value means a Stop hook moved it. */
  cursor: string | null;
  /** The turn before the next one, for that one's gap; null when none is known. */
  after: string | null;
  /** `last` of the saved gaps whose turns come after the cursor here: dropped, or they come twice. */
  stale: string[];
  /** `last` of the saved gaps the transcript has no turn of any more: nothing is left to import. */
  gone: string[];
}

/**
 * Session transcripts: `<projectsDir>/<project>/<session>.jsonl`. Subagent
 * transcripts (one level deeper) and orphaned copies Claude Code set aside
 * (`<session>.orphaned-…jsonl`) are not sessions of their own.
 */
function transcripts(
  projectsDir: string,
  since: Date | undefined,
  skip: (path: string, e: unknown) => void,
): string[] {
  const out: string[] = [];
  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(projectsDir, p.name);
    let files: fs.Dirent[];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      skip(dir, e);
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl') || f.name.includes('.orphaned-')) continue;
      const file = path.join(dir, f.name);
      if (since !== undefined) {
        let mtime: number;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch (e) {
          skip(file, e); // Vanished mid-walk.
          continue;
        }
        if (mtime < since.getTime()) continue;
      }
      out.push(file);
    }
  }
  return out.sort();
}

/**
 * The session's project id, or undefined when it cannot be resolved. A missing
 * directory is unresolved even inside a git repo: walking up from it would
 * attribute the session to the enclosing repository instead.
 */
function resolveProject(cwd: string | undefined, home: string): string | undefined {
  if (cwd === undefined || !fs.existsSync(cwd)) return undefined;
  return resolveProjectId(cwd, home);
}

function chars(o: Observation): number {
  return (
    o.userText.length + o.assistantText.length + o.toolSummaries.reduce((n, s) => n + s.length, 0)
  );
}

/**
 * Imports existing Claude Code transcripts. Every transcript is parsed,
 * paired and scrubbed; turns already behind a session's cursor (observed by
 * the Stop hook or an earlier import) are skipped, except those left behind
 * it for an import (`gapKey`). With `estimateOnly` it
 * only reports the estimate. Otherwise it observes oldest first across all
 * sessions, advances each session's cursor so the Stop hook never re-observes
 * imported turns, and appends one eval row per added memory to
 * `$OORT_HOME/eval/import-<YYYY-MM-DD>.jsonl`.
 *
 * The scope of each transcript is derived from the `cwd` its rows recorded.
 * A session whose project cannot be resolved is skipped (and counted in
 * `skippedUnresolved`) unless `includeUnresolved` imports it as global.
 */
export async function importTranscripts(
  opts: ImportOptions,
  deps: HookDeps,
): Promise<ImportResult> {
  const items: Item[] = [];
  const places = new Map<string, Place>();
  let weighted = 0;
  const sessions = new Set<string>();
  let skippedUnresolved = 0;
  const unreadable: UnreadablePath[] = [];
  const skip = (path: string, e: unknown): void => {
    unreadable.push({ path, reason: readFailure(e) });
  };
  const files = transcripts(opts.projectsDir, opts.since, skip);
  let scanned = 0;
  let turns = 0;
  const scanProgress = (): void =>
    opts.onProgress?.({ phase: 'scan', files: ++scanned, totalFiles: files.length, turns });
  for (const file of files) {
    const session = path.basename(file, '.jsonl');
    let detailed: DetailedTurn[];
    try {
      detailed = readTranscript(file, deps.readLimits);
    } catch (e) {
      skip(file, e);
      scanProgress();
      continue;
    }
    const cwd = detailed.find((d) => d.turn.cwd.length > 0)?.turn.cwd;
    const projectId = resolveProject(cwd, deps.config.home);
    const scope = localScope(projectId);
    const grant = grantFor(scope);
    const [cursor, savedGaps] = await Promise.all([
      deps.store.getCursor(grant, cursorKey(session)),
      deps.store.getCursor(grant, gapKey(session)),
    ]);
    const { fresh, cursorFound } = selectAfterCursor(detailed, cursor);
    const mine: Item[] = [];
    const add = (raw: Observation, gap?: string): Item | undefined => {
      const s = scrubObservation(raw);
      if (s.dropped) return undefined;
      const item: Item = { session, obs: s.obs, scope, ...(gap !== undefined && { gap }) };
      mine.push(item);
      return item;
    };
    const after = cursorFound ? cursor : null;
    const place: Place = { grant, cursor, after, stale: [], gone: [] };
    const taken = new Set(fresh.map((o) => o.turnRef));
    for (const gap of parseGaps(savedGaps)) {
      const turns = selectGap(detailed, gap);
      const again = turns.some((o) => taken.has(o.turnRef));
      if (again) place.stale.push(gap.last);
      let closing: Item | undefined;
      for (const o of turns) {
        if (taken.has(o.turnRef)) continue;
        taken.add(o.turnRef);
        closing = add(o, gap.last) ?? closing;
      }
      if (closing !== undefined) closing.closes = true;
      else if (!again) place.gone.push(gap.last);
    }
    for (const o of fresh) add(o);
    places.set(session, place);
    if (mine.length === 0) {
      scanProgress();
      continue;
    }
    if (projectId === undefined && opts.includeUnresolved !== true) {
      skippedUnresolved++;
      scanProgress();
      continue;
    }
    for (const item of mine) weighted += chars(item.obs) / 4 + WRITER_OVERHEAD_TOKENS;
    items.push(...mine);
    sessions.add(session);
    turns += mine.length;
    scanProgress();
  }
  const fraction = opts.writerFraction ?? DEFAULT_WRITER_FRACTION;
  const summary = {
    sessions: sessions.size,
    observations: items.length,
    estimatedTokens: Math.ceil(weighted * fraction),
    skippedUnresolved,
    skippedUnreadable: unreadable.length,
    ...(unreadable.length > 0 && { unreadable }),
  };
  if (opts.estimateOnly) return summary;

  const { embed, decide, write } = deps;
  if (embed === undefined || decide === undefined || write === undefined) {
    throw new Error('import needs the embed, decide and write adapters');
  }
  // Oldest first across sessions, but never out of order within one: each item
  // sorts at its session's running maximum timestamp (the sort is stable).
  const runningMax = new Map<string, number>();
  const key = new Map<Item, number>();
  for (const item of items) {
    const t = Date.parse(item.obs.at);
    const k = Math.max(runningMax.get(item.session) ?? 0, Number.isNaN(t) ? 0 : t);
    runningMax.set(item.session, k);
    key.set(item, k);
  }
  items.sort((a, b) => (key.get(a) ?? 0) - (key.get(b) ?? 0));

  const gapsOf = async (grant: Grant, session: string): Promise<TurnGap[]> =>
    parseGaps(await deps.store.getCursor(grant, gapKey(session)));
  for (const [session, { grant, gone }] of places) {
    if (gone.length === 0) continue;
    const kept = (await gapsOf(grant, session)).filter((g) => !gone.includes(g.last));
    await deps.store.setCursor(grant, gapKey(session), JSON.stringify(kept));
  }

  const day = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
  const evalFile = path.join(deps.config.home, 'eval', `import-${day}.jsonl`);
  const results: ObserveResult[] = [];
  const outcomes: Record<string, number> = {};
  const failedSessions: Record<string, { failed: number; notAttempted: number; reason: string }> =
    {};
  const unwritable: Record<string, number> = {};
  const left = new Map<string, number>();
  /**
   * Before a turn is observed: moves the cursor past it and keeps it as a gap until `settle`. A
   * Stop hook that runs meanwhile goes on after it, so it is not saved twice, and one that fails
   * or is cut off waits for a later import. False, with nothing changed, when the hook has moved
   * the cursor: the session's other turns are the hook's.
   */
  const claim = async ({ session, obs: { turnRef, at }, gap }: Item): Promise<boolean> => {
    const place = places.get(session);
    if (place === undefined || gap !== undefined || turnRef === undefined) return true;
    const { grant, cursor, after, stale } = place;
    if ((await deps.store.getCursor(grant, cursorKey(session))) !== cursor) return false;
    const kept = (await gapsOf(grant, session)).filter((g) => !stale.includes(g.last));
    kept.push({ after, last: turnRef, from: at, to: at });
    await deps.store.setCursor(grant, gapKey(session), JSON.stringify(kept));
    await deps.store.setCursor(grant, cursorKey(session), turnRef);
    places.set(session, { grant, cursor: turnRef, after: turnRef, stale: [], gone: [] });
    return true;
  };
  /** After a turn is finished with: takes it out of its gap. */
  const settle = async (item: Item): Promise<void> => {
    const { turnRef, at } = item.obs;
    if (turnRef === undefined) return;
    const grant = grantFor(item.scope);
    const gaps = (await gapsOf(grant, item.session)).flatMap((g) => {
      if (g.last !== (item.gap ?? turnRef)) return [g];
      return item.closes === true || g.last === turnRef ? [] : [{ ...g, after: turnRef, from: at }];
    });
    await deps.store.setCursor(grant, gapKey(item.session), JSON.stringify(gaps));
  };
  let finished = 0;
  let kept = 0;
  const observeProgress = (): void =>
    opts.onProgress?.({
      phase: 'observe',
      done: ++finished,
      total: items.length,
      kept,
      failed: outcomes['failed'] ?? 0,
    });
  let interrupted: number | undefined;
  for (const [i, item] of items.entries()) {
    if (opts.signal?.aborted === true) {
      // Stopped between observations: every cursor is at an observation that finished.
      interrupted = items.length - i;
      break;
    }
    const stopped = failedSessions[item.session];
    if (stopped !== undefined) {
      // The session stopped at an earlier failure: its turns are saved in order.
      stopped.notAttempted++;
      observeProgress();
      continue;
    }
    if (left.has(item.session) || !(await claim(item))) {
      left.set(item.session, (left.get(item.session) ?? 0) + 1);
      observeProgress();
      continue;
    }
    let r: ObserveResult;
    try {
      r = await observe(item.obs, item.scope, {
        store: deps.store,
        embed,
        decide,
        write,
        config: deps.config,
        now: deps.now?.() ?? new Date(),
        harness: 'claude-code',
        ...(deps.home !== undefined && { home: deps.home }),
      });
    } catch (e) {
      if (isPermanent(e)) {
        outcomes['unwritable'] = (outcomes['unwritable'] ?? 0) + 1;
        const why = failureReason(e);
        unwritable[why] = (unwritable[why] ?? 0) + 1;
        await settle(item);
        observeProgress();
        continue;
      }
      outcomes['failed'] = (outcomes['failed'] ?? 0) + 1;
      failedSessions[item.session] = { failed: 1, notAttempted: 0, reason: failureReason(e) };
      observeProgress();
      continue;
    }
    results.push(r);
    // A turn can become several memories (CON-56): count and log each one.
    for (const m of r.memories) {
      outcomes[m.outcome] = (outcomes[m.outcome] ?? 0) + 1;
      if (KEPT.has(m.outcome)) kept++;
      if (m.outcome !== 'added' || m.memoryId === undefined) continue;
      const row = {
        memoryId: m.memoryId,
        question: '',
        expectedMemoryIds: [m.memoryId],
        asOf: item.obs.at,
      };
      appendPrivateFile(evalFile, `${JSON.stringify(row)}\n`);
    }
    await settle(item);
    observeProgress();
  }
  return {
    ...summary,
    results,
    outcomes,
    ...(Object.keys(failedSessions).length > 0 && { failedSessions }),
    ...(Object.keys(unwritable).length > 0 && { unwritable }),
    ...(left.size > 0 && {
      leftToHook: {
        sessions: left.size,
        observations: [...left.values()].reduce((a, b) => a + b, 0),
      },
    }),
    ...(interrupted !== undefined && { interrupted: { notAttempted: interrupted } }),
  };
}
