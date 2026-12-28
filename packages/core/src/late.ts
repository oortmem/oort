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
 * `decisions` with the time the memory's text was said, in place of any earlier one. It goes after
 * the write it is about: a refine by an install without it appends a write of its own, so the time
 * of the text it replaced is not read as the new text's.
 */
export const withSaidAt = (decisions: Decision[], iso: string): Decision[] => [
  ...decisions.filter((d) => !isSaidAt(d)),
  { stage: 'temporal', question: 'said-at', answer: iso, probability: 1 },
];

/**
 * The recorded time of the memory's current text. Without one: its start, unless something says
 * that the start is not the turn's. That is a refine or a correction, a date read from the text
 * (which a forget's rewrite drops from the decisions), or a change to a memory with no decisions
 * (an import that could not read them): undefined, for no time is known.
 */
function knownSaidAt(m: Memory): string | undefined {
  const { decisions } = m.source;
  const write = decisions.findLastIndex(isWrite);
  const recorded = decisions.slice(write + 1).findLast(isSaidAt)?.answer;
  if (recorded !== undefined && !Number.isNaN(Date.parse(recorded))) return recorded;
  const action = decisions[write]?.answer;
  const moved =
    action === 'REFINE' ||
    action === 'CORRECT' ||
    decisions.some((d) => isInterval(d) || isRewritten(d)) ||
    (decisions.length === 0 && m.updatedAt !== m.createdAt);
  return moved ? undefined : m.validFrom;
}

/**
 * When the turn that wrote `m`'s current text was said, in epoch ms. A memory from before the time
 * was recorded may not say: then it is its last change. A text was said before it was saved, so
 * an older turn never passes for a newer one. A turn said between the two counts as late, so it is
 * kept but not applied.
 */
export const textSaidAt = (m: Memory): number => Date.parse(knownSaidAt(m) ?? m.updatedAt);

/** `m` changed at `iso` with its text as it is: when that was said must not move with the change. */
export const touched = (m: Memory, iso: string): Memory => ({
  ...m,
  ...(knownSaidAt(m) === undefined && {
    source: { ...m.source, decisions: withSaidAt(m.source.decisions, m.updatedAt) },
  }),
  updatedAt: iso,
});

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
