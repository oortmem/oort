import {
  DECIDE_VENDORS,
  MissingCredentialError,
  isDecideProvider,
  resolveConfig,
  type DecideProvider,
  type DecideVendor,
} from '@oortmem/core';
import type { Env } from './io.js';
import {
  PROVIDER_ENV,
  VENDORS,
  type KeychainReader,
  type Provider,
  type Vendor,
} from './keychain.js';

export type AdapterRole = 'embed' | 'rerank' | 'decide' | 'write';
export const ROLES: readonly AdapterRole[] = ['embed', 'rerank', 'decide', 'write'];

/** The vendor each role calls, directly with its own key or through the relay. */
export const ROLE_VENDOR: Record<AdapterRole, Vendor> = {
  embed: 'voyage',
  rerank: 'voyage',
  decide: 'typesafe',
  write: 'anthropic',
};

/** `decide.provider`: a named vendor, or `auto`, whichever has a key (`decideKeyOrder`). */
export type DecideSetting = 'auto' | DecideProvider;

/** `decide.provider` as a setting this version knows; undefined for any other value. */
export const decideSettingOf = (provider: string): DecideSetting | undefined =>
  provider === 'auto' || isDecideProvider(provider) ? provider : undefined;

/**
 * The setting for a command that only talks about keys and wires nothing. A value or a config file
 * that is not valid counts as `auto` here: wiring refuses the value, and doctor reports both.
 */
export function decideSettingIn(env: Env): DecideSetting {
  try {
    // The home config only, as everywhere: the working directory plays no part.
    const { decide } = resolveConfig('/', env, { projectConfig: false });
    return decideSettingOf(decide.provider) ?? 'auto';
  } catch {
    return 'auto';
  }
}

/**
 * A key that can serve decisions, with the model it reaches: the two are chosen together, so no
 * key is ever sent to the other company. Oort Pro serves Jev only.
 */
type DecideCandidate =
  | { decider: 'jev'; via: 'vendor'; provider: 'typesafe' }
  | { decider: 'jev'; via: 'oort'; provider: 'oort' }
  | { decider: 'drex'; via: 'vendor'; provider: 'nace' };

const JEV_OWN_KEY: DecideCandidate = { decider: 'jev', via: 'vendor', provider: 'typesafe' };
const JEV_OORT_PRO: DecideCandidate = { decider: 'jev', via: 'oort', provider: 'oort' };
const DREX_OWN_KEY: DecideCandidate = { decider: 'drex', via: 'vendor', provider: 'nace' };

/**
 * The keys that may serve decisions, best first. The first one that exists is used, and with none
 * the first vendor here is the one messages ask for.
 *
 * `auto` puts Nace.AI last on purpose: adding a key never moves a setup that already works to
 * another company. Memory text goes to Nace.AI when nothing else can serve, or when a person
 * chooses Drex.
 */
export function decideKeyOrder(
  setting: DecideSetting,
): readonly [DecideCandidate, ...DecideCandidate[]] {
  switch (setting) {
    case 'auto':
      return [JEV_OWN_KEY, JEV_OORT_PRO, DREX_OWN_KEY];
    case 'jev':
      return [JEV_OWN_KEY, JEV_OORT_PRO];
    case 'drex':
      return [DREX_OWN_KEY];
  }
}

/** `explicit`: given in code (the SDK's `keys`), never read from anywhere. */
export type KeyOrigin = 'explicit' | 'env' | 'keychain';
type FoundKey = { source: KeyOrigin; key: string };

/** Who serves decisions, and the key that goes to them. */
export type DecideRoute = { role: 'decide' } & (
  (DecideCandidate & FoundKey) | { via: 'none'; provider: Vendor; decider: DecideProvider }
);

/**
 * Where one role's key comes from. For embed, rerank and write a vendor key always wins, and the
 * Oort key (`OORT_API_KEY`, then Keychain `oort.oort`) serves only the roles whose vendor key is
 * missing, through the relay. For decide, `decideKeyOrder` says.
 */
export type RoleRoute =
  | DecideRoute
  | ({ role: Exclude<AdapterRole, 'decide'> } & (
      | ({ via: 'vendor'; provider: Vendor } & FoundKey)
      | ({ via: 'oort'; provider: 'oort' } & FoundKey)
      | { via: 'none'; provider: Vendor }
    ));

export type KeyLookup = (p: Provider) => Promise<FoundKey | undefined>;
/** A lookup in this machine's own places only. */
export type StoredKeyLookup = (
  p: Provider,
) => Promise<(FoundKey & { source: 'env' | 'keychain' }) | undefined>;

