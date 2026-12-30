import { randomUUID } from 'node:crypto';
import type {
  DecisionController,
  Embedder,
  GateDecision,
  MemoryStore,
  MemoryWriter,
  Observation,
  ReconcileAction,
  ReconcileDecision,
  ScopeFilter,
  WrittenMemory,
} from './adapters.js';
import type { ResolvedConfig } from './config.js';
import { addressed, addressOf, nodeKey, nodeOf } from './address.js';
import {
  assertGrant,
  GrantError,
  grantWrites,
  homeAddress,
  localGrant,
  type Grant,
  type Home,
} from './grant.js';
import { CONTRADICTS } from './levels.js';
import { capObservation } from './cap.js';
import { changeMemory, writeAllUnchanged } from './guarded.js';
import { textSaidAt, touched, withLateText, withSaidAt } from './late.js';
import { isJudgment, type Decision, type Memory, type Scope } from './model.js';
import { checkPlace, frameOf, placeDistance, type Place } from './place.js';
import { scrubObservation } from './scrub.js';
import {
  carriedEnd,
  carriedInterval,
  checkWriterDate,
  endBy,
  factInterval,
  intervalDecision,
  startBefore,
  utcOffset,
} from './temporal.js';
import { checkOccurrences, occurrencesOf, type Occurrence } from './event-time.js';
import { tokenizeLexical } from './tokenize.js';

export type MemoryOutcomeKind =
  'skipped' | 'reinforced' | 'added' | 'updated' | 'superseded' | 'corrected';

/** The actions that write: UPDATE is read as REFINE. */
type WriteAction = 'ADD' | 'REFINE' | 'SUPERSEDE' | 'CORRECT';

/** How the writer is asked to author each action; its interface predates REFINE and CORRECT. */
const WRITER_ACTION = {
  ADD: 'ADD',
  REFINE: 'UPDATE',
  SUPERSEDE: 'SUPERSEDE',
  CORRECT: 'SUPERSEDE',
} as const;

const OUTCOME = {
  ADD: 'added',
  REFINE: 'updated',
  SUPERSEDE: 'superseded',
  CORRECT: 'corrected',
} as const;

/** What happened to one memory the turn produced. */
export interface MemoryOutcome {
  outcome: MemoryOutcomeKind;
  memoryId?: string;
  /**
   * Why it was skipped: `secret`, `no-facts`, `late` or `forgotten`. A late turn refines or
   * corrects a memory (`memoryId`) whose text a newer turn wrote: that text stays, and the memory's
   * decisions keep what the late turn said (`refine` or `correct` / `late-text`). `forgotten`: that
   * memory, or one that the turn only repeated, was forgotten while the turn was saved.
   */
  reason?: string;
}

export interface ObserveResult {
  /** The turn's headline: the first memory that was not skipped, else `skipped`. */
  outcome: MemoryOutcomeKind;
  memoryId?: string;
  decisions: Decision[];
  /** Why the observation was skipped, when a stage other than the gate decided so. */
  reason?: string;
  /** One entry per memory the turn produced, in the writer's order (one for a single-memory writer). */
  memories: MemoryOutcome[];
  /** `memories` counted by outcome. */
  counts: Partial<Record<MemoryOutcomeKind, number>>;
}

function countOf(ms: MemoryOutcome[]): ObserveResult['counts'] {
  const counts: ObserveResult['counts'] = {};
  for (const m of ms) counts[m.outcome] = (counts[m.outcome] ?? 0) + 1;
  return counts;
}

/** A one-memory result (the gate, a secret, or the single-memory path). */
function single(m: MemoryOutcome, decisions: Decision[]): ObserveResult {
  return {
    ...m,
    decisions,
    memories: [m],
    counts: countOf([m]),
  };
}

export interface ObserveDeps {
  store: MemoryStore;
  embed: Embedder;
  decide: DecisionController;
  write: MemoryWriter;
  config: ResolvedConfig;
  now?: Date;
  /** Recorded on `source.harness`; defaults to "unknown". */
  harness?: string;
  /**
   * Where new memories land (spec 5.1): the person's Planet (default) or, for an agent configured
   * as a Star, `scope.agentId`'s own Star. Candidates come from both. A memory is only ever
   * superseded, corrected or refined in the home node, and an agent whose home is its Star never
   * writes the Planet at all: a Planet memory it re-observes gets an access record (activation),
   * never a confirmation or an edit.
   */
  home?: Home;
  /**
   * The grant to read and write with, instead of `localGrant(scope, { home })` (CON-108: an end
   * user's Planet-only grant, which has no Star). It must name `scope`'s principal; new memories
   * land in its home node.
   */
  grant?: Grant;
}

/**
 * Still believed and not yet ended at `now`. Unlike `isCurrent` it ignores
 * `validFrom`: a fact observed with a start in the future is still a live
 * candidate for reinforcement or supersession.
 */
function isLive(m: Memory, now: Date): boolean {
  return m.expiredAt === null && (m.validTo === null || Date.parse(m.validTo) > now.getTime());
}

/**
 * Gate-stage reinforcement match floor. When the gate says "do not store", a
 * lexical hit is reinforced only if the turn shares at least
 * `REINFORCE_MIN_SHARED` distinct lexical tokens with the memory's text, and
 * those make up at least `REINFORCE_MIN_CONTAINMENT` of the memory's distinct
 * tokens. An any-token match is a coincidence, not a re-observation.
 */
export const REINFORCE_MIN_SHARED = 3;
export const REINFORCE_MIN_CONTAINMENT = 0.5;

/** True when `turn` (distinct lexical tokens) clears the gate-stage floor for `m`. */
function strongMatch(turn: ReadonlySet<string>, m: Memory): boolean {
  const own = new Set(tokenizeLexical(m.text));
  let shared = 0;
  for (const t of own) if (turn.has(t)) shared++;
  return shared >= REINFORCE_MIN_SHARED && shared >= REINFORCE_MIN_CONTAINMENT * own.size;
}

/**
 * What a decision about `m`, and words written with `m` as the prior, rest on. While this is the
 * same they still stand, whatever else changed: a pin, an access, a tier, a link to what it
 * replaced.
 */
