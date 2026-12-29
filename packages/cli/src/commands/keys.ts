import { resolveHome } from '@oortmem/core';
import {
  decideRoute,
  decideProviderIn,
  keyLookup,
  shownVendors,
  unusedNaceKey,
  type StoredKeyLookup,
} from '../credentials.js';
import { MCP_KEEPS_ITS_CHOICE, assertHomeConfig, editHomeSection } from '../home-config.js';
import { PROVIDERS, PROVIDER_ENV, isProvider, type Provider } from '../keychain.js';
import { emit, jsonMode } from '../output.js';
import { uiFor } from '../ui.js';
import { Refusal, configFile, echo, noteWarning, shown, type Ctx } from '../util.js';
import { clientFor } from './cloud.js';

function providerArg(arg: string, ctx: Ctx): Provider {
  if (!isProvider(arg)) {
    // The argument is not echoed: someone may have pasted a key here.
    throw new Refusal(`Unknown provider; expected one of ${PROVIDERS.join(', ')}.`);
  }
  if (ctx.io.env['OORT_NO_KEYCHAIN'] === '1') {
    throw new Refusal('OORT_NO_KEYCHAIN=1 is set; unset it to use stored keys.');
  }
  if (!ctx.keychain.supported) {
    throw new Refusal(
      'This system has no place to keep keys (the Keychain is macOS, credentials.json is Linux and Windows); set the key in the environment your agent starts with instead.',
    );
  }
  return arg;
}

/**
 * `oort keys set <provider>`: the value is prompted for with the input hidden (by `security` on
 * macOS, by us for credentials.json), so it never touches argv or the terminal history.
 */
export async function keysSetCommand(arg: string, ctx: Ctx): Promise<number> {
  const provider = providerArg(arg, ctx);
  if (provider === 'nace') assertHomeConfig(resolveHome(ctx.io.env)); // `chooseDrex` may edit it.
  const code = await ctx.keychain.set(provider);
  if (code !== 0) {
    if (jsonMode(ctx)) throw new Refusal(`${provider} was not stored.`, { code: 'internal' });
    return 1;
  }
  const where =
    ctx.keychain.kind === 'file' ? ctx.keychain.where(provider) : `Keychain oort.${provider}`;
  ctx.io.out(
    ctx.keychain.kind === 'file'
      ? `Stored ${provider} in ${ctx.keychain.where(provider)} (mode 600).\n`
      : `Stored ${provider} in the Keychain (oort.${provider}).\n`,
  );
  const switched = provider === 'nace' && (await chooseDrex(ctx));
  if (jsonMode(ctx)) {
    emit(ctx, {
      provider,
      stored: true,
      store: ctx.keychain.kind,
      where,
      ...(switched && { decideProvider: 'drex' }),
    });
  }
  return 0;
}

/** Says why a Nace.AI key is not used, to people and in the `--json` warnings. */
function sayUnused(ctx: Ctx, why: string): void {
  ctx.io.out(`${why}\n`);
  noteWarning(ctx, 'nace-key-unused', why);
}

/**
 * Storing a Nace.AI key chooses Drex when nothing else can decide, and only when that is certain: a
 * store that cannot be read may hold a TypeSafe or Oort key. Returns whether it did.
 */
async function chooseDrex(ctx: Ctx): Promise<boolean> {
  const file = configFile(ctx.io.env);
  const lookup = keyLookup(ctx.io.env, ctx.keychain.read);
  const route = await decideRoute(decideProviderIn(ctx.io.env), lookup);
  if (route.decider === 'drex') return false;
  if (route.via !== 'none') {
    const unused = await unusedNaceKey(route, lookup, file);
    if (unused !== undefined) sayUnused(ctx, unused);
    return false;
  }
  const problem =
    (await ctx.keychain.unreadable('typesafe')) ?? (await ctx.keychain.unreadable('oort'));
  if (problem !== undefined) {
    sayUnused(
      ctx,
      `Your Nace.AI key is not used yet: Oort cannot tell whether you have a TypeSafe or Oort key. ${problem} To decide with Drex, set decide.provider to "drex" in ${file}.`,
    );
    return false;
  }
  editHomeSection(resolveHome(ctx.io.env), 'decide', { provider: 'drex' });
  ctx.io.out(
    `Set decide.provider to "drex" in ${file}, because no TypeSafe or Oort key was found: Nace.AI's Drex now decides what to save. To undo it, set it to "jev". ${MCP_KEEPS_ITS_CHOICE}\n`,
  );
  return true;
}