/** Env (set and non-empty) first, then the Keychain; each Keychain item is read at most once. */
export function keyLookup(env: Env, reader: KeychainReader): StoredKeyLookup {
  const reads = new Map<Provider, Promise<string | undefined>>();
  return async (p) => {
    const fromEnv = env[PROVIDER_ENV[p]];
    if (fromEnv !== undefined && fromEnv !== '') return { source: 'env', key: fromEnv };
    let read = reads.get(p);
    if (read === undefined) {
      read = reader(p).then((v) => (v === '' ? undefined : v));
      reads.set(p, read);
    }
    const key = await read;
    return key === undefined ? undefined : { source: 'keychain', key };
  };
}

/** The first key in `decideKeyOrder` that exists. Later ones are not looked for. */
export async function decideRoute(setting: DecideSetting, lookup: KeyLookup): Promise<DecideRoute> {
  const order = decideKeyOrder(setting);
  for (const candidate of order) {
    const found = await lookup(candidate.provider);
    if (found !== undefined) return { role: 'decide', ...candidate, ...found };
  }
  const { decider } = order[0];
  return { role: 'decide', via: 'none', provider: DECIDE_VENDORS[decider].key, decider };
}

export async function routeFor(
  role: AdapterRole,
  lookup: KeyLookup,
  decide: DecideSetting,
): Promise<RoleRoute> {
  if (role === 'decide') return decideRoute(decide, lookup);
  const vendor = ROLE_VENDOR[role];
  const own = await lookup(vendor);
  if (own !== undefined) return { role, via: 'vendor', provider: vendor, ...own };
  const oort = await lookup('oort');
  if (oort !== undefined) return { role, via: 'oort', provider: 'oort', ...oort };
  return { role, via: 'none', provider: vendor };
}

/** A route without its key: what `doctor`, `setup` and `Wired.routes` show. */
export interface RouteSummary {
  role: AdapterRole;
  via: RoleRoute['via'];
  provider: Provider;
  /** Where the winning key comes from; absent when there is none. */
  source?: KeyOrigin;
}

export const summary = (r: RoleRoute): RouteSummary =>
  r.via === 'none'
    ? { role: r.role, via: r.via, provider: r.provider }
    : { role: r.role, via: r.via, provider: r.provider, source: r.source };

/** The vendor that decides, or whose key is missing. Jev where nothing says: Oort Pro serves Jev. */
export const decideVendorOf = (r: Pick<RouteSummary, 'provider'> | undefined): DecideVendor =>
  r?.provider === DECIDE_VENDORS.drex.key ? DECIDE_VENDORS.drex : DECIDE_VENDORS.jev;

/** Why a Nace.AI key that is set does not decide, and how to make it; undefined when it does. */
export async function unusedNaceKey(
  route: DecideRoute,
  lookup: KeyLookup,
): Promise<string | undefined> {
  if (route.decider === 'drex' || (await lookup('nace')) === undefined) return undefined;
  const edit = 'set decide.provider to "drex" in ~/.oort/config.json';
  switch (route.via) {
    case 'vendor':
      return `Your Nace.AI key is not used, because your TypeSafe key comes first. To decide with Drex, ${edit}.`;
    case 'oort':
      return `Your Nace.AI key is not used, because Oort Pro comes first and decides with Jev. To decide with Drex, ${edit}.`;
    case 'none':
      return `Your Nace.AI key is not used, because decide.provider is "jev". To decide with Drex, run \`oort setup\` and choose it, or ${edit}.`;
  }
}

/** No key serves the vendor the config names, and a Nace.AI key that could decide is set. */
export class UnusedNaceKeyError extends MissingCredentialError {
  constructor(message: string) {
    super(DECIDE_VENDORS.jev.envVar, 'decide.apiKey');
    this.message = message;
  }
}

/** Every role's route, without the keys. */
export async function routeSummaries(
  lookup: KeyLookup,
  decide: DecideSetting,
): Promise<Record<AdapterRole, RouteSummary>> {
  const out = {} as Record<AdapterRole, RouteSummary>;
  for (const role of ROLES) out[role] = summary(await routeFor(role, lookup, decide));
  return out;
}

/**
 * The vendors a list of keys names: of the two that can decide, the one in effect, and the other
 * only when its key is set. So a setup that uses one never reads about the other.
 */
export async function shownVendors(
  decide: DecideSetting,
  lookup: KeyLookup,
): Promise<readonly Vendor[]> {
  const inEffect = DECIDE_VENDORS[(await decideRoute(decide, lookup)).decider].key;
  const shown: Vendor[] = [];
  for (const vendor of VENDORS) {
    const decides = Object.values(DECIDE_VENDORS).some((v) => v.key === vendor);
    if (!decides || vendor === inEffect || (await lookup(vendor)) !== undefined) shown.push(vendor);
  }
  return shown;
}
