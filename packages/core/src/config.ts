import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { z } from 'zod';

const embed = z
  .strictObject({
    provider: z.string().default('voyage'),
    model: z.string().default('voyage-3.5-lite'),
    dimension: z.number().int().positive().default(512),
    dtype: z.enum(['int8', 'float32']).default('int8'),
  })
  .default({ provider: 'voyage', model: 'voyage-3.5-lite', dimension: 512, dtype: 'int8' });

const rerank = z
  .strictObject({
    provider: z.string().default('voyage'),
    model: z.string().default('rerank-3-lite'),
    topK: z.number().int().positive().default(10),
  })
  .default({ provider: 'voyage', model: 'rerank-3-lite', topK: 10 });

/**
 * Who answers the save decisions: `jev`, `drex`, or `auto`, whichever has a key, in the order the
 * CLI's `decideKeyOrder` gives. Read from the home config only: a repository's `oort.config.json`
 * cannot choose which company receives your text.
 */
const decide = z
  .strictObject({ provider: z.string().default('auto') })
  .default({ provider: 'auto' });

const writer = z
  .strictObject({
    provider: z.string().default('anthropic'),
    model: z.string().default('claude-haiku-5-5'),
    /** A turn becomes at most this many memories, one fact each (CON-56). */
    maxMemoriesPerObservation: z.number().int().min(1).max(10).default(5),
  })
  .default({ provider: 'anthropic', model: 'claude-haiku-5-5', maxMemoriesPerObservation: 5 });

const activation = z
  .strictObject({
    d: z.number().default(0.5),
    ws: z.number().default(1.0),
    hotTopN: z.number().int().positive().default(50),
    coldBelow: z.number().default(-2.0),
  })
  .default({ d: 0.5, ws: 1.0, hotTopN: 50, coldBelow: -2.0 });

/** The start values of `recall.links` (memory relationships, CON-149). */
const LINKS_DEFAULT = {
  enabled: false,
  seeds: 3,
  pool: 5,
  admit: 2,
  budgetMs: 8,
  fMax: 50,
  factors: { explicit: 1, episode: 0.5, about: 0.6 },
};

/**
 * One hop along links at recall (CON-149). Read from the home config only: it decides whether
 * links an agent wrote, and links formed from entities and sessions, bring memories into a prompt.
 */
const links = z
  .strictObject({
    /**
     * Follow every kind: explicit links whoever asserted them, `episode` (the same session, a few
     * turns apart) and `about` (a shared, specific entity), on every recall but the prompt hook's
     * `fast` and `lexical` modes. Off (the default): only `recall.userLinks` applies.
     */
    enabled: z.boolean().default(false),
    /** How many of the top memories of each node are followed from. */
    seeds: z.number().int().min(1).max(5).default(3),
    /** How many linked memories are loaded (and, with a reranker, join its one call). */
    pool: z.number().int().min(1).max(10).default(5),
    /** How many linked memories a recall may return, beside its `returnK` hits. At most 2. */
    admit: z.number().int().min(0).max(2).default(2),
    /** Longest the gather step may take, in ms; past it the result reports `links-skipped`. */
    budgetMs: z.number().int().min(1).max(1000).default(8),
    /** An entity in this many readable memories, or more, relates nothing (`about`). */
    fMax: z.number().int().min(2).max(500).default(50),
    /** How much each kind counts when linked memories are ranked; 0 turns a kind off. */
    factors: z
      .strictObject({
        explicit: z.number().min(0).max(1).default(1),
        episode: z.number().min(0).max(1).default(0.5),
        about: z.number().min(0).max(1).default(0.6),
      })
      .default(LINKS_DEFAULT.factors),
  })
  .default(LINKS_DEFAULT);

