import { describe, expect, it } from 'vitest';
import {
  carriedEnd,
  carriedInterval,
  checkWriterDate,
  factInterval,
  intervalDecision,
  rangeWordsOut,
  temporalIntent,
} from './temporal.js';

// A Wednesday.
const AT = new Date('2026-11-04T10:00:00.000Z');

describe('factInterval', () => {
  it('temporal.until-a-weekday-ends-the-fact-after-that-day', () => {
    const r = factInterval('We use port 8080 until Friday.', AT);
    // Friday 2026-11-06 is included: the fact ends at the start of Saturday.
    expect(r.validTo).toBe('2026-11-07T00:00:00.000Z');
    expect(r.validFrom).toBeUndefined();
  });

  it('temporal.until-an-absolute-date', () => {
    expect(factInterval('The deploy freeze lasts until 2026-11-20.', AT).validTo).toBe(
      '2026-11-21T00:00:00.000Z',
    );
  });

  it('temporal.starting-next-week-starts-the-fact-later', () => {
    const r = factInterval('Starting next week the team moves the build to bun.', AT);
    expect(r.validFrom).toBe('2026-11-11T00:00:00.000Z');
    expect(r.validTo).toBeUndefined();
  });

  it('temporal.since-a-past-day-starts-the-fact-then', () => {
    expect(factInterval('Since last Monday the API deploys on fly.io.', AT).validFrom).toBe(
      '2026-11-02T00:00:00.000Z',
    );
  });

  it('temporal.a-plain-date-mention-sets-no-interval', () => {
    // A dated event, not a validity bound.
    expect(factInterval('On 2026-11-03 the team chose pnpm over yarn.', AT)).toEqual({});
    expect(factInterval('The service listens on port 8080.', AT)).toEqual({});
  });

  it('temporal.as-of-a-weekday-takes-the-closest-reading', () => {
    // Wednesday: "as of Monday" is two days ago, not next week.
    expect(factInterval('As of Monday we use pnpm.', AT).validFrom).toBe(
      '2026-11-02T00:00:00.000Z',
    );
    expect(factInterval('Effective Friday the API is frozen.', AT).validFrom).toBe(
      '2026-11-06T00:00:00.000Z',
    );
    // Starting looks forward even when the past reading is closer.
    expect(factInterval('Starting Monday we use pnpm.', AT).validFrom).toBe(
      '2026-11-09T00:00:00.000Z',
    );
    // A weekday range is a recurring schedule, not a validity start.
    expect(factInterval('The office is open from Monday to Friday.', AT)).toEqual({});
  });

  it('temporal.a-past-end-is-kept', () => {
    expect(factInterval('The deploy freeze ran until yesterday.', AT)).toEqual({
      validTo: '2026-11-04T00:00:00.000Z',
    });
  });

  it('temporal.relative-days-use-the-turn-offset', () => {
    // 23:30 on Wednesday in New York is already Thursday in UTC.
    const ny = new Date('2026-11-05T04:30:00.000Z');
    expect(factInterval('We use port 8080 until tomorrow.', ny, -300).validTo).toBe(
      '2026-11-06T05:00:00.000Z',
    );
    expect(factInterval('We use port 8080 until tomorrow.', ny).validTo).toBe(
      '2026-11-07T00:00:00.000Z',
    );
    expect(
      checkWriterDate('yesterday we moved to pnpm', 'On 2026-11-03 we moved to pnpm.', ny, -300),
    ).toEqual({ text: 'On 2026-11-03 we moved to pnpm.' });
  });

  it('temporal.an-end-before-the-start-sets-neither', () => {
    expect(factInterval('Since 2026-12-01 we use bun until 2026-11-20.', AT)).toEqual({});
  });
});

describe('an end carried over to a later text', () => {
  const END = '2026-11-21T00:00:00.000Z';
  const LATER = '2026-12-01T00:00:00.000Z';

  it.each([
    ['states nothing', {}, END],
    ['starts before it', { validFrom: '2026-11-20T00:00:00.000Z' }, END],
    ['starts then', { validFrom: END }, null],
    ['starts later', { validFrom: LATER }, null],
    ['has an end of its own', { validFrom: LATER, validTo: '2026-12-11T00:00:00.000Z' }, 'own'],
  ])(
    'temporal.an-end-is-kept-unless-the-new-text-starts-then-or-later: %s',
    (_how, stated, end) => {
      const kept = end === 'own' ? '2026-12-11T00:00:00.000Z' : end;
      expect(carriedEnd(stated, END)).toBe(kept);
      // What the writes recorded says the same as what they stored.
      const decisions = [{ validTo: END }, stated].flatMap(intervalDecision);
      expect(carriedInterval(decisions).validTo ?? null).toBe(kept);
      expect(carriedEnd(stated, null)).toBe(end === 'own' ? kept : null);
    },
  );
});