const claimOf = (m: Memory): string =>
  JSON.stringify([
    m.text,
    m.stub,
    m.entities,
    m.validFrom,
    m.validTo,
    m.expiredAt,
    m.supersededBy,
    textSaidAt(m),
  ]);

/**
 * Whether `m` is a plan that has not begun at `at` (epoch ms): one text of it, or of the version it
 * corrected, stated a start ahead together with an end, and the last start stated is still ahead.
 * An end is never joined with a start from another text: a price that holds until December, and is
 * then given a start ahead, still holds.
 */
async function isAhead(store: MemoryStore, grant: Grant, m: Memory, at: number): Promise<boolean> {
  const was = m.supersedes === null ? null : await store.get(grant, m.supersedes);
  const decisions = [
    ...(was?.endReason === 'corrected' ? was.source.decisions : []),
    ...m.source.decisions,
  ];
  if (!(Date.parse(carriedInterval(decisions).validFrom ?? '') > at)) return false;
  // A range that had begun when it was said starts where the memory does.
  const from = Date.parse(m.validFrom);
  return decisions
    .map((d) => carriedInterval([d]))
    .some(
      ({ validFrom, validTo }) =>
        validFrom !== undefined &&
        validTo !== undefined &&
        (from > at || Date.parse(validFrom) > from),
    );
}

/** The time of a save that began at `now` and waits for models, during which others write too. */
interface Clock {
  /** What time it is, in epoch ms: a time after this is still to come. */
  read(): number;
  /** `m` was changed while the save ran, so the time of that change has come. */
  saw(m: Memory): void;
  /** When a save about `m` lands: `now`, or `m`'s last change if that came later. */
  at(m: Memory): string;
  /** The same as `m`'s new `updatedAt`: never the one it has, which would hide the change. */
  after(m: Memory): string;
}

function clockFrom(now: Date): Clock {
  // `now` can be the caller's own clock: only how long the save has run is read off the machine's.
  const offset = now.getTime() - Date.now();
  let seen = now.getTime();
  const read = () => Math.max(seen, Date.now() + offset);
  /** `now`, or `step` ms past the last change of `m` when that is later and not still to come. */
  const past = (m: Memory, step: number): string => {
    const changed = Date.parse(m.updatedAt);
    const later = changed + step > now.getTime() && changed <= read();
    return (later ? new Date(changed + step) : now).toISOString();
  };
  return {
    read,
    saw: (m) => {
      const changed = Date.parse(m.updatedAt);
      if (changed > seen) seen = changed;
    },
    at: (m) => past(m, 0),
    after: (m) => past(m, 1),
  };
}

/** Every word of `text` is in `m`, so `m` most likely says it. */
function says(m: Memory, text: string): boolean {
  const own = new Set(tokenizeLexical(m.text));
  return tokenizeLexical(text).every((t) => own.has(t));
}

/** For a controller that names no cut-off of its own (`GateDecision.storeAt`). */
const GATE_THRESHOLD = 0.5;
const HOT_SALIENCE = 0.8;
/** How many live matches a turn is compared with. */
const CANDIDATES = 5;
/** The same with the memories that ended matches lead to; the longest texts still fit one request. */
const CANDIDATES_MAX = 7;
/** How many memories one lookup reads at most to follow replaced ones to their current memory. */
const CHAIN_READS = 256;

function filterFor(scope: Scope): ScopeFilter {
  const projectIds = [...new Set<string | null>([scope.projectId ?? null, null])];
  return { orgId: scope.orgId, customerId: scope.customerId, agentId: scope.agentId, projectIds };
}

/**
 * Live candidates for `text`: the nearest live matches, dense then lexical, and after them the
 * current memories that nearer ended matches were replaced by (CON-233). Stores ignore temporal
 * validity, and the versions of a fact that changed often say almost the same: they can take every
 * place in both searches, and the fact's current memory is then found only through them. Never one
 * in `except`.
 */
async function candidatesFor(
  store: MemoryStore,
  text: string,
  v: Int8Array,
  grant: Grant,
  now: Date,
  except: ReadonlySet<string> = new Set(),
): Promise<Memory[]> {
  const [dense, lexical] = await Promise.all([
    store.dense(grant, v, CANDIDATES * 2),
    store.lexical(grant, text, CANDIDATES * 2),
  ]);
  const ids = [...new Set([...dense, ...lexical].map((h) => h.id))];
  const live: Memory[] = [];
  const ended: Memory[] = [];
  for (const id of ids) {
    const m = await store.get(grant, id);
    // A judgment (CON-71) is the expert's own words: the write path never refines, supersedes or
    // corrects one. Only the judgment commands change it.
    if (m === null || isJudgment(m) || except.has(id)) continue;
    (isLive(m, now) ? live : ended).push(m);
    if (live.length === CANDIDATES) break;
  }
  const current = await currentOf(store, grant, ended, live, now);
  return [...live, ...current.filter((m) => !except.has(m.id))].slice(0, CANDIDATES_MAX);
}

/**
 * The live memories, other than those in `live`, that the `ended` ones lead to through
 * `supersededBy`, in the order of `ended`. A chain leads nowhere when it ends with nothing live, at
 * a judgment, at a memory the grant does not read, or in a loop.
 *
 * The newest is followed first: it is the nearest to its current memory, and an older version of
 * the same fact then stops where that walk began. So `CHAIN_READS` is enough for a chain far longer
 * than itself, unless every match is among its oldest versions. The chains of one lookup share it.
 */