const recall = z
  .strictObject({
    lexicalK: z.number().int().positive().default(50),
    denseK: z.number().int().positive().default(50),
    rerankK: z.number().int().positive().default(30),
    returnK: z.number().int().positive().default(10),
    budgetChars: z.number().int().positive().default(6000),
    /**
     * Relevance gate (CON-45). A reranked memory needs at least this reranker score, from 0 to 1.
     * Provisional until calibrated with real scores (`pnpm --filter @oortmem/bench run calibrate`).
     */
    minRerankScore: z.number().min(0).max(1).default(0.35),
    /**
     * Without a rerank score, a memory needs this share of the query's informative words, or a
     * dense similarity of at least `minDenseScore`. Calibrated on the bench eval fixture.
     */
    minCoverage: z.number().min(0).max(1).default(0.5),
    /** Dense (cosine) similarity that lets a memory through without shared words. Provisional. */
    minDenseScore: z.number().min(0).max(1).default(0.6),
    /** Skip the rerank call when lexical and dense agree on a clear top result (CON-57). */
    skipRerankWhenConfident: z.boolean().default(true),
    /**
     * Run the lexical search first and skip the query embedding when its top result holds every
     * informative query word and the runner-up is clearly weaker (CON-57).
     */
    lexicalFirst: z.boolean().default(true),
    /**
     * Longest wait for the reranker, in ms, for `oort recall`, `oort mcp` and the SDK; past it the
     * fused order is used. 0 waits forever. 2000 since CON-136: a hosted reranker's round trip is
     * often near 400 ms, and a timeout drops paraphrase matches that share no words.
     */
    rerankBudgetMs: z.number().int().min(0).default(2000),
    /** The same wait for the prompt hook (`promptMode` `full` only; `fast` and `lexical` skip it). */
    promptRerankBudgetMs: z.number().int().min(0).default(400),
    /** How long a query embedding is reused, in seconds. 0 turns the cache off. */
    queryCacheTtlSec: z.number().int().min(0).default(600),
    /**
     * Days after which a volatile memory (a status, a current version) that nobody confirmed is
     * marked "may be outdated" when injected, and listed by `oort revalidate`. 0 turns it off.
     */
    staleAfterDays: z.number().int().min(0).default(30),
    /**
     * The specificity prior ε (spec 7.2): when a recall reads several nodes, each fused score is
     * scaled by 1 + ε × specificity / 3 (an agent's Star 3, the Planet 2, a Constellation 1, a
     * Galaxy 0). 0, the default, turns it off: it is turned on only if the eval shows a gain.
     */
    specificityPrior: z.number().min(0).max(1).default(0),
    /**
     * How the prompt hook (Claude Code's UserPromptSubmit) recalls, locally and in Oort Cloud
     * (CON-101): `full` embeds the prompt and reranks; `fast` skips the reranker (fusion and the
     * relevance gate rank); `lexical` skips the query embedding too (no model call at all). `oort
     * recall`, MCP and SessionStart always recall in full.
     */
    promptMode: z.enum(['full', 'fast', 'lexical']).default('fast'),
    /**
     * The adaptive stop (CON-17): when the reranked hot and warm memories already answer the
     * query, the cold memories that also matched are not returned, so none is hydrated.
     * - `rule` (default): decided in code, no model call: the top memory is live, holds every
     *   informative query word, and each cold match holds clearly fewer.
     * - `decide`: a full recall asks the decision model (`DecisionController.sufficient`, one call
     *   per recall that has cold matches beside live ones; `sufficientAt`); the rule otherwise.
     * - `off`: always widen into the cold matches.
     */
    adaptiveStop: z.enum(['rule', 'decide', 'off']).default('rule'),
    /** The decision model's probability at or above which the reranked set counts as enough. */
    sufficientAt: z.number().min(0).max(1).default(0.7),
    links,
    /**
     * Follow explicit links confirmed at a terminal (`oort link`, stored `assertedBy: 'user'`) on
     * recalls that rerank, without `recall.links.enabled`. A linked memory is returned only when
     * the reranker scores it, and the memory it was reached from, at or above `minRerankScore`.
     * Home config only.
     */
    userLinks: z.boolean().default(true),
    /**
     * The time channel: a past time read from the query ("last weekend", "in March")
     * ranks memories by when what they describe happened, as one more fusion list, never a filter.
     * Off: such a query is ranked by its words alone.
     */
    timeChannel: z.boolean().default(true),
    /**
     * For a question that gathers many things ("how many charity events did I go to", "list
     * the museums I visited"): the most memories from one source session the top k holds before
     * memories from other sessions take the next places. 0 turns the spread off.
     */
    enumerationPerSource: z.number().int().min(0).default(2),
  })
  .default({
    lexicalK: 50,
    denseK: 50,
    rerankK: 30,
    returnK: 10,
    budgetChars: 6000,
    minRerankScore: 0.35,
    minCoverage: 0.5,
    minDenseScore: 0.6,
    skipRerankWhenConfident: true,
    lexicalFirst: true,
    rerankBudgetMs: 2000,
    promptRerankBudgetMs: 400,
    queryCacheTtlSec: 600,
    staleAfterDays: 30,
    specificityPrior: 0,
    promptMode: 'fast',
    adaptiveStop: 'rule',
    sufficientAt: 0.7,
    links: LINKS_DEFAULT,
    userLinks: true,
    timeChannel: true,
    enumerationPerSource: 2,
  });

