/**
 * The public types of `oortmem`'s root export (CON-108 §4). Hand-written, so core's internal types
 * never leak into the published `.d.ts`: a change inside the engine cannot break a caller's types.
 * Callers must ignore result fields they do not know (additive changes are allowed in any minor).
 */

/** `auto`: the store `oort setup` chose on this machine (`$OORT_HOME/cloud.json`), else local. */
export type OortMode = 'auto' | 'local' | 'cloud';

/** Where a key may come from: given in code, the environment, or the Keychain (credentials.json). */
export type KeySource = 'explicit' | 'env' | 'keychain';

/** Keys given in code. Held in memory only; never written, logged or put into an error. */
export interface OortKeys {
  voyage?: string;
  typesafe?: string;
  /**
   * Given here without `typesafe`, it chooses Nace.AI's Drex to decide what is saved, unless
   * `config.decide.provider` says otherwise. Elsewhere a Nace.AI key is used only when the home
   * config says `decide.provider: 'drex'`.
   */
  nace?: string;
  anthropic?: string;
  /** The Oort key: cloud mode, or the Oort Pro relay for a role with no vendor key. */
  oort?: string;
}

/** Who records judgments through this handle (§6.3). */
export type JudgeRole = 'agent' | 'expert';

/**
 * A deep partial of the home config, laid over the resolved config (local mode). Checked against
 * the config's strict schema when the handle is created: an unknown key is a usage error. `serve`
 * cannot be set from code.
 */
export interface OortConfigOverlay {
  embed?: { provider?: string; model?: string; dimension?: number; [key: string]: unknown };
  rerank?: { provider?: string; model?: string; [key: string]: unknown };
  decide?: { provider?: string; [key: string]: unknown };
  writer?: { provider?: string; model?: string; [key: string]: unknown };
  activation?: Record<string, unknown>;
  recall?: Record<string, unknown>;
  project?: { private?: boolean };
  /** Who counts as an expert (the host's code is the operator here). */
  judge?: { experts?: string[]; operator?: string };
  /** The local store's dense index (0.9.0 or newer): `auto`, `int8`, `binary`, or `rabitq` (0.10.0 or newer). */
  store?: { vectorIndex?: 'auto' | 'int8' | 'binary' | 'rabitq'; binaryAutoThreshold?: number };
}

export interface OortOptions {
  /** Default `auto`. */
  mode?: OortMode;
  /** `OORT_HOME`, else `~/.oort` (local, auto). */
  home?: string;
  /** Used only to find the project and its config; default `process.cwd()`. */
  cwd?: string;
  /**
   * The project: an id (`cfg:<id>`, as `oort project link`), `null` for global memories only, or
   * omitted to derive it from `cwd` exactly as the CLI does.
   */
  project?: string | null;
  /** `false` skips the repository's `oort.config.json` (a server whose cwd is a checkout); local and cloud. */
  projectConfig?: boolean;
  /** The agent to act as; default `OORT_AGENT`, else anonymous (the Planet only). */
  agent?: string;
  /**
   * An end user: their Planet only, never a Star. Requires `org`, not `local`. In cloud mode it
   * also needs Oort Cloud with server keys (CON-132) and a server key ("Acts for end users").
   */
  user?: string;
  /**
   * The tenant; default `local`. Local mode: the storage and deletion boundary. Cloud mode: the
   * Oort key's account is that boundary, so `org` is your name for it and is not sent; `user`
   * still needs it, so a handle made for the account's own memory never derives an end user.
   */
  org?: string;
  /** Keys given in code (local; cloud takes `oort` only). */
  keys?: OortKeys;
  /** Default all three; `keychain` is dropped when `OORT_NO_KEYCHAIN=1`. */
  keySources?: readonly KeySource[];
  /** Laid over the resolved config (local mode). */
  config?: OortConfigOverlay;
  /** Oort Cloud's URL (cloud mode); default `OORT_CLOUD_URL`, else `https://api.oortcloud.dev`. */
  url?: string;
  /** Per request, cloud mode; default 30 000. */
  timeoutMs?: number;
  /** Default true. `false` refuses an older store (`refused`, `migration-required`). */
  migrate?: boolean;
  /** Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** The fetch cloud mode uses; default the keep-alive pool. */
  fetch?: typeof fetch;
  /**
   * Default `{ role: 'agent' }`. Cloud mode takes `{ role: 'agent' }` only: an Oort key acts as an
   * agent, so `expert` is refused (`expert-only`) and expert decisions are made in the dashboard.
   */
  judge?: { role: JudgeRole; operator?: string };
}

export type MemoryType = 'semantic' | 'episodic' | 'procedural' | 'preference' | 'judgment';
export type MemoryStatus =
  'current' | 'superseded' | 'corrected' | 'expired' | 'not-yet-valid' | 'withdrawn';
export type IncludeLevel = 'self' | 'planet' | 'star' | 'constellation' | 'galaxy';
export type RecallMode = 'current' | 'as-of' | 'history' | 'known-at';
export type JudgmentVia = 'cli' | 'mcp' | 'import' | 'pack' | 'sdk';

