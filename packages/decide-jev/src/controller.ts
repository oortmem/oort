import {
  DECIDE_VENDORS,
  TOOL_SUMMARIES_MAX,
  TOOL_SUMMARY_MAX_BYTES,
  capUtf8,
  truncateUtf8,
  type DecideProvider,
  type DecideVendor,
  type Decision,
  type DecisionController,
  type GateDecision,
  type JudgeChoice,
  type JudgeRequest,
  type Memory,
  type MemoryType,
  type ObservedMemoryType,
  type Observation,
  type ReconcileAction,
  type ReconcileDecision,
  type SufficiencyDecision,
  type SufficiencyRequest,
} from '@oortmem/core';
import {
  JUDGE_INSTRUCTIONS,
  NOVEL_CRITERIA,
  NOVEL_INSTRUCTIONS,
  RECONCILE_CRITERIA,
  SALIENCE_INSTRUCTIONS,
  SALIENCE_LEVELS,
  SALIENCE_NAMES,
  SHOULD_STORE_INSTRUCTIONS,
  SUFFICIENT_INSTRUCTIONS,
  TYPE_INSTRUCTIONS,
  VOLATILE_INSTRUCTIONS,
  novelManyInstructions,
  reconcileInstructions,
  reconcileManyInstructions,
  verdictCriterion,
} from './questions.js';

export type DecideErrorKind =
  'auth' | 'no-credit' | 'rate-limit' | 'server' | 'network' | 'timeout' | 'bad-response';

/** What a vendor other than Jev adds to its errors. */
export interface DecideErrorDetail {
  /** Whose call failed (default: Jev). */
  vendor?: DecideVendor;
  /** The failure is the account's or the vendor's, never the turn's: see `holdQueue`. */
  hold?: boolean;
  /** A sentence that says what to do about it. */
  fix?: string;
}

/** A failed decision call. The message never includes state, observation text, candidate text or the key. */
export class DecideError extends Error {
  /** Whose call failed. */
  readonly provider: DecideProvider;
  readonly kind: DecideErrorKind;
  readonly status: number | undefined;
  /** The Oort Pro relay's own message for a refusal (relay mode only); never a vendor body. */
  readonly relayMessage: string | undefined;
  /**
   * True when no turn could be saved right now (a rejected key, no credit, an outage, no answer in
   * time): the hook queue then keeps its turns, and after a timeout asks the next one first. False
   * when this turn is likely the cause, so one that always fails is counted and set aside, and
   * cannot block the ones behind it.
   */
  readonly holdQueue: boolean;

  constructor(
    kind: DecideErrorKind,
    status?: number,
    relayMessage?: string,
    detail: DecideErrorDetail = {},
  ) {
    const { modelName, provider } = detail.vendor ?? DECIDE_VENDORS.jev;
    super(
      relayMessage ??
        `${modelName} decision call failed (${kind}${status === undefined ? '' : `, HTTP ${status}`})${detail.fix === undefined ? '' : `. ${detail.fix}`}`,
    );
    this.name = 'DecideError';
    this.provider = provider;
    this.kind = kind;
    this.status = status;
    this.relayMessage = relayMessage;
    this.holdQueue = detail.hold === true;
  }
}

/** Answers by question id, and who gave them, so a malformed one names the right vendor. */
interface Answers {
  vendor: DecideVendor;
  byId: Record<string, unknown>;
}

const bad = (vendor: DecideVendor): DecideError =>
  new DecideError('bad-response', undefined, undefined, { vendor });

export function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}
const isProb = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function noulOf(answers: Answers, id: string): number {
  const a = answers.byId[id];
  if (!isObj(a) || a['type'] !== 'noul' || !isProb(a['noul'])) throw bad(answers.vendor);
  return a['noul'];
}

function scoreOf(
  answers: Answers,
  id: string,
): { score: number; probabilities: Record<string, unknown> } {
  const a = answers.byId[id];
  if (!isObj(a) || a['type'] !== 'score' || !isProb(a['score']) || !isObj(a['probabilities'])) {
    throw bad(answers.vendor);
  }
  return { score: a['score'], probabilities: a['probabilities'] };
}

/** UPDATE is the earlier name for REFINE and stays accepted from older answers. */
const ACTIONS = new Set<string>([
  'NOOP',
  'REINFORCE',
  'ADD',
  'REFINE',
  'SUPERSEDE',
  'CORRECT',
  'UPDATE',
]);