describe('checkWriterDate', () => {
  it('temporal.writer-date-matches-the-relative-day', () => {
    const r = checkWriterDate(
      'yesterday we switched the build to pnpm',
      'On 2026-11-03 the team switched the build to pnpm.',
      AT,
    );
    expect(r).toEqual({ text: 'On 2026-11-03 the team switched the build to pnpm.' });
  });

  it('temporal.a-wrong-writer-date-is-replaced-by-the-resolved-day', () => {
    const r = checkWriterDate(
      'yesterday we switched the build to pnpm',
      'On 2026-11-02 the team switched the build to pnpm.',
      AT,
    );
    expect(r.text).toBe('On 2026-11-03 the team switched the build to pnpm.');
    expect(r.fixed).toEqual({ from: '2026-11-02', to: '2026-11-03' });
  });

  it('temporal.a-stated-date-is-never-rewritten', () => {
    // The writer copied a date the user gave; "today" is about the agreement, not the cutover.
    const stated = checkWriterDate(
      'Today we agreed the cutover is 2026-12-01',
      'The cutover is 2026-12-01.',
      AT,
    );
    expect(stated.text).toBe('The cutover is 2026-12-01.');
    expect(stated.fixed).toBeUndefined();
    expect(stated.mismatch).toEqual({ written: '2026-12-01', resolved: '2026-11-04' });
    // More than two days from the relative day: logged, not rewritten.
    const far = checkWriterDate('yesterday we shipped', 'On 2026-10-20 we shipped.', AT);
    expect(far.text).toBe('On 2026-10-20 we shipped.');
    expect(far.mismatch).toEqual({ written: '2026-10-20', resolved: '2026-11-03' });
  });

  it('temporal.ambiguous-cases-are-left-alone', () => {
    // Two relative expressions, or two dates in the fact: no single reading to check against.
    const two = checkWriterDate('yesterday and today we tested', 'On 2026-11-01 we tested.', AT);
    expect(two.fixed).toBeUndefined();
    const noRelative = checkWriterDate('on 2026-11-01 we tested', 'On 2026-11-02 we tested.', AT);
    expect(noRelative.fixed).toBeUndefined();
  });
});