async function currentOf(
  store: MemoryStore,
  grant: Grant,
  ended: Memory[],
  live: Memory[],
  now: Date,
): Promise<Memory[]> {
  const known = new Map([...live, ...ended].map((m) => [m.id, m]));
  let reads = 0;
  const replacing = async (m: Memory): Promise<Memory | null> => {
    if (m.supersededBy === null) return null;
    const seen = known.get(m.supersededBy);
    if (seen !== undefined) return seen;
    if (reads === CHAIN_READS) return null;
    reads++;
    const next = await store.get(grant, m.supersededBy);
    if (next === null || isJudgment(next)) return null;
    known.set(next.id, next);
    return next;
  };
  /** What each memory passed so far leads to; null while its own walk is under way. */
  const leadsTo = new Map<string, Memory | null>();
  for (const from of ended.toSorted((x, y) => Date.parse(y.validFrom) - Date.parse(x.validFrom))) {
    const passed: string[] = [];
    let m: Memory | null = from;
    while (m !== null && !isLive(m, now) && !leadsTo.has(m.id)) {
      leadsTo.set(m.id, null);
      passed.push(m.id);
      m = await replacing(m);
    }
    const end = m === null || isLive(m, now) ? m : (leadsTo.get(m.id) ?? null);
    for (const id of passed) leadsTo.set(id, end);
  }
  const found = new Set<Memory>();
  for (const { id } of ended) {
    const current = leadsTo.get(id) ?? null;
    if (current !== null && !live.includes(current)) found.add(current);
  }
  return [...found];
}

/** How sure an answer that acts on a memory must be to be applied before a more probable ADD. */
export const ACT_THRESHOLD = 0.8;

/**
 * The one answer `observe` applies, or undefined when they are all NOOP. Each answer is about one
 * memory: an ADD says the fact is something other than that memory, which does not contradict an
 * answer that confirms, rewrites or ends another. So the most probable of those is applied first,
 * from `ACT_THRESHOLD` up. Below it the most probable answer that is not NOOP is: a memory
 * replaced by mistake is hidden, while one missed is still there beside the new fact.
 */
export function answerToApply<T extends { action: ReconcileAction; probability: number }>(
  answers: readonly T[],
): (T & { action: Exclude<ReconcileAction, 'NOOP'> }) | undefined {
  type Other = T & { action: Exclude<ReconcileAction, 'NOOP'> };
  const others = answers.filter((a): a is Other => a.action !== 'NOOP');
  const sure = others.filter((a) => a.action !== 'ADD' && a.probability >= ACT_THRESHOLD);
  return (sure.length > 0 ? sure : others).reduce<Other | undefined>(
    (best, a) => (best === undefined || a.probability > best.probability ? a : best),
    undefined,
  );
}

/** The memories a fact was compared with, and what the decision model answered about each. */
interface Decided {
  candidates: Memory[];
  rs: ReconcileDecision[];
}

/** The answer that asks for a memory of its own, whatever else is stored. */
const ON_ITS_OWN: Decided = {
  candidates: [],
  rs: [{ candidateId: null, action: 'ADD', probability: 1, decisions: [] }],
};

interface ApplyArgs {
  obs: Observation;
  scope: Scope;
  /** What the store lets this observation read and write (its project plus global). */
  grant: Grant;
  deps: ObserveDeps;
  now: Date;
  clock: Clock;
  salience: number;
  /** Decisions recorded so far (the gate's); extended with this memory's own. */
  decisions: Decision[];
  embedding: Int8Array;
  /** Authors the memory once the action and prior are known. */
  author: (action: 'ADD' | 'UPDATE' | 'SUPERSEDE', prior?: Memory) => Promise<WrittenMemory>;
  /** What earlier facts of this turn wrote, ended or rewrote (the multi path). */
  claimed?: Set<string>;
  /** What earlier facts of this turn only confirmed: a later one never ends or rewrites it. */
  confirmed?: Set<string>;
  /** All candidates NOOP means a new fact, not a skip (the multi path: the writer kept it). */
  noopMeansNew?: boolean;
}

/**
 * Applies what was decided about one fact. The models take seconds, and a forget or another save
 * can change the memory it is about meanwhile (CON-231). Then nothing is written, and the fact is
 * decided again from the memories as they are now (`again`), as if its save had begun after that
 * change. When that one changes too, the fact becomes a memory of its own: that depends on no other
 * memory, so this ends, and what was said is kept.
 *
 * Nothing of a try that was given up is carried over, for its words can be those of the memory
 * as it was: not what the writer wrote, and no decision.
 */
async function apply(
  a: ApplyArgs,
  first: Decided,
  again: () => Promise<Decided>,
): Promise<MemoryOutcome> {
  const before = a.decisions.length;
  // A turn that had something to write still has it when no memory is about it any more. One that
  // only repeated a memory does not.
  const wrote = answerToApply(first.rs)?.action !== 'REINFORCE';
  const retry: ApplyArgs = { ...a, noopMeansNew: a.noopMeansNew === true || wrote };
  const tries: [changed: string | undefined, decide: () => Decided | Promise<Decided>][] = [
    [undefined, () => first],
    ['decided-again', again],
    ['add-instead', () => ON_ITS_OWN],
  ];
  for (const [changed, decide] of tries) {
    a.decisions.splice(before);
    const decided = await decide();
    a.decisions.push(...decided.rs.flatMap((r) => r.decisions));
    const done = await attempt(changed === undefined ? a : retry, decided, changed);
    if (done !== undefined) return done;
  }
  throw new Error('observe: a memory of its own was refused as changed');
}

/**
 * Applies one reconcile decision: reinforce, or write and link a new memory. Undefined, with
 * nothing written, when a memory it is about changed since it was read. `changed` says how such a
 * change to an earlier try was met, and is recorded.
 */