function choiceOf(answers: Answers, id: string): { action: ReconcileAction; probability: number } {
  const a = answers.byId[id];
  if (!isObj(a) || a['type'] !== 'choice' || !isObj(a['probabilities'])) throw bad(answers.vendor);
  const c = a['choice'];
  if (typeof c !== 'string' || !ACTIONS.has(c)) throw bad(answers.vendor);
  const p = a['probabilities'][c];
  if (!isProb(p)) throw bad(answers.vendor);
  return { action: c as ReconcileAction, probability: p };
}

/** A choice answer over `labels`: the chosen label and every label's probability. */
function labelChoiceOf(
  answers: Answers,
  id: string,
  labels: readonly string[],
): { label: string; probability: number; probabilities: Record<string, number> } {
  const a = answers.byId[id];
  if (!isObj(a) || a['type'] !== 'choice' || !isObj(a['probabilities'])) throw bad(answers.vendor);
  const c = a['choice'];
  if (typeof c !== 'string' || !labels.includes(c)) throw bad(answers.vendor);
  const probabilities: Record<string, number> = {};
  const probs = a['probabilities'];
  for (const l of labels) {
    // Own properties only: a label such as `constructor` must not read Object's.
    const p = Object.hasOwn(probs, l) ? probs[l] : undefined;
    if (!isProb(p)) throw bad(answers.vendor);
    probabilities[l] = p;
  }
  return { label: c, probability: probabilities[c]!, probabilities };
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

/** Keeps a judge request well under the relay's 56 KB, with up to 20 precedents. */
const JUDGE_ITEM_MAX_BYTES = 2 * 1024;
const JUDGE_DETAILS_MAX_BYTES = 4 * 1024;
const JUDGE_SUBJECT_MAX_BYTES = 512;
const JUDGE_REASON_MAX_BYTES = 1024;

function judgeState(req: JudgeRequest) {
  return {
    item: {
      summary: truncateUtf8(req.item.summary, JUDGE_ITEM_MAX_BYTES),
      ...(req.item.details !== undefined && {
        details: capUtf8(req.item.details, JUDGE_DETAILS_MAX_BYTES),
      }),
      ...(req.item.domain !== undefined && { domain: req.item.domain }),
    },
    precedents: req.precedents.slice(0, 20).map((p) => ({
      subject: truncateUtf8(p.subject, JUDGE_SUBJECT_MAX_BYTES),
      verdict: p.verdict,
      reason: truncateUtf8(p.reason, JUDGE_REASON_MAX_BYTES),
      criteria: p.criteria,
      decidedAt: p.decidedAt,
      similarity: p.similarity,
    })),
  };
}

// The gate never proposes `judgment`: judgments are recorded explicitly (CON-71).
const MEMORY_TYPES: ObservedMemoryType[] = ['semantic', 'episodic', 'procedural', 'preference'];

/**
 * Keeps one Jev request body well under the relay's 64 KB limit (56 KB with the questions):
 * user and assistant text 16 KB each (head and tail), a candidate memory's text 1 KB.
 */
const STATE_TEXT_MAX_BYTES = 16 * 1024;
const CANDIDATE_TEXT_MAX_BYTES = 1024;
/** The adaptive stop's request: at most 20 memories of 1 KB and 20 stubs, well under 56 KB. */
const SUFFICIENT_QUERY_MAX_BYTES = 2 * 1024;
const SUFFICIENT_STUB_MAX_BYTES = 256;

function obsState(obs: Observation) {
  return {
    user: capUtf8(obs.userText, STATE_TEXT_MAX_BYTES),
    assistant: capUtf8(obs.assistantText, STATE_TEXT_MAX_BYTES),
    tools: obs.toolSummaries
      .slice(0, TOOL_SUMMARIES_MAX)
      .map((t) => truncateUtf8(t, TOOL_SUMMARY_MAX_BYTES)),
    at: obs.at,
  };
}

/** Sends one state and its questions to a vendor, and gives back the answers by question id. */
export type Ask = (
  state: unknown,
  questions: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

// The three question types of the System One wire format, which every vendor here takes.
const noul = (instructions: string) => ({ type: 'noul', instructions });
const score = (instructions: string, criteria: readonly string[]) => ({
  type: 'score',
  instructions,
  criteria,
});
const choice = (instructions: string, criteria: Readonly<Record<string, string>>) => ({
  type: 'choice',
  instructions,
  criteria,
});

/**
 * Oort's decisions over any vendor that speaks System One: one `send` per stage. `storeAt` is the
 * model's own cut-off for `should_store`; without it core uses 0.5.
 */
export function systemOneController(
  vendor: DecideVendor,
  send: Ask,
  storeAt?: number,
): DecisionController {
  const ask = async (state: unknown, questions: Record<string, unknown>): Promise<Answers> => ({
    vendor,
    byId: await send(state, questions),
  });

  return {
    async gate(obs: Observation): Promise<GateDecision> {
      const questions: Record<string, unknown> = {
        should_store: noul(SHOULD_STORE_INSTRUCTIONS),
        salience: score(SALIENCE_INSTRUCTIONS, [...SALIENCE_LEVELS]),
      };
      for (const t of MEMORY_TYPES) questions[`type_${t}`] = noul(TYPE_INSTRUCTIONS[t]);
      questions['volatile'] = noul(VOLATILE_INSTRUCTIONS);

      const answers = await ask(obsState(obs), questions);
      const decisions: Decision[] = [];
      // The other questions, `sufficient` below included, are recorded as yes from 0.5 with every
      // model: only `should_store` was measured at another value.
      const yesNo = (question: string, p: number, yesAt = 0.5) =>
        decisions.push({
          stage: 'gate',
          question,
          answer: p >= yesAt ? 'yes' : 'no',
          probability: p,
        });

      const shouldStore = noulOf(answers, 'should_store');
      yesNo('should_store', shouldStore, storeAt);
      const store = { shouldStore, ...(storeAt !== undefined && { storeAt }) };

      const sal = scoreOf(answers, 'salience');
      const s = clamp(sal.score, 0, 3);
      const level = Math.round(s);
      const lp = sal.probabilities[String(level)];
      if (!isProb(lp)) throw bad(answers.vendor);
      decisions.push({
        stage: 'gate',
        question: 'salience',
        answer: SALIENCE_NAMES[level]!,
        probability: lp,
      });

      const types: Partial<Record<MemoryType, number>> = {};
      for (const t of MEMORY_TYPES) {
        const p = noulOf(answers, `type_${t}`);
        types[t] = p;
        yesNo(`type_${t}`, p);
      }
      // Recorded on the memory: recall marks a volatile fact that has not been confirmed lately.
      // A hint, not a requirement: an answer without it (an older relay) still gates.
      if (answers.byId['volatile'] === undefined) {
        return { ...store, salience: 0.1 + 0.3 * s, types, decisions };
      }
      const volatile = noulOf(answers, 'volatile');
      yesNo('volatile', volatile);
      return { ...store, salience: 0.1 + 0.3 * s, types, volatile, decisions };
    },

    async reconcile(obs: Observation, candidates: Memory[]): Promise<ReconcileDecision[]> {
      const one = (
        question: string,
        candidateId: string | null,
        a: ReturnType<typeof choiceOf>,
      ) => ({
        candidateId,
        action: a.action,
        probability: a.probability,
        decisions: [{ stage: 'reconcile', question, answer: a.action, probability: a.probability }],
      });

      if (candidates.length === 0) {
        const answers = await ask(
          { observation: obsState(obs), candidates: [] },
          { novel: choice(NOVEL_INSTRUCTIONS, NOVEL_CRITERIA) },
        );
        return [one('novel', null, choiceOf(answers, 'novel'))];
      }

      const questions: Record<string, unknown> = {};
      candidates.forEach((_, i) => {
        questions[`c${i}`] = choice(reconcileInstructions(i), RECONCILE_CRITERIA);
      });
      const state = {
        observation: obsState(obs),
        candidates: candidates.map((m) => ({
          id: m.id,
          text: truncateUtf8(m.text, CANDIDATE_TEXT_MAX_BYTES),
          type: m.type,
          validFrom: m.validFrom,
        })),
      };
      const answers = await ask(state, questions);
      return candidates.map((m, i) => one(`c${i}`, m.id, choiceOf(answers, `c${i}`)));
    },

    /**
     * Judgment memory (CON-71): one Choice over the verdicts, with the item and the precedents
     * (their reasons verbatim, cut to size) as state. Links (`ref`) are not sent.
     */
    async judge(req: JudgeRequest): Promise<JudgeChoice> {
      const verdicts = [...new Set(req.verdicts)];
      if (verdicts.length < 2 || req.precedents.length === 0) throw bad(vendor);
      const criteria = Object.fromEntries(verdicts.map((v) => [v, verdictCriterion(v)]));
      const answers = await ask(judgeState(req), {
        verdict: choice(JUDGE_INSTRUCTIONS, criteria),
      });
      const a = labelChoiceOf(answers, 'verdict', verdicts);
      return {
        verdict: a.label,
        probability: a.probability,
        probabilities: a.probabilities,
        decisions: [
          { stage: 'judge', question: 'verdict', answer: a.label, probability: a.probability },
        ],
      };
    },

    /**
     * The adaptive stop (CON-17): one Noul over the query, the reranked memories' text (cut to
     * size, ids left out) and the cold matches' stubs.
     */
    async sufficient(req: SufficiencyRequest): Promise<SufficiencyDecision> {
      const state = {
        query: truncateUtf8(req.query, SUFFICIENT_QUERY_MAX_BYTES),
        memories: req.memories.slice(0, 20).map((m) => ({
          text: truncateUtf8(m.text, CANDIDATE_TEXT_MAX_BYTES),
          ...(m.score !== undefined && { score: m.score }),
        })),
        cold: req.cold
          .slice(0, 20)
          .map((c) => ({ stub: truncateUtf8(c.stub, SUFFICIENT_STUB_MAX_BYTES) })),
      };
      const answers = await ask(state, { sufficient: noul(SUFFICIENT_INSTRUCTIONS) });
      const p = noulOf(answers, 'sufficient');
      return {
        probability: p,
        decisions: [
          {
            stage: 'recall',
            question: 'sufficient',
            answer: p >= 0.5 ? 'yes' : 'no',
            probability: p,
          },
        ],
      };
    },

    async reconcileMany(items) {
      // One call for several facts, split where one request would outgrow a cap.
      const out: ReconcileDecision[][] = [];
      let chunk: number[] = [];
      const flush = async () => {
        if (chunk.length === 0) return;
        out.push(...(await reconcileChunk(chunk.map((j) => items[j]!))));
        chunk = [];
      };
      for (let j = 0; j < items.length; j++) {
        const next = manyRequest([...chunk, j].map((k) => items[k]!));
        const tooMany = Object.keys(next.questions).length > MANY_REQUEST_MAX_QUESTIONS;
        if (chunk.length > 0 && (tooMany || requestBytes(next) > MANY_REQUEST_MAX_BYTES))
          await flush();
        chunk.push(j);
      }
      await flush();
      return out;
    },
  };

  async function reconcileChunk(
    items: { obs: Observation; candidates: Memory[] }[],
  ): Promise<ReconcileDecision[][]> {
    const { state, questions } = manyRequest(items);
    const answers = await ask(state, questions);
    return items.map((it, j) => {
      const one = (question: string, candidateId: string | null) => {
        const a = choiceOf(answers, question);
        return {
          candidateId,
          action: a.action,
          probability: a.probability,
          decisions: [
            { stage: 'reconcile', question, answer: a.action, probability: a.probability },
          ],
        };
      };
      if (it.candidates.length === 0) return [one(`f${j}_novel`, null)];
      return it.candidates.map((m, i) => one(`f${j}_c${i}`, m.id));
    });
  }
}

/** Keeps a batched reconcile body under the relay's 56 KB, with room for the request envelope. */
const MANY_REQUEST_MAX_BYTES = 48 * 1024;
/** The relay refuses a call with more questions. */
const MANY_REQUEST_MAX_QUESTIONS = 32;

const requestBytes = (r: unknown): number => new TextEncoder().encode(JSON.stringify(r)).byteLength;

function manyRequest(items: { obs: Observation; candidates: Memory[] }[]) {
  const questions: Record<string, unknown> = {};
  items.forEach((it, j) => {
    if (it.candidates.length === 0) {
      questions[`f${j}_novel`] = choice(novelManyInstructions(j), NOVEL_CRITERIA);
    } else {
      it.candidates.forEach((_, i) => {
        questions[`f${j}_c${i}`] = choice(reconcileManyInstructions(j, i), RECONCILE_CRITERIA);
      });
    }
  });
  const state = {
    facts: items.map((it) => ({
      observation: obsState(it.obs),
      candidates: it.candidates.map((m) => ({
        id: m.id,
        text: truncateUtf8(m.text, CANDIDATE_TEXT_MAX_BYTES),
        type: m.type,
        validFrom: m.validFrom,
      })),
    })),
  };
  return { state, questions };
}
