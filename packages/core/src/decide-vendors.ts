/** The `decide.provider` values that name a vendor. */
export type DecideProvider = 'jev' | 'drex';

/**
 * A company that can answer Oort's decision questions (keep this turn? add, update or replace
 * which memory?). Every message, key name and request about decisions reads this table, so a key
 * and the company it belongs to never come apart.
 */
export interface DecideVendor {
  readonly provider: DecideProvider;
  /** `oort keys set <key>`, stored as `oort.<key>`. */
  readonly key: 'typesafe' | 'nace';
  readonly envVar: 'TYPESAFE_API_KEY' | 'NACE_API_KEY';
  /** Who receives the text. */
  readonly company: 'TypeSafe' | 'Nace.AI';
  readonly modelName: 'Jev' | 'Drex';
  /** Where to get a key. */
  readonly keyUrl: string;
  /**
   * Jev names no URL, model or timeout here: the TypeSafe SDK and its `TYPESAFE_*` variables own
   * them, and a value from this table would override what a person has set there.
   */
  readonly transport:
    | { readonly by: 'typesafe-sdk' }
    | {
        readonly by: 'fetch';
        readonly baseUrl: string;
        /** Pinned: a new version can move the probabilities that Oort compares with its cut-offs. */
        readonly model: string;
        /** The whole call, with its retry and waits. */
        readonly timeoutMs: number;
      };
}

export const DECIDE_VENDORS = {
  jev: {
    provider: 'jev',
    key: 'typesafe',
    envVar: 'TYPESAFE_API_KEY',
    company: 'TypeSafe',
    modelName: 'Jev',
    keyUrl: 'https://typesafe.ai',
    transport: { by: 'typesafe-sdk' },
  },
  drex: {
    provider: 'drex',
    key: 'nace',
    envVar: 'NACE_API_KEY',
    company: 'Nace.AI',
    modelName: 'Drex',
    keyUrl: 'https://console.nace.ai',
    transport: {
      by: 'fetch',
      baseUrl: 'https://console.nace.ai',
      model: 'drex-max-v2.5',
      timeoutMs: 30_000,
    },
  },
} as const satisfies Readonly<Record<DecideProvider, DecideVendor>>;

export const isDecideProvider = (s: string): s is DecideProvider =>
  Object.hasOwn(DECIDE_VENDORS, s);

/** The vendor whose key an environment variable holds (`MissingCredentialError.envVar`). */
export const decideVendorByEnv = (envVar: string): DecideVendor | undefined =>
  Object.values(DECIDE_VENDORS).find((v) => v.envVar === envVar);