const project = z
  .strictObject({
    /** Overrides the id derived from the git root (spec §8); see `resolveProjectId`. */
    id: z.string().min(1).optional(),
    private: z.boolean().default(false),
  })
  .default({ private: false });

/**
 * `oort serve`, the local daemon the hooks talk to (CON-18). Read from the home config only: a
 * repository's `oort.config.json` cannot start processes on this machine.
 */
const serve = z
  .strictObject({
    /**
     * A hook that finds no daemon starts a detached one, after answering in-process; the next
     * prompts use it. On by default; `false` keeps every hook in-process unless you start one.
     */
    autostart: z.boolean().default(true),
    /** The daemon exits after this many minutes without a hook request. */
    idleMinutes: z.number().int().min(1).max(1440).default(30),
  })
  .default({ autostart: true, idleMinutes: 30 });

/**
 * Judgment memory (CON-71). Read from the home config only: a repository's `oort.config.json`
 * cannot name who counts as an expert.
 * - `experts`: the expert ids an agent may record judgments for over MCP (`record_judgment`).
 *   Empty (the default): MCP recording is refused.
 * - `operator`: who withdraws, confirms or purges judgments from this machine (`--by` overrides);
 *   default `local-user`.
 */
const judge = z
  .strictObject({
    experts: z.array(z.string().trim().min(1).max(128)).max(200).default([]),
    operator: z.string().trim().min(1).max(128).optional(),
  })
  .default({ experts: [] });

/**
 * The once-a-day update check (CON-114): one GET of npm's `latest` for `oortmem`, nothing about
 * you sent, and the notice it shows (SessionStart, interactive commands, doctor, serve status).
 * Read from the home config only: it is your preference, not a repository's.
 */
const updates = z
  .strictObject({
    /** false: never check, and never show the notice (`oort update` still asks npm when run). */
    check: z.boolean().default(true),
  })
  .default({ check: true });

/**
 * The local SQLite store (CON-17, 0.9.0 or newer). Read from the home config only: a home has one
 * store, so a repository cannot change how it is indexed.
 * - `vectorIndex`: `auto` (default) scans int8 vectors exactly until the store holds
 *   `binaryAutoThreshold` searchable vectors, then builds the binary index (1-bit codes, 10x
 *   oversampling, int8 rescoring) on the next `oort` command and keeps it; `binary` builds it
 *   now; `rabitq` (CON-25) builds the RaBitQ index instead (1-bit codes with error bounds, a 4-bit
 *   query, bounded int8 rescoring; native engine where a prebuilt binary exists, TypeScript
 *   otherwise); `int8` never uses one (and drops one already built). `auto` keeps a RaBitQ
 *   index once built.
 */
const store = z
  .strictObject({
    vectorIndex: z.enum(['auto', 'int8', 'binary', 'rabitq']).default('auto'),
    binaryAutoThreshold: z.number().int().min(0).default(100_000),
  })
  .default({ vectorIndex: 'auto', binaryAutoThreshold: 100_000 });

/**
 * Recall feedback. Read from the home config only: a repository must not change how much your
 * own feedback weighs.
 * - `helpedAccesses`: accesses one applied `helped` adds to a memory's access log (0 turns
 *   `helped` off; it is still kept). Default 2.
 */
const feedback = z
  .strictObject({
    helpedAccesses: z.number().int().min(0).max(10).default(2),
  })
  .default({ helpedAccesses: 2 });

export const OortConfig = z.strictObject({
  embed,
  rerank,
  decide,
  writer,
  activation,
  recall,
  project,
  serve,
  judge,
  updates,
  store,
  feedback,
});
export type OortConfig = z.infer<typeof OortConfig>;

export type ConfigSource = 'project' | 'home' | 'default';

export type ResolvedConfig = OortConfig & {
  home: string;
  sources: Record<string, ConfigSource>;
  /**
   * Keys a project's `oort.config.json` set that only the home config may set (`serve`: a
   * repository must not start processes on this machine; `judge`: nor name experts; `updates`:
   * the update check is your preference; `store`: one store per home; `feedback`: how much your
   * own feedback weighs; `decide`: which company your text goes to; `recall.adaptiveStop` and
   * `recall.sufficientAt`: a model call on your recalled text; `recall.links` and
   * `recall.userLinks`: which links bring memories into a prompt). Ignored;
   * absent when there are none.
   */
  ignoredProjectKeys?: string[];
};

/** Keys read from the home config only; a project file's value is ignored (and reported). */
const HOME_ONLY_KEYS: ReadonlySet<string> = new Set([
  'serve',
  'judge',
  'updates',
  'store',
  'feedback',
  'decide',
]);