/** `oort keys rm <provider>`. */
export async function keysRmCommand(arg: string, ctx: Ctx): Promise<number> {
  const provider = providerArg(arg, ctx);
  const code = await ctx.keychain.remove(provider);
  if (code !== 0) {
    if (jsonMode(ctx)) throw new Refusal(`${provider} was not removed.`, { code: 'internal' });
    return 1;
  }
  ctx.io.out(`Removed ${provider} from ${ctx.keychain.label}.\n`);
  if (provider === 'nace' && decideProviderIn(ctx.io.env) === 'drex') {
    const env = PROVIDER_ENV.nace;
    ctx.io.out(
      ctx.io.env[env]
        ? `decide.provider is still "drex", and ${env} is set here, so Drex still decides.\n`
        : `decide.provider is still "drex" in ${configFile(ctx.io.env)}, so nothing new is saved without a Nace.AI key. To decide with Jev, set it to "jev".\n`,
    );
  }
  if (jsonMode(ctx)) emit(ctx, { provider, removed: true, store: ctx.keychain.kind });
  return 0;
}

export type KeySource = 'env' | 'keychain' | 'missing';

/** Where `provider`'s key would come from (env first, then the Keychain); never the value. */
export const keySource = async (provider: Provider, lookup: StoredKeyLookup): Promise<KeySource> =>
  (await lookup(provider))?.source ?? 'missing';

/** `oort keys list [--json]`: where each key would come from; presence only, never a value or prefix. */
export async function keysListCommand(opts: { json?: boolean }, ctx: Ctx): Promise<number> {
  const rows: { provider: Provider; envVar: string; source: KeySource }[] = [];
  const lookup = keyLookup(ctx.io.env, ctx.keychain.read);
  const decider = decideProviderIn(ctx.io.env);
  const vendors = await shownVendors(decider, lookup);
  for (const provider of [...vendors, 'oort'] as const) {
    rows.push({
      provider,
      envVar: PROVIDER_ENV[provider],
      source: await keySource(provider, lookup),
    });
  }
  const unused = await unusedNaceKey(
    await decideRoute(decider, lookup),
    lookup,
    configFile(ctx.io.env),
  );
  if (jsonMode(ctx)) {
    if (unused !== undefined) noteWarning(ctx, 'nace-key-unused', unused);
    emit(ctx, { keys: rows });
    return 0;
  }
  const ui = uiFor(ctx.io);
  const where = (r: (typeof rows)[number]): string =>
    r.source === 'env'
      ? r.envVar
      : r.source === 'keychain'
        ? `oort.${r.provider}`
        : r.provider === 'oort'
          ? 'oort login (Oort Pro)'
          : `oort keys set ${r.provider}`;
  const shown = (s: KeySource): string =>
    (s === 'missing' ? ui.yellow : ui.green)(s.padEnd('keychain'.length));
  ctx.io.out(ui.header('keys list'));
  ctx.io.out(ui.kv(rows.map((r) => [r.provider, `${shown(r.source)}  ${ui.dim(where(r))}`])));
  if (unused !== undefined) ctx.io.out(`${unused}\n`);
  return 0;
}

const SCOPE_ENTRY = /^(planet|[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}(:(read|share))?)$/;

/** `--scope planet,checkout:read` as the API takes it; refuses what it would refuse anyway. */
export function parseKeyScope(raw: string): string[] {
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (entries.length === 0 || entries.length > 17) {
    throw new Refusal('--scope lists planet and up to 16 Constellations, comma separated.');
  }
  const bad = entries.find((e) => !SCOPE_ENTRY.test(e));
  if (bad !== undefined) {
    throw new Refusal(`--scope entry ${echo(bad)} is not planet or <constellation>[:read|:share].`);
  }
  if (!entries.includes('planet')) {
    throw new Refusal('A key always reads and writes your own Planet: start --scope with planet.');
  }
  return [...new Set(entries)];
}

/**
 * `oort keys create [--name <n>] [--scope planet[,<c>[:read|:share]]…] [--json]`: a new Oort Cloud
 * key for this account, shown once. Without --scope it carries everything the account may do;
 * with it, only the Planet and the Constellations named (`:read` recall only, `:share` recall and
 * share). A narrowed key can only make keys inside its own scope. Oort never stores the key.
 */
export async function keysCreateCommand(
  opts: { name?: string; scope?: string; json?: boolean },
  ctx: Ctx,
): Promise<number> {
  const name = opts.name?.trim();
  if (name !== undefined && (name.length < 1 || name.length > 60)) {
    throw new Refusal('--name is 1 to 60 characters.');
  }
  const scope = opts.scope === undefined ? undefined : parseKeyScope(opts.scope);
  const client = await clientFor(ctx);
  const k = await client.createKey({
    ...(name !== undefined && { name }),
    ...(scope !== undefined && { scope }),
  });
  if (jsonMode(ctx)) {
    emit(ctx, k);
    return 0;
  }
  const ui = uiFor(ctx.io);
  ctx.io.out(
    `${shown(k.key)}\n\n` +
      ui.kv([
        ['name', shown(k.name)],
        ['prefix', shown(k.prefix)],
        ['scope', k.scope === null ? 'everything this account may do' : shown(k.scope.join(', '))],
      ]) +
      ui.dim(
        'This is the only time the key is shown. Keep it like a password; revoke it at oortcloud.dev/account.',
      ) +
      '\n',
  );
  return 0;
}