describe('temporalIntent', () => {
  it('temporal.intent-defaults-to-current', () => {
    expect(temporalIntent('which port does the auth service listen on', AT)).toEqual({
      mode: 'current',
    });
    expect(temporalIntent('which port does it listen on now', AT).mode).toBe('current');
    // Chrono dates "this week" to its Monday; it still asks about the present.
    expect(temporalIntent('billing changes this week', AT)).toEqual({ mode: 'current' });
  });

  it('temporal.intent-strips-its-own-words-from-the-search-text', () => {
    expect(temporalIntent('which port did auth service 0 use on 2 April 2026', AT).text).toBe(
      'which port did auth service 0 use',
    );
    // History never strips: its cue words may be the very words the memory uses.
    expect(temporalIntent('how has the auth port changed over time', AT).text).toBeUndefined();
  });

  it('temporal.intent-history', () => {
    for (const q of [
      'how has the auth service port changed over time',
      'which ports did the auth service use before',
      'history of the build tool',
      'what is the history of the deploy script?',
      'what did the team use for builds previously',
      'what did the auth port used to be',
      'what was the build tool before?',
    ]) {
      expect(temporalIntent(q, AT).mode, q).toBe('history');
    }
  });

  it('temporal.intent-history-words-in-other-senses-stay-current', () => {
    for (const q of ['which script is used to deploy', 'git history cleanup script']) {
      expect(temporalIntent(q, AT).mode, q).toBe('current');
    }
  });

  it('temporal.intent-prompt-shaped-text-with-history-words-stays-current', () => {
    // Hook prompts are instructions, not questions about history.
    for (const q of [
      'fix the test, the config changed',
      'Please refactor the loader; previously it read the whole file into memory and that was slow.',
      'In the past we deployed by hand. Write a script that automates the deploy for staging.',
      'This used to work before the upgrade, can you check why the build fails now?',
      'we used to deploy with fly',
      'what changed in the auth service, and can you update the docs to match',
      'the API changed over time so add a compatibility shim for the old clients',
    ]) {
      expect(temporalIntent(q, AT), q).toEqual({ mode: 'current' });
    }
  });

  it('temporal.intent-as-of-a-past-date', () => {
    const r = temporalIntent('which port did auth service 0 use on 2 April 2026', AT);
    expect(r.mode).toBe('as-of');
    expect(r.asOf).toBe('2026-04-02T23:59:59.999Z');
  });

  it('temporal.intent-a-month-only-date-is-the-past-one', () => {
    // chrono reads a bare "March" as the next one; a question about the past means the last one.
    const r = temporalIntent('which build tool did we use in March', AT);
    expect(r.mode).toBe('as-of');
    expect(r.asOf?.startsWith('2026-03')).toBe(true);
  });

  it('temporal.intent-known-at', () => {
    const r = temporalIntent('what did we believe the auth port was on 2026-04-02', AT);
    expect(r.mode).toBe('known-at');
    expect(r.knownAt).toBe('2026-04-02T23:59:59.999Z');
  });

  it('temporal.intent-a-bare-date-is-a-keyword-not-as-of', () => {
    expect(temporalIntent('2026-05-16 connection pooling tsup', AT)).toEqual({ mode: 'current' });
    expect(temporalIntent('2026-09-16', AT)).toEqual({ mode: 'current' });
    // A relative past day needs no preposition. "What did we deploy" asks about an event, so it is
    // a range to rank by, not an as-of filter.
    expect(temporalIntent('what did we deploy yesterday', AT)).toEqual({
      mode: 'current',
      range: {
        from: '2026-11-03T00:00:00.000Z',
        to: '2026-11-04T00:00:00.000Z',
        precision: 'day',
      },
      shape: 'range',
      fastText: 'what did we deploy',
      fastGate: 'what did we deploy',
    });
  });

  it('temporal.a-part-loses-its-own-time-and-what-is-left-of-the-questions', () => {
    // A part of a split question that names its own time.
    expect(rangeWordsOut('buy standing desk two weeks ago', AT)).toEqual({
      text: 'buy standing desk',
      gate: 'buy standing desk',
    });
    // The split dropped "last": "week" alone names nothing, yet is a word of the question's time.
    expect(rangeWordsOut('buy standing desk week', AT, 'last week')).toEqual({
      text: 'buy standing desk',
      gate: 'buy standing desk',
    });
    // The word left of the question's time is the last one: "the week planner" keeps its own.
    expect(rangeWordsOut('fix the week planner week', AT, 'last week')).toEqual({
      text: 'fix the week planner',
      gate: 'fix the week planner',
    });
    // A calendar name stays in the search (unchanged: no `text`), never in the gate.
    expect(rangeWordsOut('buy desk Saturday', AT, 'last Saturday')).toEqual({ gate: 'buy desk' });
    // No time in the part or the question: nothing to drop.
    expect(rangeWordsOut('buy desk', AT)).toEqual({});
  });

  it('temporal.a-part-that-is-only-a-time-says-so', () => {
    // Nothing is left to gate on: the part is the question's time, which the time channel serves.
    const r = rangeWordsOut('in March 2024', new Date('2024-06-01T10:00:00.000Z'), 'March 2024');
    expect(r.timeOnly).toBe(true);
    expect(r.gate).toBeUndefined();
  });

  it('temporal.intent-range-words-without-a-reranker', () => {
    // A relative range names nothing a memory says: both drop it.
    expect(temporalIntent('Which book did I finish a week ago?', AT)).toMatchObject({
      fastText: 'Which book did I finish?',
      fastGate: 'Which book did I finish?',
    });
    // Calendar names stay in the search, never in the gate's word count.
    expect(temporalIntent('Who did I go with to the music event last Saturday?', AT)).toMatchObject(
      {
        fastText: 'Who did I go with to the music event? Saturday',
        fastGate: 'Who did I go with to the music event?',
      },
    );
    expect(temporalIntent('what did we ship from July to October?', AT)).toMatchObject({
      fastText: 'what did we ship from? July October',
      fastGate: 'what did we ship from?',
    });
  });

  it('temporal.intent-a-future-date-is-not-as-of', () => {
    expect(temporalIntent('which port will we use next Friday', AT).mode).toBe('current');
    // A coming weekday is never shifted a year back into an as-of.
    expect(temporalIntent('can you finish the migration by Friday', AT)).toEqual({
      mode: 'current',
    });
    expect(temporalIntent('what is due on Friday', AT)).toEqual({ mode: 'current' });
    // A month-day less than 30 days ahead is the coming one, not last year's.
    expect(temporalIntent('what ships on December 1', AT)).toEqual({ mode: 'current' });
  });
});