/**
 * How a label (a judgment, a resolve, a feedback row) arrived. It says which path wrote it, not
 * who stood behind it, and grants nothing. `interactive`: a person answered the CLI's prompt for
 * the label on the controlling terminal (whatever drives that terminal can answer it).
 * `dashboard`: the Oort Cloud dashboard. `connector`: an upstream connector (`upstream` names the
 * system and its actor). `integration`: expert-role SDK or `oort serve` calls, and every CLI call
 * that is not interactive (`--yes`, `--json`, a pipe, an agent harness). `agent`: MCP, or an
 * agent-role handle. A record written
 * before origins were kept reads as `agent` when an agent recorded it and no person confirmed it,
 * else `integration`.
 */
export type LabelOrigin = 'interactive' | 'dashboard' | 'connector' | 'integration' | 'agent';

/** How a label arrived, as a view shows it. */
export interface LabelOriginView {
  origin: LabelOrigin;
  /** Who the integration says reviewed it: its claim, not checked by Oort. */
  reviewer?: string;
  /** `connector`: the upstream system and who made the label there. */
  upstream?: { system: string; actor: string };
  /** Set on an agent's label a person confirmed: the origin it had before (`agent`). */
  proposedOrigin?: LabelOrigin;
}

/** A judgment as a memory carries it (local mode). */
export interface JudgmentView extends LabelOriginView {
  subject: { summary: string; ref?: string };
  verdict: string;
  verdicts: string[];
  reason: string;
  criteria: string[];
  domain: string;
  by: string;
  decidedAt: string;
  /** `mcp`: recorded by an agent (MCP, or an SDK in agent role). `sdk`: by expert-role SDK code. */
  via: JudgmentVia;
  status: MemoryStatus;
  /** A person recorded it, or confirmed an agent's record of it. */
  confirmed: boolean;
  /** Recorded by an agent and not confirmed: judging leaves it out by default. */
  agentRecorded: boolean;
  withdrawn?: { at: string; by: string };
  pack?: { id: string; name: string };
}

/** A position in metres on a map: x forward, y left, z up; yaw in radians. */
export interface Pose {
  x: number;
  y: number;
  z?: number;
  yaw?: number;
}

/**
 * Where a memory is (spatial memory): 0.9.0 or newer locally, 0.11.0 or newer in Oort Cloud, with
 * the same rules in both modes.
 */
export interface Place {
  /** A place path, root first, whole segments: `site:hq/floor:2/room:B/shelf:B3`. */
  nodeId?: string;
  /** The map the coordinates are in. Required with `pose`. */
  mapId?: string;
  /** Recorded, not filtered on. */
  mapVersion?: number;
  /** Default `map`. `odom` is refused: it drifts. */
  frame?: string;
  pose?: Pose;
  /** The region around `pose`: a box (full sizes, centred) or a sphere. Default: the point. */
  extent?: { dx: number; dy: number; dz?: number } | { radius: number };
  /** WGS84; stored and returned, not searchable yet. */
  geo?: { lat: number; lon: number; alt?: number };
  /** Pose uncertainty in metres (1 sigma). */
  sigma?: number;
}

/** `recall({ near })`: within `radius` metres of `pose` on the same map and frame. */
export interface NearQuery {
  mapId: string;
  /** Default `map`. */
  frame?: string;
  pose: { x: number; y: number; z?: number };
  /** Metres, more than 0. */
  radius: number;
}

export interface MemoryView {
  id: string;
  /** Scrubbed again on read. */
  text: string;
  type: MemoryType;
  tier: 'hot' | 'warm' | 'cold';
  pinned: boolean;
  status: MemoryStatus;
  validFrom: string;
  validTo: string | null;
  /** When it was recorded (transaction time). */
  recordedAt: string;
  updatedAt: string;
  entities: string[];
  origin?: { level: IncludeLevel; space: string; author?: string; overriddenBy?: string };
  judgment?: JudgmentView & { id: string };
  /** Where it is (0.9.0 or newer), when it was remembered with a place. */
  place?: Place;
}

export interface RecalledMemory extends MemoryView {
  /** The fused score, comparable only within one result. */
  score: number;
  stale?: true;
  /**
   * A person said it is wrong or out of date (open `wrong` or `stale` feedback, local mode): the
   * newest such feedback, its signal and scrubbed note. It ranks as before.
   */
  contested?: {
    feedbackId: string;
    signal: 'wrong' | 'stale';
    note?: string;
    /** Who gave it, and when (or when a person confirmed it). */
    by: string;
    at: string;
  };
  /** @experimental Diagnostic; may change in a minor release. */
  why: {
    lexicalRank?: number;
    denseRank?: number;
    reranked?: number;
    coverage: number;
    dense?: number;
    activation: number;
    chain?: true;
    /** With `near` or `within`: the memory's place path. */
    placePath?: string;
    /** With `near`: metres from the query point to the memory's region (0 inside it). */
    distanceM?: number;
    /**
     * Set when the search did not find this memory and a link from a returned one did (local
     * mode only): the link's `kind` (`explicit`, `episode` or `about`), the id it was reached
     * `from`, and a `weight` from 0 to 1. It passed the same relevance gate as a hit.
     */
    via?: { kind: 'explicit' | 'episode' | 'about'; from: string; weight: number };
  };
}

