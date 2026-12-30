import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  CONSOLIDATE_EVERY_SAVES,
  consolidationDue,
  filterFor,
  hookStatus,
  readConsolidationState,
} from '@oortmem/claude-code';
import {
  ANONYMOUS_AGENT,
  addressOf,
  isAgentId,
  localGrant,
  principalGrant,
  readAgents,
  DECIDE_VENDORS,
  isDecideProvider,
  resolveConfig,
  resolveHome,
} from '@oortmem/core';
import {
  listBackups,
  readEmbedderBinding,
  SCHEMA_VERSION,
  sqliteEraseState,
  sqliteSchemaVersion,
  sqliteVectorIndex,
  loadNativeRabitq,
  vacuumSqliteStore,
} from '@oortmem/store-sqlite';
import { HOSTS, HOST_LABEL, detectHosts, inspectHost, type HostStatus } from '../connectors.js';
import {
  ROLES,
  ROLE_VENDOR,
  decideRoute,
  decideProviderOf,
  keyLookup,
  routeFor,
  unusedNaceKey,
  type AdapterRole,
  type KeyOrigin,
} from '../credentials.js';
import { describeProblem, inspectCredentialsFile } from '../credentials-file.js';
import { PROVIDER_ENV } from '../keychain.js';
import { OortCloudError, cloudUrl, createCloudClient, readCloudSettings } from '../cloud.js';
import { galaxyLine } from './galaxy.js';
import { spaceLine } from './whoami.js';
import { LOCAL_INSTALL_HINT, LOCAL_PROVIDER, importLocalModels } from '../local-models.js';
import { RELAY_MODELS, relayUrl } from '../relay.js';
import { emit, jsonMode } from '../output.js';
import { uiFor, type Ui } from '../ui.js';
import {
  Refusal,
  configFile,
  echo,
  fixForRoles,
  shellWord as sh,
  keyRemedy,
  shown,
  tilde,
  withWired,
  type Ctx,
} from '../util.js';
import { hostContext } from './connect.js';
import { VERSION } from '@oortmem/core';
import { hookBinaryOf, hookCommandPath, settingsFile, unstableCopy } from './install.js';

export { unstableCopy };
import { otherModel, otherModelText } from '../decide-model.js';
import { heldQueue, hookTrouble } from '../hook-notice.js';
import { binPath } from '../io.js';
import { compareVersions } from '../serve-protocol.js';
import { availableUpdate, noticeText, readUpdateCache, updateCheckOff } from '../update-check.js';
import { managedPrefixFor, nearestPackageVersion } from './update.js';
import {
  inspectManaged,
  managedCopy,
  managedIsCurrent,
  manualInstall,
  copyTree,
  runningUnstable,
  shellPath,
} from './managed.js';
import { tempDirs, trustedPath, untrustedText } from '../trust.js';
import {
  SKIP_FILE,
  autostartOff,
  callDaemon,
  clearSkip,
  readAutostartState,
  readSkip,
  type AutostartOff,
} from '../serve-client.js';
import { inspectDir, socketPathFor } from '../serve-protocol.js';

/** `p` with its symlinks resolved, or `p` when that fails. */
function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
import { HOOK_RABITQ_MAX_LOAD } from './hook.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info' | 'unknown';

export interface Check {
  group: 'keys' | 'hooks' | 'serve' | 'mcp' | 'store' | 'relay' | 'cloud' | 'updates';
  name: string;
  status: CheckStatus;
  /** One line; never a key or a memory. */
  detail: string;
  /** One command or sentence that fixes a `warn` or `fail`. */
  fix?: string;
  /**
   * The command in `fix`, runnable as it is, when the fix is one (`--json` only): set where the
   * sentence wraps it, else `fix` itself when it is a bare command (`commandIn`).
   */
  fixCommand?: string;
}

