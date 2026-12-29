import { capUtf8 } from './cap.js';
import type { Decision, Memory } from './model.js';

/**
 * Turns saved after a newer one (CON-229): a failed save tried again, a queue held back, an import
 * of old sessions. A memory keeps the text of its newest turn, so the write path must know when
 * that text was said. A memory stores no such time: `createdAt`, `updatedAt` and `lastConfirmedAt`
 * are when Oort saved it, and `validFrom` is when the fact began ("since March"), which a refine
 * keeps. The decisions hold it instead, so no store schema changes.
 */

/** How many late texts a memory keeps. `oort import <file>` reads at most 64 decisions a memory. */
const LATE_TEXTS_MAX = 8;
/** The longest late text kept: `oort import <file>` reads at most 4,000 characters a decision. */
const LATE_TEXT_MAX_BYTES = 4_000;

const is =
  (stage: string, question: string) =>
  (d: Decision): boolean =>
    d.stage === stage && d.question === question;
const isWrite = is('write', 'action');
const isSaidAt = is('temporal', 'said-at');
const isDropped = is('temporal', 'late-dropped');
const isInterval = is('temporal', 'interval');
const isRewritten = is('forget', 'rewritten');
/** What a late turn said about a memory whose text is newer (`refine` or `correct`). */
export const isLateText = (d: Decision): boolean => d.question === 'late-text';

/**
 * `decisions` with the time the memory's text was said (epoch ms), in place of any earlier one. It
 * goes after the write it is about: a refine by an install without it appends a write of its own,
 * so the time of the text it replaced is not read as the new text's.
 */
export function withSaidAt(decisions: Decision[], at: number): Decision[] {
  const rest = decisions.filter((d) => !isSaidAt(d));
  if (Number.isNaN(at)) return rest;
  const answer = new Date(at).toISOString();
  return [...rest, { stage: 'temporal', question: 'said-at', answer, probability: 1 }];
}

/** When the memory's current text was said, where its last write recorded it. */
export function recordedSaidAt(m: Memory): string | undefined {
  const { decisions } = m.source;
  const at = decisions.slice(decisions.findLastIndex(isWrite) + 1).findLast(isSaidAt)?.answer;
  return Number.isNaN(Date.parse(at ?? '')) ? undefined : at;
}

/**
 * The recorded time of the memory's current text. Without one: its start, unless something says
 * that the start is not the turn's. That is a refine or a correction, a date read from the text
 * (which a forget's rewrite drops from the decisions), or a change to a memory with no decisions
 * (an import that could not read them): undefined, for no time is known.
 */
function knownSaidAt(m: Memory): string | undefined {
  const { decisions } = m.source;
  const recorded = recordedSaidAt(m);
  if (recorded !== undefined) return recorded;
  const action = decisions.findLast(isWrite)?.answer;
  const moved =
    action === 'REFINE' ||
    action === 'CORRECT' ||
    decisions.some((d) => isInterval(d) || isRewritten(d)) ||
    (decisions.length === 0 && m.updatedAt !== m.createdAt);
  return moved ? undefined : m.validFrom;
}

/**
 * When the turn that wrote `m`'s current text was said, in epoch ms. Never after the memory's last
 * change: a text was said before it was saved, and a time ahead of that (a machine whose clock ran
 * ahead, a fact that starts next week, a crafted import) would make every later turn late.
 *
 * A memory from before the time was recorded may not say: then it is its last change, so an older
 * turn never passes for a newer one. A turn said between the two counts as late: kept, not applied.
 */
export function textSaidAt(m: Memory): number {
  const changed = Date.parse(m.updatedAt);
  const known = Date.parse(knownSaidAt(m) ?? m.updatedAt);
  return known > changed ? changed : known;
}

/**
 * `m` changed at `iso` by something other than a turn that words it. When its text was said must
 * not move with the change, so a time read off its last change is recorded first.
 */
export function touched(m: Memory, iso: string): Memory {
  const at = textSaidAt(m);
  const next = { ...m, updatedAt: iso };
  if (at === Date.parse(knownSaidAt(m) ?? '')) return next;
  return { ...next, source: { ...m.source, decisions: withSaidAt(m.source.decisions, at) } };
}

/** `decisions` with only the last `keep` late texts, and a count of all that were dropped. */
export function trimLateTexts(decisions: Decision[], keep = LATE_TEXTS_MAX): Decision[] {
  const late = decisions.filter(isLateText);
  const drop = new Set(late.slice(0, Math.max(0, late.length - keep)));
  if (drop.size === 0) return decisions;
  const before = Number(decisions.find(isDropped)?.answer) || 0;
  return [
    ...decisions.filter((d) => !drop.has(d) && !isDropped(d)),
    {
      stage: 'temporal',
      question: 'late-dropped',
      answer: String(before + drop.size),
      probability: 1,
    },
  ];
}

/**
 * `m` with what a late turn said about it added to its decisions, or `m` itself when it already
 * holds those words. Nothing else about the memory changes.
 */
export function withLateText(
  m: Memory,
  late: { stage: 'refine' | 'correct'; text: string; probability: number },
  iso: string,
): Memory {
  const { stage, probability } = late;
  const answer = capUtf8(late.text, LATE_TEXT_MAX_BYTES);
  const has = (d: Decision) => isLateText(d) && d.stage === stage && d.answer === answer;
  if (m.source.decisions.some(has)) return m;
  const next = touched(m, iso);
  const added = { stage, question: 'late-text', answer, probability };
  const decisions = trimLateTexts([...next.source.decisions, added]);
  return { ...next, source: { ...next.source, decisions } };
}