/** An `oort.v1` warning code and one line for people. */
export interface Warning {
  code: string;
  message: string;
}

export interface RecallResult {
  memories: RecalledMemory[];
  abstained: boolean;
  temporal: { mode: RecallMode; asOf?: string; knownAt?: string; inferred: boolean };
  /** The spaces read, as labels. */
  read: string[];
  degraded: string[];
  warnings: Warning[];
}

export type Outcome = 'added' | 'reinforced' | 'updated' | 'superseded' | 'corrected' | 'skipped';

export interface ObserveResult {
  outcome: Outcome;
  memories: { outcome: Outcome; id?: string; supersedes?: string; reason?: string }[];
  counts: Partial<Record<Outcome, number>>;
  /** Cloud mode only: this `turnRef` was saved before. */
  duplicate?: true;
  warnings: Warning[];
}

export interface RememberResult {
  results: {
    fact: number;
    outcome: Outcome;
    id?: string;
    supersedes?: string;
    reason?: string;
  }[];
  warnings: Warning[];
}

export interface ForgetResult {
  forgotten: string;
  /**
   * Later memories of its chain that restated it, rewritten to their current fact (CON-144; in
   * Oort Cloud CON-161). Absent when there were none, and from an Oort Cloud that does not rewrite.
   */
  rewritten?: string[];
  /**
   * Memories left as they were: later ones that restate it, and any next to one of those or to it
   * that keep a date that came from it (see `ForgetOutcome` for why, such as no memory writer or a
   * rewrite that added words; Oort Cloud adds a usage cap, an unpaid plan and a Constellation's
   * time budget). Absent as `rewritten`.
   */
  notRewritten?: string[];
  /**
   * Cloud: how many later memories Oort Cloud also left as they were but named with something
   * that is not a memory id, so they cannot be listed. Absent when there were none.
   */
  notRewrittenUnnamed?: number;
  /** Cloud `everywhere`: the Constellations (ids) whose copy only you contributed to, withdrawn. */
  withdrawn?: string[];
  /**
   * Cloud `everywhere`: the Constellations (ids) where others contributed too. Their maintainers
   * got a removal request, and the copy stays until they decide.
   */
  requested?: string[];
  /**
   * Cloud `everywhere`: the Constellations (ids) not reached. The copy stays: call it again later
   * with the full id (a Constellation you left needs a full key).
   */
  unreachable?: string[];
}

export interface PinResult {
  id: string;
  pinned: boolean;
  /** `null`: cloud mode cannot tell. */
  changed: boolean | null;
}

export interface Explanation {
  memory: MemoryView & { salience: number; activation: number; source: string };
  decisions: { stage: string; question: string; answer: string; probability: number }[];
  chain: {
    id: string;
    text: string;
    validFrom: string;
    validTo: string | null;
    endReason: 'superseded' | 'corrected' | 'expired' | null;
  }[];
  /**
   * Links of the memory (CON-148) whose other end this handle reads, oldest first. Cloud mode has
   * none yet.
   */
  links: LinkView[];
  /** Supersede-chain neighbours and stored links whose other end this handle cannot read. */
  hiddenLinks: number;
}

/** One stored link of a memory, as `explain` lists it. */
export interface LinkView {
  kind: 'explicit' | 'distilledFrom' | 'recalledWith';
  /** The memory at the other end. */
  id: string;
  /** `both` for explicit and recalledWith; `out` from a distilled memory, `in` to its evidence. */
  direction: 'both' | 'out' | 'in';
  /** Explicit links only: `user` when a person confirmed it on a terminal, else `agent`. */
  assertedBy?: 'user' | 'agent';
  createdAt: string;
}

export interface LinkResult {
  /** False when the two were already linked. */
  linked: boolean;
  /** An earlier unlink's block on the pair was removed. */
  unblocked: boolean;
  /** Who the link is asserted by: always `agent` from the SDK, unless a person linked it first. */
  assertedBy: 'user' | 'agent';
}

export interface UnlinkResult {
  /** A link between the two was removed. */
  removed: boolean;
  /** The pair is blocked: nothing links it again until someone links it explicitly. */
  blocked: boolean;
}

export interface RecordJudgmentView {
  outcome: 'added' | 'corrected' | 'unchanged';
  id: string;
  corrects?: string;
  status: 'agent-recorded' | 'recorded';
  /** Kinds of secret redacted before saving. */
  redacted: string[];
  embedFailed?: true;
}

