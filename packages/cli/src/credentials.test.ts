import { describe, expect, it } from 'vitest';
import {
  decideKeyOrder,
  decideRoute,
  routeSummaries,
  shownVendors,
  type DecideSetting,
  type KeyLookup,
} from './credentials.js';
import type { Provider } from './keychain.js';

/** A lookup that finds `keys`, and lists what was asked for. */
function having(keys: readonly Provider[]) {
  const asked: Provider[] = [];
  const lookup: KeyLookup = async (p) => {
    asked.push(p);
    return keys.includes(p) ? { source: 'env', key: `fake-${p}-key` } : undefined;
  };
  return { asked, lookup };
}

/**
 * Who serves decisions, for each setting and each set of keys. This is the table to edit when the
 * order in `decideKeyOrder` changes: `via` names the key that is sent, and `asked` the keys that
 * were looked for, in order.
 */
const TABLE: [
  setting: DecideSetting,
  keys: Provider[],
  served: 'jev by typesafe' | 'jev by oort' | 'drex by nace' | 'jev missing' | 'drex missing',
  asked: Provider[],
][] = [
  ['auto', ['typesafe'], 'jev by typesafe', ['typesafe']],
  ['auto', ['nace'], 'drex by nace', ['typesafe', 'oort', 'nace']],
  ['auto', ['typesafe', 'nace'], 'jev by typesafe', ['typesafe']],
  ['auto', ['oort'], 'jev by oort', ['typesafe', 'oort']],
  ['auto', ['typesafe', 'oort'], 'jev by typesafe', ['typesafe']],
  ['auto', ['oort', 'nace'], 'jev by oort', ['typesafe', 'oort']],
  ['auto', [], 'jev missing', ['typesafe', 'oort', 'nace']],

  ['jev', ['typesafe'], 'jev by typesafe', ['typesafe']],
  ['jev', ['nace'], 'jev missing', ['typesafe', 'oort']],
  ['jev', ['typesafe', 'nace'], 'jev by typesafe', ['typesafe']],
  ['jev', ['oort'], 'jev by oort', ['typesafe', 'oort']],
  ['jev', ['oort', 'nace'], 'jev by oort', ['typesafe', 'oort']],
  ['jev', [], 'jev missing', ['typesafe', 'oort']],

  ['drex', ['typesafe'], 'drex missing', ['nace']],
  ['drex', ['nace'], 'drex by nace', ['nace']],
  ['drex', ['typesafe', 'nace'], 'drex by nace', ['nace']],
  ['drex', ['oort'], 'drex missing', ['nace']],
  ['drex', ['oort', 'nace'], 'drex by nace', ['nace']],
  ['drex', [], 'drex missing', ['nace']],
];

describe('credentials.decide-key-order', () => {
  it.each(TABLE)('%s with %j is %s', async (setting, keys, served, asked) => {
    const l = having(keys);
    const r = await decideRoute(setting, l.lookup);
    expect(`${r.decider} ${r.via === 'none' ? 'missing' : `by ${r.provider}`}`).toBe(served);
    expect(l.asked).toEqual(asked);
    if (r.via !== 'none') expect(r.key).toBe(`fake-${r.provider}-key`);
  });

  it('a key only ever goes with its own vendor', () => {
    for (const setting of ['auto', 'jev', 'drex'] as const) {
      for (const c of decideKeyOrder(setting)) {
        expect(c.decider === 'drex').toBe(c.provider === 'nace');
      }
    }
  });
});

describe('credentials.shown-vendors', () => {
  it.each<[DecideSetting, Provider[], string[]]>([
    ['auto', ['typesafe'], ['voyage', 'typesafe', 'anthropic']],
    ['auto', ['oort'], ['voyage', 'typesafe', 'anthropic']],
    ['auto', [], ['voyage', 'typesafe', 'anthropic']],
    ['auto', ['nace'], ['voyage', 'anthropic', 'nace']],
    ['auto', ['typesafe', 'nace'], ['voyage', 'typesafe', 'anthropic', 'nace']],
    ['auto', ['oort', 'nace'], ['voyage', 'typesafe', 'anthropic', 'nace']],
    ['jev', ['nace'], ['voyage', 'typesafe', 'anthropic', 'nace']],
    ['drex', [], ['voyage', 'anthropic', 'nace']],
    ['drex', ['typesafe'], ['voyage', 'typesafe', 'anthropic', 'nace']],
  ])('%s with %j lists %j', async (setting, keys, shown) => {
    expect(await shownVendors(setting, having(keys).lookup)).toEqual(shown);
  });
});

describe('credentials.route-summaries', () => {
  it('says who serves each role and never carries a key', async () => {
    const routes = await routeSummaries(having(['oort', 'nace']).lookup, 'drex');
    expect(routes).toEqual({
      embed: { role: 'embed', via: 'oort', provider: 'oort', source: 'env' },
      rerank: { role: 'rerank', via: 'oort', provider: 'oort', source: 'env' },
      decide: { role: 'decide', via: 'vendor', provider: 'nace', source: 'env' },
      write: { role: 'write', via: 'oort', provider: 'oort', source: 'env' },
    });
  });
});