async function attempt(
  a: ApplyArgs,
  { candidates, rs }: Decided,
  changed: string | undefined,
): Promise<MemoryOutcome | undefined> {
  const { obs, scope, grant, deps, now, clock, decisions } = a;
  const { store } = deps;
  // Decisions from here on are this memory's own (the turn's gate and reconcile come before).
  const firstOwn = decisions.length;
  if (changed !== undefined) {
    decisions.push({
      stage: 'write',
      question: 'changed-meanwhile',
      answer: changed,
      probability: 1,
    });
  }
  let best = answerToApply(rs);
  if (best === undefined && a.noopMeansNew === true && rs.length > 0) {
    // Every candidate is unrelated. The writer already said this is a fact worth keeping,
    // so it is new, not noise: a store almost always has *some* nearest neighbour.
    decisions.push({
      stage: 'reconcile',
      question: 'all-unrelated',
      answer: 'ADD',
      probability: 1,
    });
    best = { candidateId: null, action: 'ADD', probability: 1, decisions: [] };
  }
  if (best === undefined) return { outcome: 'skipped' };

  if (best.action === 'REINFORCE') {
    const id = best.candidateId;
    const target = candidates.find((c) => c.id === id);
    if (target === undefined) return { outcome: 'skipped' };
    // Seen somewhere else (CON-84): a new memory, rather than drop where it was seen. Whether
    // this is a move (a supersede) is Spatial 2's to decide.
    let why = { stage: 'place', question: 'elsewhere' };
    if (!elsewhere(obs.place, target.place)) {
      const m = await store.get(grant, target.id);
      // The turn said no more than a memory that was forgotten meanwhile: it stays forgotten.
      const gone = { outcome: 'skipped', memoryId: target.id, reason: 'forgotten' } as const;
      if (m === null) return gone;
      const same = claimOf(m) === claimOf(target);
      if (!same && a.claimed?.has(m.id) !== true) {
        clock.saw(m);
        return undefined;
      }
      // An earlier fact of this turn rewrote the memory, or ended it and wrote another in its place.
      // What this one says is then stored nowhere, unless the new text says it too and is current
      // for as long. One that starts later is only when the old memory holds until then. A turn with
      // several facts has them worded already.
      const by = m.supersededBy;
      const next = same || by === null ? m : a.claimed?.has(by) ? await store.get(grant, by) : null;
      const stays =
        next !== null &&
        isLive(next, now) &&
        (next.validTo === null || next.validTo === target.validTo) &&
        (Date.parse(next.validFrom) <= now.getTime() ||
          (isLive(m, now) && m.validTo === next.validFrom));
      if (next !== null && (same || (stays && says(next, (await a.author('ADD')).text)))) {
        // Confirming writes the memory: only where this agent may write (a Star agent reinforces a
        // Planet memory's activation but never edits it).
        if (grantWrites(grant, next)) {
          const confirmed = { ...next, lastConfirmedAt: now.toISOString() };
          if (!(await writeAllUnchanged(store, grant, [confirmed], [next]))) {
            return (await store.get(grant, next.id)) === null ? gone : undefined;
          }
        }
        await store.recordAccess(grant, [next.id], now);
        a.confirmed?.add(next.id);
        return { outcome: 'reinforced', memoryId: next.id };
      }
      why = { stage: 'write', question: 'prior-claimed' };
    }
    decisions.push({ ...why, answer: 'add-instead', probability: 1 });
    best = { ...best, candidateId: null, action: 'ADD' };
  }

  const chosen = best;
  let action: WriteAction =
    chosen.action === 'UPDATE'
      ? 'REFINE'
      : (chosen.action as Exclude<typeof chosen.action, 'REINFORCE'>);
  let prior = action === 'ADD' ? undefined : candidates.find((c) => c.id === chosen.candidateId);
  /** What this turn changes, also where it may not end that itself (below). */
  const changes = action === 'SUPERSEDE' ? prior : undefined;
  if (prior !== undefined && nodeKey(nodeOf(addressOf(prior))) !== nodeKey(grant.home)) {
    // The prior lives in another node (the Planet, for an agent writing to its Star, or the
    // reverse). A write never edits a memory outside its home node: the observation becomes a
    // memory of its own there. A contradiction is recorded, so recall can rank the narrower of the
    // two first and label the other (spec 7.2). Reinforcing it (above) stays allowed.
    decisions.push({
      stage: 'level',
      question: 'other-node',
      answer: 'add-instead',
      probability: 1,
    });
    if (action === 'SUPERSEDE' || action === 'CORRECT') {
      decisions.push({ ...CONTRADICTS, answer: prior.id, probability: best.probability });
    }
    prior = undefined;
  }
  if (prior !== undefined && (prior.scope.projectId ?? null) !== (scope.projectId ?? null)) {
    // Candidates include global memories. A project's observation must not end or
    // rewrite a fact another scope (every project, for a global one) relies on, so it
    // becomes the project's own memory instead. Reinforcing it (above) stays allowed.
    decisions.push({
      stage: 'scope',
      question: 'cross-scope-target',
      answer: 'add-instead',
      probability: 1,
    });
    prior = undefined;
  }
  if (prior !== undefined && (a.claimed?.has(prior.id) || a.confirmed?.has(prior.id))) {
    // An earlier fact of this turn has this prior already: this one stands on its own.
    decisions.push({
      stage: 'write',
      question: 'prior-claimed',
      answer: 'add-instead',
      probability: 1,
    });
    prior = undefined;
  }
  if (action !== 'ADD' && prior === undefined) action = 'ADD';

  // The turn's time and UTC offset: relative dates are read in the offset the turn was written
  // in. A turn with no usable timestamp starts now: an empty or unparseable validFrom would make
  // the memory never current (and consolidation would evict it).
  const usable = !Number.isNaN(Date.parse(obs.at));
  const turnAt = usable ? new Date(obs.at) : now;
  const offset = usable ? (utcOffset(obs.at) ?? 0) : 0;

  // When it was said: no later than now, so a turn from a clock that runs ahead does not make the
  // ones after it late. Two such turns are in the order they are saved.
  const saidAt = Math.min(turnAt.getTime(), now.getTime());

  // Said before the prior's text was (CON-229): this turn never ends or rewrites it, so it does
  // not claim it either. Two turns of one time are in order: the one saved last wins. A time that
  // is still to come (saved by a clock that ran ahead) orders nothing, or it would hold until then.
  const isLate = (m: Memory): boolean => {
    const textAt = textSaidAt(m);
    return saidAt < textAt && textAt <= clock.read();
  };
  // Order is the turn's: a turn after the prior that says "since <earlier day>" is an update and
  // becomes current; only a turn that itself arrives late slots in behind the prior. Late is said
  // before the prior's text was, or before the prior starts.
  const isInOrder = (m: Memory): boolean =>
    !isLate(m) && Date.parse(m.validFrom) <= turnAt.getTime();
  if (prior !== undefined && isLate(prior) && action !== 'SUPERSEDE') {
    // The same fact, or a correction of it, from before the text it meets: the newer text stays,
    // and what this turn said goes in its decisions. Authored on its own, not merged with the prior.
    decisions.push({
      stage: 'temporal',
      question: 'order',
      answer: 'out-of-order',
      probability: 1,
    });
    if (!grantWrites(grant, prior)) throw new GrantError();
    const { text } = dated(obs, await a.author('ADD'), turnAt, offset, decisions);
    const said = {
      stage: action === 'REFINE' ? 'refine' : 'correct',
      text,
      probability: best.probability,
    } as const;
    // Read again: the writer takes seconds, and only the decisions may change here. A newer text
    // saved meanwhile stays, and a memory forgotten meanwhile stays forgotten.
    const add = (m: Memory, at: string) => withLateText(m, said, at);
    if (!(await changeMemory(store, grant, prior.id, now.toISOString(), add))) {
      // The save fails, so a queue or an import tries the turn again.
      throw new Error(`memory ${prior.id} kept changing while a late turn was saved`);
    }
    const kept = (await store.get(grant, prior.id)) !== null;
    return { outcome: 'skipped', memoryId: prior.id, reason: kept ? 'late' : 'forgotten' };
  }

  // A change that goes behind the prior is worded on its own too: what comes after it is not its
  // history, and a forget of the prior would leave those words behind.
  const behind = action === 'SUPERSEDE' && prior !== undefined && !isInOrder(prior);
  const authored = await (behind ? a.author('ADD') : a.author(WRITER_ACTION[action], prior));

  // Read again (CON-231): the snapshot is from before the models were asked, and from before this
  // turn wrote anything. What goes behind a newer prior rests on none of its words, only on it
  // being the newer one.
  if (prior !== undefined) {
    const m = await store.get(grant, prior.id);
    if (m === null) return undefined;
    if (m.updatedAt !== prior.updatedAt) clock.saw(m);
    const stands = claimOf(m) === claimOf(prior) || (behind && isLate(m));
    if (!stands) return undefined;
    prior = m;
  }
  const late = prior !== undefined && isLate(prior);
  const iso = prior === undefined ? now.toISOString() : clock.at(prior);

  const w = dated(obs, authored, turnAt, offset, decisions);
  const id = randomUUID();
  /** Lands `next` together, unless one of the memories in `was`, or the prior, changed. */
  const write = async (
    memoryId: string,
    next: Memory[],
    was: Memory[] = [],
  ): Promise<MemoryOutcome | undefined> => {
    const read = prior === undefined ? was : [prior, ...was];
    if (!(await writeAllUnchanged(store, grant, next, read))) return undefined;
    a.claimed?.add(memoryId);
    if (prior !== undefined && !late) a.claimed?.add(prior.id);
    return { outcome: OUTCOME[action], memoryId };
  };
  const writeDecision: Decision = {
    stage: 'write',
    question: 'action',
    answer: action,
    probability: best.probability,
  };

  // The fact's own bounds ("until Friday", "starting next week"), resolved in code.
  const bounds = factInterval(w.text, turnAt, offset);
  decisions.push(...intervalDecision(bounds));
  const validTo = bounds.validTo ?? null;
  const ahead = bounds.validFrom !== undefined && Date.parse(bounds.validFrom) > turnAt.getTime();
  // A plan ("on vacation from December 20 until January 5") is known from when it is said; the start
  // it states stays in the `interval` decision. A start with no end is waited for, and so is a
  // change of anything else, which holds until then or its own end. A change of a plan that has not
  // begun is that plan, moved, and a plan itself.
  let isPlan = ahead && bounds.validTo !== undefined;
  if (isPlan && changes !== undefined) {
    // A late turn changes what was there when it was said, not what it was matched with.
    const wasThere = (m: Memory): boolean => Date.parse(m.validFrom) <= turnAt.getTime();
    let m: Memory | null = changes;
    for (let n = 0; late && m !== null && !wasThere(m) && n < CHAIN_READS; n++) {
      m = m.supersedes === null ? null : await store.get(grant, m.supersedes);
    }
    isPlan = m === null || (await isAhead(store, grant, m, turnAt.getTime()));
  }
  const from = (isPlan ? undefined : bounds.validFrom) ?? turnAt.toISOString();
  const validFrom = startBefore(from, validTo);
  // A prior that still waits is followed by what starts later, and gives its place to the plan it
  // was. Anything else goes in before it.
  const inOrder =
    prior === undefined ||
    isInOrder(prior) ||
    (!late && (isPlan || Date.parse(validFrom) >= Date.parse(prior.validFrom)));
  // The start of `m` rewritten or corrected. One that is current stays so: a refine never moves it to
  // a later day, a correction only to one that has passed ("since June, not since April").
  const startAfter = (m: Memory): string => {
    const stated = bounds.validFrom ?? m.validFrom;
    const isCurrent = Date.parse(m.validFrom) <= turnAt.getTime();
    const isLater = action === 'CORRECT' ? ahead : Date.parse(stated) > Date.parse(m.validFrom);
    return isCurrent && isLater ? m.validFrom : stated;
  };
  // When what it tells of happened, read against the turn's own time, then the turn's
  // day: recall ranks time questions by it. It never bounds validity.
  const occurred = occurredFor(w.text, turnAt, offset);

  if (action === 'REFINE' && prior !== undefined) {
    // Same fact, more detail: rewrite in place. The earlier wording stays in the decisions, and
    // only this turn's own decisions are appended, so the list grows by a few per refine.
    // A cold memory is promoted: the store drops its cold copy, so hydration can't undo this.
    const to = carriedEnd(bounds, prior.validTo);
    const refined: Memory = {
      ...prior,
      // Its own place, unless this turn says where it is now (CON-84).
      ...(obs.place !== undefined && { place: obs.place }),
      type: w.type,
      text: w.text,
      stub: w.stub,
      entities: w.entities,
      embedding: a.embedding,
      tier: prior.tier === 'cold' ? 'warm' : prior.tier,
      salience: Math.max(prior.salience, a.salience),
      validFrom: startBefore(startAfter(prior), to),
      validTo: to,
      ...(to === null && { endReason: null }),
      // Undefined when the reader failed: the earlier text's event time does not carry over.
      occurred,
      lastConfirmedAt: iso,
      updatedAt: clock.after(prior),
      source: {
        ...prior.source,
        ...(obs.sessionId !== undefined && { sessionId: obs.sessionId }),
        ...(obs.turnRef !== undefined && { turnRef: obs.turnRef }),
        decisions: withSaidAt(
          [
            ...prior.source.decisions,
            ...decisions.slice(0, firstOwn).filter(isVolatileDecision),
            ...best.decisions,
            ...decisions.slice(firstOwn),
            {
              stage: 'refine',
              question: 'previous-text',
              answer: prior.text,
              probability: best.probability,
            },
            writeDecision,
          ],
          saidAt,
        ),
      },
    };
    return write(prior.id, [refined]);
  }

  const base: Memory = {
    id,
    scope,
    // A memory at another level than the Planet carries its address and author.
    ...(grant.home.level !== 'user' &&
      addressed(homeAddress(grant, scope.projectId), { agentId: scope.agentId })),
    type: w.type,
    text: w.text,
    stub: w.stub,
    entities: w.entities,
    salience: a.salience,
    pinned: false,
    tier: a.salience >= HOT_SALIENCE ? 'hot' : 'warm',
    accessLog: { count: 0, recent: [], compactedSum: 0, compactedAt: null },
    validFrom,
    validTo,
    ...(occurred !== undefined && { occurred }),
    expiredAt: null,
    endReason: null,
    lastConfirmedAt: null,
    supersedes: prior?.id ?? null,
    supersededBy: null,
    // The turn's place only: nothing is inherited from a prior (CON-84).
    ...(obs.place !== undefined && { place: obs.place }),
    embedding: a.embedding,
    source: {
      harness: deps.harness ?? 'unknown',
      ...(obs.sessionId !== undefined && { sessionId: obs.sessionId }),
      ...(obs.turnRef !== undefined && { turnRef: obs.turnRef }),
      decisions: [],
    },
    createdAt: iso,
    updatedAt: iso,
  };
  // When the text was said, where `validFrom` does not say it: a correction starts where its prior
  // did, a fact with bounds where its text says, and a turn ahead of the clock was not said then.
  const startsWhenSaid =
    action !== 'CORRECT' &&
    bounds.validFrom === undefined &&
    bounds.validTo === undefined &&
    turnAt <= now;
  const withDecisions = (m: Memory): Memory => {
    const all = [...decisions, writeDecision];
    return {
      ...m,
      source: {
        ...m.source,
        decisions: startsWhenSaid ? all : withSaidAt(all, saidAt),
      },
    };
  };

  if (action === 'CORRECT' && prior !== undefined) {
    // The prior was never true: retract it in transaction time and put the correction in its
    // place in valid time. Its valid interval is left alone, so as-of reads skip it by reason.
    // The correction keeps bounds its own text states, else takes the prior's (see `startAfter`).
    const to = carriedEnd(bounds, prior.validTo);
    const from = startBefore(startAfter(prior), to);
    return write(id, [
      withDecisions({ ...base, validFrom: from, validTo: to }),
      {
        ...prior,
        expiredAt: iso,
        endReason: 'corrected',
        supersededBy: id,
        updatedAt: clock.after(prior),
      },
    ]);
  }

  // Temporal order of the new fact against the one it replaces. `deep` means it is
  // also older than the prior's own predecessor; chains are re-slotted at most one
  // step back (deeper out-of-order chains are a Phase 2 concern).
  let pred: Memory | null = null;
  if (prior !== undefined && !inOrder && prior.supersedes !== null) {
    pred = await store.get(grant, prior.supersedes);
  }
  const deep = pred !== null && Date.parse(validFrom) < Date.parse(pred.validFrom);
  if (prior !== undefined) {
    decisions.push({
      stage: 'temporal',
      question: 'order',
      answer: inOrder ? 'in-order' : deep ? 'out-of-order-deep' : 'out-of-order',
      probability: 1,
    });
  }
  const memory = withDecisions(base);

  // A supersede or out-of-order insert changes several records; they land
  // together in one atomic write so a crash cannot leave a half-linked chain.
  if (prior === undefined) {
    await store.upsert(grant, memory);
    a.claimed?.add(id);
    return { outcome: OUTCOME[action], memoryId: id };
  }
  if (inOrder) {
    // Close the prior where the new fact starts, not where we observed it (but never before the
    // prior's own start, nor after its own end). A fact starting in the future leaves the prior
    // current until then (`expiredAt` stays null; consolidation expires it once `validTo` has
    // passed). One that had not begun never does.
    const closeAt = endBy(
      prior,
      Date.parse(validFrom) > Date.parse(prior.validFrom) ? validFrom : prior.validFrom,
    );
    return write(id, [
      memory,
      {
        ...touched(prior, clock.after(prior)),
        validTo: closeAt,
        expiredAt:
          Date.parse(closeAt) <= Math.max(now.getTime(), Date.parse(prior.validFrom)) ? iso : null,
        endReason: 'superseded',
        supersededBy: id,
      },
    ]);
  }
  if (pred !== null && deep) {
    // Older than the prior's predecessor too: close at the predecessor's start and slot in before it.
    const before = pred.supersedes === null ? null : await store.get(grant, pred.supersedes);
    return write(
      id,
      [
        {
          ...memory,
          validTo: endBy(memory, pred.validFrom),
          expiredAt: iso,
          endReason: 'superseded',
          supersededBy: pred.id,
          supersedes: pred.supersedes,
        },
        { ...touched(pred, clock.after(pred)), supersedes: id },
        ...(before === null ? [] : [{ ...touched(before, clock.after(before)), supersededBy: id }]),
      ],
      before === null ? [pred] : [pred, before],
    );
  }
  // The "new" fact is older than the prior: it slots in before it, already closed. One that
  // starts after the prior did (which a later turn then refined, say) held until that turn.
  const start = Date.parse(validFrom);
  const within = late && start >= Date.parse(prior.validFrom);
  const held = within
    ? new Date(Math.max(start, textSaidAt(prior))).toISOString()
    : prior.validFrom;
  // What came before ends where this fact starts, if it would still hold then: the predecessor,
  // and any other fact of the predecessor's turn. Another fact of this same turn holds beside
  // it, and a corrected one never held. One further back that this grant may not change is left.
  const was: Memory[] = [];
  const before: Memory[] = [];
  const seen = new Set<string>([prior.id]);
  for (let m = pred; m !== null && !seen.has(m.id);) {
    seen.add(m.id);
    const holds = m.endReason !== 'corrected' && !(Date.parse(m.validTo ?? '') <= start);
    const cut = late ? holds && Date.parse(m.validFrom) < start : true;
    if (m !== pred && (!cut || !grantWrites(grant, m))) break;
    was.push(m);
    before.push({
      ...touched(m, clock.after(m)),
      ...(cut && { validTo: endBy(m, validFrom) }),
      ...(m === pred && { supersededBy: id }),
    });
    m = late && m.supersedes !== null ? await store.get(grant, m.supersedes) : null;
  }
  return write(
    id,
    [
      {
        ...memory,
        validTo: endBy(memory, held),
        expiredAt: iso,
        endReason: 'superseded',
        supersededBy: prior.id,
        supersedes: prior.supersedes,
      },
      { ...touched(prior, clock.after(prior)), supersedes: id },
      ...before,
    ],
    was,
  );
}