export interface Precedent {
  id: string;
  subject: { summary: string; ref?: string };
  verdict: string;
  reason: string;
  criteria: string[];
  domain: string;
  by: string;
  decidedAt: string;
  similarity: number;
  near: boolean;
  agrees?: boolean;
  via: JudgmentVia;
  confirmed: boolean;
  agentRecorded: boolean;
  pack?: { id: string; name: string };
}

export interface JudgeResult {
  status: 'suggested' | 'needs-expert' | 'precedents-only';
  why?:
    | 'no-precedents'
    | 'too-far'
    | 'too-few'
    | 'precedents-disagree'
    | 'low-confidence'
    | 'no-decider'
    | 'decider-failed';
  /** A prediction from precedents, never the expert's decision. */
  prediction?: { verdict: string; probability: number; probabilities: Record<string, number> };
  precedents: Precedent[];
  verdicts: string[];
  agreement: Record<string, number>;
  similarity: 'dense' | 'lexical';
  threshold: number;
  minSimilarity: number;
  degraded?: string[];
  /** @experimental */
  decisions: { stage: string; question: string; answer: string; probability: number }[];
  importedExcluded?: number;
  agentRecordedExcluded?: number;
  /**
   * The kept prediction: resolve it with `judge.resolve(predictionId, …)` once a person decides.
   * Absent where predictions are not kept.
   */
  predictionId?: string;
  /**
   * False when the answer was not kept as a prediction: this author already keeps 5,000
   * unresolved ones in the scope (`notKept: 'pending-cap'`) or the write failed (`write-failed`). The answer
   * is the same either way.
   */
  kept?: boolean;
  notKept?: 'pending-cap' | 'write-failed';
}

/** What a person decided about a prediction. */
export interface ResolveInput {
  /** One of the prediction's `verdicts`. */
  verdict: string;
  /** Why, in their own words. A different verdict with a reason becomes a judgment, verbatim. */
  reason?: string;
  /** Tags the reason relies on. */
  criteria?: readonly string[];
  /** Who decided: the expert's id. */
  by: string;
  /** The domain for the judgment, when the prediction has none. */
  domain?: string;
  /**
   * Expert role: who reviewed it, as your integration asserts (one line, at most 120 characters,
   * scrubbed). Recorded as `reviewer`. Ignored in agent role.
   */
  reviewer?: string;
}

/** A kept prediction: what judging proposed, and what a person decided. */
export interface PredictionView {
  id: string;
  /** `pending`: waiting for a person; `resolved`; `expired`: nobody resolved it in time. */
  state: 'pending' | 'resolved' | 'expired';
  item: { summary: string; details?: string; ref?: string; domain?: string; by?: string };
  domain?: string;
  /** What judging answered. */
  outcome: JudgeResult['status'];
  why?: JudgeResult['why'];
  /** The predicted verdict, null when judging made none. A prediction, never the decision. */
  verdict: string | null;
  probability: number | null;
  /** The verdicts it may be resolved with. */
  verdicts: string[];
  precedentIds: string[];
  criteria: string[];
  createdAt: string;
  expiresAt: string;
  resolution?: LabelOriginView & {
    verdict: string;
    reason?: string;
    criteria: string[];
    by: string;
    at: string;
    via: JudgmentVia;
    /** The person chose the predicted verdict; null when there was none. */
    agrees: boolean | null;
    /** The judgment the resolve recorded. */
    judgmentId?: string;
    /** Resolved by an agent and not confirmed: the live evaluation leaves it out. */
    agentRecorded: boolean;
  };
  /** Its text was purged: a judgment it cited was withdrawn or forgotten. */
  purged?: true;
}

export interface ResolveView {
  prediction: PredictionView;
  agrees: boolean | null;
  /**
   * False when this is the same resolve sent again, as after a lost answer: nothing was written,
   * and this is the first answer, its `judgment.outcome` now `unchanged`.
   */
  changed: boolean;
  /**
   * A judgment was recorded for this decision, by this call or by the one it repeats. An agent's
   * waits for a person to confirm it before judging uses it.
   */
  recorded: boolean;
  /**
   * With `recorded: false`, why none was: `agreed` (it is the predicted verdict, with a reason or
   * without) or `no-reason` (it is not, and no reason was given).
   */
  notRecorded?: 'agreed' | 'no-reason';
  /** The judgment the resolve recorded: a verdict other than the predicted one, with a reason. */
  judgment?: RecordJudgmentView;
  /**
   * This resolve replaced an agent's, but left the judgment the agent's recorded in place.
   * `not-writable`: it is outside this handle's scope; it stays, unconfirmed, so judging leaves it
   * out. `confirmed`: a person already confirmed it, so it stays.
   */
  agentJudgmentKept?: string;
  agentJudgmentKeptReason?: 'not-writable' | 'confirmed';
}

export interface LiveAgreement {
  predicted: number;
  agreed: number;
  /** `agreed / predicted`; null when none. */
  agreement: number | null;
}

/** A kind of training data: chat rows, preference pairs, or retrieval pairs. */
export type TrainingKind = 'sft' | 'preference' | 'retrieval';