const RUNNABLE =
  /^(oort( [a-z0-9][a-z0-9.-]*| --?[a-z][a-z-]*)+|npm i -g [a-z0-9@/.-]+|chmod [0-7]{3} [^\s;&|`$]+)$/;

/** `fix` when it is one runnable command (or `a && b` of them), else undefined. */
export function commandIn(fix: string | undefined): string | undefined {
  if (fix === undefined) return undefined;
  return fix.split(' && ').every((part) => RUNNABLE.test(part)) ? fix : undefined;
}

/**
 * Doctor's exit code: 1 when a check failed, else 0. Warnings alone exit 0: a keyless or
 * local-only install is a supported state, so `oort doctor && …` keeps working; `--json`'s
 * `data.status` (ok, warn, fail) tells them apart.
 */
export function doctorExit(checks: readonly Check[]): 0 | 1 {
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}

/** The overall state `--json` reports: `fail` when a check failed, `warn` for warnings only. */
export function doctorStatus(checks: readonly Check[]): 'ok' | 'warn' | 'fail' {
  if (checks.some((c) => c.status === 'fail')) return 'fail';
  return checks.some((c) => c.status === 'warn') ? 'warn' : 'ok';
}

const ROLE_NEED: Record<AdapterRole, string> = {
  embed: 'recall is lexical-only',
  rerank: 'recall is not reranked',
  decide: 'nothing new is saved',
  write: 'nothing new is saved',
};

const CONFIG_KEY: Record<AdapterRole, 'embed' | 'rerank' | 'decide' | 'writer'> = {
  embed: 'embed',
  rerank: 'rerank',
  decide: 'decide',
  write: 'writer',
};

/**
 * A role served by a local model: the package, the downloaded files, and one real load and
 * inference (no network; the model was verified when it was pulled).
 */
async function localModelCheck(
  role: 'embed' | 'rerank',
  config: ReturnType<typeof resolveConfig>,
): Promise<Check> {
  const model = config[role].model;
  const lm = await importLocalModels();
  if (lm instanceof Error) {
    return {
      group: 'keys',
      name: role,
      status: 'warn',
      detail: lm.message,
      fix: LOCAL_INSTALL_HINT,
    };
  }
  try {
    const t0 = performance.now();
    if (role === 'embed') {
      const e = lm.localEmbedder({ home: config.home, model, dimension: config.embed.dimension });
      await e.embed(['oort doctor'], 'query');
    } else {
      const r = lm.localReranker({ home: config.home, model });
      await r.rerank('oort doctor', [{ id: 'd', text: 'oort doctor check' }], 1);
    }
    const ms = Math.round(performance.now() - t0);
    return {
      group: 'keys',
      name: role,
      status: 'ok',
      detail: `local model ${model} on this CPU, no key (loads and runs in ${ms} ms)`,
    };
  } catch (e) {
    const fix =
      e instanceof lm.LocalModelError && e.kind === 'not-ready'
        ? `oort models pull ${model}`
        : 'oort models list';
    return {
      group: 'keys',
      name: role,
      status: e instanceof lm.LocalModelError && e.kind === 'not-ready' ? 'warn' : 'fail',
      detail:
        e instanceof lm.LocalModelError
          ? e.message
          : `local model ${model} failed to run (${(e as Error).name})`,
      fix,
    };
  }
}

/** Keys: which one serves each role (presence only), and whether the relay can serve it. */
async function keyChecks(ctx: Ctx): Promise<{ checks: Check[]; relayed: boolean }> {
  const env = ctx.io.env;
  const lookup = keyLookup(env, ctx.keychain.read);
  let config: ReturnType<typeof resolveConfig> | undefined;
  try {
    config = resolveConfig(ctx.io.cwd, env);
  } catch {
    config = undefined; // the store check reports an invalid config
  }
  const named = config?.decide.provider ?? 'jev';
  const deciding = await decideRoute(decideProviderOf(named), lookup);
  const decider = DECIDE_VENDORS[deciding.decider];
  const checks: Check[] = [];
  let relayed = false;
  for (const role of ROLES) {
    if ((role === 'embed' || role === 'rerank') && config?.[role].provider === LOCAL_PROVIDER) {
      checks.push(await localModelCheck(role, config));
      continue;
    }
    if (role === 'decide' && !isDecideProvider(named)) {
      checks.push({
        group: 'keys',
        name: role,
        status: 'fail',
        detail: `decide.provider ${echo(named)} is not one this version knows, so nothing new is saved`,
        fix: `set decide.provider to "jev" or "drex" in ${configFile(env)}`,
      });
      continue;
    }
    const r = await routeFor(role, lookup, deciding.decider);
    const where = (source: KeyOrigin, provider: string): string =>
      source === 'explicit'
        ? 'given in code'
        : source === 'env'
          ? PROVIDER_ENV[provider as keyof typeof PROVIDER_ENV]
          : ctx.keychain.where(provider as keyof typeof PROVIDER_ENV);
    if (r.via === 'vendor') {
      checks.push({
        group: 'keys',
        name: role,
        status: 'ok',
        detail: `own ${r.provider} key (${where(r.source, r.provider)})`,
      });
      continue;
    }
    if (r.via === 'none') {
      checks.push({
        group: 'keys',
        name: role,
        status: 'warn',
        detail: `no ${r.provider} key${r.provider === 'nace' ? '' : ' and no Oort key'}, so ${ROLE_NEED[role]}`,
        // The shared remedy: local models first (embed and rerank), never `export KEY=...`.
        fix: keyRemedy({ roles: [role], keyStore: ctx.keychain.supported, code: false, decider }),
        ...withCommand(fixForRoles([role], ctx.keychain.supported, decider)),
      });
      continue;
    }
    relayed = true;
    const allowed = (RELAY_MODELS as Partial<Record<AdapterRole, readonly string[]>>)[role];
    const model = config?.[CONFIG_KEY[role]] as { model?: string } | undefined;
    if (allowed !== undefined && model?.model !== undefined && !allowed.includes(model.model)) {
      checks.push({
        group: 'keys',
        name: role,
        status: 'fail',
        detail: `${CONFIG_KEY[role]}.model ${echo(model.model)} is not served by Oort Pro (it serves ${allowed.join(', ')})`,
        fix: `use ${allowed[0]} in ~/.oort/config.json, or set ${PROVIDER_ENV[ROLE_VENDOR[role]]}`,
      });
      continue;
    }
    checks.push({
      group: 'keys',
      name: role,
      status: 'ok',
      detail: `Oort Pro (${where(r.source, 'oort')}), through the relay`,
    });
  }
  const home = resolveHome(env);
  // In cloud mode Oort Cloud decides, with its own model.
  const drexHere = deciding.decider === 'drex' && readCloudSettings(home).store === 'local';
  const other = drexHere ? otherModel(home) : undefined;
  if (other !== undefined) {
    checks.push({
      group: 'keys',
      name: 'decide model',
      status: 'warn',
      detail: otherModelText(other, deciding.via !== 'none'),
      fix: `run oort update: a newer Oort may have a cut-off for ${other.answered}. If it has none, let Jev decide, with a TypeSafe key or Oort Pro: set decide.provider to "jev" in ${configFile(env)}`,
    });
  }
  const unused = isDecideProvider(named)
    ? await unusedNaceKey(deciding, lookup, configFile(env))
    : undefined;
  if (unused !== undefined) {
    checks.push({
      group: 'keys',
      name: 'nace',
      status: deciding.via === 'none' ? 'warn' : 'info',
      detail: unused,
    });
  }
  if (ctx.keychain.kind === 'file') {
    const file = ctx.keychain.where('oort');
    const state = inspectCredentialsFile(file);
    const problem = describeProblem(file, state);
    if (problem !== undefined) {
      checks.push({
        group: 'keys',
        name: 'credentials',
        status: 'fail',
        detail: problem.split(' Fix:')[0] ?? problem,
        fix: state.state === 'wide' ? `chmod 600 ${file}` : `fix or delete ${file}`,
      });
    }
  }
  return { checks, relayed };
}

/**
 * The fix that (re)points the hooks: `oort install claude-code` run from this copy, unless this
 * copy is temporary or under a version manager (CON-113), when it would write a path that breaks
 * later; then it names the managed copy (`~/.oort/cli`), installing it first when it is missing.
 */
function hookFix(ctx: Ctx, running: string | undefined): { fix: string; fixCommand: string } {
  const why = unstableCopy(ctx.io.entry, running);
  if (why === undefined) return { fix: HOOK_FIX, fixCommand: HOOK_FIX };
  const home = ctx.io.env['HOME'] ?? '';
  const prefix = managedPrefixFor(ctx.io.env);
  const bin = path.join(prefix, 'bin', 'oort');
  // fixCommand runs as printed: every path one shell word (a HOME with a space or a `$`).
  const run = `${sh(bin)} install claude-code`;
  const show = `${shown(shellPath(bin, home))} install claude-code`;
  if (isExecutable(bin)) {
    return { fix: `${show} (this oort is in ${why})`, fixCommand: run };
  }
  return {
    fix: `npm i -g --prefix ${shown(shellPath(prefix, home))} oortmem && ${show} (this oort is in ${why})`,
    fixCommand: `npm i -g --prefix ${sh(prefix)} oortmem && ${run}`,
  };
}

/** The Claude Code hooks in the user settings file. */
async function hookChecks(ctx: Ctx, cmd: string | undefined, home: string): Promise<Check[]> {
  const fixHooks = hookFix(ctx, cmd);
  const file = settingsFile(false, ctx);
  const show = tilde(file, home);
  if (!fs.existsSync(path.join(home, '.claude'))) {
    return [
      {
        group: 'hooks',
        name: 'claude-code',
        status: 'info',
        detail: 'Claude Code not found (~/.claude)',
      },
    ];
  }
  let status: ReturnType<typeof hookStatus>;
  try {
    status = hookStatus(file, cmd);
  } catch (e) {
    return [
      {
        group: 'hooks',
        name: 'claude-code',
        status: 'fail',
        detail: (e as Error).message.split('\n')[0] ?? 'unreadable settings',
        fix: `fix the JSON in ${show}, then ${fixHooks.fix}`,
        fixCommand: fixHooks.fixCommand,
      },
    ];
  }
  const found = status.events.filter((e) => e.state !== 'missing');
  if (found.length === 0) {
    return [
      {
        group: 'hooks',
        name: 'claude-code',
        status: 'info',
        detail: `not installed in ${show}`,
        ...fixHooks,
      },
    ];
  }
  const binaries = await hookBinaryChecks(ctx, found, cmd, fixHooks);
  const broken = found.filter(
    (e) => e.command !== undefined && !isExecutable(e.command) && e.command !== 'oort',
  );
  const missing = status.events.filter((e) => e.state === 'missing').map((e) => e.event);
  const stale = found.filter((e) => e.state === 'stale');
  if (broken.length > 0) {
    return [
      {
        group: 'hooks',
        name: 'claude-code',
        status: 'fail',
        detail: `${broken.map((e) => e.event).join(', ')} run ${broken[0]?.command ?? ''}, which is not an executable file`,
        ...fixHooks,
      },
      ...binaries,
    ];
  }
  // A version mismatch says more than "another path"; one warning for one cause.
  const versionWarned = binaries.some(
    (c) => c.name === 'claude-code bin' && (c.status === 'warn' || c.status === 'fail'),
  );
  // Another executable copy of this same version (the managed ~/.oort/cli, say, while this one is
  // a PATH copy): the hooks are fine as they are (CON-113). Repointing them at this copy could
  // write a path that breaks later (fnm's per-shell link, a package cache).
  const sameVersion =
    stale.length > 0 &&
    !versionWarned &&
    binaries.some(
      (c) => c.name === 'claude-code bin' && (c.status === 'ok' || c.status === 'info'),
    );
  if (missing.length === 0 && sameVersion) {
    const hooksBin = hookBinaryOf(`${stale[0]?.command ?? ''} hook ${stale[0]?.event ?? ''}`);
    const here = ctx.io.entry ?? cmd ?? '';
    const judged = hooksBin === undefined ? undefined : judgeCopy(ctx, hooksBin);
    const theirs =
      judged !== undefined && 'version' in judged && judged.version !== undefined
        ? `oort ${shown(judged.version)}`
        : 'version unknown';
    // One line for it (PR #78): the bin row says what the hooks run, and that you ran
    // another copy.
    const also = `; you ran another copy, oort ${VERSION}, at ${shown(tilde(here, home))}`;
    let told = false;
    const rows = binaries.map((c) => {
      if (told || c.name !== 'claude-code bin') return c;
      told = true;
      return { ...c, detail: `${c.detail}${also}` };
    });
    return [
      {
        group: 'hooks',
        name: 'claude-code',
        status: 'ok',
        detail: `${found.map((e) => e.event).join(', ')} in ${show}`,
      },
      ...(told
        ? []
        : [
            {
              group: 'hooks' as const,
              name: 'claude-code copy',
              status: 'info' as const,
              detail: `the hooks run ${shown(tilde(hooksBin ?? '', home))} (${theirs})${also}`,
            },
          ]),
      ...rows,
    ];
  }
  if (missing.length > 0 || (stale.length > 0 && !versionWarned)) {
    return [
      {
        group: 'hooks',
        name: 'claude-code',
        status: 'warn',
        detail:
          missing.length > 0
            ? `${missing.join(', ')} missing in ${show}`
            : `installed from another path (${stale[0]?.command ?? ''})`,
        ...fixHooks,
      },
      ...binaries,
    ];
  }
  return [
    {
      group: 'hooks',
      name: 'claude-code',
      status: 'ok',
      detail: `${found.map((e) => e.event).join(', ')} in ${show}`,
    },
    ...binaries,
  ];
}

const HOOK_FIX = 'oort install claude-code';

/**
 * What a binary agents run is, for doctor (PR #78). Only two copies are vouched for:
 * the managed copy that checks out and is safe (`managedCopy`) and the running copy when it stays
 * put and nobody else can change it (`runningUnstable`); their versions come from their files.
 * Anything else is judged by where it lives and never by what it prints: doctor reads files only
 * and never runs a hook's binary.
 *
 * - `unsafe`: in a temporary directory or a package cache, or someone else could change it
 *   (`trustedPath`): a fail, since what runs there next may not be oort.
 * - `drifting`: under a Node version manager or fnm's per-shell link: yours, but it moves.
 * - `other`: another copy that stays put and is yours (a build of your own, `--this-copy`).
 */
type Judged =
  | { kind: 'managed'; version: string }
  | { kind: 'running'; version: string }
  | { kind: 'unsafe'; why: string }
  | { kind: 'drifting' | 'other'; version?: string };

function judgeCopy(ctx: Ctx, bin: string): Judged {
  const env = ctx.io.env;
  let real: string | undefined;
  try {
    real = fs.realpathSync(bin);
  } catch {
    return { kind: 'unsafe', why: 'leads nowhere' };
  }
  const managed = managedCopy(env);
  if (managed !== undefined && real === managed.main) {
    return { kind: 'managed', version: managed.version };
  }
  let running: string | undefined;
  try {
    running = fs.realpathSync(ctx.binPath ?? binPath());
  } catch {
    running = undefined;
  }
  if (running !== undefined && real === running && runningUnstable(ctx) === undefined) {
    return { kind: 'running', version: VERSION };
  }
  const where = unstableCopy(bin, real, tempDirs(env));
  if (where === 'a temporary directory' || where === 'a package cache') {
    return { kind: 'unsafe', why: `is in ${where} (others can fill or clear it)` };
  }
  const oortHome = resolveHome(env);
  let oortReal = oortHome;
  try {
    oortReal = fs.realpathSync(oortHome);
  } catch {
    // No OORT_HOME yet.
  }
  const u = trustedPath(real, {
    home: env['HOME'] ?? '',
    strict: real === oortReal || real.startsWith(oortReal + path.sep),
  });
  // The whole package it belongs to, as for the running copy (PR #78).
  const t = u ?? copyTree(real, env, real === oortReal || real.startsWith(oortReal + path.sep));
  if (t !== undefined) return { kind: 'unsafe', why: shown(untrustedText(t)) };
  const version = nearestPackageVersion(real);
  return {
    kind: where === undefined ? 'other' : 'drifting',
    ...(version !== undefined && { version }),
  };
}

/** `a` is older than `b`, or unknown. */
const older = (a: string | undefined, b: string): boolean =>
  a === undefined || (compareVersions(a, b) ?? -1) < 0;

/**
 * Each hook binary: what it is (`judgeCopy`) and whether that is fine. A binary that is missing
 * is already a failure on the `claude-code` row, so only the version-manager note is added for
 * it. Levels: the managed or the running copy of this version or newer is ok; another copy you
 * own that stays put, of this version or newer, is an info line naming it (developers'
 * `--this-copy` builds are not nagged); an older or unknown version is a warning; a copy someone
 * else could change, or one in a temp directory or package cache, is a fail.
 */
async function hookBinaryChecks(
  ctx: Ctx,
  found: readonly { event: string; command?: string }[],
  cmd: string | undefined,
  fixHooks: { fix: string; fixCommand: string },
): Promise<Check[]> {
  // Another version: `oort update` brings every copy (the hooks' included) to the latest; or
  // point the hooks at the copy you want.
  const update = updateCommand(ctx);
  const reinstall =
    fixHooks.fix === HOOK_FIX
      ? `${update}, or ${HOOK_FIX} from the oort you want the hooks to use`
      : `${update}, or ${fixHooks.fix}`;
  const seen = new Set<string>();
  const checks: Check[] = [];
  const home = ctx.io.env['HOME'] ?? '';
  const row = { group: 'hooks' as const, name: 'claude-code bin' };
  for (const e of found) {
    const raw = e.command ?? cmd;
    if (raw === undefined || raw === 'oort') continue;
    const bin = hookBinaryOf(`${raw} hook ${e.event}`);
    if (bin === undefined || seen.has(bin)) continue;
    seen.add(bin);
    const show = shown(tilde(bin, home));
    const note = unstableHooksNote(ctx, bin, show);
    if (note !== undefined) checks.push(note);
    if (!isExecutable(bin)) continue;
    const j = judgeCopy(ctx, bin);
    if (j.kind === 'unsafe') {
      checks.push({
        ...row,
        status: 'fail',
        detail: `the hooks run ${show}, which ${j.why}: what runs there next may not be oort`,
        ...fixHooks,
      });
    } else if (j.kind === 'managed' || j.kind === 'running') {
      if (older(j.version, VERSION)) {
        checks.push({
          ...row,
          status: 'warn',
          detail: `the hooks run oort ${j.version} (${show}), but this is oort ${VERSION}`,
          fix: reinstall,
          fixCommand: update,
        });
      } else {
        checks.push({
          ...row,
          status: 'ok',
          detail:
            j.kind === 'running'
              ? `oort ${j.version}, the version you are running (${show})`
              : `oort ${j.version}, the managed copy${j.version === VERSION ? '' : `, newer than this oort ${VERSION}`} (${show})`,
        });
      }
    } else if (j.version === undefined) {
      checks.push({
        ...row,
        status: 'warn',
        detail: `the hooks run ${show}, whose files do not say which oort it is`,
        ...fixHooks,
      });
    } else if (older(j.version, VERSION)) {
      checks.push({
        ...row,
        status: 'warn',
        detail: `the hooks run oort ${shown(j.version)} (${show}), but this is oort ${VERSION}`,
        fix: reinstall,
        fixCommand: update,
      });
    } else {
      checks.push({
        ...row,
        status: 'info',
        detail: `the hooks run another copy at ${show} (oort ${shown(j.version)})`,
        fix: `${HOOK_FIX} to use the managed copy, or keep it if you built it (--this-copy)`,
      });
    }
  }
  return checks;
}

const UNSTABLE_HOOKS: Record<string, string> = {
  'a Node version manager': 'under a Node version manager: switching Node versions will break them',
  "fnm's link for this shell": "in fnm's link for one shell: it goes away when that shell ends",
};

/**
 * An info row when the hooks run a copy of yours that moves (CON-114): a Node version manager or
 * fnm's per-shell link. (A temp directory or package cache is a fail on the bin row.) The fix is
 * the managed copy (`~/.oort/cli`): pointing the hooks at it when it is there, else `oort setup`
 * or installing it by hand first.
 */
function unstableHooksNote(ctx: Ctx, bin: string, show: string): Check | undefined {
  let real: string | undefined;
  try {
    real = fs.realpathSync(bin);
  } catch {
    real = undefined;
  }
  const why = unstableCopy(bin, real, []);
  const detail = why === undefined ? undefined : UNSTABLE_HOOKS[why];
  if (detail === undefined) return undefined;
  const home = ctx.io.env['HOME'] ?? '';
  const prefix = managedPrefixFor(ctx.io.env);
  const managedBin = path.join(prefix, 'bin', 'oort');
  const run = `${sh(managedBin)} install claude-code`;
  const base = {
    group: 'hooks' as const,
    name: 'claude-code node',
    status: 'info' as const,
    detail: `the hooks run ${show}, ${detail}`,
  };
  if (managedCopy(ctx.io.env) !== undefined) {
    return {
      ...base,
      fix: `${shown(shellPath(managedBin, home))} install claude-code (the managed copy, which stays put)`,
      fixCommand: run,
    };
  }
  return {
    ...base,
    fix: `oort setup, or ${manualInstall(ctx.io.env)} and then oort install claude-code (a managed copy that stays put)`,
    fixCommand: `npm i -g --prefix ${sh(prefix)} oortmem && ${run}`,
  };
}

/**
 * The managed copy is there but not safe to run (PR #78): a fail naming the directory
 * and the command that fixes it. Setup, install and connect refuse it the same way.
 */
function managedChecks(ctx: Ctx): Check[] {
  const s = inspectManaged(ctx.io.env);
  if (s.state !== 'untrusted') return [];
  return [
    {
      group: 'hooks',
      name: 'managed copy',
      status: 'fail',
      detail: `${shown(managedPrefixFor(ctx.io.env))} is not safe for agents to run: ${shown(s.problem.dir)} ${s.problem.why}`,
      fix: shown(s.problem.fix),
      ...(s.problem.command !== undefined
        ? { fixCommand: s.problem.command }
        : /^(chmod|sudo chown|rm) /.test(s.problem.fix) && !s.problem.fix.includes(',')
          ? { fixCommand: s.problem.fix }
          : {}),
    },
  ];
}

/** The managed copy, when it checks out and is this version or newer. */
function currentManaged(ctx: Ctx): ReturnType<typeof managedCopy> {
  const m = managedCopy(ctx.io.env);
  return managedIsCurrent(m) ? m : undefined;
}

/** A duration as `oort serve` prints one: 45s, 30m, 2h, 1h 30m. */
function minutesText(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60 > 0 ? ` ${m % 60}m` : ''}`;
}

/**
 * Why the daemon last stopped, from the last `stopped (<reason>)` line of `logs/serve.log`
 * (`idle`, `requested`, `SIGTERM`, `replaced by oort x`, ...), with its time. Reads the last 16 KB
 * only; the log holds start and stop lines, never a prompt or a memory.
 */
export function lastServeStop(home: string): { reason: string; at: string } | undefined {
  let text: string;
  try {
    const fd = fs.openSync(path.join(home, 'logs', 'serve.log'), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 16 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  // oxlint-disable-next-line no-control-regex
  const lines = text.replace(/\u001b\[[0-9;]*m/g, '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) stopped \(([^)\n]{1,80})\)\s*$/.exec(lines[i] ?? '');
    if (m !== null) return { at: m[1] as string, reason: m[2] as string };
  }
  return undefined;
}

const AUTOSTART_OFF: Record<AutostartOff, string> = {
  windows:
    'off: oort serve needs Unix sockets and does not run on Windows, so the hooks always run in-process',
  OORT_NO_AUTOSTART: 'off: OORT_NO_AUTOSTART is set, so no hook starts the daemon',
  'serve.autostart':
    'off: serve.autostart is false in the home config, so no hook starts the daemon',
  config: 'off: the home config.json does not parse, so no hook starts the daemon',
  'serve.invalid':
    'off: serve in the home config.json is not valid (serve.autostart must be true or false, serve.idleMinutes a whole number from 1 to 1440), so no hook starts the daemon',
};

/**
 * `oort serve`: whether hooks start it (`serve.autostart`, on by default), running or not and
 * why (its pid, version, socket and idle exit; or why it last stopped), and a warning when it is
 * another oort than this one (the hooks then run in-process until it restarts). Reads only; a
 * stale socket is reported, never removed.
 */
async function serveChecks(ctx: Ctx): Promise<Check[]> {
  const home = resolveHome(ctx.io.env);
  const socket = socketPathFor(home, ctx.io.env);
  const show = shown(tilde(socket, ctx.io.env['HOME'] ?? ''));
  const base = { group: 'serve' as const, name: 'daemon' };
  const off = autostartOff(home, ctx.io.env);
  const userHome = ctx.io.env['HOME'] ?? '';
  const socketDir = path.dirname(socket);
  const dirShown = shown(tilde(socketDir, userHome));
  const logShown = shown(tilde(path.join(home, 'logs', 'serve.log'), userHome));
  // The daemon listens only in a real directory of this user's that nobody else can write, and
  // makes it 0700 (`checkSocketDir`); the hooks connect only to a socket there.
  const dirState = process.platform === 'win32' ? 'ok' : inspectDir(socketDir);
  let idleMinutes = 30;
  try {
    idleMinutes = resolveConfig(ctx.io.cwd, ctx.io.env, { projectConfig: false }).serve.idleMinutes;
  } catch {
    // An invalid config: its own check reports it.
  }
  const autostart: Check = {
    group: 'serve',
    name: 'autostart',
    status: 'info',
    detail:
      off === undefined
        ? `on: a hook that finds no daemon answers in-process, then starts one; it exits after ${minutesText(idleMinutes * 60_000)} without a request`
        : AUTOSTART_OFF[off],
  };
  if (off === undefined || off === 'serve.autostart' || off === 'OORT_NO_AUTOSTART') {
    switch (dirState) {
      case 'symlink':
        Object.assign(autostart, {
          status: 'warn',
          detail: `${off === undefined ? 'on, but cannot run' : AUTOSTART_OFF[off]}: ${dirShown} is a symlink, and the daemon never listens in a symlinked directory (it could be pointed elsewhere), so the hooks always run in-process; point OORT_HOME at the real directory`,
          fix: `set OORT_HOME to the real directory (${shown(tilde(realOr(socketDir), userHome))}) in the environment your agent starts with`,
        });
        break;
      case 'writable-by-others':
        Object.assign(autostart, {
          status: 'warn',
          detail: `${off === undefined ? 'on, but cannot run' : AUTOSTART_OFF[off]}: ${dirShown} is writable by group or others, so the daemon refuses to listen there and the hooks run in-process`,
          fix: `chmod 700 ${dirShown}`,
        });
        break;
      case 'foreign':
      case 'not-a-directory':
        Object.assign(autostart, {
          status: 'warn',
          detail: `${off === undefined ? 'on, but cannot run' : AUTOSTART_OFF[off]}: ${dirShown} is ${dirState === 'foreign' ? "another user's" : 'not a directory'}, so the daemon refuses to listen there and the hooks run in-process`,
          fix: 'point OORT_HOME at a directory of your own',
        });
        break;
      case 'readable-by-others':
        autostart.detail += `; the daemon makes ${dirShown} 0700 when it starts (autostart included), because its socket's privacy relies on that directory: some systems do not enforce a socket's own mode`;
        break;
      default:
        break;
    }
  }
  const skip = readSkip(home);
  // A refusal for a pending migration needs no row: the store check below migrates the store and
  // reopens the daemon to the hooks.
  const skipping: Check[] =
    skip !== undefined && skip.until > Date.now() && skip.reason !== 'migration'
      ? [
          {
            group: 'serve',
            name: 'hooks',
            status: 'warn',
            detail: `skip the daemon until ${new Date(skip.until).toISOString()}, after ${skipCause(skip.reason)}; they run in-process (${SKIP_FILE})`,
            fix: 'oort serve status (tries it again), or oort serve stop && oort serve --detach',
            fixCommand: 'oort serve status',
          },
        ]
      : [];
  return [...(await daemonChecks()), autostart, ...skipping];

  function skipCause(reason: string | undefined): string {
    switch (reason) {
      case 'start': {
        const n = readAutostartState(home).failures;
        return `a daemon the hooks started did not start or did not stay up (${n} time${n === 1 ? '' : 's'} in a row; the wait grows from 1 to 5 to 30 minutes, and editing the home config tries again at once): see ${logShown}`;
      }
      case 'refused':
        return `a refusal (another protocol or version, or an answer that is not a hook result): see ${logShown}`;
      default:
        return 'a hook timed out on it';
    }
  }

  /** Not running: what happens next, and why it last stopped. */
  function notRunning(what: string): string {
    const last = lastServeStop(home);
    const next =
      off === undefined
        ? 'the next prompt or session starts it (serve.autostart); until it answers, hooks run in-process'
        : 'hooks run in-process';
    return `${what}; ${next}${last === undefined ? '' : `; last stopped: ${shown(last.reason)} at ${last.at}`}`;
  }

  async function daemonChecks(): Promise<Check[]> {
    const r = await callDaemon(socket, 'status', {}, { budgetMs: 1000 });
    if (r.ok) {
      const version = shown(r.result['version']);
      const pid = shown(r.result['pid']);
      if (r.result['version'] !== VERSION) {
        return [
          {
            ...base,
            status: 'warn',
            detail: `running oort ${version} (pid ${pid}, ${show}), but this is oort ${VERSION}: hooks run in-process until it restarts`,
            fix: 'oort serve stop && oort serve --detach',
          },
        ];
      }
      const idleExit = r.result['idleExitMs'];
      const exits =
        typeof idleExit === 'number' && Number.isFinite(idleExit)
          ? `; exits after ${minutesText(idleExit)} without a request`
          : '';
      const startedAt = r.result['startedAt'];
      const started =
        typeof startedAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(startedAt)
          ? `; started ${startedAt} (it keeps the environment of the session that started it until it exits: oort serve stop to pick up a change)`
          : '';
      return [
        {
          ...base,
          status: 'ok',
          detail: `running, pid ${pid}, oort ${version}, ${show}${started}${exits}`,
        },
      ];
    }
    switch (r.reason) {
      case 'absent':
        return [
          {
            ...base,
            status: 'info',
            detail: notRunning('not running'),
            fix: 'oort serve --detach',
          },
        ];
      case 'refused':
        return [
          {
            ...base,
            status: 'info',
            detail: notRunning(
              `not running; a stopped daemon left ${show} behind (the next start replaces it)`,
            ),
            fix: 'oort serve --detach',
          },
        ];
      case 'untrusted':
        if (dirState === 'symlink') {
          return [
            {
              ...base,
              status: 'info',
              detail: `not running: ${dirShown} is a symlink, where the daemon never listens; hooks run in-process`,
            },
          ];
        }
        return [
          {
            ...base,
            status: 'warn',
            detail: `${show} or its directory belongs to another user or is writable by others: hooks never use it`,
            fix: `remove ${show} and run chmod 700 on its directory`,
          },
        ];
      default:
        return [
          {
            ...base,
            status: 'warn',
            detail: `${show} does not answer (${r.reason}): hooks fall back to in-process`,
            fix: 'oort serve stop && oort serve --detach',
          },
        ];
    }
  }
}

/**
 * A RaBitQ index too large for the in-process hooks to load (CON-25), with no `oort serve` to
 * hold it: each prompt's hook then scans the int8 vectors exactly instead, which is slower at
 * this size than the daemon's loaded engine.
 */
function rabitqHooksCheck(ctx: Ctx, checks: Check[]): Check | undefined {
  if (checks.some((c) => c.group === 'serve' && c.name === 'daemon' && c.status === 'ok')) {
    return undefined;
  }
  let vi: ReturnType<typeof sqliteVectorIndex>;
  try {
    vi = sqliteVectorIndex(path.join(resolveHome(ctx.io.env), 'oort.sqlite'));
  } catch {
    return undefined; // the store check reports an unreadable store
  }
  if (vi?.index !== 'rabitq' || vi.vectors <= HOOK_RABITQ_MAX_LOAD) return undefined;
  return {
    group: 'store',
    name: 'vector-index-hooks',
    status: 'warn',
    detail: `the RaBitQ index holds ${vi.vectors} vectors, more than a hook loads for one prompt (${HOOK_RABITQ_MAX_LOAD}: loading takes seconds and hundreds of MB at a million), so the hooks scan the int8 vectors exactly instead. oort serve keeps the index loaded for them`,
    fix: 'oort serve --detach',
  };
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The MCP entry in every host's config. */
function mcpChecks(ctx: Ctx, cmd: string | undefined): Check[] {
  const hc = hostContext(ctx);
  const detected = new Set(detectHosts(hc));
  return HOSTS.map((host): Check => {
    const s: HostStatus = inspectHost(host, hc, cmd);
    const show = tilde(s.file, hc.home);
    const base = { group: 'mcp' as const, name: host };
    switch (s.state) {
      case 'connected':
      case 'outdated': {
        // The binary the entry runs, judged as the hooks' is (PR #78): even an
        // entry that is exactly what `oort connect` writes is not ok if what it runs is unsafe.
        const bin = s.state === 'connected' ? s.command : s.otherCopy;
        const j = bin === undefined ? undefined : judgeCopy(ctx, bin);
        const where = shown(tilde(bin ?? '', hc.home));
        if (j?.kind === 'unsafe') {
          return {
            ...base,
            status: 'fail',
            detail: `Oort's entry in ${show} runs ${where}, which ${j.why}: what runs there next may not be oort`,
            fix: `oort connect ${host}`,
          };
        }
        if ((j?.kind === 'managed' || j?.kind === 'running') && !older(j.version, VERSION)) {
          return {
            ...base,
            status: 'ok',
            detail:
              s.state === 'connected' && j.kind === 'running'
                ? `${HOST_LABEL[host]} starts oort mcp (${show})`
                : `${HOST_LABEL[host]} starts oort mcp from ${j.kind === 'managed' ? 'the managed copy' : 'this copy'}, oort ${j.version} (${show})`,
          };
        }
        if ((j?.kind === 'other' || j?.kind === 'drifting') && !older(j.version, VERSION)) {
          return {
            ...base,
            status: 'info',
            detail: `${HOST_LABEL[host]} starts oort mcp from another copy at ${where} (oort ${shown(j.version)})${j.kind === 'drifting' ? ', under a Node version manager or fnm: switching Node versions breaks it' : ''}`,
            fix: `oort connect ${host} to use the managed copy, or keep it if you built it (--this-copy)`,
          };
        }
        return {
          ...base,
          status: 'warn',
          detail:
            s.noAgent === true
              ? `Oort's entry in ${show} names no agent (from before agents): ${HOST_LABEL[host]} runs as an anonymous agent that reads and writes your Planet only, with no Star`
              : `Oort's entry in ${show} is from another install path or an older version`,
          fix: `oort connect ${host}`,
        };
      }
      case 'broken':
        return {
          ...base,
          status: 'fail',
          detail: `Oort's entry in ${show} runs a command that is not an executable file`,
          fix: `oort connect ${host}`,
        };
      case 'foreign':
        return {
          ...base,
          status: 'info',
          detail: `${show} has an "oort" server Oort did not write; left alone`,
        };
      case 'invalid':
        return {
          ...base,
          status: 'fail',
          detail: (s.message ?? `${show} cannot be read`).replace(s.file, show),
          fix: `fix ${show} by hand (Oort will not edit it until it parses)`,
        };
      case 'absent':
        return detected.has(host)
          ? {
              ...base,
              status: 'info',
              detail:
                host === 'claude-code'
                  ? 'MCP server not added (the hooks work without it)'
                  : `${HOST_LABEL[host]} found, not connected`,
              fix: `oort connect ${host}`,
            }
          : { ...base, status: 'info', detail: `${HOST_LABEL[host]} not found` };
    }
  });
}

/** The local store: present, private, and readable. It is never created here. */
async function storeChecks(ctx: Ctx, vacuum = false): Promise<Check[]> {
  const home = resolveHome(ctx.io.env);
  const userHome = ctx.io.env['HOME'] ?? '';
  const show = tilde(home, userHome);
  const db = path.join(home, 'oort.sqlite');
  if (!fs.existsSync(db)) {
    return [
      {
        group: 'store',
        name: 'store',
        status: 'info',
        detail: `no store yet in ${show}; the first memory (or oort setup) creates it`,
      },
    ];
  }
  const checks: Check[] = [];
  let before: number | undefined;
  try {
    before = sqliteSchemaVersion(db);
  } catch {
    before = undefined; // unreadable: the open below reports it
  }
  try {
    // Opening migrates an older store: doctor is where the hooks send you.
    let cloudMode = false;
    const { count, planet, star, agent, stars, embedder, storeConfig } = await withWired(
      ctx,
      async (w) => {
        cloudMode = w.mode === 'cloud';
        const all = await w.store.list(localGrant(filterFor(w.scope)), { validOnly: false });
        // Your Planet (shared by your agents) and this agent's own Star, every project (CON-62).
        const { orgId, customerId, agentId } = w.scope;
        const mine = await w.store.list(principalGrant({ orgId, customerId, agentId }), {
          validOnly: false,
          embeddings: false,
        });
        const atStar = mine.filter((m) => addressOf(m).level === 'agent').length;
        const configured = Object.entries(readAgents(w.config.home))
          .filter(([, a]) => a.star)
          .map(([id]) => id);
        return {
          count: all.length,
          planet: mine.length - atStar,
          star: atStar,
          agent: w.agent,
          stars: configured,
          embedder: w.embedder,
          storeConfig: w.config.store,
        };
      },
      // A diagnosis stays quick: a RaBitQ build under way is reported below, not run here.
      { rabitqBuildBatches: 0 },
    );
    checks.push({
      group: 'store',
      name: 'store',
      status: 'ok',
      detail: `${tilde(db, userHome)} opens; ${count} ${count === 1 ? 'memory' : 'memories'} visible from here`,
    });
    // The store opened at the current schema (migrated now, or earlier by another command): a
    // daemon refused for a pending migration may start, and the hooks may try it again.
    if (readSkip(home)?.reason === 'migration') clearSkip(home);
    if (before !== undefined && before < SCHEMA_VERSION) {
      checks.push({
        group: 'store',
        name: 'migration',
        status: 'ok',
        detail: `migrated the store from schema version ${before} to ${SCHEMA_VERSION}; ${
          before === 1
            ? 'your memories now live in your Planet'
            : before === 2
              ? 'it can now hold judgments (oort judge)'
              : before === 3
                ? 'lexical search now finds Chinese, Japanese, Korean, Thai and Indic words'
                : before === 4
                  ? 'it can now hold places (near, within) and keep a binary or RaBitQ vector index (store.vectorIndex)'
                  : before === 5
                    ? 'it can now keep a binary or RaBitQ vector index (store.vectorIndex)'
                    : 'it can now keep a RaBitQ vector index (store.vectorIndex: rabitq)'
        }. Then restart any Oort MCP server started before the upgrade (quit and reopen Claude Code, Claude Desktop or Cursor): an older Oort cannot write to the new search index`,
      });
    }
    const bound = readEmbedderBinding(db);
    if (embedder !== undefined && !embedder.matches) {
      checks.push({
        group: 'store',
        name: 'embedder',
        status: 'warn',
        detail: `memories are embedded with ${embedder.bound}, embed is set to ${embedder.active}: dense recall and saving are off`,
        fix: 'oort reembed',
      });
    } else if (embedder !== undefined) {
      checks.push({
        group: 'store',
        name: 'embedder',
        status: 'ok',
        detail: `${embedder.active}; the store's vectors match`,
      });
    } else if (bound.model !== null) {
      checks.push({
        group: 'store',
        name: 'embedder',
        status: 'info',
        detail: `the store's vectors come from ${bound.model}; no embedder is available, so recall is lexical`,
      });
    }
    const n = (k: number) => `${k} ${k === 1 ? 'memory' : 'memories'}`;
    checks.push({
      group: 'store',
      name: 'spaces',
      status: 'info',
      detail:
        agent.source === 'none'
          ? `Planet: ${n(planet)} (every project)`
          : `Planet: ${n(planet)} (every project); Star ${agent.id}: ${n(star)}`,
    });
    const keeping = stars.length > 0 ? `; agents keeping a Star: ${stars.join(', ')}` : '';
    checks.push({
      group: 'store',
      name: 'agent',
      status: 'info',
      detail:
        agent.source === 'none'
          ? `no agent named: reads and writes your Planet only, no Star (name one with --agent or OORT_AGENT)${keeping}`
          : `acting as ${agent.id} (from ${agent.source === 'flag' ? '--agent' : 'OORT_AGENT'}): reads your Planet and its own Star; new memories go to ${agent.home === 'star' ? `Star ${agent.id}` : 'your Planet'}${agent.home === 'star' ? ', and it never changes your Planet' : ''}${keeping}`,
    });
    // The dense index the store searches: exact int8, binary codes rescored in int8 (CON-17), or
    // the RaBitQ index (CON-25), whose native engine may be missing on this platform.
    const vi = sqliteVectorIndex(db);
    if (vi !== undefined) {
      const want = storeConfig;
      const native =
        vi.index === 'rabitq' || want.vectorIndex === 'rabitq' ? loadNativeRabitq() : undefined;
      const fallback = native !== undefined && 'error' in native ? native.error : undefined;
      const kind =
        vi.index === 'rabitq'
          ? `rabitq, 1-bit codes with error bounds rescored in int8, ${fallback === undefined ? 'native engine' : 'TypeScript engine'}${vi.building === true ? '; build unfinished (an MCP server or app builds two batches when it starts; dense search scans int8 until any oort command, or oort reindex, finishes it)' : ''}`
          : vi.index === 'binary'
            ? 'binary, 1-bit codes rescored in int8'
            : 'int8, exact';
      checks.push({
        group: 'store',
        name: 'vector-index',
        status: fallback === undefined ? 'info' : 'warn',
        detail: `${kind} (${vi.vectors} searchable ${vi.vectors === 1 ? 'vector' : 'vectors'}; store.vectorIndex is ${want.vectorIndex}${want.vectorIndex === 'auto' ? `: binary from ${want.binaryAutoThreshold}` : ''})${
          fallback === undefined
            ? ''
            : `; the native RaBitQ engine is unavailable (${fallback}), so dense search runs the same index in TypeScript, with the same results and a slower scan`
        }`,
        ...(fallback !== undefined && {
          fix: 'reinstall Oort on macOS arm64 or Linux x64/arm64 (glibc), or set store.vectorIndex to binary in ~/.oort/config.json',
        }),
        ...(fallback === undefined && vi.building === true && { fix: 'oort reindex' }),
      });
      if (vi.recentreDue === true) {
        checks.push({
          group: 'store',
          name: 'vector-index-centre',
          status: 'info',
          detail: `the RaBitQ index was built from ${vi.builtFrom ?? 0} ${vi.builtFrom === 1 ? 'vector' : 'vectors'}; the store now holds ${vi.vectors}, so its centre is out of date and dense queries read more vectors than they need. Rebuilding reads every vector (minutes at a million) in batches; Oort keeps working meanwhile`,
          fix: 'oort reindex',
        });
      }
    }
    // Oort Cloud consolidates itself; locally the hook drain does, when due (CON-48).
    if (!cloudMode) checks.push(consolidationCheck(home));
    // Every copy the store took before a migration or a downgrade (CON-140): each holds the
    // memories as they were then, and `oort forget` never reaches them.
    const backups = (['pre-v2', 'pre-v3', 'pre-v4', 'pre-v5', 'pre-downgrade'] as const)
      .flatMap((kind) => listBackups(db, kind))
      .sort((a, b) => {
        const at = (f: string) => f.slice(f.lastIndexOf('.') + 1);
        return at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0;
      });
    if (backups.length > 0) {
      const files = backups.map((f) => shown(tilde(f, userHome)));
      checks.push({
        group: 'store',
        name: 'backup',
        status: 'info',
        detail: `${backups.length === 1 ? 'a copy' : `${backups.length} copies`} of the store taken before a schema migration, holding your memories as they were then (oort forget does not reach ${backups.length === 1 ? 'it' : 'them'}): ${files.join(', ')}`,
        fix: `delete ${backups.length === 1 ? 'it' : 'them'} once Oort works as before: rm ${backups.map((f) => shown(sh(tilde(f, userHome)))).join(' ')}`,
      });
    }
    // Text deleted by 0.9.0 or older (CON-140): opens erase it once on a small store; a bigger
    // one waits for --vacuum.
    if (vacuum && vacuumNeeded(sqliteEraseState(db))) {
      checks.push(
        vacuumSqliteStore({ path: db })
          ? {
              group: 'store',
              name: 'vacuum',
              status: 'ok',
              detail:
                'rewrote the store: text deleted by Oort 0.9.0 or older and all-zero vectors are gone from the file',
            }
          : {
              group: 'store',
              name: 'vacuum',
              status: 'warn',
              detail: 'another Oort process has the store open, so it was not rewritten',
              fix: 'quit Claude Code and any other Oort process, then run oort doctor --vacuum',
            },
      );
    }
    checks.push(...eraseChecks(sqliteEraseState(db)));
  } catch (e) {
    const newer = before !== undefined && before > SCHEMA_VERSION;
    checks.push({
      group: 'store',
      name: 'store',
      status: 'fail',
      detail: newer
        ? `a newer Oort upgraded ${tilde(db, userHome)} (schema version ${before}; oort ${VERSION} reads up to ${SCHEMA_VERSION}), so this oort cannot open it; your memories are safe`
        : `${tilde(db, userHome)} does not open: ${(e as Error).message.split('\n')[0] ?? ''}`,
      fix: newer
        ? updateCommand(ctx)
        : `quit Claude Code and other apps that use Oort, then run oort doctor again; if it still fails, leave ${show} as it is (your memories are in it) and report the line above: https://github.com/oortmem/oort/issues`,
    });
  }
  if (process.platform !== 'win32') {
    const mode = fs.statSync(home).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      checks.push({
        group: 'store',
        name: 'permissions',
        status: 'warn',
        detail: `${show} is mode ${mode.toString(8)}, so other users can read your memories`,
        fix: `chmod 700 ${show}`,
      });
    }
  }
  return checks;
}

/** When the hooks last consolidated the local store, and when they will next. */
/** `--vacuum` has work: the one-time erase is pending, or all-zero vectors are stored. */
export function vacuumNeeded(state: { erased: boolean; zeroVectors: number } | undefined): boolean {
  return state !== undefined && (!state.erased || state.zeroVectors > 0);
}

/**
 * What the store still holds of deleted memories (CON-140, CON-141): text deleted by Oort 0.9.0
 * or older, until the one-time erase, and all-zero vectors an older version stored.
 */
export function eraseChecks(
  state: { erased: boolean; bytes: number; zeroVectors: number } | undefined,
): Check[] {
  if (state === undefined) return [];
  const out: Check[] = [];
  if (!state.erased) {
    out.push({
      group: 'store',
      name: 'erase',
      status: 'warn',
      detail: `text deleted by Oort 0.9.0 or older may remain in the file (memories forgotten or rewritten then): a store this size (${Math.ceil(state.bytes / 1024 / 1024)} MB) is rewritten once only on request, which takes a while`,
      fix: 'oort doctor --vacuum',
    });
  }
  if (state.zeroVectors > 0) {
    const one = state.zeroVectors === 1;
    out.push({
      group: 'store',
      name: 'zero-vectors',
      status: 'warn',
      detail: `${state.zeroVectors} stored ${one ? 'vector is' : 'vectors are'} all zeros and ${one ? 'matches' : 'match'} nothing (recall finds ${one ? 'that memory' : 'those memories'} by ${one ? 'its' : 'their'} words)`,
      fix: 'oort doctor --vacuum',
    });
  }
  return out;
}

export function consolidationCheck(home: string, now = new Date()): Check {
  const s = readConsolidationState(home);
  const due = consolidationDue(s, now);
  const when = (iso: string): string => {
    const h = Math.round((now.getTime() - Date.parse(iso)) / 3_600_000);
    return h < 1
      ? 'less than an hour ago'
      : h < 48
        ? `${h} h ago`
        : `${Math.round(h / 24)} days ago`;
  };
  const next = due.due
    ? due.reason === 'resume'
      ? 'the next drain resumes it'
      : due.reason === 'retry'
        ? 'the next drain retries it'
        : 'due: the next drain (after a Claude Code turn) runs it'
    : `next ${due.nextAt ?? ''}, or after ${CONSOLIDATE_EVERY_SAVES - s.savesSince} more saved turns`;
  if (s.lastRunAt === null) {
    return {
      group: 'store',
      name: 'consolidation',
      status: 'info',
      detail: `never ran from the hooks; ${next}`,
      fix: 'oort consolidate runs it now',
      fixCommand: 'oort consolidate',
    };
  }
  const last =
    s.lastOutcome === 'complete'
      ? `last ran ${when(s.lastRunAt)}`
      : s.lastOutcome === 'partial'
        ? `last run ${when(s.lastRunAt)} stopped at its time budget`
        : `last run ${when(s.lastRunAt)} failed (see ~/.oort/logs/hooks.log)`;
  const counts =
    s.last !== undefined
      ? ` (${s.last.evicted} to cold, ${s.last.expired} expired, ${s.last.promoted + s.last.demoted - s.last.evicted} re-tiered)`
      : '';
  return {
    group: 'store',
    name: 'consolidation',
    status: s.lastOutcome === 'error' ? 'warn' : 'info',
    detail: `${last}${counts}; ${next}`,
    ...(s.lastOutcome === 'error' && { fix: 'oort consolidate' }),
  };
}

const PROBE_TIMEOUT_MS = 3000;

/** GET `<relay>/health` with no credentials; true only for 200 `{"ok":true}`. */
async function probeRelay(url: string, doFetch: typeof fetch): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await doFetch(`${url}/health`, { signal: abort.signal, redirect: 'error' });
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      return false;
    }
    const body: unknown = await res.json();
    return (body as { ok?: unknown } | null)?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The relay: its URL, and, when a role goes through it, whether `/health` answers within 3 s. */
async function relayChecks(ctx: Ctx, relayed: boolean): Promise<Check[]> {
  const r = relayUrl(ctx.io.env);
  if ('error' in r) {
    return [
      {
        group: 'relay',
        name: 'relay',
        status: relayed ? 'fail' : 'warn',
        detail: r.error,
        fix: 'unset OORT_RELAY_URL (or set it to an https URL, or http://localhost for wrangler dev)',
      },
    ];
  }
  if (!relayed) {
    return [
      {
        group: 'relay',
        name: 'relay',
        status: 'info',
        detail: `not used: every role has its own key or none (${r.url})`,
      },
    ];
  }
  const up = await probeRelay(r.url, ctx.fetch ?? globalThis.fetch);
  return [
    up
      ? { group: 'relay', name: 'relay', status: 'ok', detail: `${r.url} reachable` }
      : {
          group: 'relay',
          name: 'relay',
          status: 'warn',
          detail: `${r.url} unreachable (no healthy answer from /health within 3 s)`,
          fix: 'check your network and proxy; if it persists, see status at oortcloud.dev, or set your own keys with oort keys set <provider>',
        },
  ];
}

/** Oort Cloud: which store this machine uses, and in cloud mode whether the account answers. */
async function cloudChecks(ctx: Ctx): Promise<Check[]> {
  const settings = readCloudSettings(resolveHome(ctx.io.env));
  const stars = Object.entries(readAgents(resolveHome(ctx.io.env)))
    .filter(([, a]) => a.star)
    .map(([id]) => id);
  const starCheck: Check[] =
    settings.store === 'cloud' && stars.length > 0
      ? [
          {
            group: 'cloud',
            name: 'stars',
            status: 'warn',
            detail: `${stars.join(', ')} ${stars.length === 1 ? 'keeps' : 'keep'} a Star, which Oort Cloud does not have yet: their saves are refused (the hooks save nothing) until this changes`,
            fix: `oort connect ${stars[0]} --no-star, or oort cloud use --local`,
            fixCommand: `oort connect ${stars[0]} --no-star`,
          },
        ]
      : [];
  return [...starCheck, ...(await cloudStoreChecks(ctx, settings))];
}

/** The cloud store's own checks (see `cloudChecks`). */
async function cloudStoreChecks(
  ctx: Ctx,
  settings: ReturnType<typeof readCloudSettings>,
): Promise<Check[]> {
  const u = cloudUrl(ctx.io.env);
  if (settings.store !== 'cloud') {
    return [
      {
        group: 'cloud',
        name: 'store',
        status: 'info',
        detail: 'local store on this machine',
        fix: 'oort cloud use, to keep memories in Oort Cloud (Oort Pro)',
        fixCommand: 'oort cloud use',
      },
    ];
  }
  if ('error' in u) {
    return [
      {
        group: 'cloud',
        name: 'store',
        status: 'fail',
        detail: u.error,
        fix: 'unset OORT_CLOUD_URL (or set it to an https URL, or http://localhost for wrangler dev)',
      },
    ];
  }
  const key = await keyLookup(ctx.io.env, ctx.keychain.read)('oort');
  if (key === undefined) {
    return [
      {
        group: 'cloud',
        name: 'store',
        status: 'fail',
        detail: 'cloud mode is on, but there is no Oort key: hooks inject nothing and saves wait',
        fix: 'oort login (or oort cloud use --local)',
        fixCommand: 'oort login',
      },
    ];
  }
  const client = createCloudClient({
    url: u.url,
    key: key.key,
    timeoutMs: PROBE_TIMEOUT_MS,
    ...(ctx.fetch !== undefined && { fetch: ctx.fetch }),
  });
  // The agent this check runs as (--agent or OORT_AGENT): spaces list what it may reach.
  const named = ctx.agent ?? ctx.io.env['OORT_AGENT'];
  const agent =
    named !== undefined && isAgentId(named) && named !== ANONYMOUS_AGENT ? named : undefined;
  try {
    const me = await client.whoami(agent);
    const spaces = (me.spaces ?? [{ level: 'planet' as const }]).map(spaceLine);
    return [
      {
        group: 'cloud',
        name: 'store',
        status: 'ok',
        detail: `Oort Cloud (${u.url}), account ${shown(me.account)}, plan ${shown(me.plan)}${me.scope === 'narrowed' ? ', narrowed key' : ''}`,
      },
      {
        group: 'cloud',
        name: 'spaces',
        status: 'info',
        detail: `${agent === undefined ? '' : `as ${agent}: `}${spaces.join('; ')}`,
      },
      ...(me.galaxies !== undefined && me.galaxies.length > 0
        ? [
            {
              group: 'cloud' as const,
              name: 'galaxies',
              status: 'info' as const,
              detail: me.galaxies.map(galaxyLine).join('; '),
            },
          ]
        : []),
    ];
  } catch (e) {
    const err = e instanceof OortCloudError ? e : new OortCloudError('network', 0);
    return [
      {
        group: 'cloud',
        name: 'store',
        status: err.kind === 'network' || err.kind === 'busy' ? 'warn' : 'fail',
        detail: err.message,
        fix:
          err.kind === 'network' || err.kind === 'busy'
            ? 'check your network; saves wait in the local queue meanwhile'
            : 'oort login, or oort cloud use --local',
        ...(err.kind !== 'network' && err.kind !== 'busy' && { fixCommand: 'oort login' }),
      },
    ];
  }
}

const GLYPH: Record<CheckStatus, string> = {
  ok: '✓',
  warn: '!',
  fail: '✗',
  info: '•', // the same mark as ui.info
  unknown: '?',
};

function paint(ui: Ui, status: CheckStatus, s: string): string {
  return status === 'ok'
    ? ui.green(s)
    : status === 'warn'
      ? ui.yellow(s)
      : status === 'fail'
        ? ui.red(s)
        : ui.dim(s);
}

const withCommand = (c: string | undefined): { fixCommand?: string } =>
  c === undefined ? {} : { fixCommand: c };

/** `oort doctor [--json]`: every check, with a one-line fix per problem. Exits 1 if one fails. */
export async function doctorCommand(
  opts: { json?: boolean; vacuum?: boolean },
  ctx: Ctx,
): Promise<number> {
  const home = ctx.io.env['HOME'] ?? '';
  let cmd: string | undefined;
  try {
    cmd = hookCommandPath(ctx.io.entry);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    cmd = undefined; // not the installed bin: entries are judged on their own paths
  }
  // The hooks are judged against the copy running, wherever it lives (CON-113): another copy
  // of the same version is fine, and a temporary one is never suggested as their path.
  let running: string | undefined;
  try {
    running = fs.realpathSync(ctx.binPath ?? binPath());
  } catch {
    running = undefined;
  }
  const keys = await keyChecks(ctx);
  const checks: Check[] = [
    ...keys.checks,
    ...(await hookChecks(ctx, cmd ?? running, home)),
    ...hookRunChecks(ctx),
    ...managedChecks(ctx),
    ...(await serveChecks(ctx)),
    // `oort connect` writes the managed copy when it checks out (CON-114): entries are judged
    // against that, else against this bin.
    ...mcpChecks(ctx, currentManaged(ctx)?.main ?? cmd ?? running),
    ...(await storeChecks(ctx, opts.vacuum === true)),
    ...(await relayChecks(ctx, keys.relayed)),
    ...(await cloudChecks(ctx)),
  ];
  const hooks = rabitqHooksCheck(ctx, checks);
  if (hooks !== undefined) {
    const lastStore = checks.map((c) => c.group).lastIndexOf('store');
    checks.splice(lastStore + 1, 0, hooks);
  }
  const exit = doctorExit(checks);
  if (jsonMode(ctx)) {
    const problems = checks.filter((c) => c.status === 'warn' || c.status === 'fail').length;
    emit(ctx, {
      status: doctorStatus(checks),
      problems,
      checks: checks.map((c) => ({ ...c, ...withCommand(c.fixCommand ?? commandIn(c.fix)) })),
    });
    return exit;
  }
  const ui = uiFor(ctx.io);
  const problems = checks.filter((c) => c.status === 'warn' || c.status === 'fail').length;
  ctx.io.out(
    ui.header(
      'doctor',
      problems === 0 ? ui.success('no problems') : ui.warning(`${problems} to fix`),
    ),
  );
  // The update notice (CON-114): a line for people, never in --json (`oort update --check
  // --json` is the data). From the cache only: doctor makes no new network call for it.
  const update = updateRow(ctx);
  for (const group of [
    'keys',
    'hooks',
    'serve',
    'mcp',
    'store',
    'relay',
    'cloud',
    'updates',
  ] as const) {
    const rows =
      group === 'updates'
        ? update === undefined
          ? []
          : [update]
        : checks.filter((c) => c.group === group);
    if (group === 'updates' && rows.length === 0) continue;
    ctx.io.out(`${group === 'keys' ? '' : '\n'}${ui.bold(group)}\n`);
    ctx.io.out(
      ui.kv(
        rows.flatMap((c) => [
          [`${paint(ui, c.status, GLYPH[c.status])} ${c.name}`, c.detail] as const,
          ...(c.fix !== undefined
            ? [
                [
                  '',
                  ui.dim(`${c.status === 'warn' || c.status === 'fail' ? 'fix' : 'try'}: ${c.fix}`),
                ] as const,
              ]
            : []),
        ]),
        { indent: 2 },
      ),
    );
  }
  return exit;
}

/** What the hook log says keeps memory from working in Claude Code (CON-214); nothing when it works. */
function hookRunChecks(ctx: Ctx): Check[] {
  const home = resolveHome(ctx.io.env);
  const trouble = hookTrouble(home, Date.now(), readCloudSettings(home).store === 'cloud');
  const held = heldQueue(home);
  const checks: Check[] = [];
  // One cause, one row: a queue held for over a day is trouble too, and its own row says more.
  if (trouble !== undefined && !(held && trouble.text.endsWith(` because ${held.because}`))) {
    checks.push({
      group: 'hooks',
      name: 'hook runs',
      status: 'warn',
      detail: `${trouble.text}; ~/.oort/logs/hooks.log has every run. This goes once a later run works`,
      ...(trouble.storeNewer === true && { fix: updateCommand(ctx) }),
      ...(trouble.fix !== undefined && { fix: trouble.fix }),
    });
  }
  if (held !== undefined) {
    const since = held.since.toISOString().slice(0, 16).replace('T', ' ');
    checks.push({
      group: 'hooks',
      name: 'queue',
      status: 'warn',
      detail: `turns have been waiting to be saved since ${since} UTC because ${held.because}; Oort tries again after the next Claude Code turn`,
      // Where the next step is this command, there is nothing to do but wait.
      ...(!held.next.endsWith('oort doctor') && {
        fix: held.next,
        ...withCommand(/ run: (.+)$/.exec(held.next)?.[1]),
      }),
    });
  }
  return checks;
}

/**
 * The update command doctor suggests. `oort update` asks before it changes anything, and refuses
 * where no one can answer (stdin not a terminal, as in Claude Code's `!` prompt, or a tool reading
 * `--json`): there it is `oort update --yes`, so the fix runs as printed.
 */
function updateCommand(ctx: Ctx): string {
  return ctx.io.stdinIsTTY && !jsonMode(ctx) ? 'oort update' : 'oort update --yes';
}

/**
 * Doctor's update line, from the cache: a newer release (with `oort update`), or this one is the
 * latest. Nothing when the check is off or has not run yet.
 */
export function updateRow(ctx: Ctx, now = Date.now()): Check | undefined {
  const home = resolveHome(ctx.io.env);
  const off = updateCheckOff(ctx.io.env, home);
  if (off?.startsWith('home: ') === true) {
    // An opt-out says nothing; a home the check will not write in says why, once.
    return {
      group: 'updates',
      name: 'version',
      status: 'info',
      detail: `update check skipped: ${shown(tilde(home, ctx.io.env['HOME'] ?? ''))} ${off.slice('home: '.length)}`,
    };
  }
  if (off !== undefined) return undefined;
  const cache = readUpdateCache(home);
  const latest = availableUpdate(VERSION, cache);
  if (latest !== undefined) {
    return {
      group: 'updates',
      name: 'version',
      status: 'info',
      detail: noticeText(latest, VERSION).replace(/: oort update$/, ''),
      fix: updateCommand(ctx),
    };
  }
  if (cache.latest === undefined || cache.checkedAt === undefined) return undefined;
  if ((compareVersions(VERSION, cache.latest) ?? -1) < 0) return undefined;
  const hours = Math.max(0, Math.round((now - cache.checkedAt) / 3_600_000));
  return {
    group: 'updates',
    name: 'version',
    status: 'ok',
    detail: `oort ${VERSION} is the latest (checked ${hours < 1 ? 'less than an hour' : `${hours} h`} ago)`,
  };
}