/**
 * True when a turn seen at `seen` is not a sighting of a memory kept at `known` (CON-84): another
 * place path, another map or frame, or a pose outside the memory's region by more than the two
 * places' combined `sigma`. A turn that names no place is never elsewhere; a place for a memory
 * without one is (it says something the memory does not).
 */
function elsewhere(seen: Place | undefined, known: Place | undefined): boolean {
  if (seen === undefined) return false;
  if (known === undefined) return true;
  let compared = false;
  if (seen.nodeId !== undefined && known.nodeId !== undefined) {
    if (seen.nodeId !== known.nodeId) return true;
    compared = true;
  }
  if (seen.pose !== undefined && seen.mapId !== undefined && known.pose !== undefined) {
    const d = placeDistance(known, {
      mapId: seen.mapId,
      frame: frameOf(seen),
      pose: seen.pose,
      radius: 1,
    });
    if (d === undefined || d > (seen.sigma ?? 0) + (known.sigma ?? 0)) return true;
    compared = true;
  }
  return !compared;
}

/** The gate's volatile answer: recorded on the memory, it is what marks a fact as volatile. */
const isVolatileDecision = (d: Decision): boolean =>
  d.stage === 'gate' && d.question === 'volatile';

/**
 * The writer's absolute date checked against the turn (CON-34): when the turn says "yesterday"
 * and the fact carries one ISO day a day or two off, that day is chrono's reading, not the
 * model's arithmetic. A stated or distant date is kept and the difference logged.
 */