/** `exportTraining` options (expert role, local mode). */
export interface ExportTrainingOptions {
  /** One kind, or `all`. */
  kind: TrainingKind | 'all';
  /**
   * The directory to write, as an absolute path. A new one is made 0700; an existing one keeps
   * its mode and is refused when other users can write to it. Files are 0600.
   */
  out: string;
  /** Only labels by this expert. */
  expert?: string;
  /** Only labels made at or after this time. */
  since?: string | Date;
  /** `time:<fraction>`: the earliest share of each kind to `<kind>.train.jsonl`, the rest to eval. */
  split?: string;
  /** Origins added to `interactive`, `dashboard` and `connector`: `integration`. Never `agent`. */
  include?: readonly LabelOrigin[];
  /** Origins left out, such as `interactive`. */
  exclude?: readonly LabelOrigin[];
  /**
   * Add the person's reason to `chosen` in preference rows. Off by default, so that `chosen` and
   * `rejected` have the same shape (the proposal has no reason).
   */
  preferenceReasons?: boolean;
  /** Replace the files of an earlier export in `out`. */
  force?: boolean;
}

/** One file a training export wrote. */
export interface TrainingFileView {
  name: string;
  kind: TrainingKind;
  part: 'all' | 'train' | 'eval';
  rows: number;
  sha256: string;
}

/** Rows written for one kind, by origin, and by split part when split. */
export interface TrainingCountsView {
  rows: number;
  origins: Partial<Record<LabelOrigin, number>>;
  train?: { rows: number; origins: Partial<Record<LabelOrigin, number>> };
  eval?: { rows: number; origins: Partial<Record<LabelOrigin, number>> };
}

/** `manifest.json` of a training export (docs/sdk.md, "Training export"). */
export interface TrainingManifestView {
  oort: 'training-export';
  version: number;
  exportedAt: string;
  oortVersion: string;
  filters: {
    kind: TrainingKind | 'all';
    kinds: TrainingKind[];
    origins: LabelOrigin[];
    include: LabelOrigin[];
    exclude: LabelOrigin[];
    expert: string | null;
    since: string | null;
    split: { by: 'time'; train: number } | null;
    preferenceReasons: boolean;
  };
  files: TrainingFileView[];
  counts: Partial<Record<TrainingKind, TrainingCountsView>>;
  /** Records left out, by kind and reason (`withdrawn`, `agent-unconfirmed`, …). */
  excluded: Partial<Record<TrainingKind, Record<string, number>>>;
  /** Rows whose text the export cleaned or redacted, by kind. */
  scrubbed: Partial<Record<TrainingKind, number>>;
  /** What a reader should know about the rows: with `preferenceReasons`, that `rejected` has none. */
  notes: string[];
}

/** What `exportTraining` wrote: the directory and its manifest. */
export interface TrainingExportView {
  dir: string;
  manifest: TrainingManifestView;
}

/** Agreement and calibration from resolved predictions. */
export interface LiveEvalView {
  resolved: number;
  overall: LiveAgreement;
  /** Only predictions judging suggested (at or above its threshold). */
  suggested: LiveAgreement;
  /** The share of resolved predictions judging suggested a verdict for. */
  coverage: number | null;
  /** Agreement per confidence band, beside the band's mean probability. */
  bands: {
    from: number;
    to: number;
    predicted: number;
    agreed: number;
    agreement: number | null;
    meanProbability: number | null;
  }[];
  /** The criteria people overruled most. */
  criteria: { criterion: string; predicted: number; disagreed: number; disagreement: number }[];
  domains: Record<string, LiveAgreement & { resolved: number }>;
  pending: number;
  /** Agent-recorded resolves nobody confirmed, left out. */
  agentResolvedExcluded: number;
}

export interface ConsolidateResult {
  promoted: string[];
  demoted: string[];
  evicted: string[];
  expired: string[];
  skipped: number;
  complete: boolean;
}

export type RouteKind = 'own-key' | 'oort-pro' | 'local' | 'cloud' | 'missing';

export interface Whoami {
  mode: 'local' | 'cloud';
  account: string | null;
  agent: string | null;
  project: string | null;
  user: string | null;
  reads: string[];
  writesTo: string;
  version: string;
  routes: Record<'embed' | 'rerank' | 'decide' | 'write', RouteKind>;
}

export interface RecallOptions {
  /** 1 to 50, default 10. */
  limit?: number;
  mode?: RecallMode;
  /** Valid time. */
  asOf?: string | Date;
  /** Transaction time. */
  knownAt?: string | Date;
  /** Narrows only. */
  include?: IncludeLevel[];
  budgetChars?: number;
  includeWithdrawn?: boolean;
  /** `full`: embed and rerank; `fast`: no rerank; `lexical`: no model call. */
  speed?: 'full' | 'fast' | 'lexical';
  /**
   * Default true, as the CLI and MCP do: a past time in the query ranks the results ("where did
   * I go in March"), and a question about a state then ("which port did we use on 2 April") picks
   * as-of. False: the current view, ranked without the time.
   */
  inferTime?: boolean;
  /**
   * Only memories whose place path contains this path as whole segments (`room:B` keeps
   * `site:hq/room:B/shelf:B3`, never `room:B2`). 0.9.0 or newer; in Oort Cloud 0.11.0 or newer,
   * reading only your own memories (never a Constellation).
   */
  within?: string;
  /**
   * Only memories within a radius on the same map and frame. 0.9.0 or newer; in Oort Cloud after
   * 0.10.0, where a region holding more than 2,000 placed memories is refused (`OortUsageError`).
   */
  near?: NearQuery;
  signal?: AbortSignal;
}