/**
 * A project file that names Jev is dropped without a report: Jev was the only value `decide` took
 * before Drex, so old project files hold it and nothing about them changed.
 */
const reported = (key: string, value: unknown): boolean =>
  key !== 'decide' || ((value as { provider?: unknown } | null)?.provider ?? 'jev') !== 'jev';

/**
 * Keys inside a section that only the home config may set, though the rest of the section may
 * come from a project (CON-17): `recall.adaptiveStop` can turn on a model call that sends recalled
 * text to the decision vendor, and with `sufficientAt` hide cold matches. A project file's value
 * is ignored (and reported as `recall.adaptiveStop`); the home config's, or the default, stands.
 * `recall.links` and `recall.userLinks` (CON-149) decide which links bring memories into a
 * prompt, so a repository can neither turn link-following on nor undo a person turning it off.
 */
const HOME_ONLY_SUBKEYS: Readonly<Record<string, readonly string[]>> = {
  recall: ['adaptiveStop', 'sufficientAt', 'links', 'userLinks'],
};

const CONFIG_KEYS = Object.keys(OortConfig.shape);

function findProjectConfig(cwd: string): string | undefined {
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, 'oort.config.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function readJsonObject(file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid config file ${file}: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid config file ${file}: expected a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Validate one file against the strict schema (all keys optional); errors name the file and key. */
function readConfigFile(file: string): Record<string, unknown> {
  const raw = readJsonObject(file);
  const result = OortConfig.partial().safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid config file ${file}: ${result.error.message}`);
  }
  return raw;
}

/**
 * Oort's home directory, always absolute: `OORT_HOME` resolved against the
 * process cwd (hooks run from many working directories, and a relative path
 * would split the store), else `$HOME/.oort`. An empty value counts as unset.
 */
export function resolveHome(env: Record<string, string | undefined> = process.env): string {
  const set = env['OORT_HOME'];
  if (set !== undefined && set !== '') return path.resolve(set);
  const home = env['HOME'];
  return path.resolve(home !== undefined && home !== '' ? home : os.homedir(), '.oort');
}

export interface ResolveConfigOptions {
  /**
   * Look for `oort.config.json` from `cwd` upward (default true). With false,
   * no project file is searched for or read: only the home config and the
   * defaults apply (the write-path drain, which serves every project).
   */
  projectConfig?: boolean;
}

/**
 * `project.id` from the nearest `oort.config.json` at or above `cwd`, or
 * undefined. The file is validated like any config file: an invalid one
 * throws, naming it. The home config is not consulted: one id there would
 * merge every project into one.
 */
export function configuredProjectId(cwd: string): string | undefined {
  const file = findProjectConfig(cwd);
  if (file === undefined) return undefined;
  return OortConfig.shape.project.parse(readConfigFile(file)['project']).id;
}

export function resolveConfig(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  opts: ResolveConfigOptions = {},
): ResolvedConfig {
  const home = resolveHome(env);

  const projectFile = opts.projectConfig === false ? undefined : findProjectConfig(cwd);
  const homeFile = path.join(home, 'config.json');
  const projectRaw = projectFile ? readConfigFile(projectFile) : {};
  const homeRaw = fs.existsSync(homeFile) ? readConfigFile(homeFile) : {};

  const merged: Record<string, unknown> = {};
  const sources: Record<string, ConfigSource> = {};
  const ignored: string[] = [];
  for (const key of CONFIG_KEYS) {
    if (key in projectRaw && HOME_ONLY_KEYS.has(key) && reported(key, projectRaw[key]))
      ignored.push(key);
    if (key in projectRaw && !HOME_ONLY_KEYS.has(key)) {
      merged[key] = projectRaw[key];
      sources[key] = 'project';
      const sub = HOME_ONLY_SUBKEYS[key];
      const section = projectRaw[key];
      if (sub !== undefined && typeof section === 'object' && section !== null) {
        const own = { ...(section as Record<string, unknown>) };
        const fromHome = homeRaw[key];
        for (const k of sub) {
          if (k in own) {
            ignored.push(`${key}.${k}`);
            delete own[k];
          }
          if (typeof fromHome === 'object' && fromHome !== null && k in fromHome) {
            own[k] = (fromHome as Record<string, unknown>)[k];
          }
        }
        merged[key] = own;
      }
    } else if (key in homeRaw) {
      merged[key] = homeRaw[key];
      sources[key] = 'home';
    } else {
      sources[key] = 'default';
    }
  }

  return {
    ...OortConfig.parse(merged),
    home,
    sources,
    ...(ignored.length > 0 && { ignoredProjectKeys: ignored }),
  };
}