function dated(
  obs: Observation,
  w: WrittenMemory,
  at: Date,
  offset: number,
  decisions: Decision[],
): WrittenMemory {
  const r = checkWriterDate(`${obs.userText}\n${obs.assistantText}`, w.text, at, offset);
  if (r.mismatch !== undefined) {
    decisions.push({
      stage: 'temporal',
      question: 'writer-date',
      answer: `kept ${r.mismatch.written} (turn reads ${r.mismatch.resolved})`,
      probability: 1,
    });
  }
  if (r.fixed === undefined) return w;
  decisions.push({
    stage: 'temporal',
    question: 'writer-date',
    answer: `${r.fixed.from} -> ${r.fixed.to}`,
    probability: 1,
  });
  return { ...w, text: r.text, stub: w.stub.split(r.fixed.from).join(r.fixed.to) };
}

/** The same fact twice (whitespace and case aside) is written once. */
function dedupe(ms: WrittenMemory[]): WrittenMemory[] {
  const seen = new Set<string>();
  return ms.filter((m) => {
    const k = m.text.trim().replace(/\s+/g, ' ').toLowerCase();
    if (k === '' || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** A fact as the decision controller sees it: the claim stands in for the turn. */
function factObservation(obs: Observation, m: WrittenMemory): Observation {
  return { ...obs, userText: m.text, assistantText: '', toolSummaries: [] };
}

/**
 * The asynchronous write path: scrub secrets, gate, look up related memories, reconcile, and
 * only then author the memory. Every decision is recorded on the stored memory.
 *
 * With a writer that has `writeMany` (CON-56), the order is: gate, then one writer call that
 * splits the turn into 1 to `writer.maxMemoriesPerObservation` facts, one embed call for all of
 * them, candidates per fact (all gathered before anything is stored, so facts of one turn never
 * reconcile against each other), one reconcile per fact (or one `reconcileMany` call), and each
 * fact applied on its own. A prior is ended by at most one fact of the turn.
 */
export async function observe(
  raw: Observation,
  scope: Scope,
  deps: ObserveDeps,
): Promise<ObserveResult> {
  // A place is checked before anything else sees the turn (CON-84): a bad one is the caller's
  // error, never a write.
  if (raw.place !== undefined) raw = { ...raw, place: checkPlace(raw.place) };
  // Secrets are scrubbed before any adapter, or the store, sees the text.
  const scrubbed = scrubObservation(raw);
  if (scrubbed.dropped) return single({ outcome: 'skipped', reason: 'secret' }, []);
  // Capped after scrubbing (a secret is never cut in half) and before the gate or writer see it.
  const obs = capObservation(scrubbed.obs);
  const { store, embed, decide, write } = deps;
  const now = deps.now ?? new Date();
  const clock = clockFrom(now);
  const grant =
    deps.grant ?? localGrant(filterFor(scope), deps.home === undefined ? {} : { home: deps.home });
  assertGrant(grant);
  const p = grant.principal;
  if (p.orgId !== scope.orgId || p.customerId !== scope.customerId || p.agentId !== scope.agentId) {
    throw new RangeError("observe: the grant must name the scope's principal");
  }
  const g = await decide.gate(obs);
  const text = `${obs.userText}\n${obs.assistantText}`;

  if (g.shouldStore < (g.storeAt ?? GATE_THRESHOLD)) {
    // Lexical search ignores validity, so look past superseded rows for a live one.
    const turnText = `${obs.userText} ${obs.assistantText}`;
    const turn = new Set(tokenizeLexical(turnText));
    const hits = await store.lexical(grant, turnText, 3);
    for (const hit of hits) {
      const m = await store.get(grant, hit.id);
      if (m === null || !isLive(m, now) || !strongMatch(turn, m)) continue;
      // Seen somewhere else, it is not this memory being confirmed (CON-84). A low-gate turn is
      // not worth a memory of its own, so it is skipped rather than added.
      if (elsewhere(obs.place, m.place)) continue;
      // Activation only: `lastConfirmedAt` is reserved for a decided REINFORCE.
      await store.recordAccess(grant, [m.id], now);
      return single({ outcome: 'reinforced', memoryId: m.id }, g.decisions);
    }
    return single({ outcome: 'skipped' }, g.decisions);
  }

  if (write.writeMany !== undefined) return observeMany(obs, scope, grant, deps, g, now, clock);

  const [vec] = await embed.embed([text], 'document');
  if (vec === undefined) throw new Error('embedder returned no vector for the observation');
  const lookUp = async (): Promise<Decided> => {
    const candidates = await candidatesFor(store, text, vec, grant, now);
    return { candidates, rs: await decide.reconcile(obs, candidates) };
  };
  const decisions = [...g.decisions];
  const args: ApplyArgs = {
    obs,
    scope,
    grant,
    deps,
    now,
    clock,
    salience: g.salience,
    decisions,
    embedding: vec,
    author: (action, prior) => write.write(obs, action, prior),
  };
  return single(await apply(args, await lookUp(), lookUp), decisions);
}

async function observeMany(
  obs: Observation,
  scope: Scope,
  grant: Grant,
  deps: ObserveDeps,
  g: GateDecision,
  now: Date,
  clock: Clock,
): Promise<ObserveResult> {
  const { store, embed, decide } = deps;
  const max = deps.config.writer.maxMemoriesPerObservation;
  const written = dedupe(await deps.write.writeMany!(obs, max)).slice(0, max);
  if (written.length === 0) return single({ outcome: 'skipped', reason: 'no-facts' }, g.decisions);

  const vecs = await embed.embed(
    written.map((m) => m.text),
    'document',
  );
  if (vecs.length !== written.length)
    throw new Error('embedder returned the wrong number of vectors');
  // Every fact's candidates come from the store as it was before this turn wrote anything.
  const facts = await Promise.all(
    written.map(async (m, i) => ({
      m,
      v: vecs[i]!,
      obs: factObservation(obs, m),
      candidates: await candidatesFor(store, m.text, vecs[i]!, grant, now),
    })),
  );
  const rss =
    decide.reconcileMany !== undefined
      ? await decide.reconcileMany(facts.map((f) => ({ obs: f.obs, candidates: f.candidates })))
      : await facts.reduce<Promise<ReconcileDecision[][]>>(
          async (acc, f) => [...(await acc), await decide.reconcile(f.obs, f.candidates)],
          Promise.resolve([]),
        );
  if (rss.length !== facts.length)
    throw new Error('reconcileMany returned the wrong number of answers');

  // What only confirms a memory is applied last, when it is known which memories the turn changes.
  const confirms = (i: number) => (answerToApply(rss[i]!)?.action === 'REINFORCE' ? 1 : 0);
  const order = [...facts.keys()].sort((x, y) => confirms(x) - confirms(y));
  const [claimed, confirmed] = [new Set<string>(), new Set<string>()];
  const done: { memory: MemoryOutcome; decisions: Decision[] }[] = [];
  // The gate's volatile answer is about the whole turn, not each fact of it: until there is a
  // per-fact question, facts split from a turn carry none (so none is ever marked stale).
  const turnDecisions = g.decisions.filter((d) => !isVolatileDecision(d));
  for (const i of order) {
    const f = facts[i]!;
    const decisions: Decision[] = [
      ...turnDecisions,
      { stage: 'write', question: 'fact', answer: `${i + 1}/${facts.length}`, probability: 1 },
    ];
    const args: ApplyArgs = {
      obs,
      scope,
      grant,
      deps,
      now,
      clock,
      salience: g.salience,
      decisions,
      embedding: f.v,
      author: async () => f.m,
      claimed,
      confirmed,
      noopMeansNew: true,
    };
    // Looked up again, this fact is still never compared with the others of its turn.
    const lookUp = async (): Promise<Decided> => {
      const candidates = await candidatesFor(store, f.m.text, f.v, grant, now, claimed);
      return { candidates, rs: await decide.reconcile(f.obs, candidates) };
    };
    const memory = await apply(args, { candidates: f.candidates, rs: rss[i]! }, lookUp);
    done[i] = { memory, decisions: decisions.slice(turnDecisions.length) };
  }
  const memories = done.map((d) => d.memory);
  const head = memories.find((m) => m.outcome !== 'skipped') ?? memories[0]!;
  return {
    outcome: head.outcome,
    ...(head.memoryId !== undefined && { memoryId: head.memoryId }),
    ...(head.reason !== undefined && { reason: head.reason }),
    decisions: [...turnDecisions, ...done.flatMap((d) => d.decisions)],
    memories,
    counts: countOf(memories),
  };
}

/**
 * A memory's event time as the write path stores it: what `occurrencesOf` reads from `text`
 * against `at`, checked as a store checks it. Undefined when the reader fails or returns anything
 * a store would refuse, so the write goes on without event time instead of failing. A caller that
 * sets `occurred` itself (the SDK, a version 2 import) is checked by the store and refused loudly.
 */
export function occurredFor(text: string, at: Date, offset = 0): Occurrence[] | undefined {
  try {
    return checkOccurrences(occurrencesOf(text, at, offset));
  } catch {
    return undefined;
  }
}