export interface Turn {
  user: string;
  assistant: string;
  /** Tool-call summaries; truncated to 16 × 512 bytes, never refused. */
  tools?: string[];
  /** Default now. */
  at?: string | Date;
  sessionId?: string;
  /** At most 128 characters; deduplicated by Oort Cloud only. */
  turnRef?: string;
  /** Where this turn happened: the memories it writes carry it. 0.9.0 or newer (Oort Cloud: 0.11.0 or newer). */
  place?: Place;
}

export interface JudgmentInput {
  subject: string;
  ref?: string;
  verdict: string;
  verdicts?: readonly string[];
  reason: string;
  criteria?: readonly string[];
  domain: string;
  by: string;
  decidedAt?: string | Date;
  /**
   * Expert role: who reviewed it, as your integration asserts (one line, at most 120 characters,
   * scrubbed). Recorded as `reviewer`. Ignored in agent role.
   */
  reviewer?: string;
}

/** What a confirm takes besides the id. */
export interface ConfirmOptions {
  /** Who reviewed it, as your integration asserts (one line, at most 120 characters, scrubbed). */
  reviewer?: string;
}

export interface JudgeItem {
  summary: string;
  details?: string;
  ref?: string;
  domain?: string;
  by?: string;
}

export interface JudgeOptions {
  limit?: number;
  threshold?: number;
  minSimilarity?: number;
  minAgreement?: number;
  /** Also use judgments imported from packs. */
  includeImported?: boolean;
  /** Also use agent-recorded judgments nobody confirmed. */
  includeAgentRecorded?: boolean;
  /**
   * The verdicts a person may resolve this item with (at least two labels), as `record` takes
   * them. Default: those of the precedents, or approved and rejected when there are none, so give
   * your own set when an item can be the first of its domain. It does not change what is
   * predicted; a predicted verdict it lacks is added. Oort Cloud does not use them yet: it keeps
   * no prediction.
   */
  verdicts?: readonly string[];
}

export interface ScopedOptions {
  user?: string;
  project?: string | null;
  agent?: string;
  /** Only ever narrows: `expert` to `agent`. */
  judgeRole?: 'agent';
}

export interface OortJudge {
  record(input: JudgmentInput): Promise<RecordJudgmentView>;
  apply(item: string | JudgeItem, opts?: JudgeOptions): Promise<JudgeResult>;
  list(opts?: {
    domain?: string;
    by?: string;
    all?: boolean;
    limit?: number;
  }): Promise<{ judgments: (JudgmentView & { id: string })[] }>;
  /**
   * Expert role only. Takes a judgment id, or a prediction id to confirm an agent's resolve of it
   * (and the judgment that resolve recorded). In cloud mode Oort Cloud decides by the key, and
   * a key acts as an agent (`expert-only`): a person confirms in the dashboard.
   */
  confirm(id: string, opts?: ConfirmOptions): Promise<{ id: string; changed: boolean }>;
  /**
   * Expert role only: the judgment stops counting anywhere, at once, recorded as withdrawn by the
   * operator. `changed: false` (and `by: null`) when it was already withdrawn. In cloud mode, as
   * `confirm`: a person withdraws in the dashboard.
   */
  withdraw(
    id: string,
  ): Promise<{ id: string; withdrawn: true; changed: boolean; by: string | null }>;
  /**
   * The experts an agent may record judgments for. Local: the home config's `judge.experts` (or
   * the `config` option). Cloud: the account's list, which a person sets in the dashboard; `set`
   * from a key is refused (`expert-only`), and locally refused (`experts-in-config`).
   */
  readonly experts: {
    get(): Promise<{ experts: string[] }>;
    set(experts: readonly string[]): Promise<{ experts: string[] }>;
  };
  /**
   * Records a person's decision on a prediction (`JudgeResult.predictionId`). In agent role it
   * is stored unconfirmed, and `by` must be listed in `judge.experts`.
   *
   * Safe to send again: the same decision by the same person returns the first answer, with
   * `changed: false`. The same means `verdict`, `reason`, `criteria` (in any order), `by`,
   * `reviewer`, the recorded judgment's `domain`, the handle's role and, in the expert role, its
   * operator. Anything else, a second person who decides the same thing included, is refused with
   * `already-resolved`. Only an agent's unconfirmed resolve can be replaced: by a person, at any
   * age.
   */
  resolve(predictionId: string, input: ResolveInput): Promise<ResolveView>;
  /** Kept predictions, newest first: `pending` (the default) or `resolved`. */
  listPredictions(opts?: {
    status?: 'pending' | 'resolved';
    limit?: number;
    domain?: string;
  }): Promise<{ predictions: PredictionView[] }>;
  getPrediction(predictionId: string): Promise<PredictionView>;
  /** Deletes a prediction with its text. */
  forgetPrediction(predictionId: string): Promise<{ id: string; forgotten: true }>;
  /** Agreement, calibration and the most overruled criteria from resolved predictions. */
  evalLive(opts?: { domain?: string; includeAgentResolved?: boolean }): Promise<LiveEvalView>;
}

/** What a person says about a recalled memory. */
export type FeedbackSignal = 'helped' | 'wrong' | 'stale' | 'irrelevant';

/**
 * Where feedback stands: `pending` (an agent's, waiting for a person), `recorded` (a `helped` or
 * an `irrelevant`), `open` (a `wrong` or `stale` correction recall labels), `resolving` (a person's
 * retire or supersede has started; running the same call again finishes it), or closed by a
 * person: `retired`, `superseded` or `dismissed`.
 */
export type FeedbackStatus =
  'pending' | 'recorded' | 'open' | 'resolving' | 'retired' | 'superseded' | 'dismissed';

export interface FeedbackInput {
  /** The recalled memory's id (a person may give a unique prefix of 8 or more characters). */
  memoryId: string;
  signal: FeedbackSignal;
  /** Why, in a few words: scrubbed, kept on one line, at most 500 characters. */
  note?: string;
  /** The query the memory was recalled for. Required for `irrelevant`. */
  query?: string;
  /**
   * Expert role: who reviewed it, as your integration asserts (one line, at most 120 characters,
   * scrubbed). Recorded as `reviewer`. Ignored in agent role.
   */
  reviewer?: string;
}

export interface FeedbackView extends LabelOriginView {
  id: string;
  memoryId: string;
  signal: FeedbackSignal;
  status: FeedbackStatus;
  note?: string;
  query?: string;
  by: string;
  /** Given by an agent (MCP, or an SDK handle in agent role). */
  agentRecorded: boolean;
  /** `helped`: whether its accesses were added. */
  applied?: boolean;
  /**
   * `helped`: why they were not (`already-helped-today`, `disabled` by config, or
   * `access-failed`: adding them failed, and the call that gave it threw).
   */
  reason?: 'already-helped-today' | 'disabled' | 'access-failed';
  createdAt: string;
  confirmed?: { at: string; by: string };
  /**
   * `resolving`: the retire or supersede under way, or stopped part way. Running the same call
   * again takes it and finishes it (`takenOverBy`, `takenOverAt`); once `canTakeOver` (5 minutes
   * after `takenOverAt`, or `at`), a retire, a dismiss or a supersede with another fact takes it
   * over. A claim whose changes are all in place is finished as it was meant; otherwise what it
   * changed is put back first (`undoing` while that runs). `fact` is what a supersede would store.
   */
  claim?: {
    action: 'retired' | 'superseded';
    by: string;
    at: string;
    ageSeconds: number;
    canTakeOver: boolean;
    takenOverBy?: string;
    takenOverAt?: string;
    undoing?: true;
    fact?: string;
    memoryId?: string;
  };
  /**
   * Who resolved it and when. `claimedBy` and `claimedAt`: another person started it, and `by`
   * finished it.
   */
  /** How the person's retire, supersede or dismiss arrived is its `origin` (and `reviewer`). */
  resolved?: LabelOriginView & {
    at: string;
    by: string;
    supersededBy?: string;
    claimedBy?: string;
    claimedAt?: string;
  };
}

export type FeedbackResultView =
  | {
      kept: true;
      feedback: FeedbackView;
      applied?: boolean;
      reason?: 'already-helped-today' | 'disabled' | 'access-failed';
    }
  /** An agent already keeps 5,000 pending feedback rows here: nothing was kept. */
  | { kept: false; reason: 'pending-cap' };

export interface FeedbackRetireView {
  feedback: FeedbackView;
  memoryId: string;
  /** `corrected` for wrong (it never held), `expired` for stale (it held until now). */
  endReason: 'corrected' | 'expired';
}

export interface FeedbackSupersedeView {
  feedback: FeedbackView;
  /** The new memory, holding the right fact. */
  memoryId: string;
  /** The old memory, now ended `superseded`. */
  supersedes: string;
  /** Secret kinds redacted from the fact before it was stored. */
  redacted: string[];
}

/**
 * Recall feedback (local mode). Call it to give feedback on a recalled memory: in expert role it
 * counts at once (`helped` adds accesses, `wrong` and `stale` label the memory contested in
 * recall); in agent role (the default) it is pending until a person confirms it. The other
 * methods are for a person: expert role only, except `list`.
 */
export interface OortFeedback {
  (input: FeedbackInput): Promise<FeedbackResultView>;
  /** Newest first, at most `limit` (default 100). */
  list(opts?: {
    status?: FeedbackStatus;
    memoryId?: string;
    signal?: FeedbackSignal;
    limit?: number;
  }): Promise<{ feedback: FeedbackView[] }>;
  /** Confirms an agent's pending feedback: from then on it counts, once. */
  confirm(id: string, opts?: ConfirmOptions): Promise<FeedbackView>;
  /** Ends the memory a wrong or stale feedback names, now. */
  retire(id: string): Promise<FeedbackRetireView>;
  /** Stores the right fact in place of the memory a wrong or stale feedback names. */
  supersede(id: string, fact: string): Promise<FeedbackSupersedeView>;
  /** Sets feedback aside: the memory is not changed, and recall stops labelling it. */
  dismiss(id: string): Promise<FeedbackView>;
}

/** How many end users the account has, and how many its plan includes. */
export interface EndUserCount {
  endUsers: number;
  limit: number;
}

/** What erasing an end user removed: the id you erased, and counts only. */
export interface EndUserErasure {
  erased: string;
  memories: number;
  coldCopies: number;
  turnRefs: number;
  cursors: number;
}

/**
 * One end user's memories, exported (CON-137): what an access or portability request asks for.
 * `jsonl` is the Oort export format (docs/export-format.md, version 1 from Oort Cloud): the
 * manifest line, then one memory per line, in every tier and validity state, oldest first. Write
 * it to a `.jsonl` file to hand over; `oort import <file>` reads it into a self-hosted store.
 */
export interface EndUserExport {
  /** The end user you exported. */
  exported: string;
  /** How many memories the export holds (0 for an end user who was erased or never had one). */
  memories: number;
  /** The export, JSON Lines: the manifest first, each line ending in a newline. */
  jsonl: string;
}

/**
 * The account's end users in Oort Cloud (CON-132): per-user memory a server key writes with
 * `scoped({ user })`. Requires Oort Cloud with server keys; refused with `end-users-unsupported`
 * when whoami does not list the key's `end-users` capability.
 */
export interface OortEndUsers {
  /**
   * Erases an end user: every memory stored for them, with its indexes and cold
   * copies. The account's own memory and every other end user are untouched. Erasing one who
   * has nothing is not an error. A write for them still in flight is refused (`end-user-erased`).
   */
  erase(user: string): Promise<EndUserErasure>;
  /**
   * Exports an end user's memories (CON-137): every memory stored for them, in every tier and
   * validity state, as Oort export JSON Lines. Nothing of the account's own memory or any other
   * end user. Exporting one who was erased, or never had a memory, is not an error: the export is
   * empty (`memories: 0`), the same either way.
   */
  export(user: string): Promise<EndUserExport>;
  /** How many end users the account has, and its plan's limit. */
  count(): Promise<EndUserCount>;
}

/** A handle on Oort memory, its scope fixed when it was made (`createOort`, `scoped`). */
export interface Oort {
  readonly mode: 'local' | 'cloud';
  readonly judge: OortJudge;
  /** Recall feedback: `oort.feedback({ memoryId, signal })`, and a person's `list`, `confirm`, … */
  readonly feedback: OortFeedback;
  recall(query: string, opts?: RecallOptions): Promise<RecallResult>;
  observe(turn: Turn, opts?: { signal?: AbortSignal }): Promise<ObserveResult>;
  remember(
    facts: string | readonly string[],
    opts?: { type?: MemoryType; place?: Place },
  ): Promise<RememberResult>;
  forget(id: string, opts?: { everywhere?: boolean }): Promise<ForgetResult>;
  pin(id: string): Promise<PinResult>;
  unpin(id: string): Promise<PinResult>;
  recent(opts?: { since?: string | Date; limit?: number }): Promise<{
    memories: MemoryView[];
    warnings: Warning[];
  }>;
  explain(id: string): Promise<Explanation>;
  /**
   * Links two memories (CON-148), asserted by `agent`. Both must be memories this handle writes,
   * in the same Planet or Star; anything else is `not-found`, as for a missing id. Local only.
   */
  link(from: string, to: string): Promise<LinkResult>;
  /** Removes a link, or blocks a pair that was not linked. Same rules as `link`. Local only. */
  unlink(from: string, to: string): Promise<UnlinkResult>;
  whoami(): Promise<Whoami>;
  /** Local only. */
  consolidate(opts?: { budgetMs?: number; signal?: AbortSignal }): Promise<ConsolidateResult>;
  /**
   * Writes the labels people gave (judgments, resolves of predictions, recall feedback) as
   * fine-tuning JSON Lines in `out`, with a manifest. Expert role only; local only.
   */
  exportTraining(opts: ExportTrainingOptions): Promise<TrainingExportView>;
  /**
   * The account's end users (Oort Cloud with server keys, CON-132): erase or export one, or count
   * them.
   * Cloud mode only, on a handle that is not scoped to an end user.
   */
  readonly endUsers: OortEndUsers;
  /** A derived handle sharing this one's engine; its scope is fixed. */
  scoped(s: ScopedOptions): Oort;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
